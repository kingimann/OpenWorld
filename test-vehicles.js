// Local checks for vehicles.js: seats (enter, refusals, exit), driving reports
// relayed to the others, the vehicle speed check and veh_fix, health and fuel
// that only go down, seats freed on knock-down, respawn and disconnect,
// veh_all on arrival, the per-server cap and the raised player speed limit
// while seated. Then (v2) the horn, run-overs (veh_hit, applied to the health
// the server keeps through play.damage) and empty vehicles pushed by players
// on foot. Round 3: van/police/bicycle seats, the siren (sr), pushes by a
// driver, veh_fuel and veh_repair (veh_state).
import { spawn } from "node:child_process";
import WebSocket from "ws";

const procs = [];
// A thrown timeout should not leave this test's two local servers running.
process.once("exit", () => {
  for (const p of procs) if (p.exitCode === null && !p.killed) p.kill("SIGKILL");
});
async function start(port, env) {
  const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(port), ALLOW_GUESTS: "1", SUPABASE_URL: "", SUPABASE_KEY: "", ...env },
                                                       stdio: ["ignore", "pipe", "inherit"] });
  procs.push(proc);
  proc.log = "";
  proc.stdout.on("data", (d) => { proc.log += d; });
  await new Promise((ok) => proc.stdout.on("data", (d) => { if (process.env.SHOWLOG) process.stderr.write("[srv] " + d); if (String(d).includes("Listening")) ok(); }));
  return proc;
}
const PORT = 23000 + Math.floor(Math.random() * 1000);
await start(PORT, { VEH_LIMIT: "2" });

function client(first, port = PORT) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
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
  const clear = () => { inbox.length = 0; };   // forget messages nobody waited for
  return { ws, next, none, say, clear };
}
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); for (const p of procs) p.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function player(name, room = "garage") {
  const c = client({ t: "hello", token: "guest:" + name, room });
  c.welcome = await c.next((m) => m.t === "welcome");
  c.all = await c.next((m) => m.t === "veh_all");
  c.id = c.welcome.id;
  c.at = { ...c.welcome.spawn };
  c.joinedAt = Date.now();
  return c;
}
const moveTo = (c, p) => { c.at = { ...p }; c.say({ t: "s", x: p.x, y: p.y, z: p.z, h: 0 }); };
const close = (a, b) => Math.abs(a - b) < 0.002;   // the server rounds positions to millimetres
const isVeh = (t, id, pid) => (m) => m.t === t && m.id === id && (!pid || m.pid === pid);

// ---- Arriving and seats ----
const ann = await player("Ann");
const ben = await player("Ben");
const cal = await player("Cal");
assert(Array.isArray(ann.all.list) && ann.all.list.length === 0, "veh_all comes right after the welcome (empty at first)");

const health = await (await fetch(`http://127.0.0.1:${PORT}/health`)).json();
assert(health.vehicleFleet === 4 && health.vehicleStorage === 1 && [ann, ben, cal].every(c => c.welcome.vehicleFleet === 4 && c.welcome.vehicleStorage === 1),
       "health and all clients' welcome packets advertise the vehicle fleet");

const V = "p1_2_0";
const v0 = { x: ann.at.x + 2, y: ann.at.y, z: ann.at.z };
ann.say({ t: "veh_key", op: "take", id: V, k: 0, ...v0, ry: 90 });
ann.say({ t: "veh_enter", id: V, k: 0, seat: 0, ...v0, ry: 90 });
const inA = await ann.next(isVeh("veh_enter", V));
const inB = await ben.next(isVeh("veh_enter", V));
assert(inA.pid === ann.id && inA.n === ann.welcome.yourNetId && inA.seat === 0 && inA.k === 0, "entering is broadcast to the sender with pid and n");
assert(inB.pid === ann.id && Math.abs(inB.x - v0.x) < 0.01 && Math.abs(inB.qy - Math.SQRT1_2) < 0.001 && Math.abs(inB.qw - Math.SQRT1_2) < 0.001,
       "the others see the vehicle where the first rider saw it, turned by ry");

moveTo(ben, v0);   // still inside the arrival grace: any move is accepted
await pause(100);
ben.say({ t: "veh_enter", id: V, k: 0, seat: 0, ...v0 });
assert(/taken/.test((await ben.next(isVeh("veh_deny", V))).msg), "a taken seat is refused");
assert(await ann.none((m) => m.t === "veh_enter"), "a refusal goes to the sender only");
ben.say({ t: "veh_enter", id: "far1", k: 1, seat: 0, x: v0.x + 50, y: v0.y, z: v0.z });
assert(/far/.test((await ben.next(isVeh("veh_deny", "far1"))).msg), "a vehicle more than 7 m away is refused");
ben.say({ t: "veh_enter", id: V, k: 0, seat: 4, ...v0 });
assert(!!(await ben.next(isVeh("veh_deny", V))), "a seat the kind does not have is refused");
ben.say({ t: "veh_enter", id: V, k: 2, seat: 1, ...v0 });
assert(!!(await ben.next(isVeh("veh_deny", V))), "the wrong kind for a known vehicle is refused");
ben.say({ t: "veh_enter", id: "bad id!", k: 0, seat: 0, ...v0 });
assert(!!(await ben.next((m) => m.t === "veh_deny")), "a malformed id is refused");
ben.say({ t: "veh_enter", id: V, k: 0, seat: 1, ...v0 });
const benIn = await ann.next(isVeh("veh_enter", V));
assert(benIn.pid === ben.id && benIn.seat === 1, "a passenger takes a free seat");
ann.say({ t: "veh_enter", id: "p9_9_1", k: 2, seat: 0, ...v0 });
assert(/already/.test((await ann.next(isVeh("veh_deny", "p9_9_1"))).msg), "a seated player cannot take a second seat");

