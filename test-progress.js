// Tests for progress.js: node test-progress.js
// Runs the module on its own with fake clients, servers and Supabase.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import WebSocket from "ws";
import { createProgress, levelOf, need, clean, questXp, PERKS } from "./progress.js";

let clock = 1_000_000;
const now = () => clock;
const OPEN = 1;

function client(user, id, extra = {}) {
  const c = { user, id, name: user, authed: true, room: "w1", activeAt: clock, token: "tok-" + user, out: [], ...extra };
  c.ws = { readyState: OPEN, OPEN, client: c, send: () => {} };
  return c;
}

function setup(store = new Map(), opts = {}) {
  const servers = new Map();
  const byUser = new Map();
  const world = { id: "w1", players: new Map() };
  servers.set("w1", world);
  const send = (ws, m) => ws.client.out.push(m);
  const calls = [];
  const secretCall = opts.noSecret ? null : async (fn, body) => {
    calls.push([fn, body]);
    if (opts.fail) throw new Error("down");
    if (fn === "progress_load") return store.get(body.target) ?? null;
    if (fn === "progress_save") { store.set(body.target, { xp: body.xp, level: body.level, data: body.data }); return null; }
  };
  const quests = new Map([["q_once", { objectives: 2, repeatable: false }], ["q_daily", { objectives: 1, repeatable: true }]]);
  const progress = createProgress({ servers, byUser, send, secretCall, quests, now, timers: false });
  const join = (c) => { byUser.set(c.user, c); world.players.set(c.id, c); return c; };
  return { servers, byUser, world, progress, join, calls, store };
}

const last = (c, t) => [...c.out].reverse().find((m) => m.t === t);
const all = (c, t) => c.out.filter((m) => m.t === t);

// ---- Levels
assert.equal(need(1), 100);
assert.equal(levelOf(0).level, 1);
assert.equal(levelOf(99).level, 1);
assert.equal(levelOf(100).level, 2);
assert.deepEqual(levelOf(260), { level: 3, into: 10, need: 200 });
assert.equal(questXp({ objectives: 2, repeatable: false }), 125);
assert.equal(questXp({ objectives: 1, repeatable: true }), 40);
assert.equal(questXp(undefined), 100);

// ---- Sign-in loads, quests pay, achievements unlock
{
  const { progress, join, store, calls } = setup(new Map([["u1", { xp: 90, level: 1, data: { stats: { quests: 0 } } }]]));
  const a = join(client("u1", "a"));
  await progress.signedIn(a);
  assert.equal(calls[0][0], "progress_load");
  assert.ok(last(a, "progress_defs"), "defs sent");
  assert.equal(last(a, "progress").xp, 90);

  progress.sent(a, { t: "quest_reward", q: "q_once", ok: true });
  const xp = all(a, "xp");
  assert.equal(xp[0].n, 125, "quest XP from its objectives");
  assert.equal(xp[0].src, "quest");
  assert.ok(last(a, "level_up"), "levelled up");
  assert.ok(all(a, "level_up").some((m) => m.level === 2));
  assert.ok(all(a, "achievement").some((m) => m.id === "quests_1"), "first quest achievement");
  progress.sent(a, { t: "quest_reward", q: "q_once", ok: false });
  assert.equal(last(a, "progress").stats[2], 1, "a refused claim pays nothing");

  // Saved on leaving; XP and achievements come back on the next sign-in.
  progress.offline(a);
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(store.get("u1").xp >= 215 + 50);
  assert.ok(store.get("u1").data.ach.quests_1);
}

// ---- Combat, budgets and repeat knockouts
{
  const { progress, join, world } = setup();
  const a = join(client("u1", "a")), b = join(client("u2", "b"));
  await progress.signedIn(a); await progress.signedIn(b);
  a.out.length = 0;
  progress.sent(b, { t: "hurt", by: "a", dmg: 12, k: 1, hp: 88 });
  assert.equal(last(a, "xp").n, 2);
  progress.seen(world, { t: "downed", id: "b", by: "a" });
  assert.equal(last(a, "xp").n, 40);
  const before = all(a, "xp").length;
  progress.seen(world, { t: "downed", id: "b", by: "a" });
  assert.equal(all(a, "xp").length, before, "the same victim again pays nothing for a while");
  clock += 11 * 60_000;
  progress.seen(world, { t: "downed", id: "b", by: "a" });
  assert.equal(all(a, "xp").length, before + 1);
  assert.equal(progress.snapshot(a).stats[4], 3, "pvp knockouts counted");
  assert.equal(progress.snapshot(b).stats[9], 3, "times knocked out counted");

  // NPC hits until the hourly combat budget runs out.
  let paid = 0;
  for (let i = 0; i < 2000; i++) { const n = all(a, "xp").length; progress.seen(world, { t: "npc_hp", id: "npc1", by: "a", hp: 50, max: 100 }); if (all(a, "xp").length > n) paid++; }
  assert.ok(paid < 400 && paid > 300, `budget caps blows (${paid})`);
  assert.equal(progress.snapshot(a).stats[5], 2000, "stats still count past the budget");
}

