// Local integration check using the same ledger, shops, timers and damage as server.js.
import assert from "node:assert/strict";
import { createAntiCheat } from "./anticheat.js";
import { createPlay } from "./play.js";
import { createVehicles } from "./vehicles.js";
import { generate, itemId, wireOf } from "./odhash.js";
import { loadShops } from "./shop.js";

for (const [id, name, buy] of [[48, "frag", 18], [49, "smoke", 12]]) {
  assert.equal(wireOf(id), generate("item/" + name + "_grenade"));
  assert.equal(itemId({ id, h:wireOf(id) }), id);
  assert.deepEqual(loadShops().prices.get(id), { buy, sell:0 });
}
const servers = new Map(), byUser = new Map(), events = [];
const send = (ws,m) => ws.push(m);
const broadcast = (world,m,except) => {
  events.push(m);
  for (const c of world.players.values()) if (c !== except) send(c.ws,m);
};
let saved;
const env = { servers, byUser, send, broadcast, rank:c=>c.role||0, parties:new Map(), partyOf:new Map(),
  rest:async (_,path,body)=>{ saved=structuredClone(body.state); return {}; } };
const ac = createAntiCheat(env);
const vehicles = createVehicles({ ...env, ac });
const play = createPlay({ ...env, ac, vehicleBlast:vehicles.blast });
function room(id, pvp) {
  const w = { id,name:id,pvp,players:new Map(),vehicles:new Map(),npcs:new Map(),placed:new Map() };
  servers.set(id,w);
  return w;
}
function player(w,id,x=0,z=0) {
  const c={id,user:id,netId:w.players.size+1,name:id,room:w.id,ws:[],state:{x,y:0,z},hp:100,coins:100};
  w.players.set(c.id,c);
  byUser.set(c.user,c);
  return c;
}
let purchase=0;
function buy(c,id) {
  c.shopAt=0;
  play.handle(c,{t:"shop_trade", ...c.state, n:"0_0/k4", r:++purchase, buy:[id,1]});
  assert.ok(c.ws.at(-1).ok, c.ws.at(-1).why);
}
let request=0;
function release(c,id,ok,changes={}) {
  const r=++request;
  play.handle(c,{t:"grenade_throw", r,id,h:wireOf(id),x:0,y:1,z:0,vx:9.8,vy:0,vz:0,...changes});
  const result=c.ws.findLast(m=>m.t==="grenade_result");
  assert.equal(result.r,changes.r??r);
  assert.equal(result.ok,ok,result.why);
  return r;
}

const w=room("arena",true), a=player(w,"A"), b=player(w,"B",7);
a.token="test";
play.entered(a,w);
assert.equal(a.ws.find(m=>m.t==="world").grenades,true);
assert.equal(a.ws.find(m=>m.t==="world").supplyOps,true);
release(a,48,false); // no starting explosives
a.role=3;
release(a,49,false); // even an exempt client needs a real grenade
a.role=0;
buy(a,48);
buy(a,49);
assert.equal(a.coins,70);
// Safe drop never arms. The very same grenade must move through the item
// ledger from ground to another player to storage and back again.
const friend=player(w,"collector");
play.handle(a,{t:"drop",id:48,h:wireOf(48),a:1,...a.state});
const drop=friend.ws.find(m=>m.t==="item").item;
assert.equal(drop.id,48);
assert.equal(drop.h,wireOf(48));
assert.equal(ac.supplyCount(a,48),0);
assert.equal(w.grenades,undefined);
play.handle(friend,{t:"take",n:drop.n});
assert.equal(ac.supplyCount(friend,48),1);
const chest={t:"chest",c:1,px:0,py:0,pz:0,rev:0,items:[]};
play.handle(a,{...chest,before:[{id:48,a:1}]});
assert.equal(a.ws.at(-1).refused,true);
// Invalid initial claims and partial deposits leave both balances and
// the revision untouched, even when the first debit alone was affordable.
for (const before of [[{id:25,a:1}], [{id:19,a:90},{id:19,a:1}],
                      [{id:5,a:1,inner:[{id:49,a:1}]}], [{id:45,a:10}]]) {
  play.handle(friend,{...chest,before});
  assert.equal(friend.ws.at(-1).refused,true);
}
for (const items of [[{id:48,a:1},{id:49,a:1}], [{id:48,a:1},{id:99999,a:1}],
                     [{id:48,a:0}], [{id:14,a:1,inner:[{id:49,a:1.5}]}],
                     Array(41).fill({id:1,a:1})]) {
  play.handle(friend,{...chest,items});
  assert.equal(friend.ws.at(-1).refused,true);
  assert.equal(ac.supplyCount(friend,48),1);
  assert.equal(ac.supplyCount(friend,49),0);
}
play.handle(friend,{...chest,c:9,before:[{id:19,a:90}]});
assert.equal(friend.ws.at(-1).refused,true);
assert.equal(ac.holds(friend,19),false);
play.handle(friend,{...chest,items:[{id:48,a:1}]});
assert.equal(ac.supplyCount(friend,48),0);
play.handle(a,{...chest,rev:1});
assert.equal(ac.supplyCount(a,48),1);
play.handle(friend,{...chest,rev:1});
assert.equal(friend.ws.at(-1).refused,true);
assert.equal(ac.supplyCount(friend,48),0);

