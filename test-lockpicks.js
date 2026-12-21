// Real lock, claim, key and inventory handlers, deterministic time and no sockets.
import assert from "node:assert/strict";
import { createAntiCheat } from "./anticheat.js";
import { createBuild } from "./build.js";
import { createVehicles } from "./vehicles.js";
import { createLockpicks } from "./lockpicks.js";
import { generate, wireOf } from "./odhash.js";
import { LOCKPICK, isItem, isTracked } from "./weapon-table.js";
import { validShelfGrid } from "./shelf-storage.js";
import { loadShops } from "./shop.js";

const stores = loadShops();
assert.equal(wireOf(LOCKPICK), generate("item/lockpick"));
assert.ok(isItem(LOCKPICK) && isTracked(LOCKPICK));
assert.deepEqual(stores.prices.get(LOCKPICK), { buy: 12, sell: 4 });
for (const key of ["general", "hardware"]) assert.ok(stores.shops.find(s => s.key === key).stock.has(LOCKPICK));
const cells = [{ id: LOCKPICK, x: 7, y: 3, a: 1 }];
assert.ok(validShelfGrid(cells, cells));
cells[0].a = 2;
assert.ok(!validShelfGrid(cells, cells));

const world = { id: "w", owner: "owner", pvp: true, placedLoaded: true, players: new Map() };
const pos = { x: 0, y: 0, z: 0 };
const c = { id: "a", user: "sam", room: "w", ws: [], state: { ...pos } };
const other = { ...c, id: "b", user: "pat", ws: [] };
for (const p of [c, other]) world.players.set(p.id, p);
const records = new Map(), events = [];
function piece(id, kind, cat = "build", data = {}) {
  records.set(id, { id, kind, cat, owner: "jules", ...pos, data: JSON.stringify(data) });
}
piece("claim", "Claim post");
piece("gate", "Garage door");
piece("box", "Storage box");
piece("b01234567", "Car", "vehicle", { k: 0, lk: 1 });
let busy = false, time = 100;
const env = {
  servers: new Map([[world.id, world]]), send: (ws, m) => ws.push(m), now: () => time,
  broadcast: (_, m) => events.push(m), rank: () => 0,
  placed: {
    get: (_, id) => records.get(id), list: (_, cat) => [...records.values()].filter(r => r.cat === cat),
    meta: () => undefined, lockedFor: () => busy, setState: (_, id, state) => { records.get(id).state = state; }
  }
};
const ac = env.ac = createAntiCheat(env);
const vehicles = env.vehicles = createVehicles(env);
env.build = createBuild(env);
const picks = createLockpicks(env);
const gate = { kind: "base", id: "gate" };
const car = { kind: "vehicle", id: "b01234567", k: 0 };
function ask(req, phase = "error", player = c) {
  picks.handle(player, { t: "lockpick", phase: "start", ...req });
  const reply = player.ws.pop();
  assert.equal(reply.t, "lockpick");
  assert.equal(reply.phase, phase, reply.msg);
  assert.equal(reply.spent, phase === "start");
  return reply.token;
}
function attempt(target, wait = 1000) {
  const token = ask(target, "start");
  assert.ok(token);
  time += wait;
  return { ...target, phase: "finish", token, success: true };
}
ask(gate);
ac.gained(c, LOCKPICK, 12);
ask({ kind: "door", id: "flat" });
ask({ ...gate, id: "box" });
busy = true;
ask(car);
ask(gate);
busy = false;
world.pvp = false;
ask(car);
ask(gate);
world.pvp = true;
assert.ok(ac.holds(c, LOCKPICK, 12));
const replay = attempt(gate, 999);
ask(replay);
time += 1000;
ask(replay);
assert.ok(other.ws.some(m => m.t === "notice"));
ask(attempt(gate, 18001));
const changed = attempt(gate);
ask({ ...changed, ...car });
ask(changed);
const far = attempt(gate);
c.state.x = 8;
ask(far);
c.state.x = 0;
const left = attempt(gate);
picks.left(c);
ask(left);
assert.ok(!records.get("gate").state);
const finish = attempt(gate);
ask(gate);
ask(finish, "error", other);
ask(finish, "result");
ask(finish);
assert.ok(ac.holds(c, LOCKPICK, 6) && !ac.holds(c, LOCKPICK, 7));
assert.ok(JSON.parse(records.get("gate").state).open);
assert.equal(records.get("claim").data, "{}");

const v = world.vehicles.get(car.id);
v.seats[1] = "b";
ask(car);
v.seats[1] = "";
const held = attempt(car);
v.holder = "b";
ask(held);
ask(car);
assert.equal(v.holder, "b");
v.holder = "";
ask({ ...attempt(car), success: false }, "result");
assert.ok(v.alarmUntil && !v.holder);
ask(attempt(car), "result");
assert.ok(v.disarmed && !v.alarmUntil && v.holder === c.id);
assert.equal(v.placedBy, "jules");
assert.equal(v.lk, 1);
vehicles.handle(c, { t: "veh_enter", ...car, seat: 0 });
assert.equal(c.vehicle, car.id);
vehicles.handle(c, { t: "veh_exit", id: car.id });
assert.ok(!v.holder && !v.picked && !v.disarmed && v.lk);
const street = { ...car, ...pos, id: "street" };
ask({ ...street, k: 5 });
ask(attempt(street), "result");
assert.equal(world.vehicles.get(street.id).holder, c.id);
console.log("Lockpick inventory, protected targets, session timing, alarms, doors and vehicle keys passed.");
process.exit(0);
