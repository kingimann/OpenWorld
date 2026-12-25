// Shared harvesting with two independent authenticated WebSockets and disposable local storage.
import { fork } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import WebSocket from "ws";
import { createHarvest } from "./harvest.js";


const names=["Avery","Blake"],peers=[];
let child,room,failure="",stopped=false;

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
  const id="00000000-0000-4000-8000-00000000000"+(i+1);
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
    if(["fx_error","error","script_error","comp_error","server_error","join_error"].includes(m.t))failure=m.msg || m.t;
    if(["fx_put","harvest_world","harvest_state","harvest_refused","harvest_reward","vox_op","vox_world","lobby","welcome","placed_world","script_thing","comp_set","comp_live","spawn","despawn"].includes(m.t))p.events.push(m);
  });
  p.send=async m=>{ws.send(JSON.stringify(m));};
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
  await p.send({t:"hello",token:"lab-"+names[index],v:2});
  await p.next("lobby");
  await p.send(room?{t:"join",server:room}:{t:"create",name:"Local playtest",access:"private",max:2,map:"voxel",seed:1931});
  const entry=await p.next("welcome");
  room=entry.server.id;
  p.online=true;p.id=entry.id;p.netId=entry.yourNetId;p.snapshot=entry.snapshot;
  await p.send({t:"script_hello"});
  await p.next("placed_world");

  await p.send({t:"harvest_hello",room});
  p.initial=await p.next("harvest_world");
  p.n=0;
  return p;
}
function testRegrowth(){
 let now=100;
 const packets=[],paid=[];
 const w={id:"test",map:"flat",placedLoaded:true,players:new Map()};
 const c={room:w.id,state:{x:0,y:0,z:0},hp:100};
 w.players.set("a",c);
 const cut=createHarvest({
   servers:new Map([[w.id,w]]),clock:()=>now,
   placed:{get:()=>({cat:"fx",kind:"Nature",data:'{"variant":0}',x:0,y:0,z:.75})},
   voxel:{mayDig:()=>true},send:(_,p)=>packets.push(p),ac:{gained:(_,id,qty)=>paid.push([id,qty])}
 });
 cut.handle(c,{t:"harvest_hello",room:w.id});
 for(let n=1;n<=6;n++){
   now+=750;
   cut.handle(c,{t:"harvest_hit",tool:16,room:w.id,id:"f00000001",x:0,y:1,z:.5,n});
 }
 assert.deepEqual(paid,[[4,4]]);
 now+=119999;cut.tick();
 assert.equal(packets.at(-1).t,"harvest_reward");
 now++;cut.tick();
 assert.equal(packets.at(-1).node.damage,0);
 cut.handle(c,{t:"harvest_hit",tool:16,room:w.id,id:"f00000001",x:0,y:1,z:.5,n:7});
 assert.equal(packets.at(-1).node.damage,2);
 now+=300000;cut.tick();
 assert.equal(packets.at(-1).node.damage,0);
 console.log("PASS six hatchet hits, regrowth and partial cut expiry");
}
try {
 testRegrowth();
 const url=await boot();
 const a=await join(0,url);let b=await join(1,url);
 assert.deepEqual(a.initial.grove,b.initial.grove);
 assert.equal(a.initial.grove.length,7);
 const tree="f0000001a",rock="f0000002b";
 await a.send({t:"fx_place",items:[{id:tree,variant:95,x:0},{id:rock,variant:3,x:.65}].map(r=>({
   id:r.id,kind:"Nature",data:JSON.stringify({variant:r.variant}),x:r.x,y:0,z:.75,sx:1,sy:1,sz:1
 }))});
 await Promise.all([a.next("fx_put"),b.next("fx_put")]);
 const hit=(p,id,tool,x=0,y=1.15,z=.5)=>p.send({t:"harvest_hit",room,n:++p.n,id,tool,x,y,z});
 const both=async damage=>{
   const [one,two]=await Promise.all(peers.map(p=>p.next("harvest_state")));
   assert.deepEqual(one,two);
   assert.equal(one.node.damage,damage);
   return one.node;
 };
 await hit(a,tree,47);await a.next("harvest_refused");
 await hit(b,rock,46,.65);await b.next("harvest_refused");
 await wait(210);await hit(a,tree,46);
 const cut=await both(3);
 await hit(a,tree,46); // too fast
 await hit(b,tree,46);await both(6);
 b.leaving=true;b.ws.close();await once(b.ws,"close");
 b=await join(1,url);assert.equal(b.initial.changes[0].damage,6);
 assert.equal(b.initial.changes[0].angle,cut.angle);
 await wait(900);await hit(a,tree,46);await both(9);
 await wait(900);
 await Promise.all([hit(a,tree,46),hit(b,tree,46)]);
 const last=await both(12);assert(last.spent);
 await until(()=>peers.some(p=>p.events.some(e=>e.t==="harvest_reward")),"missing reward");
 const rewards=()=>peers.flatMap(p=>p.events.filter(e=>e.t==="harvest_reward").map(e=>[e.id,e.amount])).sort(([id,a],[other,b])=>id-other||b-a);
 await wait(200);assert.deepEqual(rewards(),[[4,4]]);
 console.log("PASS shared cuts, join in progress, simultaneous felling, exactly four wood");
 await wait(800);
 await hit(a,rock,47,.65);await both(3);
 await hit(b,rock,47,.65);await both(6);
 await wait(1000);await hit(a,rock,47,.65);await both(9);
 await wait(120);assert.deepEqual(rewards(),[[4,4],[5,3]]);
 console.log("PASS shared rock, three stone once");
 await wait(1050);
 await hit(b,"voxel",47,0,0,0);
 const [op,echo]=await Promise.all(peers.map(p=>p.next("vox_op")));
 assert.deepEqual(op,echo);assert.equal(Buffer.from(op.o,"base64")[0],7);
 await hit(a,"voxel",47,0,0,0);await a.next("harvest_refused");
 await wait(210);await hit(a,"voxel",47,0,0,.25);await a.next("harvest_refused");
 await a.send({t:"vox_hello"});const replay=await a.next("vox_world");
 assert.equal(replay.data,op.o);
 assert.deepEqual(rewards(),[[4,4],[5,3],[5,1]]);
 console.log("PASS voxel replay, no duplicate or overlapping centre payouts");
 await wait(250);await hit(a,tree,46,11);await a.next("harvest_refused");
 assert(!failure,failure);
} finally {
 stopped=true;for(const p of peers)if(p)p.ws.terminate();
 if(child?.connected)child.disconnect();auth.closeAllConnections();auth.close();
}
