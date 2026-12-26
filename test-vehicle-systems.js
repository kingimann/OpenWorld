// Two real game clients in a private, loopback-only room. The auth stub
// supplies isolated test identities. No production settings or saves are used.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";


const auth = http.createServer((req,res) => {
  req.resume();
  const name = (req.headers.authorization || "").replace("Bearer tow-","");
  if (name !== "Alex" && name !== "Sam") { res.writeHead(401); res.end(); return; }
  const id = "00000000-0000-4000-8000-00000000000" + (name === "Alex" ? 1 : 2);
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
  ws.on("message", raw => queue.push(JSON.parse(raw)));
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
  send(room ? {t:"join",server:room} : {t:"create",name:"Garage",access:"private",max:2});
  const welcome = await read("welcome");
  room = welcome.server.id;
  assert.equal(welcome.vehicleSystems,1);
  const {list} = await read("veh_all");
  return { id:welcome.id, npcSearch:welcome.npcSearch, send, read, list, queue, leave:async () => {
    const closed=once(ws,"close"); ws.terminate(); await closed;
  }};
}

const pose = (z,x=0) => ({x,y:0,z,qx:0,qy:0,qz:0,qw:1});
async function board(p,id,k,z,x=0) {
  p.send({t:"veh_key",id,k,op:"take",...pose(z,x),ry:0});
  const key=await p.read("veh_key",id);
  assert.equal(key.holder,p.id,key.msg);
  p.send({t:"veh_enter",id,k,seat:0,...pose(z,x),ry:0});
  assert.equal((await p.read("veh_enter",id)).pid,p.id);
}
async function test() {
  const a=await player("Alex");
  let b=await player("Sam");
  const id="crash", dash=2+(4<<2)+(3<<5)+128+256+512;
  assert.notEqual(a.id,b.id);
  const op=(p,op,extra={})=>p.send({t:"veh_systems",id,k:0,op,...extra});
  const both=async (type,action)=>{
    const [one,two]=await Promise.all([a,b].map(p=>p.read(type,id,action)));
    assert.deepEqual(one,two);
    return one;
  };
  const move=async(z,vz,extra={})=>{
    await sleep(68);
    a.send({t:"veh",id,...pose(z),vx:0,vy:0,vz,e:1,g:1,dash,...extra});
    await b.read("veh",id);
  };
  await board(a,id,0,-3.9);
  await b.read("veh_enter",id);
  op(a,"belt",{on:1});
  assert.equal((await both("veh_systems","belt")).sys.belt,1);
  op(b,"belt",{on:0});
  await move(-1.4,24);
  const start=await both("veh_systems","sync");
  assert.equal(start.sys.dash,dash);
  assert.equal(start.sys.belt,1);
  const impact={z:1.92,impulse:24,loss:23,wheel:1,distance:.17};
  op(a,"contact",impact);
  await move(-1.32,0,{hp:70});
  const belt=await both("veh_systems","sync");
  assert.equal(belt.sys.glass,0);
  assert.equal(belt.sys.wheels,546);
  console.log("ok  two players, driver controls, seat belt, front wheel loss, no ejection");
  op(a,"belt",{on:0});
  assert.equal((await both("veh_systems","belt")).sys.belt,0);
  a.send({t:"veh_dent",id,x:.1,y:.67,z:2.1,d:.95});
  await b.read("veh_dent",id);
  await move(-3.9,-24);
  op(a,"contact",impact);
  await move(-3.85,0);
  await move(-1.35,24);
  op(b,"contact",impact);
  await move(-1.31,0);
  await move(-3.92,-24);
  await move(-1.42,24);
  assert.ok(!b.queue.some(m=>m.op==="eject"));
  op(a,"contact",impact);
  await move(-1.39,0);
  const thrown=await both("veh_systems","eject");
  assert.equal(thrown.pid,a.id);
  const crash=await a.read("hurt");
  assert.equal(crash.k,4);
  assert.ok(crash.dmg>=12 && crash.dmg<=75);
  assert.equal((await b.read("hp",a.id)).hp,crash.hp);
  assert.equal(thrown.sys.glass,16);
  assert.ok(thrown.vz>9 && thrown.vy>3);
  assert.ok(thrown.sys.oil>.005 && thrown.sys.coolant>.005);
  await both("veh_exit");
  console.log("ok  reverse and observer contacts rejected, same ejection, broken glass, leaks and seat release");
  await b.leave();
  b=await player("Sam");
  const car=b.list.find(v=>v.id===id);
  assert.equal(car.seats[0],"");
  assert.equal(car.sys.glass,16);
  assert.equal(car.sys.wheels,546);
  assert.equal(car.sys.dash,dash);
  assert.ok(car.dn.length>=4 && car.sys.oil>0 && car.sys.coolant>0);
  assert.ok(!b.queue.some(m=>m.op==="eject"));
  // Alex stayed connected and may have queued leaks while Sam rejoined.
  // Compare the first common tick after Sam's snapshot, skipping only older ones.
  const parked=await b.read("veh_systems",id,"leak");
  let observer=await a.read("veh_systems",id,"leak");
  while (observer.sys.oil<=car.sys.oil && observer.sys.coolant<=car.sys.coolant)
    observer=await a.read("veh_systems",id,"leak");
  assert.deepEqual(observer,parked);
  assert.ok(parked.sys.oil>thrown.sys.oil && parked.sys.coolant>thrown.sys.coolant);
  op(a,"hood",{on:1});
  assert.equal((await both("veh_systems","hood")).sys.hood,1);
  op(a,"oil");
  assert.equal((await both("veh_systems","oil")).sys.oil,0);
  await sleep(260);
  op(a,"coolant");
  assert.equal((await both("veh_systems","coolant")).sys.coolant,0);
  a.send({t:"veh_repair",id});
  await sleep(160);
  for (const peer of [a,b]) assert.ok(!peer.queue.some(m=>m.t==="veh_state" && m.fix));
  console.log("ok  reconnect without replay, shared hood, fluid service, denied kitless repair");

  // NPC search is an independent feature in the development server.
  if (!a.npcSearch) return;
  const npc="0_0/p0";
  const search={t:"npc_search",id:npc};
  a.send(search);
  assert.equal((await a.read("npc_searched",npc)).ok,false);
  for(let i=0;i<3;i++) {
    if(i) await sleep(540);
    b.send({t:"npc_hit",id:npc,k:2,max:60,x:0,y:0,z:0});
    await a.read("npc_hp",npc);
  }
  await a.read("npc_down",npc);
  a.send(search);
  b.send(search);
  const drop=await a.read("item");
  assert.equal(drop.item.id,2);
  assert.deepEqual(drop,await b.read("item"));
  const n=drop.item.n;
  a.send({t:"take",n});
  b.send({t:"take",n});
  await sleep(300);
  const events=[...a.queue,...b.queue];
  assert.equal(events.filter(m=>m.t==="npc_searched" && m.ok && m.n===n).length,2);
  assert.equal(events.filter(m=>m.t==="npc_searched" && !m.ok).length,1);
  assert.equal(events.filter(m=>m.t==="took" && m.n===n).length,1);
  assert.equal(events.filter(m=>m.t==="take_denied" && m.n===n).length,1);
  console.log("ok  two simultaneous searches, one shared drop, one pickup, no duplication");
}
const deadline = setTimeout(()=>{console.error("Systems lab timed out");process.exit(1);},32000);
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
