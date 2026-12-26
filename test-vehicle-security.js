// Focused checks for vehicle access. No sockets, credentials, or persistent data.
import assert from "node:assert/strict";
import { createVehicles } from "./vehicles.js";
import { createPlaced } from "./placed.js";

const world = {}, sent = [], published = [];
const service = createVehicles({
  servers: new Map([["track", world]]), ac: {},
  send: (ws, msg) => sent.push({ ws, ...msg }),
  broadcast: (_, msg) => published.push(msg),
});
const client = id => ({ id, user: id, ws: id, room: "track", state: { x: 2, y: 0, z: 1 } });
const a = client("alice"), b = client("bob");
const car = { id: "p4_5_6", k: 1, x: 2, y: 0, z: 0 };
const post = (who, t, extra = {}) => service.handle(who, { ...car, t, ...extra });
const key = (who, op, extra) => post(who, "veh_key", { op, ...extra });
const seat = (who, extra) => post(who, "veh_enter", { seat: 0, ...extra });
const v = () => world.vehicles.get(car.id);

seat(a);
assert.equal(sent.at(-1).t, "veh_deny");
assert.equal(v().seats[0], "");
assert.equal(published.at(-1).t, "veh_key");
assert.ok(published.at(-1).alarmMs > 0);
const count = published.length;
key(a, "access");
assert.equal(published.length, count, "alarm cannot stack or extend on repeated contact");
key(a, "take");
assert.equal(v().holder, a.id);
assert.equal(published.at(-1).alarmMs, 0);
key(a, "arm");
key(b, "take", { holder: b.id });
assert.equal(v().holder, a.id);
assert.ok(published.at(-1).alarmMs > 0);
key(b, "disarm");
assert.equal(v().disarmed, false);
key(a, "disarm");
assert.equal(v().alarmUntil, 0);
key(a, "arm");
post(b, "veh_dent", { d: .5 });
assert.ok(v().alarmUntil > 0, "validated damage starts alarm");
service.entered(b, world);
const status = sent.at(-1).list.find(row => row.id === car.id);
assert.equal(status.holder, a.id);
assert.ok(status.alarmMs > 0);
seat(b);
assert.equal(v().seats[0], "");
seat(a);
assert.equal(v().seats[0], a.id);
assert.equal(v().alarmUntil, 0);
key(a, "return");
assert.equal(v().holder, a.id, "cannot return while driving");
post(a, "veh_exit");
assert.equal(v().holder, a.id, "parking preserves the driver's key");
key(a, "return");
assert.equal(v().holder, "");
assert.equal(v().disarmed, false);
b.state.z = 20;
key(b, "take");
assert.equal(v().holder, "", "known vehicle position wins over claimed client position");
b.state.z = 1;
v().placedBy = a.user; v().lk = 1;
key(b, "take");
assert.equal(v().holder, "", "key actions cannot override existing locks");
v().lk = 0;
key(b, "take");
seat(b);
service.left(b, world);
assert.equal(v().holder, "");
assert.equal(v().seats[0], "");
seat(a, { id: "cycle", k: 5 });
assert.equal(world.vehicles.get("cycle").seats[0], a.id);
post(a, "veh_exit", { id: "cycle" });

const fix = () => service.repairFromKit(a, car.id);
v().dents = []; // remove the earlier alarm damage for the intact-vehicle negative control
assert.equal(fix(), false);
v().hp = 32;
v().e = 1;
assert.equal(fix(), false);
v().e = 0;
v().vx = 2;
assert.equal(fix(), false);
v().vx = 0;
a.state.x = 16;
assert.equal(fix(), false);
a.state.x = 2;
seat(b, { seat: 1 });
assert.equal(fix(), false);
post(b, "veh_exit");
assert.equal(fix(), true);
assert.equal(v().hp, 100);
assert.equal(published.at(-1).kit, 1);
v().hp = 80;
assert.equal(fix(), false, "a successful kit consumes the repair cooldown");
// When a lock changes owners still need access to their parked vehicle.
const placedCar = { ...car, id: "b00000099", placedBy: a.user, holder: b.id, seats: ["", ""], lk: 0 };
world.players = new Map([[a.id, a], [b.id, b]]);
world.vehicles.set(placedCar.id, placedCar);
post(a, "veh_lock", { id: placedCar.id, on: 1 });
assert.equal(placedCar.holder, "", "locking a parked vehicle recalls an outsider's key");
console.log("ok   vehicle key ownership, alarms, locks, disconnect, bicycles and repair kits");