const lobby = client({ t: "hello", token: "guest:Lou" });
await lobby.next((m) => m.t === "lobby");
lobby.say({ t: "veh_enter", id: V, k: 0, seat: 2, ...v0 });
assert(!!(await lobby.next(isVeh("veh_deny", V))), "players outside a server are refused");
lobby.ws.close();

// ---- Driving ----
await pause(200);
const step = { t: "veh", id: V, x: v0.x + 5, y: v0.y, z: v0.z, qx: 0, qy: 0, qz: 0, qw: 1, vx: 10, vy: 0, vz: 0, s: 0.5, g: 1, b: 0, e: 1, l: 1, hp: 100, fu: 90 };
ann.say(step);
const seen = await ben.next(isVeh("veh", V));
assert(seen.pid === ann.id && close(seen.x, step.x) && seen.vx === 10 && seen.s === 0.5 && seen.g === 1 && seen.e === 1 && seen.l === 1 && seen.fu === 90,
       "the driver's report is relayed to the others with pid");
assert(await ann.none(isVeh("veh", V), 200), "the driver does not get their own report back");
await pause(100);
for (const [l, expected] of [[2, 2], [17, 2], [0, 0], [1, 1]]) {
  ann.say({ ...step, l });
  const lamps = await ben.next(isVeh("veh", V));
  assert(lamps.l === expected, `vehicle headlight mode ${l} relays as ${expected}`);
  await pause(100);
}
ben.say({ ...step, l: 2, x: v0.x + 6 });
assert(await ann.none(isVeh("veh", V)), "passengers cannot drive");

ann.say({ ...step, x: v0.x + 500 });
const fix = await ann.next(isVeh("veh_fix", V));
assert(close(fix.x, step.x) && fix.qw === 1, "an impossible move is refused with veh_fix (the last accepted pose)");
assert(await ben.none(isVeh("veh", V)), "an impossible move is not relayed");

await pause(100);
ann.say({ ...step, hp: 80, fu: 85 });
assert((await ben.next(isVeh("veh", V))).hp === 80, "damage is relayed");
await pause(100);
ann.say({ ...step, hp: 95, fu: 100, x: null });
const healed = await ben.next(isVeh("veh", V));
assert(healed.hp === 80 && healed.fu === 85, "health and fuel cannot go back up");
assert(close(healed.x, step.x), "a missing number keeps the last value");

// ---- Player movement while seated ----
await pause(Math.max(0, ann.joinedAt + 3200 - Date.now()) + 1000);   // past the arrival grace
const far = { x: ann.at.x + 20, y: ann.at.y, z: ann.at.z };
moveTo(ann, far);
assert(!!(await ben.next((m) => m.t === "s" && m.id === ann.id && close(m.x, far.x))), "a seated player may move at vehicle speed");
moveTo(cal, { x: cal.at.x + 20, y: cal.at.y, z: cal.at.z });
assert(await ben.none((m) => m.t === "s" && m.id === cal.id), "a player on foot still has the normal speed limit");

// ---- Leaving the seat ----
ann.say({ t: "veh_exit", id: V });
const out = await ben.next(isVeh("veh_exit", V));
assert(out.pid === ann.id && out.seat === 0 && out.n === ann.welcome.yourNetId, "leaving a seat is broadcast with seat, pid and n");
await pause(1000);
const farther = { x: ann.at.x + 20, y: ann.at.y, z: ann.at.z };
moveTo(ann, farther);
assert(!!(await ben.next((m) => m.t === "s" && m.id === ann.id && close(m.x, farther.x))), "the raised limit lasts a few seconds after getting out");

// Knock-down: with server-side combat (play.js PR 5) the client cannot set hp 0; the game sends veh_exit itself when knocked out.
ben.say({ t: "veh_exit", id: V });
await ann.next(isVeh("veh_exit", V, ben.id));

// ---- Arriving later, disconnecting, respawning ----
const dee = await player("Dee");
const known = dee.all.list.find((v) => v.id === V);
assert(known && known.k === 0 && close(known.x, step.x) && known.hp === 80 && known.fu === 85 && known.e === 0 && known.seats.length === 4 && known.seats.every((s) => s === ""),
       "veh_all tells a new arrival about driven vehicles");
// Random spawn offsets can put the newcomer more than 12 m from the car.
// Approach in two legal steps before testing key transfer and seat ownership.
moveTo(dee, { x: (dee.at.x + step.x)/2, y: step.y, z: (dee.at.z + step.z)/2 });
await pause(1100);
moveTo(dee, { x: step.x, y: step.y, z: step.z });
await pause(100);
moveTo(ann, { x: step.x, y: step.y, z: step.z });
ann.say({ t: "veh_key", op: "return", id: V, k: 0 });
await dee.next(m => m.t === "veh_key" && m.id === V && m.holder === "");
dee.say({ t: "veh_key", op: "take", id: V, k: 0, x: step.x, y: step.y, z: step.z });
dee.say({ t: "veh_enter", id: V, k: 0, seat: 0, x: 0, y: 0, z: 0 });
assert(!!(await ann.next(isVeh("veh_enter", V, dee.id))), "the server keeps the vehicle's place, not the newcomer's");
dee.ws.close();
const dropped = await ann.next(isVeh("veh_exit", V, dee.id));
assert(dropped.pid === dee.id && dropped.seat === 0, "a disconnect frees the seat");

ben.say({ t: "veh_enter", id: V, k: 0, seat: 2, ...v0 });   // Ben stood at v0; the car is 5 m on
assert(!!(await ann.next(isVeh("veh_enter", V, ben.id))), "the passenger gets back in");
ben.say({ t: "respawn" });
const respawned = await ann.next(isVeh("veh_exit", V, ben.id));
assert(respawned.pid === ben.id && respawned.seat === 2, "a respawn frees the seat");