// ---- Looting: own drops pay nothing, chests once, bags by others
{
  const { progress, join, world } = setup();
  const a = join(client("u1", "a")), b = join(client("u2", "b"));
  await progress.signedIn(a); await progress.signedIn(b);
  progress.seen(world, { t: "item", item: { n: "i1" }, by: "a" });
  a.out.length = 0;
  progress.sent(a, { t: "took", n: "i1" });
  assert.equal(all(a, "xp").length, 0, "picking up your own drop");
  progress.seen(world, { t: "item", item: { n: "i2" }, by: "a" });
  progress.sent(b, { t: "took", n: "i2" });
  assert.equal(last(b, "xp").n, 1);
  progress.seen(world, { t: "chest", c: 3, by: "a" });
  progress.seen(world, { t: "chest", c: 3, by: "a" });
  assert.equal(all(a, "xp").filter((m) => m.why === "Chest").length, 1, "a chest pays once");
  progress.seen(world, { t: "bag", b: "b1", by: "a", ref: 1 });   // a's death bag
  progress.seen(world, { t: "bag", b: "b1", by: "a" });
  assert.equal(all(a, "xp").filter((m) => m.why === "Bag").length, 0, "your own bag");
  progress.seen(world, { t: "bag", b: "b1", by: "b" });
  progress.seen(world, { t: "bag", b: "b1", by: "b" });
  assert.equal(all(b, "xp").filter((m) => m.why === "Bag").length, 1, "someone else's bag, once");
}

// ---- Driving and building
{
  const { progress, join, world } = setup();
  const a = join(client("u1", "a"));
  await progress.signedIn(a);
  let x = 0;
  for (let i = 0; i < 60; i++) { progress.seen(world, { t: "veh", id: "car1", x, z: 0, pid: "a" }); x += 5; }
  assert.equal(progress.snapshot(a).stats[13], 290, "metres driven");
  assert.equal(all(a, "xp").filter((m) => m.src === "drive").reduce((s, m) => s + m.n, 0), 2);
  progress.seen(world, { t: "veh", id: "car1", x: 900, z: 0, pid: "a" });
  assert.equal(progress.snapshot(a).stats[13], 290, "a jump isn't driving");
  progress.seen(world, { t: "build_piece", piece: { id: "p1" }, by: "a" });
  progress.seen(world, { t: "build_piece", piece: { id: "p1" }, by: "a" });
  assert.equal(progress.snapshot(a).stats[14], 1, "a changed piece isn't a new one");
}

// ---- Perks
{
  const { progress, join } = setup(new Map([["u1", { xp: 1200, level: 1, data: {} }]]));
  const a = join(client("u1", "a"));
  await progress.signedIn(a);
  const lv = levelOf(1200).level;
  assert.equal(last(a, "progress").points, lv - 1);
  progress.handle(a, { t: "perk_buy", id: "scholar" });
  assert.equal(last(a, "progress").ranks[0], 1);
  assert.ok(all(a, "achievement").some((m) => m.id === "perk_1"));
  progress.handle(a, { t: "perk_buy", id: "light_feet" });
  assert.equal(last(a, "perk_refused").why, "Reach level 8 to learn Light feet.");
  progress.handle(a, { t: "perk_buy", id: "nope" });
  assert.equal(last(a, "perk_refused").why, "Unknown perk.");
  a.out.length = 0;
  progress.sent(a, { t: "quest_reward", q: "q_daily", ok: true });
  assert.equal(all(a, "xp").find((m) => m.src === "quest").n, 44, "Scholar adds 10%");
  progress.handle(a, { t: "perk_reset" });
  assert.equal(last(a, "progress").ranks[0], 0);
  progress.handle(a, { t: "perk_reset" });
  assert.match(last(a, "perk_refused").why, /again in/);
}

// ---- Saved records are checked
{
  const p = clean({ xp: 150, data: { perks: { scholar: 3, brawler: 3, bogus: 9 }, stats: { quests: -5, items: 7 }, ach: { nope: 1, quests_1: 5 } } });
  assert.equal(Object.values(p.perks).reduce((s, r) => s + r, 0), levelOf(150).level - 1, "perks capped by points");
  assert.equal(p.stats.quests, undefined);
  assert.equal(p.stats.items, 7);
  assert.deepEqual(Object.keys(p.ach), ["quests_1"]);
  assert.equal(PERKS.length, 7);
}

