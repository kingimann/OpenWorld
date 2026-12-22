// Two real game clients in a private, loopback-only room. The auth stub
// supplies isolated test identities. No production settings or saves are used.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { createVehicles } from "./vehicles.js";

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
  assert.equal(welcome.vehicleTowing,1);
  const {list} = await read("veh_all");
  return { id:welcome.id, send, read, list, queue, leave:async () => {
    const closed=once(ws,"close"); ws.terminate(); await closed;
  }};
}

const pose = (z,x=0) => ({x,y:0,z,qx:0,qy:0,qz:0,qw:1});
const tow = (id,target,k,op,z,x=0) => ({t:"veh_tow",id,target,k,op,...pose(z,x)});
// Cover every slot in VehicleKind at a non-axis-aligned heading. Use the
// real handler for these geometry cases without sleeping through 36 winches.
function vehicleMatrix() {
  const light = [0,1,3,4,11,12,13,14], heavy = [7,8,9,10,17];
  let accepted = 0;
  for (const carrier of [15,16,18]) for (let k=0; k<19; ++k) {
    const c = {id:"driver",user:"user",ws:{},room:"track",state:pose(0)};
    const world = {players:new Map([[c.id,c]])};
    const messages=[];
    const vehicles = createVehicles({servers:new Map([[c.room,world]]),ac:{},
      send:(_,m)=>messages.push(m),broadcast:(_,m)=>messages.push(m)});
    const request = m => vehicles.handle(c,m);
    const truck = {id:"truck",k:carrier,...pose(0),ry:57};
    request({...truck,t:"veh_key",op:"take"});
    request({...truck,t:"veh_enter",seat:0});
    assert.equal(messages.at(-1).t,"veh_enter");
    const h=truck.ry*Math.PI/180, d=carrier===16 ? 12 : 8;
    const q={qy:Math.sin(h/2),qw:Math.cos(h/2)};
    const car = {...tow("truck","car",k,"attach",-d*Math.cos(h),-d*Math.sin(h)),...q};
    request(car);
    const ok=light.includes(k) || (carrier!==16 && heavy.includes(k)) || (carrier===18 && (k===15 || k===16));
    assert.equal(messages.at(-1).op,ok ? "attach":"deny","carrier "+carrier+", load "+k);
    if (ok) {
      accepted++;
      request({t:"veh",id:"car",k,...pose(3)});
      assert.equal(messages.at(-1).op,"attach","driver cannot separately move a load");
      vehicles.left(c,world);
      const load=world.vehicles.get("car");
      assert.equal(load.carrier,undefined);
      assert.equal(world.vehicles.get("truck").tow,undefined);
      assert.equal(messages.at(-3).op,"clear");
      assert.equal(messages.at(-2).t,"veh_exit");
      assert.equal(messages.at(-1).holder,"");
      assert.ok(Math.hypot(load.x-car.x,load.z-car.z)<.01,"interrupted recovery restores original position");
    } else assert.ok(!world.vehicles.has("car"),"invalid requests must not reserve a street ID");
  }
  assert.equal(accepted,36);
  console.log("ok  57 rotated class pairings, 13 wheel-lift loads, 8 deck loads, 15 heavy wrecker loads, street ID integrity and driver loss");
}