// ---- The cap per server (VEH_LIMIT=2): the oldest empty vehicle goes ----
const near = { ...cal.welcome.spawn };   // his jump was refused
cal.say({ t: "veh_key", op: "take", id: "p2", k: 2, ...near });
cal.say({ t: "veh_enter", id: "p2", k: 2, seat: 0, ...near });
await ann.next(isVeh("veh_enter", "p2"));
cal.say({ t: "veh_exit", id: "p2" });
await ann.next(isVeh("veh_exit", "p2"));
cal.say({ t: "veh_key", op: "take", id: "p3", k: 1, ...near });
cal.say({ t: "veh_enter", id: "p3", k: 1, seat: 0, ...near });
await ann.next(isVeh("veh_enter", "p3"));
const eve = await player("Eve");
assert(eve.all.list.map((v) => v.id).sort().join() === "p2,p3", "past VEH_LIMIT the oldest empty vehicle is dropped");
const p3 = eve.all.list.find((v) => v.id === "p3");
assert(p3.seats[0] === cal.id && p3.seats.length === 2, "veh_all lists who sits where");

for (const c of [ann, ben, cal, eve]) c.ws.close();

// ==== v2: horn, run-overs, pushed empty vehicles ====
// A second server where movement on foot is not limited (players are placed
// freely) and PvP is switched by the owner of a player-made server.
const PORT2 = PORT + 1000;
const srv2 = await start(PORT2, { AC_SPEED: "1000", AC_CLIMB: "1000" });
async function joiner(name, server) {
  const c = client({ t: "hello", token: "guest:" + name }, PORT2);
  await c.next((m) => m.t === "lobby");
  // All fourteen named participants share one arena, including reservations
  // for recent disconnects. The default eight slots can fill before Quin joins.
  c.say(server ? { t: "join", server } : { t: "create", name: "Arena", access: "public", max: 14 });
  c.welcome = await c.next((m) => m.t === "welcome" || m.t === "join_failed");
  if (c.welcome.t !== "welcome") throw new Error(name + " could not join the arena: " + c.welcome.msg);
  c.all = await c.next((m) => m.t === "veh_all");
  c.id = c.welcome.id;
  return c;
}
const hal = await joiner("Hal");
const arena = hal.welcome.server.id;
const ivy = await joiner("Ivy", arena);
const jon = await joiner("Jon", arena);
const place = async (c, x, z) => { moveTo(c, { x, y: 0, z }); await pause(120); };
const report = async (c, id, x, z, extra = {}) => {
  await pause(60);   // reports closer than 40 ms are ignored
  c.say({ t: "veh", id, x, y: 0, z, qx: 0, qy: 0, qz: 0, qw: 1, vx: 0, vy: 0, vz: 0, ...extra });
};
const isHurt = (m) => m.t === "hurt";

await place(hal, 1, 0);
await place(ivy, 4, 0);
await place(jon, 0, 3);
hal.say({ t: "veh_key", op: "take", id: "c1", k: 0, x: 2, y: 0, z: 0 });
hal.say({ t: "veh_enter", id: "c1", k: 0, seat: 0, x: 2, y: 0, z: 0, ry: 0 });
await ivy.next(isVeh("veh_enter", "c1", hal.id));
await jon.next(isVeh("veh_enter", "c1", hal.id));
await report(hal, "c1", 2, 0, { vx: 10, hp: 90, fu: 80, e: 1, l: 1 });
await ivy.next(isVeh("veh", "c1"));

// ---- Horn ----
hal.say({ t: "veh_horn", id: "c1" });
const hornAt = Date.now();
hal.say({ t: "veh_horn", id: "c1" });
const honk = await ivy.next((m) => m.t === "veh_horn");
assert(honk.id === "c1" && honk.pid === hal.id && !!(await jon.next((m) => m.t === "veh_horn" && m.pid === hal.id)), "the driver's horn is relayed to the others with id and pid");
assert(await hal.none((m) => m.t === "veh_horn", 250), "the driver does not get their own horn back");
assert(await ivy.none((m) => m.t === "veh_horn", 100), "a second horn within 400 ms is dropped");
ivy.say({ t: "veh_horn", id: "c1" });
assert(await hal.none((m) => m.t === "veh_horn", 200) && await jon.none((m) => m.t === "veh_horn", 50), "someone who is not the driver cannot sound the horn");
await pause(Math.max(0, hornAt + 450 - Date.now()));
hal.say({ t: "veh_horn", id: "c1" });
assert((await ivy.next((m) => m.t === "veh_horn")).pid === hal.id, "after 400 ms the horn sounds again");

// ---- Run-overs ----
await report(hal, "c1", 1, 0);
await report(hal, "c1", 2, 0, { vx: 10 });
hal.say({ t: "veh_hit", id: "c1", pid: ivy.id });
assert(await ivy.none(isHurt), "no run-over damage while PvP is off");
hal.say({ t: "server_settings", pvp: true });
await ivy.next((m) => m.t === "server" && m.server.pvp);
await report(hal, "c1", 2, 0, { vx: 30 });
hal.say({ t: "veh_hit", id: "c1", pid: ivy.id });
assert(await ivy.none(isHurt), "stationary vehicles cannot cause impact damage");
await report(hal, "c1", 2.2, 0, { vx: 2, vz: 1 });
hal.say({ t: "veh_hit", id: "c1", pid: ivy.id });
assert(await ivy.none(isHurt), "a vehicle slower than 4 m/s does not hurt");
await report(hal, "c1", 1, 0);
await report(hal, "c1", 2, 0, { vx: 10 });
hal.say({ t: "veh_hit", id: "c1", pid: ivy.id });
let hitAt = Date.now();
const run = await ivy.next(isHurt);
assert(run.by === hal.id && run.name === "Hal" && run.k === 3 && run.dmg === 15 && run.hp === 85,
       "a car at 10 m/s hurts the player it ran into: hurt {by, name, dmg 15, k 3, hp 85} (server-side health)");