// ---- Progress before the saved record arrives, failed loads, guests, reconnects
{
  const store = new Map([["u1", { xp: 500, level: 1, data: {} }]]);
  const { progress, join, world, calls } = setup(store);
  const a = join(client("u1", "a"));
  progress.seen(world, { t: "chest", c: 1, by: "a" });   // before signedIn finishes
  assert.equal(all(a, "xp").length, 0, "nothing shown before the record loads");
  await progress.signedIn(a);
  assert.equal(last(a, "progress").xp, 508, "session XP added to the saved record");

  progress.offline(a);
  await new Promise((r) => setTimeout(r, 5));
  const loads = calls.filter((c) => c[0] === "progress_load").length;
  const again = join(client("u1", "a2"));
  await progress.signedIn(again);
  assert.equal(calls.filter((c) => c[0] === "progress_load").length, loads, "a quick reconnect uses the kept record");
  assert.equal(last(again, "progress").xp, 508);

  const g = join(client("g1", "g", { guest: true, token: "guest:x" }));
  await progress.signedIn(g);
  assert.equal(last(g, "progress").saved, false);
  progress.seen(world, { t: "chest", c: 2, by: "g" });
  progress.offline(g);
  await progress.saveAll();
  assert.ok(!store.has("g1"), "guests are never saved");
}
{
  const { progress, join, world, store } = setup(new Map(), { fail: true });
  const a = join(client("u1", "a"));
  await progress.signedIn(a);
  assert.equal(last(a, "progress").loaded, false);
  progress.seen(world, { t: "chest", c: 1, by: "a" });
  await progress.saveAll();
  assert.equal(store.size, 0, "a record that didn't load is never saved over the real one");
}

// ---- Minutes played
{
  const { progress, join } = setup();
  const a = join(client("u1", "a"));
  await progress.signedIn(a);
  progress.minute();
  a.activeAt = clock - 5 * 60_000;
  progress.minute();
  assert.equal(progress.snapshot(a).stats[15], 1, "idle minutes don't count");
}

// ---- End to end: server.js sends the records and pays for what it accepted
{
  const PORT = 23000 + Math.floor(Math.random() * 1000);
  const env = { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: "", SUPABASE_SECRET: "" };
  const proc = spawn(process.execPath, ["server.js"], { env, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((ok) => proc.stdout.on("data", (d) => { if (String(d).includes("Listening")) ok(); }));
  const open = (name) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    const inbox = [], waiters = [];
    ws.on("message", (d) => { const m = JSON.parse(d); const w = waiters.findIndex((x) => x.pred(m)); if (w >= 0) waiters.splice(w, 1)[0].ok(m); else inbox.push(m); });
    ws.on("open", () => ws.send(JSON.stringify({ t: "hello", token: "guest:" + name, v: 2 })));
    const next = (pred, ms = 3000) => new Promise((ok, no) => {
      const i = inbox.findIndex(pred); if (i >= 0) return ok(inbox.splice(i, 1)[0]);
      const w = { pred, ok }; waiters.push(w);
      setTimeout(() => { const at = waiters.indexOf(w); if (at >= 0) { waiters.splice(at, 1); no(new Error("timeout waiting for a message")); } }, ms);
    });
    return { ws, next, say: (m) => ws.send(JSON.stringify(m)) };
  };
  try {
    const ann = open("Ann");
    const defs = await ann.next((m) => m.t === "progress_defs");
    assert.ok(defs.perks.length && defs.ach.length && defs.stats.length, "definitions on sign-in");
    const rec = await ann.next((m) => m.t === "progress");
    assert.equal(rec.level, 1);
    assert.equal(rec.saved, false, "guests aren't saved");
    ann.say({ t: "create", name: "XP test", max: 4 });
    await ann.next((m) => m.t === "welcome");
    ann.say({ t: "chest", c: 4, rev: 0, items: [] , before: [{ id: 3, a: 10, x: 0, y: 0 }] });
    const xp = await ann.next((m) => m.t === "xp");
    assert.equal(xp.why, "Chest", "looting a chest pays XP");
    ann.say({ t: "perk_buy", id: "scholar" });
    const no = await ann.next((m) => m.t === "perk_refused");
    assert.match(no.why, /Reach level 2 to learn Scholar/);
    ann.say({ t: "progress_get" });
    const after = await ann.next((m) => m.t === "progress");
    assert.equal(after.stats[defs.stats.findIndex((s) => s.id === "chests")], 1, "the chest is in the stats");
    ann.ws.close();
  } finally {
    proc.kill();
  }
}

console.log("progress tests passed");