play.handle(a,{t:"save",data:{ids:[2],hi:[wireOf(2)],amounts:[1]}});
assert.deepEqual(a.save.ids,[2,48,49]);
for (const changes of [{x:6},{y:6},{z:NaN},{vx:Infinity},{vx:18},{vx:0},{h:wireOf(49)}]) release(a,48,false,changes);
for (const [key,value] of [["vehicle","truck"],["hp",0],["draft",{}]]) {
  const old=a[key]; a[key]=value; release(a,48,false); a[key]=old;
}
assert.equal(ac.supplyCount(a,48),1);
const shielded=player(w,"protected",7);
shielded.shieldUntil=Date.now()+20000;
const covered=player(w,"covered",7,2);
w.placed.set("wall",{cat:"build",kind:"Wall",x:7,y:0,z:1,ry:0});
const npc={id:"n",x:7,y:0,z:0,hp:100,max:100,seenAt:Date.now()};
w.npcs.set("n",npc);
w.npcs.set("stale",{...npc,id:"stale",seenAt:1});
const car={id:"car",x:7,y:0,z:0,hp:100,fu:20};
w.vehicles.set("car",car);

const op=a.id+":"+"f".repeat(32);
const serial=release(a,48,true,{dmg:0,fuse:0,target:"protected",op});
const receipt=a.ws.findLast(m=>m.t==="grenade_result");
assert.equal(receipt.op,op);
for (const client of [a,{...a,id:"new",ws:[],grenadeSerial:0}]) {
  for (const t of ["supply_status","grenade_throw"]) {
    play.handle(client,{t,op,r:serial,id:48,h:wireOf(48)});
    assert.deepEqual(client.ws.at(-1),receipt);
  }
}
assert.equal(w.grenades.size,1);
assert.equal(b.ws.filter(m=>m.t==="grenade_spawn").length,1);
play.handle(a,{t:"supply_status",r:serial,id:49,h:wireOf(49),op});
assert.equal(a.ws.at(-1).t,"supply_unknown");
const spawn=b.ws.find(m=>m.t==="grenade_spawn");
assert.equal(spawn.fuse,1.8);
assert.equal(spawn.r,serial);
assert.equal(spawn.by,a.id);
assert.equal(ac.supplyCount(a,48),0);
release(a,48,false,{r:serial});
release(a,49,false); // cooldown
assert.equal(ac.supplyCount(a,49),1);
assert.equal(b.hp,100);
await play.saveAll();
assert.deepEqual(saved.hi,[wireOf(2),wireOf(49)]);

