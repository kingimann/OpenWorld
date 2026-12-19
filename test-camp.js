// Local checks for camp.js: building campfires (reach, 3 firewood from the
// item ledger, too fast), the 3-per-player and per-world limits, fire_out by
// the builder only, the fires snapshot for players who join, cooking (reach,
// camp sites, at most 4 at once, raw meat from the ledger, timing) with the
// cooked meat going into the ledger, and fires burning down.
import { spawn } from "node:child_process";
import WebSocket from "ws";
import { CAMP_SITE } from "./camp.js";

const PORT = 25000 + Math.floor(Math.random() * 1000);
const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_KEY: "k",
                                                             CAMP_LIMIT: "4", CAMP_FIRE_SECONDS: "9", CAMP_COOK_SECONDS: "1", AC_STARTER_ALLOWANCE: "12" },
                                                      stdio: ["ignore", "pipe", "inherit"] });
await new Promise((ok) => proc.stdout.on("data", (d) => { if (String(d).includes("Listening")) ok(); }));

function client(first) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const inbox = [];
  const waiters = [];
  ws.on("message", (d) => { const m = JSON.parse(d); const w = waiters.findIndex((x) => x.pred(m)); if (w >= 0) waiters.splice(w, 1)[0].ok(m); else inbox.push(m); });
  ws.on("open", () => ws.send(JSON.stringify(first)));
  const next = (pred, ms = 3000) => new Promise((ok, no) => {
    const i = inbox.findIndex(pred); if (i >= 0) return ok(inbox.splice(i, 1)[0]);
    const w = { pred, ok }; waiters.push(w);
    setTimeout(() => { const at = waiters.indexOf(w); if (at >= 0) { waiters.splice(at, 1); no(new Error("timeout waiting")); } }, ms);
  });
  const none = async (pred, ms = 400) => { try { await next(pred, ms); return false; } catch { return true; } };
  const say = (m) => ws.send(JSON.stringify(m));
  return { ws, next, none, say };
}
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); proc.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
process.on("unhandledRejection", (e) => { console.error("FAIL", e.message); proc.kill("SIGKILL"); process.exit(1); });
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const guest = async (name) => { const c = client({ t: "hello", token: "guest:" + name, v: 2 }); c.lobby = await c.next((m) => m.t === "lobby"); return c; };
const isFire = (id) => (m) => m.t === "fire" && (id === undefined || m.fire.id === id);

assert(CAMP_SITE.test("c3_-2") && CAMP_SITE.test("c-12_40") && !CAMP_SITE.test("c3") && !CAMP_SITE.test("f1"), "camp site ids look like c<x>_<z>");

// ---- A server with two players ----
const ann = await guest("Ann");
const ben = await guest("Ben");
ann.say({ t: "create", name: "Camp", access: "public" });
const aw = await ann.next((m) => m.t === "welcome");
const empty = await ann.next((m) => m.t === "fires");
assert(Array.isArray(empty.list) && empty.list.length === 0, "a new server sends an empty fires list");
ben.say({ t: "join", server: aw.server.id });
const bw = await ben.next((m) => m.t === "welcome");
await ben.next((m) => m.t === "fires");
const A = aw.spawn, B = bw.spawn;

// ---- Building ----
ann.say({ t: "fire_build", ref: 7, x: A.x + 20, y: A.y, z: A.z });
const far = await ann.next((m) => m.t === "fire_denied");
assert(far.ref === 7 && far.why, "a campfire more than 6 m away is refused (fire_denied with ref)");
await pause(550);
ann.say({ t: "fire_build", ref: 1, x: A.x + 1.23456, y: A.y, z: A.z });
const f1 = await ben.next(isFire());
assert(f1.ref === 1 && f1.by === aw.id && /^f[0-9a-z]+$/.test(f1.fire.id) && f1.fire.x === Math.round((A.x + 1.23456) * 1000) / 1000 && f1.fire.left > 8 && f1.fire.left <= 9,
       "a campfire reaches everyone with its id, rounded position, seconds left, ref and the builder's id");
assert((await ann.next(isFire(f1.fire.id))).ref === 1, "the builder gets the fire too");
ann.say({ t: "fire_build", ref: 2, x: A.x, y: A.y, z: A.z + 1 });
assert((await ann.next((m) => m.t === "fire_denied")).ref === 2, "building again straight away is refused");
await pause(550);
ann.say({ t: "fire_build", ref: 3, x: A.x, y: A.y, z: A.z + 1 });
const f2 = await ann.next(isFire());
await pause(550);
ann.say({ t: "fire_build", ref: 4, x: A.x + 5.5, y: A.y, z: A.z });   // in building reach, out of cooking reach
const f3 = await ann.next(isFire());
await pause(550);
ann.say({ t: "fire_build", ref: 5, x: A.x - 1, y: A.y, z: A.z });
const out1 = await ben.next((m) => m.t === "fire_out");
await ann.next((m) => m.t === "fire_out" && m.id === out1.id);
const f4 = await ann.next(isFire());
assert(out1.id === f1.fire.id && f4.ref === 5, "a fourth fire of the same player puts out their oldest");
await pause(550);
ann.say({ t: "fire_build", ref: 6, x: A.x, y: A.y, z: A.z - 1 });
const broke = await ann.next((m) => m.t === "fire_denied");
assert(broke.ref === 6 && /firewood/.test(broke.why), "the 12 firewood the ledger allows built 4 fires; the fifth is refused");
assert(await ben.none((m) => m.t === "fire" && m.ref === 6), "a refused fire reaches no one");

