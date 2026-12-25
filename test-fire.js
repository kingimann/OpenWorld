import assert from "node:assert/strict";
import { fireDamage, fireSnapshot, resetFire } from "./fire.js";

let now = 10000, scans = 0;
const world = {}, client = { hp: 100, state: { x: 1, y: 0, z: 0 } };
const flame = { kind: "Blaze", x: 1, y: 0, z: 0, data: JSON.stringify({ width: 1, height: 2, intensity: 1, damage: true }) };
const pool = { kind: "Water", x: 0, y: .1, z: 0, ry: 90, data: JSON.stringify({ width: 1, length: 4, depth: .5 }) };
let records = [flame];
const placed = { list: (w, category) => { assert.equal(w, world); assert.equal(category, "fx"); scans++; return records; } };
const tick = (c = client, ms = 1000) => fireDamage(world, c, placed, now += ms);
assert.equal(tick(), 12);
assert.equal(tick(client, 10), 0);
const before = scans;
assert.equal(tick({ ...client }, 0), 12);
assert.equal(scans, before);
records = [flame, pool];
assert.equal(tick(), 0, "a rotated pool covers the base");
records = [flame, { ...pool, ry: 0 }];
assert.equal(tick(), 12);
records = [flame, { ...flame, data: '{"intensity":30,"damage":true}' }];
assert.equal(tick(), 24, "use only the strongest source, capped at 2x");
records = [flame];
assert.equal(tick({ ...client, draft: {} }), 0);
assert.equal(tick({ ...client, vehicle: "van" }), 0);
assert.equal(tick({ ...client, hp: 0 }), 0);
assert.equal(tick({ ...client, shieldUntil: now + 3000 }), 0);
assert.equal(tick({ ...client, state: { x: 1, y: 2.1, z: 0 } }), 0);
assert.equal(tick({ ...client, state: { x: 1, y: -.7, z: 0 } }), 0);
assert.equal(tick({ ...client, state: { x: NaN, y: 0, z: 0 } }), 0);
const outside = { ...client, state: { x: 2, y: 0, z: 0 } };
assert.equal(tick(outside), 0);
records = [{ ...flame, sx: 2 }];
assert.equal(tick(outside), 12);
records = [{ ...flame, sx: 100 }];
assert.equal(tick({ ...client, state: { x: 24, y: 0, z: 0 } }), 12, "fire uses the placed object's full scale");
records = ["{}", "oops", '{"damage":"true"}', '{"damage":false}'].map(data => ({ ...flame, data }));
assert.equal(tick(), 0);
console.log("ok   fire range, scaling, water, overlap, immunity and damage cooldown");

// The normal simulation samples every 0.5–1 second. No wall-clock sleeps.
const blaze = (overrides={}) => ({ ...flame, id:"blaze", x:0, data:JSON.stringify({
  width:1, height:2, intensity:1, damage:true, spread:true, spreadRate:1, ...overrides
}) });
const plant = (id,x,variant=9) => ({id,x,y:0,z:0,kind:"Nature",data:JSON.stringify({variant})});
const piece = (id,x,kind,grade=0) => ({id,x,y:0,z:0,kind,data:JSON.stringify({grade})});
const actor = x => ({state:{x,y:0,z:0},hp:100});
function scene(fx, build=[]) {
  const map = { fx, build };
  const store = {list:(w,k)=>w[k]};
  return { map, view:t=>fireSnapshot(map,store,t), hurt:(c,t)=>fireDamage(map,c,store,t) };
}

