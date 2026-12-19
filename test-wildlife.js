// Local checks for wildlife.js: claiming scared animals, state relay from the
// owner only with species speed limits, flocks losing a bird per blow, kills
// and respawns, dog bites (dogs only, owner only, in reach, not too often),
// release by hand and when the owner leaves, the join snapshot and bad ids.
import { spawn } from "node:child_process";
import WebSocket from "ws";
import * as odhash from "./odhash.js";
import { LOOT } from "./wildlife.js";

const PORT = 24000 + Math.floor(Math.random() * 1000);
const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_KEY: "k",
                                                             WILD_RESPAWN_SECONDS: "1" }, stdio: ["ignore", "pipe", "inherit"] });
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
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const guest = async (name) => { const c = client({ t: "hello", token: "guest:" + name, v: 2 }); c.lobby = await c.next((m) => m.t === "lobby"); return c; };

// ---- A server with two players ----
const ann = await guest("Ann");
const ben = await guest("Ben");
ann.say({ t: "create", name: "Zoo", access: "public" });
const aw = await ann.next((m) => m.t === "welcome");
const first = await ann.next((m) => m.t === "wilds");
assert(Array.isArray(first.list) && first.list.length === 0, "a new server sends an empty wilds snapshot");
ben.say({ t: "join", server: aw.server.id });
const bw = await ben.next((m) => m.t === "welcome");
await ben.next((m) => m.t === "wilds");
const A = aw.spawn, B = bw.spawn;

// ---- Bad ids and species ----
ann.say({ t: "wild_claim", id: "bad id!", s: 4, x: A.x, y: A.y, z: A.z, h: 0 });
ann.say({ t: "wild_claim", id: "x".repeat(49), s: 4, x: A.x, y: A.y, z: A.z, h: 0 });
assert(await ann.none((m) => m.t === "wild_own"), "ids that are too long or have other characters are refused");
ann.say({ t: "wild_claim", id: "w1_0_0_9", s: 9, x: A.x, y: A.y, z: A.z, h: 0 });
assert((await ann.next((m) => m.t === "wild_own")).owner === null, "a claim with an unknown species makes no record");

// ---- Claiming a deer ----
ann.say({ t: "wild_claim", id: "w1_2_3_0", s: 4, max: 999, x: A.x + 2, y: A.y, z: A.z, h: 0 });
const own = await ben.next((m) => m.t === "wild_own");
assert(own.id === "w1_2_3_0" && own.owner === aw.id, "a claim on a free animal is granted and announced to everyone");
await ann.next((m) => m.t === "wild_own");
ben.say({ t: "wild_claim", id: "w1_2_3_0", s: 4, x: B.x, y: B.y, z: B.z, h: 0 });
assert((await ben.next((m) => m.t === "wild_own")).owner === aw.id, "a claim on someone else's animal is refused with the current owner");

// ---- State relay and speed ----
await pause(200);
ann.say({ t: "wild_state", id: "w1_2_3_0", x: A.x + 3.5, y: A.y, z: A.z, h: 90.12345, m: 2 });
const st = await ben.next((m) => m.t === "wild_state");
assert(st.id === "w1_2_3_0" && st.x === Math.round((A.x + 3.5) * 1000) / 1000 && st.h === 90.123 && st.m === 2, "the owner's state reaches the others, rounded");
assert(await ann.none((m) => m.t === "wild_state"), "the owner doesn't get its own state back");
ben.say({ t: "wild_state", id: "w1_2_3_0", x: B.x, y: B.y, z: B.z, h: 0, m: 2 });
assert(await ann.none((m) => m.t === "wild_state"), "state from anyone but the owner is ignored");
ann.say({ t: "wild_state", id: "w1_2_3_0", x: A.x + 60, y: A.y, z: A.z, h: 0, m: 2 });
assert(await ben.none((m) => m.t === "wild_state"), "a deer faster than its species allows is not relayed");

