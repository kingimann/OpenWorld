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
  const make=user=>({id:user,user,room:"one",authed:true,phoneReady:true,blocked:new Set(),ws:{OPEN:1,readyState:1}});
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
  for(const p of [a,b,c]) p.send({t:"phone",op:"ready",ready:true});
  a.send({t:"chat",ch:"whisper",to:b.user,text:"Test message"});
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