{
  const {hurt,map} = scene([blaze(),blaze({intensity:1.5})]);
  const c=actor(0);
  assert.equal(hurt(c,0),18);
  c.state.x=4;
  assert.equal(hurt(c,1000),0,"brief contact cannot ignite clothing");
  c.state.x=0;
  assert.equal(hurt(c,2000),18);
  assert.equal(hurt(c,2500),0);
  assert.equal(hurt(c,3000),18);
  c.state.x=4;
  assert.equal(hurt(c,3500),0,"afterburn shares the contact timer");
  for (const t of [4000,5000,6000]) {
    assert.equal(hurt(c,t),4);
    assert.equal(hurt(c,t+1),0);
  }
  assert.equal(hurt(c,7000),0);
  for (const [key,value] of [["hp",0],["vehicle","van"],["draft",{}],["draftJoining",true],["shieldUntil",Infinity]]) {
    const p=actor(0);
    hurt(p,8000); hurt(p,9000);
    p.state.x=4; p[key]=value;
    assert.equal(hurt(p,10000),0);
    delete p[key];
    assert.equal(hurt(p,11000),0,"protected states clear old burn");
  }
  const p=actor(0);
  hurt(p,12000); hurt(p,13000);
  p.state.x=5;
  map.fx.push({...pool,x:5,y:1.2});
  assert.equal(hurt(p,14000),0,"torso immersion douses a swimmer");
  p.state.x=9;
  assert.equal(hurt(p,15000),0);
  p.state.x=0;
  hurt(p,16000); hurt(p,17000);
  resetFire(p); p.state.x=9;
  assert.equal(hurt(p,18000),0,"leaving a world clears afterburn");
  p.state.x=0;
  hurt(p,19000); hurt(p,20000); p.state.x=8;
  assert.equal(scene([]).hurt(p,21000),0,"exposure never crosses worlds");
}
console.log("ok   contact threshold, shared cooldown, three non-stacking afterburn pulses and immunity");

{
  const plants=[plant("grass",1.45),plant("bush",2.68,6)];
  const {view,hurt}=scene([blaze(),...plants]);
  assert.equal(view(0).length,0);
  assert.equal(view(500).length,0);
  const lit=view(1000);
  assert.deepEqual(lit.map(f=>f.id),["grass"],"a new flame does not spread in its first step");
  assert.equal(lit[0].width,1.15*.45);
  assert.equal(lit[0].intensity,.75*.45);
  assert.equal(view(1000),lit,"same immutable snapshot for every observer");
  assert.ok(Object.isFrozen(lit) && Object.isFrozen(lit[0]));
  assert.equal(hurt(actor(1.45),1000),4,"the visible secondary patch damages a player outside the original flame");
  assert.equal(view(2000).length,1);
  assert.equal(view(3000)[0].intensity,.75);
  assert.equal(hurt(actor(1.45),3000),9);
  assert.deepEqual(view(4000).map(f=>f.id),["bush","grass"],"a secondary source reaches a neighbouring shrub");
  assert.equal(view(5000).find(f=>f.id==="grass").intensity,.75);
  assert.ok(view(6000).find(f=>f.id==="grass").intensity<.75);
  assert.deepEqual(view(8000).map(f=>f.id),["bush"]);
  assert.equal(view(18000).length,0);
  assert.equal(view(19000).length,0,"spent plants cannot relight");
  plants[0].x=1.25;
  assert.deepEqual(view(20000).map(f=>f.id),["grass"],"moving fuel allows it to burn again");
  assert.equal(fireSnapshot({draft:{}},{list:()=>assert.fail("draft scan")}).length,0);
}
console.log("ok   server snapshot matches damage, delayed chain ignition, ramp, fade and spent fuel");