// ---- Release ----
ann.say({ t: "wild_release", id: "w1_2_3_0" });
assert((await ben.next((m) => m.t === "wild_release")).id === "w1_2_3_0", "the owner can hand the animal back to its path");
ben.say({ t: "wild_claim", id: "w1_2_3_0", s: 4, x: A.x + 3.5, y: A.y, z: A.z, h: 0 });
assert((await ann.next((m) => m.t === "wild_own")).owner === bw.id, "a released animal can be claimed by someone else");
await ben.next((m) => m.t === "wild_own");

// ---- Hurting a deer to death and its respawn ----
ann.say({ t: "wild_hit", id: "w1_2_3_0", s: 4, k: 2 });
const h1 = await ben.next((m) => m.t === "wild_hp");
assert(h1.hp === 35 && h1.max === 60 && h1.by === aw.id, "a hatchet costs a deer 25 of its 60 (max from the species, not the claim)");
ann.say({ t: "wild_hit", id: "w1_2_3_0", s: 4, k: 2 });
assert(await ben.none((m) => m.t === "wild_hp"), "blows faster than a swing are refused");
await pause(420);
ann.say({ t: "wild_hit", id: "w1_2_3_0", s: 4, k: 2 });
await ben.next((m) => m.t === "wild_hp");
await pause(420);
ann.say({ t: "wild_hit", id: "w1_2_3_0", s: 4, k: 2 });
const h3 = await ben.next((m) => m.t === "wild_hp");
const dn = await ben.next((m) => m.t === "wild_down");
assert(h3.hp === 0 && dn.id === "w1_2_3_0" && dn.by === aw.id && dn.byName === "Ann", "the third blow kills it and everyone hears");
// ---- Its loot: 3 raw meat and a hide as ground items where it was last seen ----
const meat = await ben.next((m) => m.t === "item" && m.item.id === 34);
const hide = await ben.next((m) => m.t === "item" && m.item.id === 36);
assert(meat.item.a === 3 && meat.item.h === odhash.generate("food/raw_meat") && meat.by === aw.id && /^i[0-9a-z]+$/.test(meat.item.n),
       "a dead deer drops one stack of 3 raw meat (with its ODHash id), credited to the killer");
assert(hide.item.a === 1 && hide.item.h === odhash.generate("item/animal_hide") && hide.by === aw.id, "and one animal hide");
assert(Math.abs(meat.item.x - (A.x + 3.5)) < 0.6 && Math.abs(meat.item.z - A.z) < 0.6 && Math.abs(hide.item.x - (A.x + 3.5)) < 0.6,
       "the loot lies where the deer was last seen");
await ann.next((m) => m.t === "item" && m.item.id === 34);
await ann.next((m) => m.t === "item" && m.item.id === 36);
ann.say({ t: "take", n: hide.item.n });
assert((await ann.next((m) => m.t === "took")).n === hide.item.n, "the loot can be picked up like any ground item");
assert((await ben.next((m) => m.t === "item_gone")).n === hide.item.n, "and is gone for everyone else");
assert(LOOT.deer.join() === "34,3,36,1" && LOOT.pigeons.join() === "34,1" && !LOOT.sparrows.length && !LOOT.dog.length && !LOOT.cat.length,
       "the loot table: deer 3 meat + hide, pigeons 1 meat, sparrows, dogs and cats nothing");
ben.say({ t: "wild_claim", id: "w1_2_3_0", s: 4, x: A.x, y: A.y, z: A.z, h: 0 });
assert((await ben.next((m) => m.t === "wild_own")).owner === null, "a dead animal can't be claimed");
assert((await ann.next((m) => m.t === "wild_up", 5000)).id === "w1_2_3_0", "it comes back after WILD_RESPAWN_SECONDS");