assert(!!(await jon.next((m) => m.t === "hp" && m.id === ivy.id && m.hp === 85)), "everyone else gets the target's new hp");
hal.say({ t: "veh_hit", id: "c1", pid: ivy.id });
assert(await ivy.none(isHurt, 300), "the same player is not hurt again within 800 ms");
await pause(Math.max(0, hitAt + 850 - Date.now()));
await report(hal, "c1", 1, 0);
await report(hal, "c1", 2, 0, { vx: 10 });
hal.say({ t: "veh_hit", id: "c1", pid: ivy.id });
hitAt = Date.now();
const again = await ivy.next(isHurt);
assert(again.dmg === 15 && again.hp === 70, "after the cooldown the same player can be hurt again (hp 70)");

await place(ivy, 20, 0);
await pause(Math.max(0, hitAt + 850 - Date.now()));
await report(hal, "c1", 1, 0);
await report(hal, "c1", 2, 0, { vx: 10 });
hal.say({ t: "veh_hit", id: "c1", pid: ivy.id });
assert(await ivy.none(isHurt), "a player too far from the vehicle is not hurt");
assert(srv2.log.includes("hitting a player with a vehicle"), "a run-over from too far is flagged by the anti-cheat (reach)");

await place(ivy, 4, 0);
await report(hal, "c1", 0, 0);
await report(hal, "c1", 3, 0, { vx: 30 });
await pause(1100);
hal.say({ t: "veh_hit", id: "c1", pid: ivy.id });
assert(await ivy.none(isHurt, 200), "the speed must come from a report of the last second");
await report(hal, "c1", 0, 0);
await report(hal, "c1", 3, 0, { vx: 30 });
hal.say({ t: "veh_hit", id: "c1", pid: ivy.id });
hitAt = Date.now();
const hard = await ivy.next(isHurt);
assert(hard.dmg === 40 && hard.hp === 30, "damage grows with speed up to 40 (hp 30)");

jon.say({ t: "veh_key", op: "take", id: "c2", k: 1, x: 0, y: 0, z: 4 });
jon.say({ t: "veh_enter", id: "c2", k: 1, seat: 0, x: 0, y: 0, z: 4 });
await hal.next(isVeh("veh_enter", "c2", jon.id));
await report(hal, "c1", 2, 0, { vx: 10 });
hal.say({ t: "veh_hit", id: "c1", pid: jon.id });
assert(await jon.none(isHurt), "a player seated in a vehicle cannot be run over");
jon.say({ t: "veh_exit", id: "c2" });
await hal.next(isVeh("veh_exit", "c2", jon.id));

hal.say({ t: "veh_exit", id: "c1" });
await ivy.next(isVeh("veh_exit", "c1", hal.id));
hal.say({ t: "veh_key", op: "take", id: "b1", k: 2, x: 2, y: 0, z: -1 });
hal.say({ t: "veh_enter", id: "b1", k: 2, seat: 0, x: 2, y: 0, z: -1 });
await ivy.next(isVeh("veh_enter", "b1", hal.id));
jon.say({ t: "veh_enter", id: "b1", k: 2, seat: 1, x: 2, y: 0, z: -1 });
await ivy.next(isVeh("veh_enter", "b1", jon.id));
await pause(Math.max(0, hitAt + 850 - Date.now()));
await report(hal, "b1", 3, -1, { vx: 10 });
jon.say({ t: "veh_hit", id: "b1", pid: ivy.id });
assert(await ivy.none(isHurt, 300), "a passenger cannot report a run-over");
hal.say({ t: "veh_hit", id: "b1", pid: ivy.id });
const bike = await ivy.next(isHurt);
assert(bike.dmg === 9 && bike.hp === 21, "a bike does 0.6 of the damage (9 at 10 m/s, hp 21)");
jon.say({ t: "veh_exit", id: "b1" });
await ivy.next(isVeh("veh_exit", "b1", jon.id));
hal.say({ t: "veh_exit", id: "b1" });
await ivy.next(isVeh("veh_exit", "b1", hal.id));

// ---- Pushed empty vehicles ----
for (const c of [hal, ivy, jon]) c.clear();   // the driving reports above
const isPush = (id, pid) => (m) => m.t === "veh" && m.id === id && m.push === 1 && (!pid || m.pid === pid);
await place(jon, 30, 0);
await report(jon, "c1", 2.5, 0, { vx: 1 });
assert(await ivy.none(isVeh("veh", "c1")), "a player more than 10 m away cannot push a vehicle");
await place(jon, 3, 1);
await report(jon, "c1", 2.5, 0, { vx: 1, hp: 5, fu: 5, e: 0, l: 0, s: 1, g: 1, b: 1 });
const pushed = await ivy.next(isPush("c1", jon.id));
assert(close(pushed.x, 2.5) && pushed.vx === 1 && pushed.k === 0, "a player on foot near an empty vehicle pushes it: veh with k, pid and push 1");
assert(pushed.hp === 90 && pushed.fu === 80 && pushed.e === 0 && pushed.l === 1 && pushed.s === 0 && pushed.g === 0 && pushed.b === 0,
       "a pusher cannot change hp, fuel, engine or lights; s, g, b are 0");