const safe=room("peace",false), owner=player(safe,"owner"), guest=player(safe,"visitor",7);
guest.guest=true;
const solo=room("self",false), self=player(solo,"solo");
buy(self,48);
release(self,48,true,{vx:1});
buy(owner,48);
release(owner,48,true);
buy(guest,49);
guest.state.x=0;
release(guest,49,true);
const late=player(w,"late",25);
play.entered(late,w);
assert.equal(late.ws.find(m=>m.t==="grenade_spawn").n,spawn.n);
await new Promise(done=>setTimeout(done,2000));
assert.equal(b.hp,0);
assert.equal(b.ws.find(m=>m.t==="hurt").k,13);
assert.equal(b.ws.filter(m=>m.t==="grenade_burst").length,1);
assert.equal(npc.down,true);
assert.equal(w.npcs.get("stale").hp,100);
assert.ok(car.hp<100 && events.some(m=>m.t==="veh_state" && m.id===car.id));
assert.equal(shielded.hp,100);
assert.equal(covered.hp,100);
assert.equal(guest.hp,100);
assert.equal(self.hp,0,"your own grenade can hurt you even in non-PvP worlds");
const lateSmoke=player(safe,"smoke-observer");
play.entered(lateSmoke,safe);
const cloud=lateSmoke.ws.find(m=>m.t==="grenade_burst");
assert.ok(cloud.id===49 && cloud.age>0 && cloud.age<10);
play.closed(safe);
assert.equal(safe.grenades.size,0);
// Two players exchange real hardware-store tools. A released snowball
// consumes a single unit, stops on impact and never creates an explosion.
const field=room("field",true), first=player(field,"first"), second=player(field,"second",2);
const older=player(field,"old",1);
older.fieldGear=false;
play.handle(older,{t:"shop_trade",...older.state,n:"0_0/k4",r:1,buy:[65,1]});
assert.equal(older.ws.at(-1).ok,false);
assert.equal(older.coins,100);
field.players.delete(older.id);
for(const tool of [65,92]){
  assert.equal(itemId({id:tool,h:wireOf(tool)}),tool);
  assert.equal(ac.holds(first,tool,1),false);
  buy(first,tool);
  first.dropAt=second.takeAt=0;
  play.handle(first,{t:"drop",id:tool,h:wireOf(tool),a:1,wear:314,...first.state});
  const found=second.ws.findLast(m=>m.t==="item" && m.item.id===tool)?.item;
  assert.equal(found?.wear,314,"ground tool condition");
  field.players.set(older.id,older);
  play.handle(older,{t:"take",n:found.n});
  assert.equal(older.ws.at(-1).t,"take_denied");
  field.players.delete(older.id);
  play.handle(second,{t:"take",n:found.n});
  assert.ok(ac.holds(second,tool,1) && !ac.holds(first,tool,1));
}
release(first,577,false);
buy(first,577);
release(first,577,false,{vx:100});
assert.equal(ac.supplyCount(first,577),1);
release(first,577,true);
assert.equal(ac.supplyCount(first,577),0);
await new Promise(resolve=>setTimeout(resolve,350));
assert.equal(second.hp,97);
assert.equal(field.grenades.size,0);
assert.equal(second.ws.filter(m=>m.t==="grenade_burst" && m.id===577).length,1);
for(const mode of ["wall","no-pvp","shield"]){
  field.placed.clear();
  if(mode==="wall")field.placed.set("w",{cat:"build",kind:"Wall",ry:90,x:1,y:0,z:0});
  field.pvp=mode!=="no-pvp";
  second.shieldUntil=mode==="shield"?Date.now()+5000:0;
  first.thrownAt=0;
  buy(first,577);
  release(first,577,true);
  await new Promise(resolve=>setTimeout(resolve,350));
  assert.equal(second.hp,97,mode);
  assert.equal(field.grenades.size,0);
}
play.closed(field);
console.log("Grenade, snowball and shared field gear checks passed");
process.exit(0);
