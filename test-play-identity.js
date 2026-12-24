// Account restoration and save ordering against actual gameplay handlers.
// Uses an in-memory status-aware RPC, no account, socket or database required.
import assert from "node:assert/strict";
import { createAntiCheat } from "./anticheat.js";
import { createPlay } from "./play.js";
import { wireOf } from "./odhash.js";

const byUser = new Map(), writes = [], reads = [], rows = new Map();
const env = {
  servers: new Map(), byUser, parties: new Map(), partyOf: new Map(), rank: () => 0,
  send: (ws, m) => ws.messages.push(structuredClone(m)), broadcast() {}, notice() {},
};
let load, store;
async function playerRpc(token, fn, body) {
  if (fn === "load_player_state") {
    reads.push(token);
    if (load) return load(token);
    return { data: structuredClone(rows.get(token) ?? null) };
  }
  assert.equal(fn, "save_player_state");
  writes.push(structuredClone({ token, state: body.state }));
  if (store) return store(token, body.state);
  rows.set(token, structuredClone(body.state));
  return { data: null };
}
const ac = createAntiCheat(env);
const play = createPlay({ ...env, ac, playerRpc });
function client(user, guest = false) {
  const ws = { OPEN: 1, readyState: 1, messages: [], close() { this.readyState = 3; } };
  const c = { user, guest, ws, token: "token-" + user };
  byUser.set(user, c);
  return c;
}
const saved = c => c.ws.messages.find(m => m.t === "saved");
const keep = (c, data, user) => play.handle(c, { t: "save", data, user });
const pack = (amount = 2) => ({ v: 2, ids: [18, 25], hi: [18, 25].map(wireOf), amounts: [amount, 1],
  worn: [11], hw: [wireOf(11)], itemWear: [0, 1546], itemLoaded: [0, 2], hp: 46 });

for (const [i, result] of [
  () => ({ error: "read failed" }), () => { throw new Error("unavailable"); }, () => ({}),
  () => ({ data: [] }), () => ({ data: { ids: [18], amounts: [] } }),
  () => ({ data: { hi: ["invalid"], amounts: [10] } }), () => ({ data: { ids: [18], amounts: [-1] } }),
  () => ({ data: { ids: [25], amounts: [200] } }), () => ({ data: { ids: [19], amounts: [1e9] } }),
].entries()) {
  load = result;
  const c = client("error-" + i);
  assert.equal(await play.signedIn(c), false);
  assert.equal(saved(c).failed, true);
  assert.equal(c.ws.readyState, 3);
  assert.ok(c.ws.messages.some(m => m.t === "error"));
  keep(c, pack());
  c.save = pack(); c.saveDirty = true; // even a wallet or supply write must not overwrite the old save
  await play.offline(c);
}
assert.equal(writes.length, 0);

let resolveRead;
load = () => new Promise(resolve => { resolveRead = resolve; });
const delayed = client("delayed");
const pending = play.signedIn(delayed);
keep(delayed, pack());
assert.equal(delayed.save, undefined);
await play.saveAll();
assert.equal(writes.length, 0);
delayed.ws.close();
resolveRead({ data: pack() });
assert.equal(await pending, false);
assert.equal(saved(delayed), undefined);
const old = client("swap");
const obsolete = play.signedIn(old);
client("swap"); // same user, another connection wins the race
resolveRead({ data: pack() });
assert.equal(await obsolete, false);
assert.equal(saved(old), undefined);
load = null;

for (const c of [client("anonymous", true), client("local")]) {
  if (!c.guest) c.token = "guest:Local";
  const before = reads.length;
  assert.equal(await play.signedIn(c), true);
  assert.equal(saved(c).fresh, true);
  assert.equal(reads.length, before);
  keep(c, pack());
  c.saveDirty = true;
  await play.offline(c);
}
assert.equal(writes.length, 0);