assert(!!(await hal.next(isPush("c1", jon.id))) && await jon.none(isVeh("veh", "c1"), 150), "the push is relayed to everyone but the pusher");
const pushAt = Date.now();
await report(ivy, "c1", 3, 0);
assert(await hal.none(isVeh("veh", "c1"), 300), "a second pusher is refused while the first is still pushing");
await pause(Math.max(0, pushAt + 1600 - Date.now()));
await report(ivy, "c1", 3, 0);
assert(close((await hal.next(isPush("c1", ivy.id))).x, 3), "after 1.5 s without a report another player takes over the push");

await report(ivy, "c1", 3.2, 0);
await hal.next(isPush("c1", ivy.id));
hal.say({ t: "veh_enter", id: "c1", k: 0, seat: 0, x: 0, y: 0, z: 0 });
await ivy.next(isVeh("veh_enter", "c1", hal.id));
await report(jon, "c1", 3.3, 0);
assert(await ivy.none(isVeh("veh", "c1"), 250), "nobody can push a vehicle that has a driver");
hal.say({ t: "veh_exit", id: "c1" });
await ivy.next(isVeh("veh_exit", "c1", hal.id));
await report(jon, "c1", 3.4, 0);
assert(close((await ivy.next(isPush("c1", jon.id))).x, 3.4), "a driver taking seat 0 clears the pusher");
await report(jon, "c1", 100, 0);
const pfix = await jon.next(isVeh("veh_fix", "c1"));
assert(close(pfix.x, 3.4) && await ivy.none(isVeh("veh", "c1"), 200), "an impossible push is refused with veh_fix");

await report(jon, "u1", 4, 2, { k: 2, qy: 1, qw: 0 });
const made = await ivy.next(isPush("u1", jon.id));
assert(made.k === 2 && close(made.x, 4) && close(made.z, 2) && made.qy === 1 && made.hp === 100 && made.fu === 100,
       "pushing an unknown vehicle creates it from the report (with its kind)");
await report(jon, "u2", 4, 2, { k: 6 });
await report(jon, "u3", 40, 0, { k: 0 });
assert(await ivy.none((m) => m.t === "veh" && (m.id === "u2" || m.id === "u3"), 300), "an unknown vehicle with a bad kind or far from the pusher is not created");
const kim = await joiner("Kim", arena);
const u1 = kim.all.list.find((v) => v.id === "u1");
const c1 = kim.all.list.find((v) => v.id === "c1");
assert(u1 && u1.k === 2 && u1.seats.length === 2 && u1.seats.every((x) => x === "") && !kim.all.list.some((v) => v.id === "u2" || v.id === "u3"),
       "veh_all lists a pushed vehicle with empty seats");
assert(c1 && close(c1.x, 3.4) && c1.hp === 90 && c1.fu === 80, "veh_all keeps the pushed position and the driver's hp and fuel");
jon.ws.close();
await ivy.next((m) => (m.t === "despawn" || m.t === "away") && m.id === jon.id);
await report(ivy, "u1", 4.5, 2);
assert(!!(await hal.next(isPush("u1", ivy.id))), "a pusher who leaves the server frees the vehicle at once");

// ---- A run-over to 0 knocks the player down (server-side health) ----
await place(kim, 5, 1);
hal.say({ t: "veh_enter", id: "c1", k: 0, seat: 0, x: 0, y: 0, z: 0 });
await kim.next(isVeh("veh_enter", "c1", hal.id));
let kimHp = 100;
for (let i = 0; i < 3; i++) {
  await report(hal, "c1", 1, 0);
  await report(hal, "c1", 4, 0, { vx: 30 });
  hal.say({ t: "veh_hit", id: "c1", pid: kim.id });
  kimHp = (await kim.next(isHurt)).hp;
  if (i < 2) await pause(850);
}
assert(kimHp === 0, "three run-overs at 30 m/s take 100 hp to 0");
const ko = await ivy.next((m) => m.t === "downed" && m.id === kim.id);
assert(ko.by === hal.id && ko.byName === "Hal", "a run-over to 0 knocks the player down (downed, by the driver)");
await pause(850);
await report(hal, "c1", 4, 0, { vx: 30 });
hal.say({ t: "veh_hit", id: "c1", pid: kim.id });
assert(await kim.none(isHurt), "a player who is down cannot be run over");

for (const c of [hal, ivy, kim]) c.ws.close();

// ==== Round 3: new kinds, siren, driver pushes, fuel, repairs ====
const lea = await joiner("Lea", arena);
const max = await joiner("Max", arena);
const ned = await joiner("Ned", arena);
const isState = (id, pid) => (m) => m.t === "veh_state" && m.id === id && (!pid || m.pid === pid);
await place(lea, 100, 0);
await place(max, 100, 6);
await place(ned, 130, 0);

// ---- New kinds and their seats ----
lea.say({ t: "veh_enter", id: "bc1", k: 5, seat: 1, x: 101, y: 0, z: 0 });
assert(/seat/.test((await lea.next(isVeh("veh_deny", "bc1"))).msg), "a bicycle (k 5) has no seat 1");
lea.say({ t: "veh_enter", id: "vn1", k: 3, seat: 2, x: 100, y: 0, z: 4 });
assert((await ned.next(isVeh("veh_enter", "vn1", lea.id))).seat === 2, "a van (k 3) has a seat 2");
lea.say({ t: "veh_exit", id: "vn1" });
await ned.next(isVeh("veh_exit", "vn1", lea.id));
max.say({ t: "veh_enter", id: "pc1", k: 4, seat: 3, x: 102, y: 0, z: 0 });
assert((await ned.next(isVeh("veh_enter", "pc1", max.id))).seat === 3, "a police car (k 4) has a seat 3");
max.say({ t: "veh_exit", id: "pc1" });
await ned.next(isVeh("veh_exit", "pc1", max.id));

