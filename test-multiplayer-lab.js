// Disposable room for the Unity editor and CI. Only the normal game protocol
// crosses the sockets. No game account, cloud endpoint or saved level is used.
import { fork } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import WebSocket from "ws";
import { replaceablePose, standingState } from "./movement.js";

const option = (key, fallback, lo, hi) => {
  const value = Number(process.argv.find(v => v.startsWith("--" + key + "="))?.split("=")[1]);
  return Number.isFinite(value) ? Math.max(lo, Math.min(hi, value)) : fallback;
};
const clients = Math.trunc(option("players", 2, 2, process.argv.includes("--load")?24:8));
const delay = Math.trunc(option("delay", 0, 0, 350));
const skip = Math.trunc(option("skip", 0, 0, 50));
const width = option("width", 2, .5, 6);
const depth = option("depth", 2, .5, 6);
const pause = process.argv.includes("--view") ? 440 : 5;
const split = process.argv.includes("--split-door");
const studio = process.argv.includes("--animals") && process.argv.includes("--studio");
const names = ["Avery","Blake","Cleo","Dev","Ellis","Finn","Gia","Harper",...Array.from({length:16},(_,i)=>"User"+(i+9))];
const peers = [];
const start = Date.now();
let child, room, door, phase = "", failure = "", dropped = 0, stopped = false;
const plateX = 1.17 + width / 2;
const number = n => String(Math.round(n * 100) / 100);
const mask = fn => peers.reduce((m,p,i) => m | (fn(p) ? 1 << i : 0),0);
function trace(kind, label, actor = -1) {
  const event = { kind, label, actor, ms: Date.now()-start, count: clients, dropped,
    connected: mask(p=>p.online), inside: mask(p=>p.online && p.inside),
    known: mask(p=>p.online && p.known), open: mask(p=>p.online && p.open) };
  console.log(JSON.stringify(event));
  if (kind === "step") phase=label;
}
async function until(test, reason, timeout=6500) {
  const end=Date.now()+timeout;
  while (!test()) {
    if (failure || Date.now()>=end) throw Error(failure || reason);
    await wait(15);
  }
}
const auth = http.createServer((req,res) => {
  req.resume();
  const reply = body => { res.setHeader("Content-Type","application/json"); res.end(JSON.stringify(body)); };
  const name=(req.headers.authorization || "").replace("Bearer lab-","");
  if(!names.includes(name)){res.writeHead(401);res.end();return;}
  const i=names.indexOf(name);
  const id="00000000-0000-4000-8000-"+String(i+1).padStart(12,"0");
  if(req.url==="/auth/v1/user")return reply({ id,email:name+"@test.invalid",user_metadata:{ username:name } });
  if(req.url.startsWith("/rest/v1/profiles?"))return reply([{username:name,role:"player"}]);
  if(req.url.startsWith("/rest/v1/rpc/"))return reply(null);
  reply([]);
});
async function boot() {
  await new Promise((resolve,reject)=>auth.once("error",reject).listen(0,"127.0.0.1",resolve));
  const env={ALLOW_GUESTS:"0",SPAWN_POINTS:"0,0,0,0",OFFICIAL_SERVERS:"",
    SUPABASE_URL:"http://127.0.0.1:"+auth.address().port,SUPABASE_KEY:"local",NODE_ENV:"test"};
  for(const key of ["SystemRoot","TEMP","TMP","PATH"]) if(process.env[key])env[key]=process.env[key];
  child=fork(fileURLToPath(new URL("./server.js",import.meta.url)),["--local-room"],{
    cwd:fileURLToPath(new URL(".",import.meta.url)),execArgv:[],env,windowsHide:true,
    stdio:["ignore","ignore","pipe","ipc"]});
  child.stderr.on("data", d=>process.stderr.write(d));
  child.on("exit",()=>{if(!stopped)failure="The test server stopped unexpectedly.";});
  child.on("error",e=>{failure=e.message;});
  let port=0;
  child.on("message",m=>{if(m.t==="listening")port=m.port;});
  await until(()=>port,"Timed out waiting for loopback server.");
  return "ws://127.0.0.1:"+port+"/ws";
}

