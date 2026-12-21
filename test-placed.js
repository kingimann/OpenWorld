// Run with node test-placed.js. No network, player data or external services.
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import fs from "node:fs";
import path from "node:path";
import { createPlaced } from "./placed.js";
import { createLocalStore } from "./dedicated.js";
import { createAdmin } from "./admin.js";
import { createContent } from "./content.js";

const room = (id = "yard") => ({ id, name: id, official: true, players: new Map() });
const block = (label = "original", id = "box") => ({ id, cat: "script", kind: "Block", label });
const tick = () => new Promise(resolve => setImmediate(resolve));
const gate = () => {
  let open;
  const promise = new Promise(resolve => { open = resolve; });
  return { promise, open };
};
const send = (ws, message) => ws.push(message);

{
  // A failed read must not trigger a blank snapshot, publish a partial map, or
  // release queued edits. Callers from two instances of one world share retries.
  const retry = gate(), delays = [];
  const world = room(), reopened = room();
  const player = { id: 1, room: world.id, user: "sam", ws: [] };
  const leaver = { id: 2, room: world.id, user: "kim", ws: [] };
  for (const c of [player, leaver]) world.players.set(c.id, c);
  let calls = 0, released = false;
  const placed = createPlaced({
    send, wait: async ms => { delays.push(ms); await retry.promise; },
    secretCall: async method => {
      assert.equal(method, "load_placed");
      if (++calls === 1) throw new Error("simulated read interruption");
      if (calls === 2) return null;
      if (calls < 10) return [block("partial"), null];
      return [block("preserved")];
    }
  });
  const read = placed.ready(world).then(() => { released = true; });
  const shared = placed.ready(reopened);
  for (const c of [player, player, leaver]) placed.handle(c, world, { t: "placed_hello" });
  await tick();
  assert(!world.placedLoaded && !released && world.placedRetrying);
  assert.equal(calls, 1);
  assert.deepEqual(player.ws.map(m => m.t), ["notice"]);
  leaver.room = null;
  world.players.delete(leaver.id);
  retry.open();
  await Promise.all([read, shared]);
  await tick();
  assert.equal(calls, 10);
  assert.deepEqual(delays, [250, 500, 1000, 2000, 4000, 8000, 10000, 10000, 10000]);
  assert(world.placedLoaded && reopened.placedLoaded && !world.placedRetrying);
  assert.equal(placed.get(reopened, "box").label, "preserved");
  assert.deepEqual(player.ws.map(m => m.t), ["notice", "placed_world"]);
  assert.equal(player.ws.at(-1).items[0].label, "preserved");
  assert.deepEqual(leaver.ws.map(m => m.t), ["notice"]);
  await placed.ready(world);
  assert.equal(calls, 10);
  console.log("ok  failed and malformed reads retry together before edits or snapshots, and skip disconnected clients");
}

{
  // Preload starts in the lobby. Neither an early ready nor a late read after
  // cancellation, account change, disconnect or room replacement admits anyone.
  const retry = gate(), world = room();
  const servers = new Map([[world.id, world]]), joined = [];
  const player = user => ({ user, cv: 1, authed: true, room: null, ws: Object.assign([], { readyState: 1, OPEN: 1 }) });
  let reads = 0;
  const placed = createPlaced({ send, wait: () => retry.promise, secretCall: async () => {
    if (++reads === 1) throw new Error("world temporarily offline");
    return [{ ...block("saved chair"), cat: "mdef", data: "model" }];
  }});
  const content = createContent({ servers, placed, send, finish: c => joined.push(c.user) });
  const active = player("active"), gone = player("gone"), cancelled = player("cancelled"), changed = player("old");
  for (const c of [active, gone, cancelled, changed]) content.hold(c, world, {});
  const ready = { t: "content_ready", server: world.id };
  content.handle(active, ready);
  await tick();
  assert.deepEqual(joined, []);
  assert.deepEqual(active.ws.map(m => m.t), ["notice"], "lobby client sees storage retry");
  gone.ws.readyState = 3;
  changed.user = "new";
  content.handle(cancelled, { t: "content_cancel" });
  retry.open();
  await tick();
  assert.equal(reads, 2);
  assert.equal(active.ws.at(-1).t, "content_manifest");
  assert.equal(active.ws.at(-1).items[0].label, "saved chair");
  for (const c of [gone, cancelled, changed]) {
    assert.equal(c.ws.length, 1);
    content.handle(c, ready);
  }
  content.handle(active, ready);
  assert.deepEqual(joined, ["active"]);
  content.hold(active, world, {});
  await tick();
  servers.set(world.id, room(world.id));
  content.handle(active, ready);
  assert.equal(active.ws.at(-1).t, "join_failed");
  assert.deepEqual(joined, ["active"]);
  console.log("ok  preload waits for retry, checks the session and rejects readiness before a manifest");
}