const a = client("a");
rows.set(a.token, pack(1350)); // above the ledger's individual grant threshold
assert.equal(await play.signedIn(a), true);
assert.equal(saved(a).user, a.user);
assert.equal(saved(a).fresh, false);
assert.equal(saved(a).data.amounts[0], 1350);
assert.equal(await play.signedIn(a), true);
assert.equal(a.ws.messages.filter(m => m.t === "saved").length, 1);
keep(a, pack(1350), a.user);
assert.equal(a.saveDirty, true);
await play.saveAll();
assert.equal(a.saveDirty, false);
assert.equal(writes.length, 1);
assert.equal(writes.at(-1).state.amounts[0], 1350);
assert.deepEqual(writes.at(-1).state.itemLoaded, [0, 2]);
assert.deepEqual(writes.at(-1).state.itemWear, [0, 1546]);
const previous = structuredClone(a.save);
for (const invalid of [
  { itemLoaded:[0,13] }, { itemLoaded:[1,0] }, { itemWear:[0,10001] },
  { itemLoaded:[0,1,1] }, { itemParts:[0,1,1] }, { itemWear:[0,-1] },
  { ids:[19,25] }, { worn:[12] }, { amounts:[1,1] },
  { amounts:[3,2],itemWear:[0,0,0],itemLoaded:[0,2,2] }
]) {
  keep(a, {...pack(1350), ...invalid});
  assert.equal(a.saveDirty,false,JSON.stringify(invalid));
  assert.deepEqual(a.save,previous);
}
keep(a, pack(2000), a.user); // excess rounds cannot hide behind the old cap
assert.equal(a.saveDirty, false);
keep(a, { hp: 35 });
await play.saveAll();
assert.equal(writes.at(-1).state.hp, 35);
assert.deepEqual(writes.at(-1).state.amounts, [1350, 1]);

const b = client("b");
assert.equal(await play.signedIn(b), true);
assert.equal(saved(b).user, b.user);
assert.equal(saved(b).fresh, true);
keep(b, pack(), a.user);
assert.equal(b.saveDirty, false);
keep(b, { ids: [2], amounts: [2] }); // legacy clients omit user, hashes and side arrays
await play.saveAll();
assert.deepEqual(rows.get(b.token).ids, [2]);
assert.deepEqual(rows.get(a.token).ids, [18, 25]);
b.user = "not-b";
keep(b, pack());
assert.equal(b.saveDirty, false);
b.user = "b";

store = () => ({ error: "transient failure" });
keep(b, { ids: [2], amounts: [1] });
assert.equal(await play.saveAll(), false);
assert.equal(b.saveDirty, true);
store = null;
assert.equal(await play.saveAll(), true);
assert.equal(b.saveDirty, false);
assert.deepEqual(rows.get(b.token).amounts, [1]);

let releaseWrite;
store = (token, state) => new Promise(resolve => {
  releaseWrite = () => { rows.set(token, structuredClone(state)); resolve({ data: null }); };
});
keep(a, pack(270));
const first = play.saveAll();
assert.equal(typeof releaseWrite, "function");
keep(a, pack(201));
const final = play.offline(a);
const reconnect = client(a.user);
const count = reads.length;
const loading = play.signedIn(reconnect);
assert.equal(reads.length, count);
store = null;
releaseWrite();
await Promise.all([first, final, loading]);
assert.equal(writes.at(-2).state.amounts[0], 270);
assert.equal(writes.at(-1).state.amounts[0], 201);
assert.equal(saved(reconnect).data.amounts[0], 201);
assert.equal(reconnect.saveDirty, false);

// A confirmed pickup by itself cannot fund a persistent craft. A failed
// conversion must leave both the saved pack and the ledger untouched.
const delayedPack = client("delayed-pack");
assert.equal(await play.signedIn(delayedPack), true);
ac.gained(delayedPack, 3, 3);
for (const snapshot of [null, {}, { ids: [3] }, { ids: [3], amounts: [2] },
    { hi: [wireOf(3), wireOf(3)], amounts: [1, 1] }, { ids: [4], amounts: [3] }]) {
  delayedPack.save = structuredClone(snapshot);
  assert.equal(play.craft(delayedPack, [3, 3], 9, 2), false);
  assert.deepEqual(delayedPack.save, snapshot);
  assert.equal(delayedPack.saveDirty, false);
  assert.equal(ac.holds(delayedPack, 3, 3), true);
  assert.equal(ac.holds(delayedPack, 9), false);
}
delayedPack.save = { ids: [3], amounts: [3] };
delayedPack.playerLoad = "pending";
assert.equal(play.craft(delayedPack, [3, 3], 9, 2), false);
delayedPack.playerLoad = "ready";
assert.equal(play.craft(delayedPack, [3, 3], 9, 2), true);
assert.deepEqual(delayedPack.save, { ids: [9], amounts: [2] });
assert.equal(ac.holds(delayedPack, 3), false);
assert.equal(ac.holds(delayedPack, 9, 2), true);
await play.offline(delayedPack);
for (const c of [client("guest-craft", true), client("local-craft")]) {
  if (!c.guest) c.token = "guest:Local";
  assert.equal(await play.signedIn(c), true);
  ac.gained(c, 3, 3);
  assert.equal(play.craft(c, [3, 3], 9, 2), true);
  assert.equal(play.craft(c, [3, 3], 9, 2), false);
  assert.equal(ac.holds(c, 9, 2), true);
  assert.equal(c.saveDirty, false);
  await play.offline(c);
}
console.log("Station crafting requires a complete saved pack for accounts and a funded ledger for guests.");

