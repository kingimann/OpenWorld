// Inventory, shop, health and vehicle checks against the actual game handlers.
// No listening socket or external account required.
import assert from "node:assert/strict";
import { createAntiCheat } from "./anticheat.js";
import { createPlay } from "./play.js";
import { createVehicles } from "./vehicles.js";
import { generate, itemId, wireOf } from "./odhash.js";
import { loadShops } from "./shop.js";

const aid = 51, repair = 52;
for (const [id, name] of [[aid, "item/first_aid_kit"], [repair, "item/car_repair_kit"]]) {
  assert.equal(wireOf(id), generate(name), "Rebuild the Unity ODHash registry for " + name);
  assert.equal(itemId({ id, h: wireOf(id) }), id);
  assert.equal(loadShops().prices.get(id).sell, 0);
}
for (const id of [46, 47, 50]) assert.equal(itemId({ id }), 0);
assert.equal(itemId({ id: repair, h: wireOf(aid) }), 0);

const replies = [], events = [];
const pos = { x: 0, y: 0, z: 0 };
const v = { ...pos, id: "truck", k: 1, vx: 0, vy: 0, vz: 0, seats: ["", ""], hp: 42, fu: 10, e: 0, dents: [{}] };
const world = { id: "test", vehicles: new Map([[v.id, v]]), players: new Map() };
const c = { id: "driver", user: "me", ws: {}, hp: 22, coins: 150, state: pos, room: world.id };
world.players.set(c.id, c);
const env = { servers: new Map([[world.id, world]]), byUser: new Map(), parties: new Map(), partyOf: new Map(),
  rank: () => 0, send: (_, m) => replies.push(m), broadcast: (_, m) => events.push(m) };
let persisted;
env.byUser.set(c.user, c);
env.rest = async (_, op, body) => {
  assert.equal(op, "rpc/save_player_state");
  persisted = structuredClone(body.state);
  return {};
};
c.token = "local-test";
const ac = createAntiCheat(env);
const vehicles = createVehicles({ ...env, ac });
const play = createPlay({ ...env, ac, repairFromKit: vehicles.repairFromKit });
let serial = 0;
function use(id, options = {}) {
  play.handle(c, { t: "kit_use", id, h: wireOf(id), vehicle: v.id, r: ++serial, ...options });
  const reply = replies.pop();
  assert.equal(reply.t, "kit_result");
  return reply.ok;
}
function buy(id, keeper) {
  c.shopAt = 0;
  play.handle(c, { t: "shop_trade", ...pos, n: keeper, r: ++serial, buy: [id, 1] });
  const reply = replies.pop();
  assert.equal(reply.t, "shop_result");
  assert.equal(reply.ok, true, reply.why);
  assert.equal(ac.ownsKit(c, id), true);
}
assert.equal(use(aid), false);
assert.equal(use(repair), false);
assert.equal(c.hp, 22);
assert.equal(v.hp, 42);
buy(aid, "0_0/k2");
buy(repair, "0_0/k4");
assert.equal(c.coins, 75);
// Legacy and current clients may omit unknown IDs. Keep both counts and
// leave any weapon wear positions unchanged.
play.handle(c, { t: "save", data: { ids: [2, 25], amounts: [2, 1], itemWear: [11, 17] } });
assert.deepEqual(c.save.ids, [2, 25, 51, 52]);
assert.deepEqual(c.save.amounts, [2, 1, 1, 1]);
play.handle(c, { t: "save", data: { hi: [wireOf(2), wireOf(51), wireOf(25)], ids: [2, 51, 25],
  amounts: [2, 1, 1], itemWear: [11, 17] } });