function client(index,url) {
  const ws=new WebSocket(url);
  const p={index,ws,online:false,inside:false,known:false,open:false,events:[],jumps:0};
  peers[index]=p;
  ws.on("error",e=>{if(!p.leaving)failure=e.message;});
  ws.on("close",()=>{p.online=false;if(!p.leaving)failure="Unexpected disconnect for "+names[index];});
  ws.on("message",buf=>{
    const m=JSON.parse(buf.toString());
    if(m.t==="comp_door" && m.id===door){p.known=m.controlled;p.open=m.open;p.changes=(p.changes||0)+1;}
    if(m.t==="comp_live"){
      const i=m.doorIds?.indexOf(door) ?? -1;
      p.known=i>=0;p.open=i>=0 && m.doorOpen[i];
    }
    if(m.t==="s"){
      if((m.f & 4) && m.id===peers[1]?.id)p.jumps++;
      p.seen=m;
      if(process.argv.includes("--load")){
        (p.samples??=new Map()).set(m.id,m);
        p.frames=(p.frames||0)+1;
      }
      return;
    }
    if(["error","script_error","comp_error","fx_error","server_error","join_error"].includes(m.t))failure=m.msg || m.t;
    if(["shop_result","grenade_spawn","grenade_burst","grenade_result","server_invite","animal_frame","veh_key","veh_garage","item","took","take_denied","fx_put","fx_gone","lobby","welcome","placed_world","script_thing","comp_set","comp_live","spawn","despawn"].includes(m.t))p.events.push(m);
  });
  p.send=async m=>{if(delay)await wait(delay);ws.send(JSON.stringify(m));};
  p.next=async (t,ok=()=>true)=>{
    const find=()=>p.events.findIndex(m=>m.t===t && ok(m));
    await until(()=>find()>=0,names[index]+" did not receive "+t);
    return p.events.splice(find(),1)[0];
  };
  return p;
}
async function join(index,url) {
  const p=client(index,url);
  await once(p.ws,"open");
  await p.send({t:"hello",token:"lab-"+names[index],v:2,rc:603,studioVersion:1,creativeVersion:1});
  await p.next("lobby");
  if(studio && index>0){
    await peers[0].send({t:"server_invite",to:"00000000-0000-4000-8000-00000000000"+(index+1)});
    await p.next("server_invite");
  }
  await p.send(room?{t:"join",server:room}:{t:studio?"create_studio":"create",name:"Local playtest",access:"private",max:clients});
  const entry=await p.next("welcome");
  if(process.argv.includes("--garage"))assert(entry.garageService>=3);
  if(process.argv.includes("--gear"))assert(entry.fieldGear>=1);
  room=entry.server.id;
  p.online=true;p.id=entry.id;p.netId=entry.yourNetId;p.snapshot=entry.snapshot;
  await p.send({t:"script_hello"});
  const world = await p.next("placed_world");
  if(split && door) assert.equal(JSON.parse(world.items.find(r=>r.id==="c:"+door).data).c[0].v[0],"Split slide");
  await p.send({t:"comp_hello"});
  const state=await p.next("comp_live");
  assert.equal(state.sensors,true,"Room is missing the shared door update");
  if(split) assert.equal(state.doorMotions,9);
  return p;
}
async function place(kind,x) {
  const owner=peers[0];
  await owner.send({t:"script_place",kind,label:"Test "+kind,x,y:0,z:0,ry:0});
  const notes=await Promise.all(peers.map(p=>p.next("script_thing",m=>m.thing.kind===kind)));
  assert(notes.every(m=>m.thing.id===notes[0].thing.id),"Object identities disagree");
  return notes[0].thing.id;
}
async function link() {
  const source=await place("Plate",plateX);
  door=await place("Door",plateX+1.65);
  const entry=(t,o)=>({t,on:true,k:Object.keys(o),v:Object.values(o)});
  if(split) {
    const component=entry("DoorMotion",{opening:"Split slide"});
    await peers[0].send({t:"comp_set",id:door,data:JSON.stringify({v:1,c:[component]})});
    for (const peer of peers)
      assert.deepEqual(JSON.parse((await peer.next("comp_set",m=>m.id===door)).data).c[0],component);
    trace("check","All players see the same split sliding door");
  }
  const data=JSON.stringify({v:1,c:[
    entry("BoxCollider",{trigger:"true",center:"0,0.8,0",size:[number(width),"2",number(depth)].join(",")}),
    entry("Connection",{event:"Player enters",target:door,action:"Hold door open"})]});
  await peers[0].send({t:"comp_set",id:source,data});
  await Promise.all(peers.map(p=>p.next("comp_set",m=>m.id===source)));
  await until(()=>peers.every(p=>p.known && !p.open),"Sensor did not register closed on every peer");
}
async function verify(open,label,actor) {
  const agrees=()=>peers.filter(p=>p.online).every(p=>p.known && p.open===open);
  await until(agrees,"Peers did not agree on "+(open?"open":"closed")+" state");
  await wait(Math.max(175,pause));
  assert(agrees(),"Door changed after settling");
  trace("check",label,actor);
}
let sent=0;
async function walk(p,inside,jump=false,acrossDepth=false){
  const edge=acrossDepth?depth/2+.25:0, centre=acrossDepth?0:plateX;
  const from=p.inside?centre:edge, to=inside?centre:edge;
  const x=acrossDepth?plateX:to, z=acrossDepth?to:0;
  const steps=Math.ceil(Math.abs(to-from)/.52);
  for(let i=1;i<=steps;i++){
    await wait(64);
    if(i<steps && skip && Math.floor(++sent*skip/100)>Math.floor((sent-1)*skip/100)){dropped++;continue;}
    const coord=from+(to-from)*i/steps;
    await p.send({t:"s",x:acrossDepth?plateX:coord,y:0,z:acrossDepth?coord:0,h:0,f:jump && i===steps?4:0,r:-1});
  }
  p.inside=inside;
  const viewer=peers.find(x=>x!==p && x.online);
  await until(()=>viewer.seen?.id===p.id && Math.abs(viewer.seen.x-x)<.01 && Math.abs(viewer.seen.z-z)<.01,"Movement did not reach observer");
}
async function leave(p){
  p.leaving=true;
  const closed=once(p.ws,"close");p.ws.terminate();await closed;
}
async function animalCheck(a,b,url) {
  trace("step","Placing nine farm species and five wildlife species");
  const move=(p,x)=>p.send({t:"s",x,y:0,z:0,h:0,f:0,r:-1});
  await Promise.all([move(a,-3),move(b,3)]);
  const items=Array.from({length:14},(_,i)=>({
    id:"fabc000"+String(i).padStart(2,"0"),kind:i<9?"Workshop":"Wildlife",
    x:i===0?-3:i===11?3:(i-7)*2,y:0,z:i===0||i===11?1:12,ry:0,sx:1,sy:1,sz:1,
    data:JSON.stringify({variant:i<9?108+i:i-9,look:7})
  }));
  await a.send({t:"fx_place",items});
  for(const p of [a,b]){
    const placed=(await p.next("fx_put")).items;
    assert.equal(placed.length,14);
    assert.equal(JSON.parse(placed[11].data).look,7);
  }
  if(studio){
    await wait(350);
    assert(peers.every(p=>!p.events.some(m=>m.t==="animal_frame")));
    trace("check","Edit mode stayed stationary");
    await a.send({t:"studio_phase",server:room,testing:true});
  }
  const poses=m=>m.items.map(({probe,...pose})=>pose);
  const sample=async()=>{
    const first=await a.next("animal_frame");
    const second=await b.next("animal_frame",m=>m.frame===first.frame);
    assert.deepEqual(poses(first),poses(second));
    return [first,second];
  };
  const [one,two]=await sample();
  assert.equal(one.items.length,14);
  assert(one.items[0].probe && two.items[11].probe);
  assert(one.items[0].alert && two.items[11].alert);
  assert(!one.items[11].probe && !two.items[0].probe);
  assert(!one.items[2].alert);
  trace("check","Avery startles the cow and Blake startles the dog. Both players agree.");
  await a.send({t:"animal_blocked",id:items[11].id,frame:one.frame,x:99,z:99});
  const frames=[one];
  for(let i=0;i<14;i++){
    const [frame]=await sample();
    frames.push(frame);
    for(const [j,p] of frame.items.entries()){
      const last=frames.at(-2).items[j];
      assert(Math.hypot(p.x-last.x,p.z-last.z)<.3,"Animal jumped");
    }
  }
  const last=frames.at(-1);
  assert(last.items[11].z>3 && last.items[0].z>2);
  trace("check","15 matching frames for 14 species. Unassigned obstacle report ignored.");
  if(process.argv.includes("--capture")){
    const fs=await import("node:fs");
    fs.writeFileSync("animal-frames.json",JSON.stringify({items,frames}));
  }
  await leave(a);
  await wait(240);
  a=await join(0,url);
  await move(a,-3);
  const [back]=await sample();
  assert(back.items[11].z>2 && back.items[0].z>2,"Rejoin reset a live animal");
  trace("check","Rejoined at the current poses");
  await a.send({t:"fx_remove",ids:[items[11].id]});
  for(const p of [a,b]){
    await p.next("fx_gone",m=>m.ids.includes(items[11].id));
    const next=await p.next("animal_frame",m=>m.items.length===13);
    assert(!next.items.some(n=>n.id===items[11].id));
  }
  if(studio){
    // Blake became host when Avery disconnected.
    await b.send({t:"studio_phase",server:room,testing:false});
    await wait(250);
    for(const p of [a,b])p.events.length=0;
    await wait(400);
    assert(peers.every(p=>!p.events.some(m=>m.t==="animal_frame")));
    trace("check","Leaving the shared test stopped animal movement");
  }
  assert(!failure,failure);
  trace("done","Both players saw removal. Animal checks passed");
}
async function garageCheck(a,b) {
  trace("step","Placing an air gun, a battery gun and a compressor");
  for(const p of [a,b])await p.send({t:"s",x:0,y:0,z:0,h:0,f:0,r:-1});
  const tools=[153,216,5,153].map((variant,i)=>({id:"f0000000"+i,kind:"Workshop",x:i===3?6:.6,y:0,z:.25*i,
    sx:1,sy:1,sz:1,data:JSON.stringify({variant})}));
  await a.send({t:"fx_place",items:tools});
  for(const p of [a,b])assert.equal((await p.next("fx_put")).items.length,4);
  let serial=0;
  async function pickup(p,index){
    const request=(++serial).toString(16).padStart(32,"0");
    await p.send({t:"veh_garage",op:"pickup",room,station:tools[index].id,tool:579,request});
    return p.next("veh_garage",m=>m.request===request);
  }
  async function equip(p,tool,slot,ok=true) {
    await p.send({t:"veh_garage",op:"equip",tool,slot,confirm:true});
    const r=await p.next("veh_garage",m=>m.op!=="held");
    assert.equal(r.op,ok?"equipped":"error",JSON.stringify(r));
    if(ok){assert.equal(r.tool,tool);assert.equal(r.slot,slot);}
  }
  assert.equal((await pickup(b,2)).op,"pickupDenied");
  assert.equal((await pickup(b,3)).op,"pickupDenied");
  trace("step","Both players reach for the same battery gun");
  const results=await Promise.all([pickup(a,0),pickup(b,0)]);
  assert.deepEqual(results.map(r=>r.op).sort(),["picked","pickupDenied"],JSON.stringify(results));
  const i=results.findIndex(r=>r.op==="picked");
  assert.equal(results[i].tool,578);
  const winner=peers[i], other=peers[1-i];
  for(const p of [a,b])assert.deepEqual((await p.next("fx_gone")).ids,[tools[0].id]);
  await equip(other,578,1,false);
  await equip(winner,578,0);
  assert.equal((await pickup(other,1)).tool,579);
  for(const p of [a,b])assert.deepEqual((await p.next("fx_gone")).ids,[tools[1].id]);
  await equip(other,579,1);
  for(const [p,peer,id] of [[winner,other,579],[other,winner,578]]){
    const view=await p.next("veh_garage",m=>m.op==="held" && m.pid===peer.id);
    assert.equal(view.tool,id);
    assert.equal(view.netId,peer.netId);
  }
  trace("check","One winner per tool, both equipped. Invalid and distant pickups refused");
  for(const [from,to,id] of [[winner,other,578],[other,winner,579]]){
    trace("step","Drop and transfer "+id);
    await from.send({t:"drop",ref:id,id,a:1,x:0,y:0,z:0});
    const item=(await to.next("item",m=>m.item.id===id)).item;
    await equip(from,id,0,false);
    await to.next("veh_garage",m=>m.op==="held" && m.pid===from.id && m.tool===0);
    await to.send({t:"take",n:item.n});
    await to.next("took",m=>m.n===item.n);
    await from.send({t:"take",n:item.n});
    await from.next("take_denied",m=>m.n===item.n);
    await equip(to,id,0);await equip(to,id,1);
    await equip(from,id,0,false);
  }
  assert(!failure,failure);
  trace("check","Both players dropped, picked up and equipped both tools. Duplicate takes rejected");
  trace("step","Two players watch one wheel on the same lift");
  const lift={...tools[0],id:"f00000010",x:0,y:0,z:0,data:JSON.stringify({variant:207})};
  await a.send({t:"fx_place",items:[lift]});
  for(const p of [a,b])await p.next("fx_put",m=>m.items[0].id===lift.id);
  await equip(other,578,0);
  const vehicle={id:"service",k:0,x:0,y:0,z:0,qw:1,qx:0,qy:0,qz:0,ry:0};
  await other.send({t:"veh_key",op:"take",...vehicle});
  const key=await other.next("veh_key",m=>m.id===vehicle.id);
  assert.equal(key.holder,other.id,key.msg);
  const job=(p,op,lug)=>p.send({t:"veh_garage",id:vehicle.id,station:lift.id,op,tool:578,corner:0,lug});
  async function shared(op) {
    const updates=[];
    for(const p of [other,winner]){
      const receipt=await p.next("veh_garage",m=>m.op===op || m.op==="error");
      assert.equal(receipt.op,op,receipt.msg);
      updates.push(receipt);
    }
    assert.equal(updates[0].op,op,JSON.stringify(updates[0]));
    assert.deepEqual(updates[0],updates[1]);
    return updates[0];
  }
  await job(other,"raise");
  await shared("raise");
  await wait(1000);
  await job(winner,"wheel",0);
  await winner.next("veh_garage",m=>m.op==="error");
  for(let n=0;n<5;n++){
    await job(other,"wheel",n);
    const update=await shared(n===4?"wheel":"lug");
    assert.deepEqual(update.lugs,[n===4?0:n+1,0,0,0]);
    assert.equal(update.parts.length,n===4?1:0);
    if(n===4)assert.equal(update.parts[0].held,true);
    else await wait(340);
  }
  await wait(800);
  await other.send({t:"veh_garage",op:"fit",id:vehicle.id,station:lift.id,corner:0,target:vehicle.id,dest:0});
  assert.equal((await shared("fit")).parts.length,0);
  await job(other,"lower");
  await shared("lower");
  assert(!failure,failure);
  trace("done","Both players saw all five strokes, wheel release, refit and lowering");
}
async function gearCheck(a,b){
  const pos={x:0,y:0,z:0};
  for(const p of [a,b])await p.send({t:"s",...pos,h:0,f:0,r:-1});
  await a.send({t:"shop_trade",r:1,n:"0_0/k4",...pos,buy:[65,1,92,1,577,1]});
  const purchase=await a.next("shop_result");
  assert(purchase.ok,purchase.why);
  for(const id of [65,92]){
    b.seen=null;
    await a.send({t:"s",...pos,f:0,r:-1,prop:id});
    await until(()=>b.seen?.prop===id,"missing held tool");
    await a.send({t:"drop",id,a:1,ref:id,wear:233,...pos});
    const item=(await b.next("item",m=>m.item.id===id)).item;
    assert.equal(item.wear,233);
    b.seen=null;
    await a.send({t:"s",...pos,f:0,r:-1,prop:id});
    await until(()=>b.seen!=null,"missing empty hand");
    assert(!b.seen.prop,"dropped tool still visible");
    await b.send({t:"take",n:item.n});
    await b.next("took",m=>m.n===item.n);
    await a.send({t:"take",n:item.n});
    await a.next("take_denied",m=>m.n===item.n);
  }
  trace("check","Shovel and flashlight changed hands once with condition preserved");
  const release={t:"grenade_throw",id:577,x:0,y:1,z:0,vx:10,vy:0,vz:0,r:1};
  await a.send(release);
  assert((await a.next("grenade_result")).ok);
  for(const p of [a,b]){
    const spawn=await p.next("grenade_spawn");
    const burst=await p.next("grenade_burst");
    assert.equal(spawn.id,577);assert.equal(burst.n,spawn.n);
  }
  await wait(600);
  await a.send({...release,r:2});
  const denied=await a.next("grenade_result");
  assert(!denied.ok && denied.why.includes("snowballs"),denied.why);
  assert(!failure,failure);
  trace("done","Both peers saw one snowball impact, second throw denied");
}