{
  // Once the request expires only a fresh request can enter. A failed
  // subscription must not prevent a healthy server returning its manifest.
  const outage = gate(), world = room(), other = room("healthy");
  const servers = new Map([[world.id, world], [other.id, other]]);
  const client = { cv: 1, user: "a", ws: Object.assign([], { readyState: 1, OPEN: 1 }) };
  const placed = createPlaced({ send, secretCall: async (_, { p_world }) => {
    if (p_world === "o:yard") await outage.promise;
    return [];
  }});
  let joins = 0;
  const content = createContent({ servers, placed, send, finish: () => ++joins, loadTimeout: 5 });
  content.hold(client, world, {});
  content.handle(client, { t: "content_subs", keys: ["o:yard", "o:healthy"] });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert(client.ws.some(m => m.t === "join_failed"));
  assert.deepEqual(client.ws.find(m => m.t === "content_subs").items.map(i => i.online), [false, true]);
  outage.open();
  await tick();
  assert.equal(joins, 0);
  content.hold(client, world, {});
  await tick();
  assert.equal(joins, 1);
  console.log("ok  stalled load times out without a late join and accepts a fresh join after recovery");
}

function database(entries = [block()]) {
  const disk = new Map(entries.map(r => [r.id, r]));
  const log = [];
  const store = {
    disk, log,
    async rpc(method, body) {
      log.push({ method, body });
      await store.before?.(method, body);
      switch (method) {
        case "load_placed": return structuredClone([...disk.values()]);
        case "save_placed": for (const r of body.p_items) disk.set(r.id, structuredClone(r)); break;
        case "remove_placed": for (const id of body.p_ids) disk.delete(id); break;
        default: throw new Error(method);
      }
      await store.after?.(method, body);
    },
    async start() {
      const placed = createPlaced({ secretCall: store.rpc, wait: async () => {} });
      const world = room();
      await placed.ready(world);
      return { placed, world };
    }
  };
  return store;
}

for (const timing of ["healthy", "before", "after"]) {
  const db = database(), { placed, world } = await db.start();
  const pending = gate();
  if (timing !== "healthy") db[timing] = async method => {
    if (method !== "remove_placed") return;
    await pending.promise;
    throw new Error("simulated interrupted delete");
  };
  placed.drop(world, "box");
  const first = placed.flushAll();
  assert.equal(db.log.at(-1).method, "remove_placed");
  placed.put(world, block("restored with Undo"));
  const concurrent = placed.flushAll();
  await tick();
  if (timing !== "healthy") assert.equal(db.log.length, 2, "same-world saves must be serialized");
  pending.open();
  await Promise.all([first, concurrent]);
  assert(await placed.flushAll());
  assert.equal(db.log.filter(m => m.method === "remove_placed").length, 1);
  const fresh = await db.start();
  assert.equal(fresh.placed.get(fresh.world, "box").label, "restored with Undo");
}
console.log("ok  Undo survives healthy deletes and interrupted deletes on both sides of the commit");

{
  // A failed put must not overwrite a newer delete, and the next state of
  // another object must not mutate the already sent batch.
  const db = database([block(), block("lamp", "lamp")]);
  const { world, placed } = await db.start();
  const stop = gate();
  db.after = async method => {
    if (method !== "save_placed") return;
    db.after = null;
    await stop.promise;
    throw new Error("simulated lost save acknowledgement");
  };
  placed.put(world, block("new"));
  placed.setState(world, "lamp", '{"on":false}');
  const first = placed.flushAll();
  placed.drop(world, "box");
  placed.setState(world, "lamp", '{"on":true}');
  assert.equal(db.log.at(-1).body.p_items[1].state, '{"on":false}');
  stop.open();
  assert.equal(await first, false);
  assert(await placed.flushAll());
  const fresh = await db.start();
  assert.equal(fresh.placed.get(fresh.world, "box"), null);
  assert.equal(fresh.placed.get(fresh.world, "lamp").state, '{"on":true}');
  console.log("ok  interrupted saves retry the newest state or deletion");
}