// ---- Siren ----
lea.say({ t: "veh_key", op: "take", id: "pc1", k: 4, x: 102, y: 0, z: 0 });
lea.say({ t: "veh_enter", id: "pc1", k: 4, seat: 0, x: 0, y: 0, z: 0 });
await ned.next(isVeh("veh_enter", "pc1", lea.id));
await report(lea, "pc1", 102, 0, { sr: 1, e: 1, fu: 10 });
const siren = await ned.next(isVeh("veh", "pc1"));
assert(siren.sr === 1 && siren.fu === 10, "the driver's siren flag (sr) is relayed");
await report(lea, "pc1", 102, 0, {});
assert((await ned.next(isVeh("veh", "pc1"))).sr === 1, "a report without sr keeps the siren on");

// ---- A driver pushes another empty vehicle ----
await report(lea, "vn1", 100.5, 4, { vx: 1, hp: 5, fu: 5, sr: 1, e: 1 });
const shove = await ned.next(isPush("vn1", lea.id));
assert(close(shove.x, 100.5) && shove.k === 3 && shove.hp === 100 && shove.fu === 100 && shove.sr === 0 && shove.e === 0,
       "a driver pushes a parked vehicle near their own: push 1, hp/fu/e/sr kept");
await report(lea, "uk9", 104, 3, { k: 0 });
assert((await ned.next(isPush("uk9", lea.id))).k === 0, "a driver's push can create an unknown vehicle from k");

// ---- Fuel ----
lea.say({ t: "veh_fuel", id: "pc1", fu: 100 });
const fill = await ned.next(isState("pc1", lea.id));
assert(close(fill.fu, 30) && fill.hp === 100 && close((await lea.next(isState("pc1"))).fu, 30),
       "the first refuel adds at most 20, veh_state goes to everyone (sender too)");
await pause(60);
lea.say({ t: "veh_fuel", id: "pc1", fu: 100 });
const fill2 = await ned.next(isState("pc1", lea.id));
assert(fill2.fu > 30.5 && fill2.fu < 33, "fuel rises at most 20 per second (" + fill2.fu + ")");
await pause(500);
lea.say({ t: "veh_fuel", id: "pc1", fu: 100 });
const fill3 = await ned.next(isState("pc1", lea.id));
assert(fill3.fu - fill2.fu > 8 && fill3.fu - fill2.fu < 13, "half a second later about 10 more (" + (fill3.fu - fill2.fu).toFixed(2) + ")");
lea.say({ t: "veh_fuel", id: "pc1", fu: 5 });
assert(await ned.none(isState("pc1")), "a refuel never lowers fuel");
max.say({ t: "veh_fuel", id: "pc1", fu: 100 });
assert(await ned.none(isState("pc1")), "a player on foot more than 6 m away cannot refuel");
await place(max, 102, 5);
max.say({ t: "veh_fuel", id: "pc1", fu: 100 });
assert((await ned.next(isState("pc1"))).pid === max.id, "a player on foot within 6 m refuels (pid)");
await report(lea, "pc1", 102.3, 0, { vx: 5 });
await ned.next(isVeh("veh", "pc1"));
lea.say({ t: "veh_fuel", id: "pc1", fu: 100 });
assert(await ned.none(isState("pc1")), "a moving vehicle (>= 1.5 m/s) cannot be refuelled");
max.say({ t: "veh_enter", id: "bc1", k: 5, seat: 0, x: 103, y: 0, z: 5 });
await ned.next(isVeh("veh_enter", "bc1", max.id));
await report(max, "bc1", 103, 5, { fu: 50 });
await ned.next(isVeh("veh", "bc1"));
max.say({ t: "veh_fuel", id: "bc1", fu: 100 });
assert(await ned.none(isState("bc1")), "bicycles ignore veh_fuel");
max.say({ t: "veh_exit", id: "bc1" });
await ned.next(isVeh("veh_exit", "bc1", max.id));

// ---- Push range is measured from the driver's vehicle ----
await pause(300);
await report(lea, "pc1", 113, 0, { hp: 40 });
await ned.next(isVeh("veh", "pc1"));
await report(lea, "vn1", 101, 4);
assert(await ned.none(isVeh("veh", "vn1")), "a driver more than 10 m (from their vehicle) away cannot push");

// ---- Repairs ----
lea.say({ t: "veh_repair", id: "pc1" });
assert(await ned.none(isState("pc1")), "a seated player cannot repair");
lea.say({ t: "veh_exit", id: "pc1" });
await ned.next(isVeh("veh_exit", "pc1", lea.id));
lea.clear();   // the refuels above
ned.say({ t: "veh_repair", id: "pc1" });
assert(await ned.none(isState("pc1")), "a player more than 5 m away cannot repair");
await place(ned, 113, 3);
ned.say({ t: "veh_repair", id: "pc1" });
assert(await lea.none(isState("pc1")), "nearby player cannot repair without a kit");
await place(max, 114, 2);
max.say({ t: "veh_repair", id: "pc1" });
assert(await lea.none(isState("pc1")), "second player cannot repair without a kit");
ned.say({ t: "veh_repair", id: "nope1" });
assert(await lea.none((m) => m.t === "veh_state"), "unknown ids are ignored");