// ---- The world limit (CAMP_LIMIT 4) ----
ben.say({ t: "fire_build", ref: 1, x: B.x, y: B.y, z: B.z + 1 });
const b1 = await ann.next(isFire());
assert(b1.by === bw.id, "another player builds their own fire (4 in the world)");
await pause(550);
ben.say({ t: "fire_build", ref: 2, x: B.x, y: B.y, z: B.z - 1 });
const out2 = await ann.next((m) => m.t === "fire_out");
const b2 = await ann.next(isFire());
assert(out2.id === f2.fire.id && b2.ref === 2, "past CAMP_LIMIT the world's oldest fire goes out");

// ---- Putting out ----
ben.say({ t: "fire_out", id: f4.fire.id });
assert(await ann.none((m) => m.t === "fire_out" && m.id === f4.fire.id), "only the builder can put a fire out");

// ---- Joining later ----
const cal = await guest("Cal");
cal.say({ t: "join", server: aw.server.id });
const snap = await cal.next((m) => m.t === "fires");
const ids = snap.list.map((f) => f.id).sort().join();
assert(ids === [f3.fire.id, f4.fire.id, b1.fire.id, b2.fire.id].sort().join() && snap.list.every((f) => f.left > 0 && f.left <= 9 && Number.isFinite(f.x)),
       "a player who joins gets the burning fires with seconds left");

// ---- Cooking ----
await pause(1100);
ann.say({ t: "cook", fire: f3.fire.id });
const tooFar = await ann.next((m) => m.t === "cook_denied");
assert(tooFar.fire === f3.fire.id, "cooking on a fire more than 5 m away is refused");
ann.say({ t: "cook", fire: "zz9" });
assert((await ann.next((m) => m.t === "cook_denied")).fire === "zz9", "cooking on a fire that isn't there is refused");
ann.say({ t: "cook", fire: f4.fire.id });
ann.say({ t: "cook", fire: f4.fire.id });
ann.say({ t: "cook", fire: "c3_-2" });   // a fixed camp site: accepted unseen
assert(await ann.none((m) => m.t === "cook_denied"), "raw meat goes on a server fire and on a park camp site");
await pause(1100);
ann.say({ t: "cook", fire: f4.fire.id });
ann.say({ t: "cook", fire: f4.fire.id });
assert((await ann.next((m) => m.t === "cook_denied")).fire === f4.fire.id, "at most 4 pieces cook at once");
ann.say({ t: "cooked", fire: f4.fire.id });   // the 4th went on just now: too early for it, but the oldest is done
await pause(1100);
for (let i = 0; i < 5; i++) ann.say({ t: "cooked", fire: f4.fire.id });   // 3 more ready; the 5th has nothing
await pause(300);
// The ledger: 12 raw meat - 4 cooked = 8 left to drop; cooked meat 12 + 4 taken off the fire.
ann.say({ t: "drop", id: 34, a: 8, x: A.x, y: A.y, z: A.z, ref: 41 });
assert((await ben.next((m) => m.t === "item" && m.ref === 41)).item.a === 8, "cooking used 4 raw meat from the ledger (8 left)");
await pause(1100);
ann.say({ t: "cook", fire: f4.fire.id });
assert(/raw meat/.test((await ann.next((m) => m.t === "cook_denied")).why), "with no raw meat left, cooking is refused");
ann.say({ t: "drop", id: 35, a: 16, x: A.x, y: A.y, z: A.z, ref: 42 });
assert((await ben.next((m) => m.t === "item" && m.ref === 42)).item.a === 16, "4 cooked meat went into the ledger");
ann.say({ t: "drop", id: 35, a: 1, x: A.x, y: A.y, z: A.z, ref: 43 });
assert(await ben.none((m) => m.t === "item" && m.ref === 43), "and no more than 4 (the early and the empty takes gave nothing)");

// ---- Too early ----
const dee = await guest("Dee");
dee.say({ t: "join", server: aw.server.id });
const D = (await dee.next((m) => m.t === "welcome")).spawn;
await dee.next((m) => m.t === "fires");
dee.say({ t: "cook", fire: "c1_1" });
await pause(300);
dee.say({ t: "cooked", fire: "c1_1" });
await pause(300);
dee.say({ t: "drop", id: 35, a: 13, x: D.x, y: D.y, z: D.z, ref: 44 });
assert(await ben.none((m) => m.t === "item" && m.ref === 44), "meat taken off before it cooked gives nothing");

// ---- Putting out and burning down ----
ann.say({ t: "fire_out", id: f4.fire.id });
assert((await cal.next((m) => m.t === "fire_out")).id === f4.fire.id, "the builder puts their fire out and everyone hears");
const burnt = await cal.next((m) => m.t === "fire_out" && m.id === f3.fire.id, 9000);
assert(burnt.id === f3.fire.id, "a fire burns down after CAMP_FIRE_SECONDS and everyone hears");
await cal.next((m) => m.t === "fire_out" && m.id === b1.fire.id, 4000);
await cal.next((m) => m.t === "fire_out" && m.id === b2.fire.id, 4000);
const later = await guest("Eve");
later.say({ t: "join", server: aw.server.id });
assert((await later.next((m) => m.t === "fires")).list.length === 0, "burnt-down fires are not in the snapshot");

for (const c of [ann, ben, cal, dee, later]) c.ws.close();
proc.kill("SIGKILL");
console.log("All camp checks passed");
process.exit(0);