{
  const db = database([]);
  const { world, placed } = await db.start();
  for (let i = 0; i < 501; ++i) placed.put(world, block("large", "b" + i));
  db.before = async (method, body) => {
    if (method === "save_placed" && body.p_items.length === 1) {
      db.before = null;
      throw new Error("simulated last batch failure");
    }
  };
  assert(await placed.flushAll({ attempts: 3 }));
  assert.deepEqual(db.log.slice(1).map(e => e.body.p_items.length), [500, 1, 1]);
  assert.equal(db.disk.size, 501);
  db.before = async () => { throw new Error("simulated outage"); };
  placed.drop(world, "b0");
  assert.equal(await placed.flushAll({ attempts: 2 }), false);
  assert.equal(db.log.filter(e => e.method === "remove_placed").length, 2);
  db.before = null;
  assert(await placed.flushAll());
  assert(!db.disk.has("b0"));
  console.log("ok  bounded retries preserve unsaved work and skip acknowledged batches");
}

{
  // A blocked room must not stall another room's writes. A reopened room
  // waits for the in-flight removal and must not resurrect the deleted row.
  const first = room("one"), other = room("two"), reopened = room("one");
  const stop = gate();
  let stale = true, secondSaved = false;
  const placed = createPlaced({ secretCall: async (method, body) => {
    if (method === "load_placed") return body.p_world === "o:one" && stale ? [block()] : [];
    if (method === "remove_placed") { await stop.promise; stale = false; }
    if (method === "save_placed") secondSaved = body.p_world === "o:two";
  }});
  await Promise.all([placed.ready(first), placed.ready(other)]);
  placed.drop(first, "box");
  placed.put(other, block());
  const flush = placed.flushAll();
  const loading = placed.ready(reopened);
  await tick();
  assert(secondSaved && !reopened.placedLoaded);
  stop.open();
  await Promise.all([flush, loading]);
  assert.equal(placed.get(reopened, "box"), null);
  console.log("ok  separate worlds can flush independently without a stale reload");
}

{
  // A malformed local file must not be cached as a blank world. Repairing
  // its contents permits the next read. Invalid restores leave it untouched.
  const dir = fs.mkdtempSync(path.resolve("placed-test-"));
  const store = createLocalStore(dir), key = "o:yard", file = store.fileOf(key);
  try {
    for (const raw of ["[", "{}", '{"items":[null]}', JSON.stringify({ items: [block(), block()] })]) {
      fs.writeFileSync(file, raw);
      await assert.rejects(store.call("load_placed", { p_world: key }));
      await assert.rejects(store.call("save_placed", { p_world: key, p_items: [block("new")] }));
      assert.equal(fs.readFileSync(file, "utf8"), raw);
    }
    fs.writeFileSync(file, JSON.stringify({ items: [block()] }));
    assert.equal((await store.call("load_placed", { p_world: key }))[0].label, "original");
    await assert.rejects(store.restore(key, [null]));
    assert.equal(store.backup(key).items[0].label, "original");
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(dir);
  }
  console.log("ok  unreadable self-hosted saves survive retries and malformed restores");
}

{
  const world = room();
  const placed = { ready: async () => {}, flushAll: async ({ attempts }) => { assert.equal(attempts, 3); return false; } };
  const dashboard = createAdmin({ servers: new Map([[world.id, world]]), placed, token: "fixture", play: {}, progress: {}, local: {} });
  async function request(method, route) {
    const req = Object.assign(Readable.from([Buffer.from('{"items":[]}')]), {
      method, url: "/admin/api/" + route, headers: { authorization: "Bearer fixture", "x-dashboard": "1" }
    });
    const answer = await new Promise(resolve => {
      let status;
      dashboard.route(req, { writeHead: code => { status = code; }, end: text => resolve({ status, body: JSON.parse(text) }) });
    });
    assert.equal(answer.status, 503);
    assert.equal(answer.body.ok, false);
  }
  await request("POST", "save");
  await request("GET", "backup");
  await request("POST", "restore");
  console.log("ok  dashboard reports unsaved changes and refuses a stale backup or destructive restore");
}