// Disconnect immediately after the server accepts a craft and before any
// subsequent client save. Verify both hash-only and integer pack formats.
for (const useHashes of [false, true]) {
  const smith = client("smith-" + useHashes);
  const ids = [25, 6, 3, 3, 9, 4, 9];
  const initial = { v: 2, amounts: [1, 2, 1, 2, 1, 1, 1], worn: [11], itemWear: [0, 235], itemLoaded: [0, 1] };
  if (useHashes) initial.hi = ids.map(wireOf);
  else initial.ids = ids;
  rows.set(smith.token, initial);
  store = null;
  assert.equal(await play.signedIn(smith), true);
  assert.equal(play.craft(smith, [6, 2, 3, 3, 9, 1], 51, 1), true);
  assert.equal(play.craft(smith, [4, 1, 9, 1], 10, 1), true);
  assert.equal(play.craft(smith, [4, 1, 9, 1], 10, 1), false);
  assert.equal(await play.offline(smith), true);
  const savedSmith = rows.get(smith.token);
  assert.deepEqual(savedSmith.ids, [25, 10, 51]);
  assert.deepEqual(savedSmith.amounts, [1, 1, 1]);
  if (useHashes) assert.deepEqual(savedSmith.hi, [25, 10, 51].map(wireOf));
  assert.deepEqual(savedSmith.itemWear, [0, 235]);
  assert.deepEqual(savedSmith.itemLoaded, [0, 1]);
  assert.deepEqual(savedSmith.worn, [11]);
}
console.log("Station disconnect saves retain crafted tools and kits without restoring ingredients.");

let tries = 0;
store = () => ++tries === 1 ? { error: "transient" } : { data: null };
keep(reconnect, pack(200));
assert.equal(await play.offline(reconnect), true);
assert.equal(tries, 2);
assert.equal(reconnect.saveDirty, false);

// Match goOffline: enqueue a write, then remove the connection immediately.
// A second disconnect during the drain also has to finish before shutdown.
const pendingWrites = new Map();
store = token => new Promise(resolve => pendingWrites.set(token, resolve));
function disconnect(c) {
  keep(c, { ids: [2], amounts: [1] });
  const result = play.offline(c);
  byUser.delete(c.user);
  return result;
}
const leaving = disconnect(reconnect);
let drained = false;
const shutdown = play.saveAll().then(ok => { drained = true; return ok; });
await new Promise(resolve => setImmediate(resolve));
assert.equal(drained, false, "shutdown must wait for removed clients");
const second = disconnect(b);
pendingWrites.get(reconnect.token)({ data: null });
assert.equal(await leaving, true);
await new Promise(resolve => setImmediate(resolve));
assert.equal(drained, false, "a second final save joined the drain");
pendingWrites.get(b.token)({ data: null });
assert.equal(await second, true);
assert.equal(await shutdown, true);

const lost = client("failed-final");
assert.equal(await play.signedIn(lost), true);
let failures = 0;
store = () => { failures++; return { error: "outage" }; };
assert.equal(await disconnect(lost), false);
assert.equal(failures, 2);
assert.equal(lost.saveDirty, true);
assert.equal(await play.saveAll(), false, "a failed disconnect must reach the shutdown caller");
assert.equal(await play.saveAll(), true, "previously surfaced failures are not repeated");

console.log("Player saves passed: load failures, late replies, guests, account binding, ledger, legacy saves, retries, reconnect ordering and shutdown drain.");
process.exit(0); // createPlay runs recurring world timers
