// Three protocol clients in a private, loopback-only room. The auth stub
// supplies isolated test identities. No production settings or saves are used.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { createVoice } from "./voice.js";


const auth = http.createServer((req,res) => {
  req.resume();
  const name = (req.headers.authorization || "").replace("Bearer tow-","");
  if (name !== "Alex" && name !== "Sam" && name !== "Kim") { res.writeHead(401); res.end(); return; }
  const id = "00000000-0000-4000-8000-00000000000" + (name === "Alex" ? 1 : name==="Sam" ? 2 : 3);
  const reply = data => { res.setHeader("Content-Type","application/json"); res.end(JSON.stringify(data)); };
  if (req.url === "/auth/v1/user") return reply({ id, email:name+"@test.invalid", user_metadata:{username:name} });
  if (req.url.startsWith("/rest/v1/profiles?")) return reply([{username:name,role:"player"}]);
  if (req.url==="/rest/v1/rpc/load_player_state")return reply({ids:[68,647,645],amounts:[1,1,1],coins:50});
  reply(req.url.startsWith("/rest/v1/rpc/") ? null : []);
});
await new Promise((resolve,reject)=>auth.once("error",reject).listen(0,"127.0.0.1",resolve));
const env = { ALLOW_GUESTS:"0", SPAWN_POINTS:"0,0,0,0", OFFICIAL_SERVERS:"",
  SUPABASE_URL:"http://127.0.0.1:"+auth.address().port, SUPABASE_KEY:"local", NODE_ENV:"test" };
for (const k of ["SystemRoot","TEMP","TMP","PATH"]) if (process.env[k]) env[k]=process.env[k];
const child = fork(fileURLToPath(new URL("./server.js",import.meta.url)),["--local-room"],{
  cwd:fileURLToPath(new URL(".",import.meta.url)), execArgv:[], env, windowsHide:true,
  stdio:["ignore","ignore","inherit","ipc"] });
const sockets = [];
let room, url;
async function player(name) {
  const ws = new WebSocket(url);
  sockets.push(ws);
  const queue = [];
  ws.on("message", (raw,binary) => queue.push(binary ? {t:"audio",raw} : JSON.parse(raw)));
  await once(ws,"open");
  const send = m => ws.send(JSON.stringify(m));
  async function read(type, id, op) {
    const deadline = Date.now()+6200;
    while (Date.now() < deadline) {
      const i = queue.findIndex(m => m.t===type && (!id || m.id===id) && (!op || m.op===op));
      if (i>=0) return queue.splice(i,1)[0];
      const err = queue.find(m => ["error","join_error","server_error"].includes(m.t));
      if (err) throw Error(name+": "+err.msg);
      await sleep(8);
    }
    throw Error(name+" waiting for "+[type,id,op]+" | "+JSON.stringify(queue.filter(m=>m.t.startsWith("veh")).slice(-5)));
  }
  send({t:"hello",token:"tow-"+name,v:2});
  await read("lobby");
  send(room ? {t:"join",server:room} : {t:"create",name:"Phone lab",access:"private",max:3});
  const welcome = await read("welcome");
  room = welcome.server.id;
  assert.equal(welcome.phoneCalls,1);
  await read("veh_all");
  return { id:welcome.id, send, read, ws, user:welcome.user, queue, leave:async () => {
    const closed=once(ws,"close"); ws.terminate(); await closed;
  }};
}


function policyChecks(){
  const make=user=>({id:user,user,room:"one",authed:true,phoneNumber:"5550000301",phoneReady:true,blocked:new Set(),ws:{OPEN:1,readyState:1}});
  const a=make("A"),b=make("B"), events=[];
  const byUser=new Map([[a.user,a],[b.user,b]]);
  const servers=new Map([["one",{players:byUser}],["two",{players:byUser}]]);
  let muted="";
  const voice=createVoice({byUser,servers,send:(_,m)=>events.push(m),isMuted:id=>muted===id});
  const dial=()=>{a.dialAt=0;voice.phone(a,{op:"dial",peer:b.user});return events.at(-1).op;};
  b.phoneReady=false;assert.equal(dial(),"unavailable");b.phoneReady=true;
  b.room="two";assert.equal(dial(),"unavailable");b.room="one";
  muted=a.user;assert.equal(dial(),"unavailable");muted=b.user;assert.equal(dial(),"unavailable");muted="";
  b.blocked.add(a.user);assert.equal(dial(),"unavailable");b.blocked.clear();
  a.blocked.add(b.user);assert.equal(dial(),"unavailable");a.blocked.clear();
  assert.equal(dial(),"ringing");
  b.blocked.add(a.user);voice.phone(b,{op:"answer",id:events.at(-1).id});
  assert.equal(events.at(-1).op,"unavailable");
  assert.ok(!a.phoneCall && !b.phoneCall);
  console.log("ok  unavailable phones, different rooms, mutes and blocks before dialing or answering");
}

