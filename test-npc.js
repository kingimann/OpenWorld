// Local checks for npc.js: claiming and owning NPCs, state relay from the
// owner only, hits down to a knockout and back up, NPC blows on players,
// release (by hand and when the owner leaves), the join snapshot, the shared
// clock and bad ids.
import { spawn } from "node:child_process";
import WebSocket from "ws";

const PORT = 23000 + Math.floor(Math.random() * 1000);
const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_KEY: "k",
                                                             NPC_RESPAWN_SECONDS: "1" }, stdio: ["ignore", "pipe", "inherit"] });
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
ann.say({ t: "create", name: "NPC town", access: "public" });
const aw = await ann.next((m) => m.t === "welcome");
const first = await ann.next((m) => m.t === "npcs");
assert(Array.isArray(first.list) && first.list.length === 0 && Number.isFinite(first.now), "a new server sends an empty npcs snapshot with the server clock");
ben.say({ t: "join", server: aw.server.id });
const bw = await ben.next((m) => m.t === "welcome");
await ben.next((m) => m.t === "npcs");
const A = aw.spawn, B = bw.spawn;

// ---- Clock and pong ----
ann.say({ t: "npc_clock", c: 5.5 });
const clk = await ann.next((m) => m.t === "npc_clock");
assert(clk.c === 5.5 && Math.abs(clk.now - Date.now()) < 2000, "npc_clock is answered with the server time");
ann.say({ t: "ping", c: 1 });
assert(Number.isFinite((await ann.next((m) => m.t === "pong")).now), "pong carries the server time");

// ---- Bad ids ----
ann.say({ t: "npc_claim", id: "bad id!", max: 50, x: A.x, y: A.y, z: A.z, h: 0 });
ann.say({ t: "npc_claim", id: "x".repeat(49), max: 50, x: A.x, y: A.y, z: A.z, h: 0 });
ann.say({ t: "npc_claim", id: 12, max: 50 });
assert(await ann.none((m) => m.t === "npc_own"), "ids that are too long or have other characters are refused");

// ---- Claiming ----
ann.say({ t: "npc_claim", id: "town/guard:1", max: 1000, x: A.x + 1, y: A.y, z: A.z, h: 0 });
const own = await ben.next((m) => m.t === "npc_own");
assert(own.id === "town/guard:1" && own.owner === aw.id, "a claim on a free NPC is granted and announced to everyone");
await ann.next((m) => m.t === "npc_own");
ben.say({ t: "npc_claim", id: "town/guard:1", max: 50, x: B.x, y: B.y, z: B.z, h: 0 });
const no = await ben.next((m) => m.t === "npc_own");
assert(no.owner === aw.id, "a claim on someone else's NPC is refused with the current owner");
assert(await ann.none((m) => m.t === "npc_own"), "only the asker hears about a refusal");

// ---- State relay ----
ann.say({ t: "npc_state", id: "town/guard:1", x: A.x + 1.5, y: A.y, z: A.z, h: 2.123456, mx: 0.5, my: 1, yw: 90, f: 3, r: 2, s: 4 });
const st = await ben.next((m) => m.t === "npc_state");
assert(st.id === "town/guard:1" && st.x === Math.round((A.x + 1.5) * 1000) / 1000 && st.h === 2.123 && st.mx === 0.5 && st.yw === 90 && st.f === 3 && st.r === 2 && st.s === 4,
       "the owner's state reaches the others, rounded");
assert(await ann.none((m) => m.t === "npc_state"), "the owner doesn't get its own state back");
ben.say({ t: "npc_state", id: "town/guard:1", x: B.x, y: B.y, z: B.z, h: 0, mx: 0, my: 0, yw: 0, f: 0, r: -1, s: 0 });
assert(await ann.none((m) => m.t === "npc_state"), "state from anyone but the owner is ignored");
ann.say({ t: "npc_state", id: "town/guard:1", x: A.x + 500, y: A.y, z: A.z, h: 0, mx: 0, my: 0, yw: 0, f: 0, r: -1, s: 0 });
assert(await ben.none((m) => m.t === "npc_state"), "a state faster than 14 m/s is not relayed");

// ---- Release ----
ann.say({ t: "npc_release", id: "town/guard:1", ph: 12.5 });
const rel = await ben.next((m) => m.t === "npc_release");
assert(rel.id === "town/guard:1" && rel.ph === 12.5, "the owner can hand the NPC back to its route at a phase");
ben.say({ t: "npc_claim", id: "town/guard:1", max: 50, x: A.x + 1.5, y: A.y, z: A.z, h: 0 });
assert((await ann.next((m) => m.t === "npc_own")).owner === bw.id, "a released NPC can be claimed by someone else");
await ben.next((m) => m.t === "npc_own");
await pause(3200);
ann.say({ t: "npc_claim", id: "town/guard:1", max: 50, x: A.x + 1.5, y: A.y, z: A.z, h: 0 });
assert((await ben.next((m) => m.t === "npc_own")).owner === aw.id, "an owner silent for over 3 s can be replaced");
await ann.next((m) => m.t === "npc_own");