// ---- Placed vehicles (Create mode) ----
const pia = await joiner("Pia", arena);
const quin = await joiner("Quin", arena);
await place(pia, 200, 0);
await place(quin, 205, 3);
pia.say({ t: "veh_place", id: "b0000000a", k: 3, paint: 7, x: 210, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1 });
const pl = await quin.next((m) => m.t === "veh_place" && m.id === "b0000000a");
assert(pl.k === 3 && pl.pid === pia.id && pl.paint === 7 && close(pl.x, 210) && pl.owner, "a placed vehicle is relayed to the others (veh_place)");
pia.say({ t: "veh_place", id: "b0000000b", k: 0, x: 300, y: 0, z: 0 });
assert((await pia.next((m) => m.t === "veh_deny")).id === "b0000000b", "placing more than 60 m away is refused");
pia.say({ t: "veh_place", id: "p1_1_1", k: 0, x: 205, y: 0, z: 0 });
assert(await quin.none((m) => m.t === "veh_place"), "placed ids must be b + 8 hex");
pia.say({ t: "veh_place", id: "b0000000a", k: 0, x: 205, y: 0, z: 0 });
assert(await quin.none((m) => m.t === "veh_place"), "an id already in use is ignored");
for (let i = 1; i <= 7; i++) {
  pia.say({ t: "veh_place", id: "b000000" + i + "0", k: 5, x: 200 + i * 3, y: 0, z: 5 });
  await quin.next((m) => m.t === "veh_place" && m.id === "b000000" + i + "0");
}
pia.say({ t: "veh_place", id: "b00000090", k: 0, x: 200, y: 0, z: 9 });
assert((await pia.next((m) => m.t === "veh_deny" && m.id === "b00000090")).msg.includes("8"), "a player can have 8 placed vehicles");

// Moving and removing in Create mode
quin.say({ t: "veh_move", id: "b0000000a", x: 212, y: 0, z: 2, qx: 0, qy: 0, qz: 0, qw: 1 });
assert((await quin.next((m) => m.t === "veh_deny" && m.id === "b0000000a")).msg.includes("owner"), "only the owner (or server owner/staff) can move a placed vehicle");
pia.say({ t: "veh_move", id: "b0000000a", x: 214, y: 0, z: 2, qx: 0, qy: 0.7071, qz: 0, qw: 0.7071 });
const mv = await quin.next((m) => m.t === "veh_moved" && m.id === "b0000000a");
assert(close(mv.x, 214) && close(mv.z, 2) && Math.abs(mv.qy - 0.7071) < 0.001, "the owner moves it; veh_moved to the others");
hal.say({ t: "veh_move", id: "b0000000a", x: 213, y: 0, z: 2, qx: 0, qy: 0, qz: 0, qw: 1 });
assert(await quin.none((m) => m.t === "veh_moved"), "a move from far away is refused");
quin.say({ t: "veh_enter", id: "b00000010", k: 5, seat: 0 });
await quin.next(isVeh("veh_enter", "b00000010", quin.id));
pia.say({ t: "veh_move", id: "b00000010", x: 204, y: 0, z: 6 });
assert((await pia.next((m) => m.t === "veh_deny" && m.id === "b00000010")).msg.includes("in it"), "a placed vehicle with someone in it can't be moved");
pia.say({ t: "veh_remove", id: "b00000010" });
assert((await pia.next((m) => m.t === "veh_deny" && m.id === "b00000010")).msg.includes("in it"), "... or removed");
quin.say({ t: "veh_exit", id: "b00000010" });
await quin.next(isVeh("veh_exit", "b00000010", quin.id));
quin.say({ t: "veh_remove", id: "b00000020" });
assert((await quin.next((m) => m.t === "veh_deny" && m.id === "b00000020")).msg.includes("owner"), "only the owner can remove it");
pia.say({ t: "veh_remove", id: "b00000020" });
assert((await quin.next((m) => m.t === "veh_gone")).id === "b00000020", "the owner removes it; veh_gone to everyone");
pia.say({ t: "veh_place", id: "b00000090", k: 0, x: 200, y: 0, z: 9 });
await quin.next((m) => m.t === "veh_place" && m.id === "b00000090");
// ---- Locks and dents (round 5) ----
// b00000090 (car, Pia's) is at (200, 0, 9).
await place(quin, 200, 6);
pia.say({ t: "veh_lock", id: "b00000090", on: 1 });
assert((await quin.next((m) => m.t === "veh_lock" && m.id === "b00000090")).on === 1, "the owner locks a placed vehicle; veh_lock to everyone");
quin.say({ t: "veh_lock", id: "b00000090", on: 0 });
assert((await quin.next((m) => m.t === "veh_deny" && m.id === "b00000090")).msg.includes("owner"), "only the owner can unlock it");
quin.say({ t: "veh_enter", id: "b00000090", k: 0, seat: 1 });
assert((await quin.next((m) => m.t === "veh_deny" && m.id === "b00000090")).msg.includes("locked"), "a locked vehicle refuses other players");
pia.say({ t: "party_invite", to: quin.welcome.user });
const pinv = await quin.next((m) => m.t === "invite");
quin.say({ t: "party_accept", party: pinv.party });
await quin.next((m) => m.t === "party" && m.members?.length === 2);
quin.say({ t: "veh_key", op: "take", id: "b00000090", k: 0 });
quin.say({ t: "veh_enter", id: "b00000090", k: 0, seat: 0 });
await quin.next(isVeh("veh_enter", "b00000090", quin.id));
console.log("ok   ... but lets in the owner's party");
pia.say({ t: "veh_dent", id: "b00000090", x: 0, y: .5, z: 2, d: .5 });
assert(await quin.none((m) => m.t === "veh_dent"), "only the driver dents a driven vehicle");
quin.say({ t: "veh_dent", id: "b00000090", x: .4, y: .6, z: 2.1, d: .55 });
const dn = await pia.next((m) => m.t === "veh_dent" && m.id === "b00000090");
assert(close(dn.x, .4) && close(dn.z, 2.1) && close(dn.d, .55) && dn.pid === quin.id, "the driver's dent is relayed");
quin.say({ t: "veh_dent", id: "b00000090", x: 0, y: 0, z: -2, d: .3 });
assert(await pia.none((m) => m.t === "veh_dent"), "dents closer than 150 ms are ignored");
await pause(200);
quin.say({ t: "veh_dent", id: "b00000090", x: 50, y: 0, z: -2, d: 3 });
const dn2 = await pia.next((m) => m.t === "veh_dent");
assert(dn2.x === 6 && dn2.d === 1, "dent values are clamped");
await pause(200);
quin.say({ t: "veh_dent", id: "b00000090", x: 0, y: 0, z: 0, d: 0 });
assert(await pia.none((m) => m.t === "veh_dent"), "a dent with no depth is ignored");
await report(quin, "b00000090", 200, 9, { hp: 50 });
quin.say({ t: "veh_exit", id: "b00000090" });
await quin.next(isVeh("veh_exit", "b00000090", quin.id));
const dented = (await joiner("Sam", arena)).all.list.find((v) => v.id === "b00000090");
assert(dented && dented.dn.length === 8 && dented.lk === 1, "veh_all carries the dents and the lock");
await place(pia, 200, 6);
pia.say({ t: "veh_repair", id: "b00000090" });
assert(await quin.none(isState("b00000090")), "a bare repair cannot clear dents");
pia.say({ t: "veh_lock", id: "b00000090", on: 0 });
await quin.next((m) => m.t === "veh_lock" && m.id === "b00000090" && m.on === 0);
await place(pia, 200, 0);
const rex = await joiner("Rex", arena);
const listed = rex.all.list.find((v) => v.id === "b0000000a");
assert(listed && listed.k === 3 && close(listed.x, 214) && listed.owner && listed.paint === 7 && rex.all.list.some((v) => v.id === "b00000090")
       && !rex.all.list.some((v) => v.id === "b00000020"), "placed vehicles (moved, removed, placed again) are in veh_all with owner and paint");