async function test(){
  policyChecks();
  const a=await player("Alex"), b=await player("Sam"), c=await player("Kim");
  let request=1;
  async function service(p,op,fields={}){
    p.send({t:"mobile",op,request:++request,...fields});
    const result=await p.read("mobile");
    assert.equal(result.request,request);
    return result;
  }
  for (const p of [a,b,c]) {
    assert.equal((await p.read("wallet")).coins,50);
    p.send({t:"phone",op:"ready",ready:true});
  }
  a.send({t:"phone",op:"dial",peer:b.user});await a.read("phone",null,"unavailable");
  assert.equal((await service(a,"buy",{price:0})).op,"error");
  a.send({t:"chat",ch:"whisper",mobile:true,to:b.user,text:"no line"});
  for (const p of [a,b,c]) {
    const first=await service(p,"buy",{price:10});
    assert.equal(first.op,"line",first.reason);
    p.number=first.number;
    assert.match(first.number,/^[2-9][0-9]{9}$/);
    assert.equal((await p.read("wallet")).coins,40);
    assert.equal((await service(p,"buy",{price:10})).number,p.number);
    assert.ok(!p.queue.some(m=>m.t==="wallet"||m.t==="chat"));
  }
  const match=await service(a,"find",{number:b.number});
  assert.equal(match.peer,b.user);
  assert.equal(match.name,"Sam");
  assert.equal((await service(c,"find",{number:c.number})).op,"error");
  console.log("ok  activation, invalid price, paid line required, duplicate purchase and number lookup");
  // Old free launch, forged id and client-supplied position/style cannot create a display.
  const show={t:"fireworks",kind:2,x:1,y:0,z:0,ry:30};
  a.send(show);
  a.send({...show,n:"missing"});
  a.send({t:"drop",id:647,a:1,x:1,y:0,z:0,ry:30,ref:1});
  const pack=(await a.read("item")).item;
  assert.equal(pack.id,647);
  assert.ok(pack.h);
  for (const p of [a,b,c]) assert.ok(!p.queue.some(m=>m.t==="fireworks"));
  a.send({t:"fireworks",n:pack.n,kind:1,x:500});
  b.send({t:"fireworks",n:pack.n});
  for (const p of [a,b,c]) {
    assert.equal((await p.read("item_gone")).n,pack.n);
    assert.deepEqual(await p.read("fireworks"),show);
  }
  c.send({t:"take",n:pack.n});
  assert.equal((await c.read("take_denied")).n,pack.n);
  a.send({t:"drop",id:645,a:1,x:1,y:0,z:0,ref:2});
  const spare=(await a.read("item")).item;
  a.send({t:"fireworks",n:spare.n});
  await sleep(80);
  assert.ok(!b.queue.some(m=>m.t==="fireworks"||m.t==="item_gone"));
  a.send({t:"take",n:spare.n});
  assert.equal((await b.read("item_gone")).n,spare.n);
  console.log("ok  real fireworks, authoritative position, race, consumption and unlit recovery");
  a.send({t:"chat",ch:"whisper",mobile:true,to:match.peer,text:"Test message"});
  const text=await b.read("chat");
  assert.equal(text.from,a.user);
  assert.equal(text.text,"Test message");
  assert.deepEqual(text,await a.read("chat"));
  b.send({t:"chat",ch:"whisper",to:a.user,text:"/reply"});
  assert.equal((await a.read("chat")).text,"/reply");
  assert.ok(!c.queue.some(m=>m.t==="chat"));
  console.log("ok  private texts, replies, delivery echo and bystander exclusion");
  const dial=(p,to)=>p.send({t:"phone",op:"dial",peer:to.user});
  const signal=(p,op,id)=>p.send({t:"phone",op,id});
  const voice=(p,channel=17)=>{const data=Buffer.alloc(327,77);data[0]=1;data[3]=channel<<1;p.ws.send(data);};
  await sleep(3000);
  dial(a,b);
  const ring=await b.read("phone",null,"ringing");
  assert.equal(ring.peer,a.user);
  assert.equal((await a.read("phone",null,"dialing")).id,ring.id);
  dial(c,b);await c.read("phone",null,"busy");
  signal(a,"answer",ring.id);signal(c,"answer",ring.id);signal(b,"answer",ring.id+1);
  voice(a);voice(c);
  await sleep(110);
  assert.ok(![a,b,c].some(p=>p.queue.some(m=>m.t==="audio"||m.op==="connected")));
  signal(b,"answer",ring.id);
  await Promise.all([a,b].map(p=>p.read("phone",ring.id,"connected")));
  voice(a);voice(b);
  for(const p of [a,b]) assert.equal((await p.read("audio")).raw[7],34);
  voice(c);voice(a,0);
  signal(b,"end",ring.id);
  await Promise.all([a,b].map(p=>p.read("phone",ring.id,"ended")));
  voice(a);await sleep(130);
  assert.ok(![a,b,c].some(p=>p.queue.some(m=>m.t==="audio")));
  console.log("ok  answer required, busy, stale signals, two-way voice, hangup and third-party isolation");
  dial(b,a);
  const next=await a.read("phone",null,"ringing");
  signal(a,"end",ring.id);
  signal(a,"end",next.id);
  await b.read("phone",next.id,"declined");
  dial(b,a);await b.read("phone",null,"cooldown");
  await sleep(3200);
  dial(c,a);
  const final=await a.read("phone",null,"ringing");
  signal(a,"answer",final.id);await c.read("phone",final.id,"connected");
  await c.leave();
  await a.read("phone",final.id,"ended");
  console.log("ok  decline, redial throttling and disconnect cleanup");
}

const deadline = setTimeout(()=>{console.error("Phone lab timed out");process.exit(1);},32000);
try {

  const [m]=await once(child,"message");
  assert.equal(m.t,"listening");
  url="ws://127.0.0.1:"+m.port+"/ws";
  await test();
} finally {
  clearTimeout(deadline);
  for(const s of sockets) s.terminate();
  if(child.connected)child.disconnect();
  auth.closeAllConnections();auth.close();
}