// ---- Hits, knockout and getting back up ----
ben.say({ t: "npc_hit", id: "wild/deer", k: 0, max: 5 });
const h1 = await ann.next((m) => m.t === "npc_hp");
assert(h1.id === "wild/deer" && h1.hp === 12 && h1.max === 20 && h1.by === bw.id && h1.k === 0, "a punch on an unknown NPC makes a record (max clamped to 20) and costs 8");
assert((await ann.next((m) => m.t === "npc_own" && m.id === "wild/deer")).owner === bw.id, "the hitter of a free NPC becomes its owner");
ben.say({ t: "npc_hit", id: "wild/deer", k: 2 });
assert(await ann.none((m) => m.t === "npc_hp"), "hits faster than a swing are refused");
await pause(470);
ben.say({ t: "npc_hit", id: "wild/deer", k: 2 });
const h2 = await ann.next((m) => m.t === "npc_hp");
const dn = await ann.next((m) => m.t === "npc_down");
assert(h2.hp === 0 && dn.id === "wild/deer" && dn.by === bw.id && dn.byName === "Ben", "a hatchet takes it to zero and everyone hears it went down");
await pause(470);
ben.say({ t: "npc_hit", id: "wild/deer", k: 0 });
assert(await ann.none((m) => m.t === "npc_hp"), "a down NPC ignores hits");
ann.say({ t: "npc_claim", id: "wild/deer", max: 20, x: A.x, y: A.y, z: A.z, h: 0 });
assert((await ann.next((m) => m.t === "npc_own" && m.id === "wild/deer")).owner === null, "a down NPC can't be claimed");
const up = await ben.next((m) => m.t === "npc_up", 5000);
assert(up.id === "wild/deer", "a down NPC gets back up after NPC_RESPAWN_SECONDS");

// ---- Weapons on NPCs (weapons.js checks the drawn weapon, swing time and reach) ----
await pause(500);
ben.say({ t: "arm", w: "18d6904e45d13b94" });   // the machete, drawn
await pause(100);
ben.say({ t: "npc_hit", id: "wild/boar", k: 10, w: "18d6904e45d13b94", max: 100, x: B.x, y: B.y, z: B.z });   // machete
const mh = await ann.next((m) => m.t === "npc_hp" && m.id === "wild/boar");
assert(mh.hp === 70 && mh.k === 10, "a machete takes 30 off an NPC");
ben.say({ t: "npc_hit", id: "wild/boar", k: 10, w: "18d6904e45d13b94" });
assert(await ann.none((m) => m.t === "npc_hp" && m.id === "wild/boar"), "a second machete swing straight away is refused");
await pause(900);
ben.say({ t: "npc_hit", id: "wild/boar", k: 11, w: "4013a010fe11cbc5" });
assert(await ann.none((m) => m.t === "npc_hp" && m.id === "wild/boar"), "a shot with no shot message before it deals nothing");
ben.say({ t: "npc_hit", id: "wild/boar", k: 10, w: "4013a010fe11cbc5" });
assert(await ann.none((m) => m.t === "npc_hp" && m.id === "wild/boar"), "a pistol isn't a melee weapon");

// ---- NPC blows on players (PvP off) ----
ann.say({ t: "npc_claim", id: "camp/bandit", max: 80, x: B.x + 1, y: B.y, z: B.z, h: 0 });
await ben.next((m) => m.t === "npc_own" && m.id === "camp/bandit");
ben.say({ t: "hp", hp: 20 });
await ann.next((m) => m.t === "hp" && m.id === bw.id && m.hp === 20);
ben.say({ t: "npc_strike", id: "camp/bandit", target: aw.id, k: 2, name: "x" });
assert(await ann.none((m) => m.t === "npc_hurt"), "only the owner can report its NPC's blows");
ann.say({ t: "npc_strike", id: "camp/bandit", target: bw.id, k: 2, name: "Bandit <Bo>" });
const hurt = await ben.next((m) => m.t === "npc_hurt");
assert(hurt.id === "camp/bandit" && hurt.name === "Bandit Bo" && hurt.dmg === 18 && hurt.k === 2 && hurt.hp === 2, "an NPC blow hurts the player even with PvP off (20 - 18)");
assert((await ann.next((m) => m.t === "hp" && m.id === bw.id)).hp === 2, "everyone else sees the new health");
ann.say({ t: "npc_strike", id: "camp/bandit", target: bw.id, k: 0, name: "Bandit Bo" });
assert(await ben.none((m) => m.t === "npc_hurt", 300), "an NPC can't strike again within 600 ms");
await pause(350);
ann.say({ t: "npc_strike", id: "camp/bandit", target: bw.id, k: 0, name: "Bandit Bo" });
assert((await ben.next((m) => m.t === "npc_hurt")).hp === 0, "the next blow takes the player to zero");
const ko = await ann.next((m) => m.t === "downed");
assert(ko.id === bw.id && ko.by === "" && ko.byName === "Bandit Bo", "the player is knocked out by the NPC");
ben.say({ t: "respawn" });
await ann.next((m) => m.t === "hp" && m.id === bw.id && m.hp === 100, 8000);   // the respawn waits out the death time (play.js DEAD_MS)

