// Two in-process clients, real vehicle, inventory and kit handlers. No external services.
import assert from "node:assert/strict";
import { createAntiCheat } from "./anticheat.js";
import { createPlay } from "./play.js";
import { createVehicles } from "./vehicles.js";
import { wireOf } from "./odhash.js";

const pos={x:0,y:0,z:0};
const props=new Map();
function add(id,variant,x=0,z=0) {
  const f={id,cat:"fx",kind:"Workshop",data:JSON.stringify({variant}),x,y:0,z,rx:0,ry:0,rz:0,sx:1,sy:1,sz:1};
  props.set(id,f);
  return f;
}
const v={id:"qa",k:0,...pos,qw:1,qx:0,qy:0,qz:0,vx:0,vy:0,vz:0,hp:44,fu:16,e:0,seats:["",""]};
const w={id:"world",players:new Map(),vehicles:new Map([[v.id,v]])};
const env={servers:new Map([[w.id,w]]),parties:new Map(),partyOf:new Map(),byUser:new Map(),
  placed:{list:()=>[],get:(_,id)=>props.get(id)},rank:()=>0,send:(ws,p)=>ws.push(structuredClone(p)),
  broadcast:(world,p,except)=>{for(const c of world.players.values())if(c!==except)env.send(c.ws,p);}};