{
  const wet={...pool,x:.7,ry:0,data:JSON.stringify({width:.5,length:4,depth:1})};
  const barrier={...piece("edge",.7,"Wall",1),ry:90};
  const {view,map}=scene([blaze(),plant("sprig",1.4)], [barrier]);
  view(0);
  assert.equal(view(1000).length,0,"upgraded rotated panels stop spread");
  map.build=[];
  map.fx.push(wet);
  assert.equal(view(2000).length,0,"a water channel stops spread even with dry endpoints");
  map.fx.pop();
  assert.equal(view(3000).length,1);
  map.fx.push({...wet,x:1.4});
  assert.equal(view(4000).length,0,"a submerged patch is extinguished");
  map.fx.pop();
  assert.equal(view(5000).length,0,"a doused patch cannot immediately relight");
  map.fx[0]=blaze({spread:false});
  assert.equal(view(6000).length,0);
  map.fx[0]=blaze();
  view(7000);
  assert.equal(view(8000).length,1,"a new incident can light the same fuel");
  map.fx=[plant("sprig",1.4)];
  assert.equal(view(9000).length,0,"no orphaned flames after removal");
}

{
  const fx = [blaze({wind:1,spreadRate:2}), plant("east",2),plant("west",-2),
    plant("rock",1,4),plant("tree",1,0),plant("shrub",1,8),plant("bogus",1,96),plant("snag",1,95),plant("boulder",1,25),
    {...plant("rack",1,8),kind:"Workshop"}, {...plant("metal",1,7),kind:"Workshop"},
    {...plant("high",1),y:2.6}, {...plant("low",1),y:-.7}, {...plant("off",1),data:'{"variant":9,"on":false}'}];
  const timbers = ["Storage box","Large box","Workbench","Claim post","Wall","Half wall","Low wall",
    "Window","Wide window","Railing","Floor","Doorway","Archway","Ramp","Stairs",
    "Post and beam","Shopfront","Slit wall","Cross brace","Balustrade","Wide stairs","Grate floor","Hip roof","Skylight roof","Triangle floor"];
  const builds = timbers.map(kind=>piece(kind,1.2,kind));
  builds.push(piece("stone",1,"Foundation"),piece("steel",1,"Furnace"),piece("upgraded",1,"Floor",2));
  const {view}=scene(fx,builds);
  view(0);
  assert.deepEqual(view(500).map(f=>f.id),["east"]);
  assert.equal(view(500)[0].wind,1);
  assert.deepEqual(view(1000).map(f=>f.id),["east","shrub"]);
  assert.deepEqual(view(1500).map(f=>f.id),["east","shrub","rack",...timbers].sort());
  assert.deepEqual(view(2000).map(f=>f.id),["east","tree","snag","shrub","rack",...timbers].sort());
}
{
  const builds = [piece("cedar",1,"Shopfront",4),piece("cedar-floor",1,"Floor",4),
    piece("steel",1,"Grate floor",6),piece("concrete",1,"Skylight roof",7)];
  const {view}=scene([blaze({spreadRate:2})],builds);
  view(0); view(1000);
  assert.deepEqual(view(2000).map(f=>f.id),["cedar","cedar-floor"],"cedar and timber burn, steel and concrete do not");
  const blocked=scene([blaze(),plant("grass",1.4)], [{...piece("brick",.7,"Slit wall",5),ry:90}]);
  blocked.view(0);
  assert.equal(blocked.view(1000).length,0,"brick panels block spread");
}
{
  const {view}=scene([{...blaze(),sx:1,sz:100,sy:100},plant("inside",6.5),plant("outside",8),
    {...plant("upper",3),y:7}, {...plant("beyond",1),y:8.5}]);
  view(0);
  assert.deepEqual(view(1000).map(f=>f.id),["inside","upper"],"spread follows source scale with a 12 m width and 8 m height cap");
}
{
  const {view}=scene([blaze(),...Array.from({length:80},(_,i)=>plant("fuel"+i,1))]);
  view(0);
  assert.equal(view(1000).length,48);
  assert.equal(view(2000).length,48);
  for (const opt of [{spread:false},{spread:1},{damage:false},{on:false}]) {
    const v=scene([blaze(opt),plant("dry",1)]).view;
    v(0);
    assert.equal(v(1000).length,0);
  }
}
console.log("ok   water and wall barriers, wind, rates, eligibility, vertical clearance and patch budget");