async function board(p,id,k,z,x=0) {
  p.send({t:"veh_key",id,k,op:"take",...pose(z,x),ry:0});
  const key=await p.read("veh_key",id);
  assert.equal(key.holder,p.id,key.msg);
  p.send({t:"veh_enter",id,k,seat:0,...pose(z,x),ry:0});
  assert.equal((await p.read("veh_enter",id)).pid,p.id);
}
async function test() {
  let owner = await player("Alex");
  const driver = await player("Sam");
  assert.notEqual(owner.id,driver.id);
  async function echo(id,op,target) {
    const outputs = await Promise.all([driver,owner].map(p => p.read("veh_tow",id,op)));
    assert.deepEqual(outputs[0],outputs[1]);
    assert.equal(outputs[0].target,target);
    assert.equal(outputs[0].pid,driver.id);
    assert.equal(outputs[0].tqw,1);
    return outputs[0];
  }
  const truck="wrecker", heavy="b12345678";
  const attach=tow(truck,heavy,17,"attach",-3.5);
  const reject=async (p,m) => { p.send(m); assert.ok((await p.read("veh_tow",m.id,"deny")).msg); };
  owner.send({t:"veh_place",id:heavy,k:17,...pose(-3.5)});
  await driver.read("veh_place",heavy);
  await board(driver,truck,15,4.5);
  await reject(owner,attach);
  await reject(driver,{...attach,target:"truck2",k:15});
  await reject(driver,{...attach,target:"bike",k:2});
  await reject(driver,{...attach,target:"unseen",z:-30});
  await reject(driver,{...attach,target:"badangle",qy:1,qw:0});
  await reject(driver,{...attach,target:"offaxis",x:4});
  await reject(driver,{...attach,target:"b11111111"});
  await reject(driver,{...attach,k:0});
  for (const on of [1,0]) {
    owner.send({t:"veh_lock",id:heavy,on});
    assert.equal((await driver.read("veh_lock",heavy)).on,on);
    if (on) await reject(driver,attach);
  }
  owner.send({t:"veh_enter",id:heavy,k:17,seat:1});
  await driver.read("veh_enter",heavy);
  await reject(driver,attach);
  owner.send({t:"veh_exit",id:heavy});
  await driver.read("veh_exit",heavy);
  for (const op of ["take","return"]) {
    owner.send({t:"veh_key",id:heavy,k:17,op});
    await driver.read("veh_key",heavy);
    if (op==="take") await reject(driver,attach);
  }
  console.log("ok  two accounts, owner lock, key holder, occupied seat, wrong driver, range, alignment and class checks");
  driver.send(attach);
  const grant=await echo(truck,"attach",heavy);
  assert.equal(grant.z,-3.5);
  assert.equal(grant.tk,15);
  assert.equal(grant.tz,4.5);
  const unload=tow(truck,heavy,17,"release",-1.9);
  await reject(driver,attach);
  await reject(driver,unload);
  await reject(owner,{...attach,op:"abort"});
  for (const t of ["veh_enter","veh_move","veh_remove","veh_lock"]) {
    owner.send({t,id:heavy,k:17,...pose(-3.5),on:1,seat:1});
    assert.match((await owner.read("veh_deny",heavy)).msg,/tow|recovery/i);
  }
  owner.send({t:"veh_storage",op:"open",id:heavy,k:17,req:1,part:0});
  assert.equal((await owner.read("veh_storage",heavy)).ok,false);
  owner.send({t:"veh",id:heavy,k:17,...pose(-4)});
  await sleep(3900);
  assert.ok(!driver.queue.some(m=>m.t==="veh" && m.id===heavy));
  const drive={t:"veh",id:truck,k:15,...pose(7.25),vz:5};
  driver.send(drive);
  assert.equal((await owner.read("veh",truck)).z,7.25);
  await reject(driver,unload);
  await sleep(65);
  driver.send({...drive,vz:0});
  await owner.read("veh",truck);
  await owner.leave();
  await sleep(160);
  owner=await player("Alex");
  const sync=await owner.read("veh_tow",truck,"sync");
  assert.equal(sync.target,heavy);
  assert.equal(sync.tz,7.25);
  assert.equal(sync.z,-.89);
  assert.equal(owner.list.find(v=>v.id===heavy).z,sync.z);
  await reject(driver,{...unload,z:80});
  console.log("ok  heavy moving truck locked against competing use, movement, observer rejoin and denied distant unload");
  driver.send(unload);
  assert.equal((await echo(truck,"release",heavy)).z,-1.9);
  // Joining during a release must establish the connection before replaying
  // the lowering animation and then clear it for both clients exactly once.
  await owner.leave();
  await sleep(160);
  owner=await player("Alex");
  const syncDuringRelease=await owner.read("veh_tow",truck);
  assert.equal(syncDuringRelease.op,"sync");
  assert.equal(syncDuringRelease.target,heavy);
  const replay=await owner.read("veh_tow",truck);
  assert.equal(replay.op,"release");
  assert.equal(replay.z,-1.9);
  const landing=await echo(truck,"clear",heavy);
  assert.equal(landing.z,-1.9);
  owner.queue.length=0;
  await board(owner,heavy,17,-1.9);
  await sleep(65);
  owner.send({t:"veh",id:heavy,k:17,...pose(-.8),vz:3});
  assert.equal((await driver.read("veh",heavy)).z,-.8);
  owner.send({t:"veh_exit",id:heavy});
  await driver.read("veh_exit",heavy);
  console.log("ok  join during timed unload, same ground position on both sockets and independent driving afterwards");
  const light=tow(truck,"car1",0,"attach",.2);
  driver.send(light);
  await echo(truck,"attach","car1");
  driver.send({...light,op:"abort"});
  assert.equal((await echo(truck,"clear","car1")).z,.2);
  driver.send(light);
  await echo(truck,"attach","car1");
  driver.send({t:"veh_exit",id:truck});
  await echo(truck,"clear","car1");
  await owner.read("veh_exit",truck);
  // A heavy wrecker can take an empty recovery truck. While lifted, that
  // truck cannot accept a driver or operate its own winch. No dual trailers.
  await board(driver,"heavyTow",18,4,-3);
  await reject(driver,tow("heavyTow","secondTow",18,"attach",-4,-3));
  for (const k of [15,16]) {
    const target="emptyRig"+k;
    const request=tow("heavyTow",target,k,"attach",-4,-3);
    owner.send({t:"veh_enter",id:target,k,seat:1,...pose(-4,-3),ry:0});
    await driver.read("veh_enter",target);
    await reject(driver,request);
    owner.send({t:"veh_exit",id:target});
    await driver.read("veh_exit",target);
    driver.send(request);
    const hitch=await echo("heavyTow","attach",target);
    assert.equal(hitch.tk,18);
    assert.equal(hitch.k,k);
    owner.send({t:"veh_enter",id:target,k,seat:0});
    assert.match((await owner.read("veh_deny",target)).msg,/tow/i);
    await reject(driver,tow(target,"third",0,"attach",k===16?-16:-12,-3));
    await reject(driver,tow("heavyTow","fourth",0,"attach",-4,-3));
    driver.send({...request,op:"abort"});
    assert.equal((await echo("heavyTow","clear",target)).z,-4);
  }
  driver.send({t:"veh_exit",id:"heavyTow"});
  await owner.read("veh_exit","heavyTow");
  console.log("ok  heavy wrecker lifts only empty tow trucks and rollbacks, two observers agree, no chains");

  await board(driver,"deck",16,4.5,4);
  await reject(driver,tow("deck","commercial",7,"attach",-7,4));
  driver.send(tow("deck","car2",0,"attach",-7,4));
  await echo("deck","attach","car2");
  await driver.leave();
  const cleared=await owner.read("veh_tow","deck","clear");
  assert.equal(cleared.z,-7);
  await owner.read("veh_exit","deck");
  console.log("ok  light lift, abort, driver exit, rollback capacity, disconnect cleanup");
}

const deadline = setTimeout(()=>{console.error("Recovery lab timed out");process.exit(1);},32000);
try {
  vehicleMatrix();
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