const repaired = rex.all.list.find((v) => v.id === "b00000090");
assert(repaired && repaired.dn.length === 8 && repaired.lk === 0, "dents survive unlocking without a kit");
for (const c of [pia, quin, rex]) c.ws.close();

// A second client boards the last seat of a new fleet type. Later joins
// must receive the correct kind and seat count in the vehicle snapshot.
const driver = await joiner("Drew", arena);
const rider = await joiner("Finn", arena);
await place(driver, 50, 10);
await place(rider, 50, 11);
// Reuse the same two connected players, including both transitions
// back to walking. Every model gets its own server-side key and last seat.
for (const [k,seat] of [[19,1],[20,3],[21,1],[22,1],[23,3],[24,3],
    [25,1],[26,1],[27,1],[28,1],[29,1],[30,1],[31,1],[32,3],[33,3],[34,3],[35,3],[36,3],[37,3],[38,3],[39,3],[40,1],[41,3],[42,3],[43,3],[44,3]]) {
  const unit = { id: "b000abc"+k, k, x:50, y:0, z:10, paint:7 };
  const {id}=unit;
  driver.say({t:"veh_place",...unit});
  assert((await rider.next(isVeh("veh_place",id))).k===k,"new vehicle "+k+" arrives at passenger");
  driver.say({t:"veh_key",op:"take",...unit});
  driver.say({t:"veh_enter",...unit,seat:0});
  await rider.next(isVeh("veh_enter",id,driver.id));
  rider.say({t:"veh_enter",...unit,seat});
  assert((await driver.next(isVeh("veh_enter",id,rider.id))).seat===seat,"last passenger seat "+k);
  await pause(150);
  driver.say({...step,id,x:50.4,y:0,z:10,vx:3});
  const move=await rider.next(isVeh("veh",id,driver.id));
  assert(close(move.x,50.4) && move.vx===3, "driver movement reaches passenger "+k);
  rider.say({t:"veh_exit",id});
  await driver.next(isVeh("veh_exit",id,rider.id));
  driver.say({t:"veh_exit",id});
  await rider.next(isVeh("veh_exit",id,driver.id));
  // Free each garage slot before testing the next model.
  driver.say({t:"veh_remove",id});
  await rider.next(m=>m.t==="veh_gone" && m.id===id);
  await pause(400);
}
const suv = { id: "b000abcde", k: 12, x: 50, y: 0, z: 10, paint: 81 };
driver.say({ t: "veh_place", ...suv });
assert((await rider.next(isVeh("veh_place", suv.id))).k === 12, "a placed trail SUV reaches other clients");
driver.say({ t: "veh_key", op: "take", ...suv });
driver.say({ t: "veh_enter", ...suv, seat: 0 });
await rider.next(isVeh("veh_enter", suv.id, driver.id));
rider.say({ t: "veh_enter", ...suv, seat: 3 });
assert((await driver.next(isVeh("veh_enter", suv.id, rider.id))).seat === 3, "the fourth seat is available");

const oli = await joiner("Oli", arena);
const trail = oli.all.list.find(v => v.id === suv.id);
assert(trail?.k === 12 && trail.paint === 81 && trail.holder === driver.id && trail.seats.length === 4 &&
       trail.seats[0] === driver.id && trail.seats[3] === rider.id, "a third client sees the fleet SUV, driver, rider and key");
driver.ws.close();
rider.ws.close();
const pc1 = oli.all.list.find((v) => v.id === "pc1");
const vn1 = oli.all.list.find((v) => v.id === "vn1");
assert(pc1 && pc1.k === 4 && pc1.sr === 1 && pc1.seats.length === 4 && pc1.hp === 40 && pc1.fu > 50 && vn1 && vn1.seats.length === 3 && vn1.sr === 0,
       "veh_all carries sr, the new kinds' seats and damaged/refuelled state");
for (const c of [lea, max, ned, oli]) c.ws.close();

for (const p of procs) p.kill("SIGKILL");
console.log("All vehicle checks passed");
process.exit(0);