assert.deepEqual(c.save.hi, [2, 25, 51, 52].map(wireOf));
assert.deepEqual(c.save.itemWear, [11, 17]);
await play.saveAll();
assert.deepEqual(persisted.ids, [2, 25, 51, 52]);
assert.equal(ac.allowsPack(c, { 51: 1, 52: 1 }), true);
assert.equal(ac.allowsPack(c, { 51: 2 }), false);
c.hp = 0;
assert.equal(use(aid), false);
assert.equal(use(repair), false);
c.hp = 100;
assert.equal(use(aid), false);
c.hp = 22;
c.vehicle = v.id;
assert.equal(use(aid), false);
assert.equal(use(repair), false);
c.vehicle = null;
const firstAidOp = c.id + ":" + "a".repeat(32);
assert.equal(use(aid, { hp: 100, amount: 200, op: firstAidOp }), true);
const firstAid = { t: "kit_use", r: serial, id: aid, h: wireOf(aid), op: firstAidOp };
// Simulate a dropped result. Queries, duplicate delivery and a new connection
// for the same player must retrieve the original receipt without a second heal.
for (const client of [c, { ...c, id: "next", kitSerial: 0 }]) {
  for (const t of ["supply_status", "kit_use"]) {
    play.handle(client, { ...firstAid, t });
    assert.deepEqual(replies.pop(), { t: "kit_result", ok: true, r: firstAid.r, id: aid,
      op: firstAidOp, why: "Applied first aid", hp: 82 });
  }
}
assert.equal(events.filter(m => m.t === "hp" && m.hp === 82).length, 1);
for (const request of [
  { ...firstAid, op: c.id + ":" + "b".repeat(32) },
  { ...firstAid, id: repair, h: wireOf(repair) },
  { ...firstAid, r: firstAid.r + 1 }
]) {
  play.handle(c, { ...request, t: "supply_status" });
  assert.equal(replies.pop().t, "supply_unknown");
}
play.handle({ ...c, user: "someone-else" }, { ...firstAid, t: "supply_status" });
assert.equal(replies.pop().t, "supply_unknown");
play.handle({ ...c, id: "next", kitSerial: 0 }, { ...firstAid, op: c.id + ":" + "c".repeat(32) });
assert.equal(replies.pop().t, "supply_unknown", "an expired action cannot execute on another socket");
assert.equal(c.hp, 82);
// Simulate a disconnect before the next save from Unity arrives.
await play.saveAll();
assert.deepEqual(persisted.ids, [2, 25, 52]);
assert.deepEqual(persisted.hi, [2, 25, 52].map(wireOf));
assert.equal(persisted.hp, 82);
assert.ok(events.some((m) => m.t === "hp" && m.hp === 82));
assert.equal(ac.ownsKit(c, aid), false);
ac.loadedPack(c, { 51: 1 });
const refused = c.id + ":" + "d".repeat(32);
assert.equal(use(aid, { op: refused }), false, "cooldown");
const denied = { t: "supply_status", id: aid, h: wireOf(aid), r: serial, op: refused };
c.kitAt = 0;
play.handle(c, denied);
assert.equal(replies.pop().ok, false, "an interrupted denial is still a denial after the cooldown ends");
assert.equal(ac.supplyCount(c, aid), 1);
play.handle(c, firstAid);
assert.equal(replies.pop().ok, true, "a prior success remains a success after another action");
assert.equal(ac.supplyCount(c, aid), 1);
c.kitAt = 0;
assert.equal(use(aid, { r: serial - 1 }), false, "stale request");
assert.equal(use(aid), true);
assert.equal(c.hp, 100);
assert.equal(ac.ownsKit(c, aid), false);
c.kitAt = 0;
for (const change of [{ e: 1 }, { seats: ["other"] }, { x: 20 }, { vx: 4 }, { hp: 100, dents: [] }, { k: 5 }]) {
  const before = { ...v };
  Object.assign(v, change);
  assert.equal(use(repair), false, JSON.stringify(change));
  assert.equal(ac.ownsKit(c, repair), true);
  Object.assign(v, before);
}
v.systems={wheels:546,glass:16,oil:2,coolant:3,heat:.8,dash:8,belt:0};
const repairOp = c.id + ":" + "e".repeat(32);
assert.equal(use(repair, { op: repairOp }), true);
play.handle(c, { t: "kit_use", r: serial, id: repair, h: wireOf(repair), vehicle: v.id, op: repairOp });
assert.equal(replies.pop().ok, true);
assert.equal(events.filter(m => m.t === "veh_state" && m.kit === 1).length, 1);
assert.equal(v.hp, 100);
assert.equal(v.fu, 10);
assert.equal(v.dents.length, 0);
assert.equal(v.systems.wheels+v.systems.glass+v.systems.oil+v.systems.coolant,0);
assert.ok(events.some((m) => m.t === "veh_state" && m.id === v.id && m.kit === 1));
assert.equal(ac.ownsKit(c, repair), false);
await play.saveAll();
assert.deepEqual(persisted.ids, [2, 25]);
assert.deepEqual(persisted.hi, [2, 25].map(wireOf));
assert.deepEqual(persisted.itemWear, [11, 17]);
assert.equal(ac.allowsPack(c, { 52: 1 }), false);
console.log("kit checks passed");
process.exit(0); // createPlay starts recurring world timers