// ---- The owner leaving, and the join snapshot ----
// Quiet owners have already returned their NPCs to route, without needing a claim.
await ben.next(m => m.t === "npc_release" && m.id === "town/guard:1", 6000);
await ben.next(m => m.t === "npc_release" && m.id === "camp/bandit", 6000);
for (const [id, p] of [["town/guard:1", A], ["camp/bandit", B]]) {
  ann.say({ t: "npc_claim", id, x: p.x, y: p.y, z: p.z });
  await ben.next(m => m.t === "npc_own" && m.id === id && m.owner === aw.id);
}
ann.say({ t: "npc_state", id: "camp/bandit", x: B.x, y: B.y, z: B.z, ph: 8.75 });
await ben.next(m => m.t === "npc_state" && m.id === "camp/bandit");
ann.say({ t: "leave_server" });
const gone = await ben.next((m) => m.t === "npc_release" && m.id === "town/guard:1");
const gone2 = await ben.next((m) => m.t === "npc_release" && m.id === "camp/bandit");
assert(gone2.ph === 8.75, "an owner leaving preserves the latest approach to the route");
assert([gone.id, gone2.id].sort().join() === "camp/bandit,town/guard:1" && gone.ph !== undefined, "an owner leaving hands its NPCs back to their routes");
const cal = await guest("Cal");
cal.say({ t: "join", server: aw.server.id });
const snap = await cal.next((m) => m.t === "npcs");
const guard = snap.list.find((n) => n.id === "town/guard:1");
assert(snap.list.filter((n) => n.id !== "wild/boar").length === 2 && guard.owner === null && guard.ph === 12.5 && guard.max === 300 && guard.hp === 300 && !guard.down && Number.isFinite(guard.x),
       "a joining player gets the NPC records");

// ---- Vehicle impact (PvP off), with a second player observing ----
const cw = await cal.next(m => m.t === "welcome");
const origin = { x: cw.spawn.x, y: cw.spawn.y, z: cw.spawn.z };
const car = { id: "npc_car", k: 0, seat: 0, ...origin };
cal.say({ t: "veh_key", op: "take", ...car });
cal.say({ t: "veh_enter", ...car });
await ben.next(m => m.t === "veh_enter" && m.id === car.id);
const run = { t: "veh_hit", id: car.id, npc: "-2_4/w0", max: 1, ...origin, x: origin.x + 2 };
const impact = m => m.t === "npc_hp" && m.k === 12;
async function drive(offset, speed) {
  await pause(80);
  cal.say({ t: "veh", id: car.id, ...origin, x: origin.x + offset, vx: speed, vz: 0 });
  await ben.next(m => m.t === "veh" && m.id === car.id);
}
await drive(0, 30);
cal.say(run);
assert(await ben.none(impact, 120), "a parked car cannot cause damage just by reporting velocity");
await drive(.25, 2.49);
cal.say(run);
assert(await ben.none(impact, 120), "a car just below 2.5 m/s cannot damage an NPC");
await drive(.6, 2.5);
cal.say({ ...run, npc: "5_-1/p1" });
for (const peer of [cal, ben]) {
  const h = await peer.next(impact);
  assert(h.id === "5_-1/p1" && h.hp === 54 && h.vx === 2.5 && h.vz === 0,
         "both players see a pedestrian knockdown at exactly 2.5 m/s");
}
ben.say({ t: "npc_claim", id: "traffic/remote", ...origin, x: origin.x + 80 });
await cal.next(m => m.t === "npc_own" && m.id === "traffic/remote");
await drive(1.75, 10);
ben.say(run);
cal.say({ ...run, x: origin.x + 100 });
cal.say({ ...run, npc: "traffic/remote" });
cal.say({ ...run, npc: "bad id!" });
cal.say({ ...run, npc: "traffic/missing", x: undefined });
assert(await ben.none(impact, 150), "reject non-drivers, distant contacts, spoofed known positions, bad IDs and missing coordinates");
cal.say({ ...run, dmg: 999, vx: -100 });
for (const peer of [cal, ben]) {
  const h = await peer.next(impact);
  assert(h.id === run.npc && h.hp === 85 && h.max === 100 && h.by === cw.id && h.vx === 10 && h.vz === 0,
         "both players see the driver's server-calculated damage and impulse");
}
cal.say(run);
assert(await ben.none(impact, 150), "a repeated contact on the same NPC is ignored during cooldown");
cal.say({ t: "npc_claim", id: "traffic/fatal", max: 20, ...origin, x: origin.x + 4.2 });
await ben.next(m => m.t === "npc_own" && m.id === "traffic/fatal");
await drive(4, 22);
cal.say({ ...run, npc: "traffic/fatal", max: 300, x: origin.x + 4.2 });
const fatal = await ben.next(impact);
const down = await ben.next(m => m.t === "npc_down" && m.id === "traffic/fatal");
assert(fatal.hp === 0 && down.by === cw.id && down.byName === "Cal", "a fatal impact uses the normal NPC knockout path");
await pause(1050);
cal.say({ ...run, npc: "5_-1/p2" });
assert(await ben.none(impact, 150), "stale vehicle motion cannot keep injuring NPCs");
await drive(5, 10);
cal.say({ ...run, npc: run.npc, x: origin.x + 4 });
assert(await ben.none(impact, 150), "a stale owned NPC must receive fresh movement before another contact");

