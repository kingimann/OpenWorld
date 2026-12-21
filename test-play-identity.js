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