async function run(){
  assert(replaceablePose({t:"s",f:2,r:9}));
  for(const bit of [4,8,16])assert(!replaceablePose({t:"s",f:bit,r:-1}));
  assert(!replaceablePose({t:"s",f:0,r:0}));
  assert.deepEqual(standingState({f:30,r:4}),{f:2,r:-1});
  trace("step","Starting a private local room");
  const url=await boot();
  let a=await join(0,url);
  await Promise.all(Array.from({length:clients-1},(_,i)=>join(i+1,url)));
  const b=peers[1];
  trace("check",clients+" test players connected");
  if(process.argv.includes("--load")){
    const far=process.argv.includes("--spread"), steps=far?110:50;
    const x=(p,k)=>far?k*.53*(p.index%2?1:-1):k*.24;
    for(let k=0;k<steps;k++){
      await Promise.all(peers.map(p=>p.send({t:"s",x:x(p,k),y:0,z:p.index*.1,h:90,f:k===(far?90:20)?4:0,r:-1})));
      await wait(100);
    }
    await until(()=>peers.every(p=>peers.every(q=>p===q || Math.abs(p.samples?.get(q.id)?.x-x(q,steps-1))<.01)),"Missing final poses");
    assert(peers.every(p=>p===b || p.jumps===1),"Lost or replayed jump");
    if(far)assert(peers.reduce((n,p)=>n+p.frames,0)<steps*clients*(clients-1)*.97,"No distant traffic reduction");
    assert(!failure,failure);
    trace("done",clients+" players received all final positions, "+peers.reduce((n,p)=>n+p.frames,0)+" reports");
    return;
  }
  if(process.argv.includes("--gear"))return gearCheck(a,b);
  if(process.argv.includes("--animals"))return animalCheck(a,b,url);
  if(process.argv.includes("--garage"))return garageCheck(a,b);
  trace("step","Linking a plate to a door");
  await link();
  await verify(false,"All players see the closed door");
  trace("step","Avery walks onto the plate",0);
  await walk(a,true);
  await verify(true,"Everyone sees it open",0);
  await walk(a,false,false,true);
  await verify(false,"Avery steps past the front edge",0);
  await walk(a,true,false,true);
  await verify(true,"Avery steps back onto the plate",0);
  await walk(b,true,true);
  await until(()=>peers.every(p=>p===b || p.jumps>0),"An observer missed the jump");
  trace("check","Blake joins Avery and jumps once",1);
  const changes=b.changes;
  await walk(a,false);
  await verify(true,"Avery leaves the plate. Blake holds it open",0);
  assert(peers.every(p=>p===b || p.jumps===1),"Blake should jump once for each observer");
  assert.equal(b.changes,changes,"Unexpected door toggle");
  const oldId=a.netId;
  await leave(a);
  trace("step","Reconnecting Avery while Blake stays inside",0);
  await wait(220);
  a=await join(0,url);
  assert(oldId && a.netId===oldId,"Room did not restore Avery's identity");
  const pose=a.snapshot.find(x=>x.id===b.id);
  assert(pose && !(pose.f & 4),"Stale jump in room snapshot");
  assert(a.known && a.open,"Rejoining peer missed the occupied door");
  trace("check","Avery returns with the same identity and current door state",0);
  await leave(b);
  await verify(false,"Blake disconnects. The empty plate releases the door",1);
  assert(!failure,failure);
  trace("done","All checks passed");
}
const watchdog=setTimeout(()=>{trace("fail","Timed out during "+phase);process.exit(1);},60000);
try { await run(); }
catch(e) { trace("fail",phase+" — "+e.message); process.exitCode=1; }
finally {
  clearTimeout(watchdog); stopped=true;
  for(const p of peers)if(p){p.leaving=true;p.ws.terminate();}
  if(child?.connected)child.disconnect();
  auth.closeAllConnections();auth.close();
}