// ---- A flock: one bird per blow ----
await pause(420);
ann.say({ t: "wild_hit", id: "w1_0_1_1", s: 0, k: 2, max: 3 });
const f1 = await ben.next((m) => m.t === "wild_hp" && m.id === "w1_0_1_1");
assert(f1.hp === 2 && f1.max === 3, "a blow on a flock of 3 pigeons takes one bird, whatever the weapon");
assert((await ben.next((m) => m.t === "wild_own" && m.id === "w1_0_1_1")).owner === aw.id, "the hitter of a free animal drives it");
await pause(100);
ann.say({ t: "wild_hit", id: "w1_0_1_2", s: 1, k: 4, max: 99 });
const f2 = await ben.next((m) => m.t === "wild_hp" && m.id === "w1_0_1_2");
assert(f2.max === 8 && f2.hp === 7, "a flock's size is clamped to its species (8 sparrows)");

// ---- Dog bites ----
ben.say({ t: "wild_claim", id: "w1_5_5_0", s: 2, x: A.x + 1, y: A.y, z: A.z, h: 0 });
await ann.next((m) => m.t === "wild_own" && m.id === "w1_5_5_0");
ann.say({ t: "wild_bite", id: "w1_5_5_0", target: bw.id });
assert(await ben.none((m) => m.t === "wild_hurt"), "only the owner can report its dog's bites");
ben.say({ t: "wild_bite", id: "w1_0_1_1", target: aw.id });
assert(await ann.none((m) => m.t === "wild_hurt"), "birds don't bite (and not someone else's)");
ben.say({ t: "wild_bite", id: "w1_5_5_0", target: aw.id });
const bite = await ann.next((m) => m.t === "wild_hurt");
assert(bite.id === "w1_5_5_0" && bite.dmg === 6 && bite.hp === 94 && bite.name === "A stray dog", "a dog in reach bites for 6 with PvP off");
assert((await ben.next((m) => m.t === "hp" && m.id === aw.id)).hp === 94, "everyone else sees the new health");
ben.say({ t: "wild_bite", id: "w1_5_5_0", target: aw.id });
assert(await ann.none((m) => m.t === "wild_hurt", 300), "a dog can't bite again within a second");
ben.say({ t: "wild_state", id: "w1_5_5_0", x: A.x + 8, y: A.y, z: A.z, h: 0, m: 4 });
await ann.next((m) => m.t === "wild_state" && m.id === "w1_5_5_0");
await pause(800);
ben.say({ t: "wild_bite", id: "w1_5_5_0", target: aw.id });
assert(await ann.none((m) => m.t === "wild_hurt"), "a dog out of reach can't bite");

// ---- The owner leaving, and the join snapshot ----
ben.say({ t: "leave_server" });
const gone = await ann.next((m) => m.t === "wild_release" && m.id === "w1_5_5_0");
assert(gone.id === "w1_5_5_0", "an owner leaving hands its animals back");
const cal = await guest("Cal");
cal.say({ t: "join", server: aw.server.id });
const snap = await cal.next((m) => m.t === "wilds");
const flock = snap.list.find((n) => n.id === "w1_0_1_1");
const dog = snap.list.find((n) => n.id === "w1_5_5_0");
assert(snap.list.length === 3 && flock.hp === 2 && flock.max === 3 && flock.owner === aw.id && dog.owner === null && dog.max === 40 && Number.isFinite(dog.x),
       "a joining player gets the animal records");

// ---- Birds: a pigeon flock leaves one raw meat, sparrows nothing ----
await pause(450);
ann.say({ t: "wild_hit", id: "w1_7_7_0", s: 0, k: 2, max: 1 });
await cal.next((m) => m.t === "wild_down" && m.id === "w1_7_7_0");
const bird = await cal.next((m) => m.t === "item");
assert(bird.item.id === 34 && bird.item.a === 1 && bird.by === aw.id, "a downed pigeon flock drops 1 raw meat");
await pause(450);
ann.say({ t: "wild_hit", id: "w1_7_7_1", s: 1, k: 2, max: 1 });
await cal.next((m) => m.t === "wild_down" && m.id === "w1_7_7_1");
assert(await cal.none((m) => m.t === "item"), "downed sparrows drop nothing");

for (const c of [ann, ben, cal]) c.ws.close();
proc.kill("SIGKILL");
console.log("All wildlife checks passed");
process.exit(0);