// A rollback facing +X, backing up towards -X. Its deck reaches well beyond
// the sedan range, but the same distance sideways or in front is not a hit.
cal.say({ t: "veh_exit", id: car.id });
await ben.next(m => m.t === "veh_exit" && m.id === car.id);
const truck = { id: "npc_deck", k: 16, seat: 0, ...origin, ry: 90 };
cal.say({ t: "veh_key", op: "take", ...truck });
cal.say({ t: "veh_enter", ...truck });
await ben.next(m => m.t === "veh_enter" && m.id === truck.id);
await pause(90);
const cab = { ...origin, x: origin.x - 1.2 };
cal.say({ t: "veh", id: truck.id, ...cab, qx: 0, qy: Math.SQRT1_2, qz: 0, qw: Math.SQRT1_2, vx: -8, vz: 0 });
await ben.next(m => m.t === "veh" && m.id === truck.id);
const rear = { t: "veh_hit", id: truck.id, npc: "5_-1/p3", ...cab, x: cab.x - 6.9 };
ben.say({ t: "npc_claim", id: "traffic/side", ...cab, z: cab.z + 2.25 });
await cal.next(m => m.t === "npc_own" && m.id === "traffic/side");
cal.say({ ...rear, x: cab.x, z: cab.z + 6.9 });
cal.say({ ...rear, x: cab.x + 6.9 });
cal.say({ ...rear, x: cab.x - 8 });
cal.say({ ...rear, npc: "traffic/side", ...cab });
assert(await ben.none(impact, 150), "a rollback rejects off-axis, front, too-far rear and forged tracked contacts");
cal.say(rear);
for (const peer of [cal, ben]) {
  const h = await peer.next(m => impact(m) && m.id === rear.npc);
  assert(h.hp === 47 && h.by === cw.id && h.vx === -8 && h.vz === 0,
         "both players see a reversing rollback strike a pedestrian at its rear deck");
}

// Abrupt disconnect also releases control. Re-claiming an owned NPC cannot
// move it, and no reporter can strike after its position expires.
const runner = "town/runner";
cal.say({ t: "npc_claim", id: runner, ...origin });
await ben.next(m => m.t === "npc_own" && m.id === runner);
cal.say({ t: "npc_claim", id: runner, ...origin, x: origin.x + 200 });
cal.say({ t: "npc_state", id: runner, ...origin, ph: 14.25 });
await ben.next(m => m.t === "npc_state" && m.id === runner);
cal.ws.terminate();
const released = await ben.next(m => m.t === "npc_release" && m.id === runner);
assert(released.ph === 14.25, "disconnected owner leaves the accepted position and route phase intact");
await pause(5100);
ben.say({ t: "npc_hit", id: runner, k: 0 });
ben.say({ t: "npc_hit", id: runner, k: 0, ...origin, x: origin.x + 300 });
assert(await ben.none(m => m.t === "npc_hp" && m.id === runner), "stale targets require plausible contact positions");
ben.say({ t: "npc_hit", id: runner, k: 0, x: B.x, y: B.y, z: B.z });
assert((await ben.next(m => m.t === "npc_hp" && m.id === runner)).hp === 92, "nearby contact resumes a stale NPC without changing its health history");
for (const c of [ann, ben]) c.ws.close();
proc.kill("SIGKILL");
console.log("All NPC checks passed");
process.exit(0);