// Exercise the real placed store through a memory-only stand-in for its calls.
// No client-supplied inventory, key holder or seat list is saved in the map.
const fleetKinds = [
  [7,"BoxTruck",2], [8,"Flatbed",2], [9,"ServiceTruck",2], [10,"RefrigeratedTruck",2],
  [11,"SUV",4], [12,"TrailSUV",4], [13,"Minivan",3], [14,"CamperVan",3],
  [15,"TowTruck",2], [16,"Rollback",2], [17,"MovingTruck",2], [18,"HeavyTow",2],
  [19,"GolfCart",2], [20,"PatrolSUV",4], [21,"FieldTruck",2],
  [22,"Roadster",2], [23,"Fastback",4], [24,"Estate",4],
  [25,"ClubSpyder",2], [26,"ClassicCabrio",2], [27,"Berlinetta",2], [28,"MuscleCoupe",2],
  [29,"CircuitGT",2], [30,"GrandTourer",2], [31,"StreetCoupe",2], [32,"RallySpecial",4],
  [33,"MetroCompact",4], [34,"TurboHatch",4], [35,"Executive",4], [36,"SportSaloon",4],
  [37,"CityCab",4], [38,"Heritage",4], [39,"SportWagon",4], [40,"ShootingBrake",2],
  [41,"Allroad",4], [42,"CoupeSUV",4], [43,"Summit",4], [44,"FamilySUV",4]
];
// Keep each garage within the normal per-player placement cap of eight.
for (let start=0;start<fleetKinds.length;start+=8) {
  const kinds=fleetKinds.slice(start,start+8);
  const saved = new Map();
  async function openGarage() {
    const owner = client("owner"), visitor = client("visitor");
    const w = {id:"track",name:"Garage",owner:owner.user,players:new Map([[owner.id,owner],[visitor.id,visitor]])};
    const replies = [], events = [], damage = [];
    const env = {servers:new Map([[w.id,w]]), ac:{reach:()=>true},
      send:(_,m)=>replies.push(m), broadcast:(_,m)=>events.push(m), damage:(_,from,to,hp)=>damage.push(hp)};
    const placed = createPlaced({...env, secretCall: async (fn, args) => {
      assert.equal(args.p_world,"p:owner:garage");
      if (fn==="load_placed") return [...saved.values()];
      assert.equal(fn,"save_placed");
      for (const r of args.p_items) saved.set(r.id,structuredClone(r));
      return args.p_items.length;
    }});
    await placed.ready(w);
    const vehicles = createVehicles({...env,placed});
    vehicles.entered(owner,w);
    return {owner,visitor,w,placed,vehicles,replies,events,damage};
  }
  const {owner,visitor,w,placed,vehicles,replies,damage} = await openGarage();
  const prototype = {x:2,y:0,z:1,paint:97,qy:Math.SQRT1_2,qw:Math.SQRT1_2};
  for (const k of [6,-1,45,8.5,"9",null]) {
    const m = {...prototype,id:"b01234567",k};
    vehicles.handle(owner,{...m,t:"veh_place"});
    vehicles.handle(owner,{...m,t:"veh_enter",seat:0});
    vehicles.handle(owner,{...m,t:"veh_key",op:"take"});
    vehicles.handle(owner,{...m,t:"veh"});
    assert.ok(vehicles.pickVehicle(owner,w,{...m,id:"street",phase:"start"}).error);
    assert.equal(w.vehicles.size,0);
  }
  for (const [k,name,seats] of kinds) {
    const id = "b"+k.toString(16).padStart(8,"0");
    const m = {...prototype,id,k};
    const action = (c,t,extra) => vehicles.handle(c,{...m,t,...extra});
    action({...visitor,guest:true},"veh_place");
    action({...owner,draft:{}},"veh_place");
    assert.equal(w.vehicles.has(id),false);
    action(owner,"veh_place",{cargo:[{id:4,a:99}],seats:["visitor"],holder:"visitor"});
    const v = w.vehicles.get(id);
    assert.deepEqual(v.seats,Array(seats).fill(""));
    assert.equal(v.placedBy,owner.user);
    assert.ok(!v.holder && !v.cargo);
    action(visitor,"veh_move",{x:6});
    action(visitor,"veh_remove");
    assert.equal(w.vehicles.get(id).x,2);
    action(owner,"veh_move",{x:3});
    action(owner,"veh_lock",{on:1});
    action(visitor,"veh_key",{op:"take"});
    assert.match(replies.at(-1).msg,/locked/);
    action(owner,"veh_enter",{seat:seats});
    assert.match(replies.at(-1).msg,/seat/);
    action(owner,"veh_enter",{seat:seats-1});
    assert.equal(v.seats[seats-1],owner.id);
    action(owner,"veh_exit");
    action(owner,"veh_enter",{seat:0});
    assert.match(replies.at(-1).msg,/key/);
    action(owner,"veh_key",{op:"take"});
    action(owner,"veh_enter",{seat:0});
    assert.equal(v.seats[0],owner.id);
    w.pvp=true;
    v.movedAt=Date.now()-100;
    action(owner,"veh",{x:4.6,vx:23,fu:82,hp:75});
    visitor.state.x=4.6;
    owner.vehHits?.clear();
    action(owner,"veh_hit",{pid:visitor.id});
    assert.equal(damage.at(-1),k===19 ? 20 : ([11,12,20].includes(k) || k>=22) ? 40 : 46);
    visitor.state.x=2;
    w.pvp=false;
    action(owner,"veh_exit");
    assert.equal(v.holder,owner.id);
    const record=placed.get(w,id);
    assert.equal(record.kind,name);
    assert.deepEqual(JSON.parse(record.data),{k,paint:97,lk:1});
    const result=vehicles.pickVehicle(visitor,w,{...m,id:"street"+k,phase:"start"});
    assert.ok(result.resolve(true));
    assert.equal(result.target.holder,visitor.id);
  }
  assert.equal(damage.length,kinds.length);
  assert.ok(await placed.flushAll());
  assert.equal(saved.size,kinds.length);
  saved.set("solo",{...saved.values().next().value,id:"solo",kind:"SkidSteer",data:'{"k":6}'});
  const restored=await openGarage();
  const fleet=restored.replies.at(-1).list;
  assert.equal(fleet.length,kinds.length);
  for (const [k,name,seats] of kinds) {
    const row=fleet.find(r=>r.k===k);
    assert.equal(row.x,3,name);
    assert.ok(Math.abs(row.qy-Math.SQRT1_2)<.001);
    assert.deepEqual([row.paint,row.owner,row.lk,row.holder,row.seats],[97,"owner",1,"",Array(seats).fill("")]);
  }
}
console.log("ok   38 fleet kinds, offline loader rejection, seats, locks, permissions, impacts and saved maps");