function client(id) {
  const c={id,user:id,ws:[],room:w.id,state:{...pos},hp:100};
  w.players.set(id,c);
  return c;
}
const a=client("a"), b=client("b");
const ac=createAntiCheat(env);
const vehicles=createVehicles({...env,ac});
const play=createPlay({...env,placed:()=>env.placed,ac,repairFromKit:vehicles.repairFromKit,changeTire:vehicles.changeTire});
const lift=add("f00000001",207), machine=add("f00000002",213,7);
const battery=add("f00000003",153), pneumatic=add("f00000004",216), compressor=add("f00000005",5);
const msg=(c,op,extra={})=>{
  vehicles.handle(c,{t:"veh_garage",id:v.id,station:lift.id,op,...extra});
  return c.ws.at(-1);
};
const wait=(car=v)=>{car.garage.at-=3000;car.garage.readyAt=0;car.garage.busyUntil=0;};
const kit=(c,r,extra={})=>{
  play.handle(c,{t:"kit_use",h:wireOf(52),id:52,r,op:c.id+":"+String(r).padStart(32,"0"),garageVehicle:v.id,changer:machine.id,corner:1,...extra});
  assert.equal(c.ws.at(-1).t,"kit_result");
  return c.ws.at(-1).ok;
};
for(const patch of [{e:1},{holder:b.id},{vx:2},{seats:["",b.id]},{carrier:"tow"},{x:9}]){
  const orig={...v};Object.assign(v,patch);
  assert.equal(msg(a,"raise").op,"error");assert(!v.garage);
  delete v.holder;delete v.carrier;Object.assign(v,orig);
}
assert.equal(msg(a,"raise",{station:machine.id}).op,"error");
assert.equal(msg(a,"raise").op,"raise");assert.deepEqual(a.ws.at(-1),b.ws.at(-1));
assert.equal(msg(b,"lower").op,"error");assert.equal(msg(b,"raise").op,"error");
vehicles.handle(b,{t:"veh_enter",id:v.id,k:0,seat:1});
assert(!b.vehicle);assert(v.garage);
assert(!vehicles.repairFromKit(a,v.id));
wait();
assert.equal(msg(a,"wheel",{corner:1,gun:pneumatic.id}).op,"error");
function removeWheel(c,params,car=v){
  const sendLug=lug=>msg(c,"wheel",{...params,lug});
  assert.equal(sendLug(4).op,"error");
  assert.equal(sendLug(undefined).op,"error");
  for(let i=0;i<4;i++){
    const update=sendLug(i);
    assert.equal(update.op,"lug",JSON.stringify(update));
    assert.equal(update.lugs[params.corner],i+1);
    assert.equal(update.parts.length,0);
    assert.equal(sendLug(i+1).op,"error"); // still spinning
    wait(car);
    assert.equal(sendLug(i).op,"error"); // delayed replay
    if(i===1){
      const peer=c===a?b:a;
      const index=peer.ws.length;
      vehicles.entered(peer,w);
      assert(peer.ws.slice(index).some(m=>m.t==="veh_garage"&&m.op==="sync"&&m.id===car.id&&m.lugs[params.corner]===2));
      assert.equal(msg(peer,"wheel",{...params,lug:2}).op,"error");
    }
  }
  const finish=sendLug(4);
  assert.equal(finish.op,"wheel");
  assert.equal(finish.lugs[params.corner],0);
  assert.equal(finish.parts.length,1);
  return finish;
}
const equip=(c,tool,slot)=>msg(c,"equip",{id:"",tool,slot});
assert.equal(msg(a,"wheel",{corner:1,gun:pneumatic.id,air:compressor.id}).op,"error");
assert.equal(msg(a,"wheel",{corner:1}).op,"error");
assert.equal(equip(a,579,1).op,"error");
ac.gained(a,579,1);
assert.equal(equip(a,579,2).op,"error");
assert.equal(msg(a,"wheel",{corner:1,tool:579,air:compressor.id}).op,"error");
equip(a,579,1);
assert.equal(msg(a,"wheel",{corner:1,tool:579}).op,"error");
ac.gained(a,579,-1);
assert.equal(msg(a,"wheel",{corner:1,tool:579,air:compressor.id}).op,"error");
ac.gained(a,579,1);equip(a,579,1);
assert.equal(removeWheel(a,{corner:1,tool:579,air:compressor.id}).tool,579);
vehicles.entered(b,w);
assert.equal(b.ws.at(-1).op,"sync");assert.equal(b.ws.at(-1).corner,1);
wait();
v.systems.wheels=273*3;
v.wear=[10,26,0,0];
assert(!kit(a,1));
ac.gained(a,52,1);ac.gained(b,52,1);
assert(!kit(a,2)); // too far from changer
a.state.x=b.state.x=7;
assert(!kit(b,1));assert(!kit(a,3,{corner:2}));assert(!kit(a,4,{changer:lift.id}));
assert(ac.ownsKit(a,52));assert(kit(a,5));assert(!ac.ownsKit(a,52));
assert.equal(v.hp,44);assert.equal(v.systems.wheels,273);assert.deepEqual(v.wear,[10,0,0,0]);
assert.equal(b.ws.at(-1).op,"refit");assert.equal(b.ws.at(-2).sys.wheels,273);
const count=b.ws.length;
assert(kit(a,5));assert.equal(b.ws.length,count);
a.state.x=b.state.x=0;
wait();
assert.equal(msg(a,"lower").op,"error");
a.state.h=90;
const turned=msg(a,"drop",{corner:1,x:500,h:0}).parts[0];
assert(Math.abs(turned.x-a.state.x-.82)<1e-6 && Math.abs(turned.z-a.state.z)<1e-6,"drop follows the player's facing and ignores supplied placement");
a.state.h=0;
assert.equal(msg(b,"take",{corner:1}).op,"error");
a.state.x=6;
assert.equal(msg(a,"take",{corner:1}).op,"error");
a.state.x=0;
assert(msg(a,"take",{corner:1}).parts[0].held);
assert.equal(msg(a,"take",{corner:1}).op,"error");
assert.equal(msg(a,"fit",{corner:1,target:v.id,dest:1}).parts.length,0);
assert.equal(msg(a,"fit",{corner:1,target:v.id,dest:1}).op,"error");
wait();
ac.gained(a,578,1);
assert.equal(msg(a,"wheel",{corner:0,tool:578}).op,"error");
equip(a,578,0);
equip(a,0,-1);
assert.equal(msg(a,"wheel",{corner:0,tool:578}).op,"error");
equip(a,578,0);
assert.equal(msg(a,"wheel",{corner:0,tool:578,lug:0}).parts[0].missing,true);
assert.equal(b.ws.at(-1).tool,578);
wait();assert.equal(msg(a,"wheel",{corner:2,tool:578}).op,"error");
assert.equal(v.garage.corner,0);
assert.equal(v.garage.tool,578);
vehicles.left(a,w);assert(!v.garage);assert.equal(b.ws.at(-1).op,"lower");
ac.gained(b,579,1);
v.systems.wheels=1;
for(const type of [208,209,210,211]){
  lift.data=JSON.stringify({variant:type});lift.x=type>=210?1.84:0;
  lift.z=type===210?1.3:type===211?-1.3:0;
  const corner=type===211?2:0;
  assert.equal(msg(b,"raise").op,"raise");
  wait();
  if(type>=210){
    equip(b,579,1);
    assert.equal(msg(b,"wheel",{corner:2-corner,tool:579,air:compressor.id}).op,"error");
  }
  if(type===208){ac.gained(b,578,1);equip(b,578,0);}else equip(b,579,1);
  assert.equal(removeWheel(b,type===208?{corner,tool:578}:{corner,tool:579,air:compressor.id}).corner,corner);
  equip(b,0,-1);
  wait();assert.equal(msg(b,"fit",{corner,target:v.id,dest:corner}).parts.length,0);
  assert.equal(msg(b,"lower").op,"lower");
  assert.equal(v.systems.wheels,1);
}
lift.x=lift.z=0;
lift.data=JSON.stringify({variant:207});
const other={...v,id:"second",k:1,x:4,systems:{...v.systems,wheels:0},wear:[0,0,0,0]};
w.vehicles.set(other.id,other);
const lift2=add("otherlift",207,4);
const msg2=(op,extra={})=>msg(b,op,{id:other.id,station:lift2.id,...extra});
assert.equal(msg(b,"raise").op,"raise");
assert.equal(msg2("raise").op,"raise");
v.systems.wheels=1;
v.wear[0]=16;
wait();wait(other);
equip(b,579,1);
assert.equal(removeWheel(b,{corner:0,tool:579,air:compressor.id}).op,"wheel");
wait();
assert.equal(msg(b,"drop",{corner:0}).op,"drop");
b.state.x=4;equip(b,579,1);
assert.equal(removeWheel(b,{corner:2,tool:579,air:compressor.id,id:other.id,station:lift2.id},other).op,"wheel");
wait(other);
b.state.x=0;
assert.equal(msg2("fit",{corner:2,target:v.id,dest:0}).op,"fit");
assert.equal(v.systems.wheels,0);
assert.equal(v.systems.rims,2);
assert.equal(other.systems.wheels,4);
assert.equal(other.wear[2],16);
assert.equal(other.systems.rims,1<<12);
assert.equal(msg2("take",{corner:2}).op,"take");
b.state.x=4;
assert.equal(msg2("fit",{corner:2,target:other.id,dest:2}).parts.length,0);
assert.equal(msg2("lower").op,"lower");
b.state.x=0;
props.delete(lift.id);vehicles.parkedLeaks(w,Date.now());assert(!v.garage);
console.log("Garage PASS: two clients, 5 lifts, five separate lugs, both impact tools, permissions, late join, debit, replay, disconnect, fixture removal.");
process.exit(0); // Stop recurring simulation timers.
