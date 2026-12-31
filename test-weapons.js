// Local checks for weapons.js: drawn weapons relayed and listed on arrival,
// shots relayed with the fire rate enforced, and weapon hits with the server's
// own damage, range, pellet and drawn-weapon checks. Ammo and weapons as
// ground items (odhash.js ids 17-27).
import { spawn } from "node:child_process";
import WebSocket from "ws";
import { strict as checkPose } from "node:assert";
import { createWeapons } from "./weapons.js";
import { generate, itemId } from "./odhash.js";
import { WEAPONS, weaponById, isItem } from "./weapon-table.js";
const extra = WEAPONS.filter(w => w.legacy >= 53 && w.legacy <= 64);
const knives = WEAPONS.filter(w => w.legacy >= 83 && w.legacy <= 85);
checkPose.equal(knives.length, 3);
for(const w of knives){
  checkPose.equal(w.kind, "melee");
  checkPose.equal(w.id, generate(w.name));
  checkPose.equal(itemId({id:w.legacy,h:w.id}), w.legacy);
  checkPose.ok(isItem(w.legacy) && !isItem(w.legacy + .5));
}
checkPose.ok(!isItem(89));
assertCatalog();
function assertCatalog() {
  if (extra.length !== 12 || new Set(extra.map(w => w.id)).size !== 12) throw Error("duplicate armory ids");
  for (const w of extra) {
    if (w.id !== generate(w.name) || weaponById(w.id) !== w || itemId({ id: w.legacy, h: w.id }) !== w.legacy ||
        itemId({ id: w.legacy + 1, h: w.id }) || w.ammo < 18 || w.ammo > 20) throw Error("catalog mismatch " + w.name);
  }
  if (![48,49,65,92,577].every(isItem) || [16,46,47,50,53.5,89].some(isItem)) throw Error("unexpected inventory id");
}

// Snapshot timing, compatibility and cosmetic bounds without real-time sleeps.
{
  const actor = { id: "a" }, world = { players: new Map([["a", actor]]) }, out = [];
  const emit = (_, note) => out.push(note);
  const api = createWeapons({ here: () => [world], send: emit, broadcast: emit });
  const draw = (kind, pose) => api.handle(actor, { t: "arm", w: WEAPONS.find(w => w.kind === kind).id, pose });
  const pose = { phase: 2, ms: 90, duration: 470, pitch: -36, pull: 0, arrow: false };
  draw("rifle");
  checkPose.ok(!("pose" in out.pop()));
  const shot = actor.shot = { left: 1 };
  draw("rifle", { ...pose, junk: "ignored" });
  checkPose.deepEqual(out.pop().pose, pose);
  checkPose.equal(actor.shot, shot);
  draw("rifle", pose);
  for (const bad of [{ pitch: 86 }, { pull: 1 }, { arrow: true }, { duration: 4001 }, { phase: 6 },
                     { phase: 4.5 }, { ms: -1 }, { ms: 500 }, { ms: "5" }, { pitch: NaN }, { phase: 0 }])
    draw("rifle", { ...pose, ...bad });
  checkPose.equal(out.length, 0);
  // Full 32-round pack, including lift + return, can outlast a normal service clip.
  draw("rifle", { ...pose, phase: 4, ms: 5200, duration: 13180 });
  checkPose.equal(out.pop().pose.ms, 5200);
  draw("rifle", { ...pose, phase: 4, duration: 14001 });
  checkPose.equal(out.length, 0);
  draw("rifle", { ...pose, phase: 5, duration: 880 });
  checkPose.equal(out.pop().pose.phase, 5);
  actor.arm.at -= 1000;
  api.entered({}, world);
  checkPose.equal(out.pop().list[0].pose.phase, 1);
  draw("rifle", { ...pose, phase: 3 });
  out.pop();
  actor.arm.at -= 500;
  api.entered({}, world);
  checkPose.equal(out.length, 0);
  draw("melee", { ...pose, phase: 6, duration: 860 });
  checkPose.equal(out.pop().pose.phase, 6);
  draw("bow", { ...pose, phase: 1, duration: 0, ms: 0, arrow: true, pull: 71 });
  checkPose.equal(out.pop().pose.pull, 71);
  draw("bow", { ...pose, phase: 5 });
  draw("bow", { ...pose, phase: 1, duration: 0, ms: 0, pull: 100 });
  checkPose.equal(out.length, 0);
  // Switching back must relay even if all other fields are unchanged.
  const ready = { ...pose, phase: 1, duration: 0, ms: 0 };
  for (const kind of ["rifle", "pistol", "shotgun"]) {
    draw(kind, { ...ready, left: true });
    checkPose.equal(out.pop().pose.left, true);
    draw(kind, { ...ready, left: false });
    checkPose.deepEqual(out.pop().pose, ready);
  }
  draw("bow", { ...ready, left: true });
  checkPose.deepEqual(out.pop().pose, ready);
  actor.nextPoseWindow = Date.now() + 5000;
  actor.poseCount = 0;
  for (let i = 0; i < 20; ++i) draw("bow", { ...pose, pitch: i });
  checkPose.equal(out.length, 12);
  api.handle(actor, { t: "arm", w: "" });
  checkPose.equal(out.pop().w, "");
  api.left(actor);
  checkPose.equal(actor.arm, null);
}

const procs = [];
async function start(port, env) {
  const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(port), ALLOW_GUESTS: "1", SUPABASE_URL: "", SUPABASE_KEY: "", ...env },
                                                       stdio: ["ignore", "pipe", "inherit"] });
  procs.push(proc);
  await new Promise((ok) => proc.stdout.on("data", (d) => { if (process.env.SHOWLOG) process.stderr.write("[srv] " + d); if (String(d).includes("Listening")) ok(); }));
  return proc;
}
const PORT = 24000 + Math.floor(Math.random() * 1000);
await start(PORT, { DEMO_GUN_PARTS: "1", AC_SPEED:"1000", AC_STARTER_ALLOWANCE: "8" });   // 8 of each item before the ledger runs dry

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
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); for (const p of procs) p.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const guest = async (name, options = {}) => { const c = client({ t: "hello", ...options, token: "guest:" + name, v: 2 }); await c.next((m) => m.t === "lobby"); return c; };

const PISTOL = generate("weapon/wren_pistol"), SHOTGUN = generate("weapon/breaker_shotgun"), MACHETE = generate("weapon/machete");
const CARBINE = generate("weapon/harrow_carbine"), ARROWS = generate("ammo/arrow");

// ---- A PvP server with two players ----
const ann = await guest("Ann");
ann.say({ t: "create", name: "Range", access: "private", password: "" });
const room = await ann.next((m) => m.t === "welcome");
const ben = await guest("Ben");
ben.say({ t: "join", server: room.server.id });
const benIn = await ben.next((m) => m.t === "welcome");
const annId = room.id, benId = benIn.id;
const at = room.spawn || { x: 0, y: 0, z: 0 };
const place = (c, dx) => { for (let i = 0; i < 3; i++) c.say({ t: "s", x: at.x + dx, y: at.y, z: at.z }); };
place(ann, 0);
place(ben, 5);
ann.say({ t: "server_settings", pvp: true });
await ben.next((m) => m.t === "pvp" && m.pvp === true);
await pause(300);

// ---- Drawing ----
ann.say({ t: "arm", w: PISTOL, aim: true });
const armed = await ben.next((m) => m.t === "arm");
assert(armed.id === annId && armed.w === PISTOL && armed.aim === true, "a drawn weapon and its aim reach the others");
ann.say({ t: "arm", w: "0123456789abcdef" });
assert(await ben.none((m) => m.t === "arm"), "an unknown weapon is not relayed");
ann.say({ t: "arm", w: PISTOL, aim: true, mods: 999 });
assert(await ben.none((m) => m.t === "arm", 160), "out of range attachment bits are ignored");
ann.say({ t: "arm", w: PISTOL, aim: true, mods: 132 });
assert((await ben.next(m => m.t === "arm")).mods === 132, "attachment-only change reaches a second player");
ann.say({ t: "arm", w: PISTOL, aim: false, mods: 132 });
await ben.next((m) => m.t === "arm" && m.aim === false);
const reload = { phase: 4, ms: 104, duration: 6130, pitch: -14, pull: 0, arrow: false };
const carry = { primary:25, secondary:26, primaryMods:132, secondaryMods:64, hand:1 };
ann.say({ t: "arm", w: PISTOL, aim: false, mods: 132, pose: reload, carry });
const exchange = await ben.next(m => m.t === "arm");
assert(exchange.pose?.phase === 4 && exchange.pose.pitch === -14 && exchange.mods === 132, "reload and pitch reach a peer without losing attachments");
const cal = await guest("Cal");
cal.say({ t: "join", server: room.server.id });
await cal.next((m) => m.t === "welcome");
const arms = await cal.next((m) => m.t === "arms");
assert(arms.list.length === 1 && arms.list[0].id === annId && arms.list[0].w === PISTOL && arms.list[0].mods === 132, "a player who arrives is told what everyone has drawn");

checkPose.deepEqual(exchange.carry, carry);
checkPose.deepEqual(arms.list[0].carry, carry);
ann.say({t:"arm",w:"",carry:{...carry,hand:0}});
const stowed=await ben.next(m=>m.t==="arm" && !m.w);
assert(stowed.carry.hand===0 && stowed.carry.secondary===26,"empty hands still show both equipped weapons");
ann.say({t:"arm",w:"",carry:{primary:25,secondary:999,primaryMods:999999,hand:2}});
const removed=await ben.next(m=>m.t==="arm" && !m.w);
assert(removed.carry.secondary===0 && !removed.carry.primaryMods && !removed.carry.hand,"slot removal and invalid visuals sanitized");
ann.say({t:"arm",w:""});
assert(!(await ben.next(m=>m.t==="arm")).carry,"empty slots clear both mounts");
const late = arms.list[0].pose;
assert(late?.pitch === -14 && (late.phase === 1 || (late.phase === 4 && late.ms >= reload.ms)),
  "the joining peer receives current reload progress or ready after timeout");
ann.say({ t: "arm", w: PISTOL, aim: false, mods: 132, pose: { ...reload, phase: 1, ms: 0, duration: 0 } });
await ben.next(m => m.t === "arm" && m.pose?.phase === 1);

// ---- Shots and fire rate ----
const shoot = (c, w, dx = 1) => c.say({ t: "shot", w, x: at.x, y: at.y + 1.4, z: at.z, dx, dy: 0, dz: 0, seed: 31951, cone: 2.75 });
shoot(ann, PISTOL);
shoot(ann, PISTOL);
const seen = await ben.next((m) => m.t === "shot");
assert(seen.id === annId && seen.w === PISTOL && seen.dx === 1 && seen.seed === 31951 && seen.cone === 2.75, "a shot is relayed to the others");
assert(await ben.none((m) => m.t === "shot", 150), "a second pistol shot straight away is refused (fire rate)");
ann.say({ t: "hit", id: benId, k: 11, w: PISTOL, n: 1 });
const hurt = await ben.next((m) => m.t === "hurt");
assert(hurt.dmg === 16 && hurt.k === 11 && hurt.w === PISTOL && hurt.hp === 84, "a pistol hit deals the server's damage and names the weapon");
ann.say({ t: "hit", id: benId, k: 11, w: PISTOL, n: 1 });
assert(await ben.none((m) => m.t === "hurt"), "one shot can't hit twice");
shoot(ann, PISTOL);
assert(!!(await ben.next((m) => m.t === "shot")), "after the pistol's interval the next shot goes through");
shoot(ann, CARBINE);
assert(await ben.none((m) => m.t === "shot"), "a shot from a weapon that isn't drawn is refused");

// ---- Range ----
place(ben, 75);
await pause(250);
shoot(ann, PISTOL);
await ben.next((m) => m.t === "shot");
ann.say({ t: "hit", id: benId, k: 11, w: PISTOL, n: 1 });
assert(await ben.none((m) => m.t === "hurt"), "a pistol hit from 75 m is refused (range 60)");

// ---- Shotgun pellets and falloff ----
place(ben, 5);
await pause(250);
ann.say({ t: "arm", w: SHOTGUN, aim: true });
await ben.next((m) => m.t === "arm" && m.w === SHOTGUN);
shoot(ann, SHOTGUN);
await ben.next((m) => m.t === "shot");
ann.say({ t: "hit", id: benId, k: 11, w: SHOTGUN, n: 9 });
assert(await ben.none((m) => m.t === "hurt"), "more pellets than a shell holds are refused");
ann.say({ t: "hit", id: benId, k: 11, w: SHOTGUN, n: 6 });
const blast = await ben.next((m) => m.t === "hurt");
assert(blast.dmg === 42, "six pellets at 5 m deal 6 x 7");
ann.say({ t: "hit", id: benId, k: 11, w: SHOTGUN, n: 3 });
assert(await ben.none((m) => m.t === "hurt"), "a shell's pellets can't be used twice");

// ---- Melee weapons ----
place(ben, 1);
await pause(950);
ann.say({ t: "hit", id: benId, k: 10, w: MACHETE });
assert(await ben.none((m) => m.t === "hurt"), "a machete that isn't drawn deals nothing");
ann.say({ t: "arm", w: MACHETE });
await ben.next((m) => m.t === "arm" && m.w === MACHETE);
ann.say({ t: "hit", id: benId, k: 10, w: MACHETE });
const cut = await ben.next((m) => m.t === "hurt");
assert(cut.dmg === 30 && cut.k === 10, "a drawn machete in reach deals 30");
ann.say({ t: "hit", id: benId, k: 10, w: MACHETE });
assert(await ben.none((m) => m.t === "hurt"), "a second swing before the swing time is refused");
ann.say({ t: "shot", w: MACHETE, x: 0, y: 0, z: 0, dx: 1, dy: 0, dz: 0 });
assert(await ben.none((m) => m.t === "shot"), "a melee weapon can't shoot");

// ---- Ammo comes out of the item ledger ----
ann.say({ t: "arm", w: PISTOL });
await ben.next((m) => m.t === "arm" && m.w === PISTOL);
let fired = 0;
for (let i = 0; i < 8; i++) {
  shoot(ann, PISTOL);
  await pause(240);
}
while (!(await ben.none((m) => m.t === "shot", 300))) fired++;
assert(fired === 5, `with 8 rounds allowed and 3 fired, 5 more shots go out (got ${fired})`);
ann.say({ t: "hit", id: benId, k: 11, w: PISTOL, n: 1 });
assert(await ben.none((m) => m.t === "hurt"), "a shot refused for want of rounds can't hit either");

// ---- Ammo and weapons are ground items ----
ann.say({ t: "drop", ref: 7, h: ARROWS, id: 17, a: 6, x: at.x + .5, y: at.y, z: at.z });
const arrows = await ben.next((m) => m.t === "item");
assert(arrows.item.id === 17 && arrows.item.h === ARROWS && arrows.item.a === 6, "arrows can be dropped and seen by others");
ann.say({ t: "drop", ref: 8, h: generate("weapon/field_hatchet"), id: 16, a: 1, x: at.x + .5, y: at.y, z: at.z });
assert(await ben.none((m) => m.t === "item"), "the hatchet is still never a ground item");

for (const gun of extra) {
  ann.say({t:"arm", w:gun.id, mods:255, aim:true});
  const note = await ben.next(m => m.t === "arm" && m.w === gun.id);
  assert(note.mods === 255, "equipped online " + gun.name);
  await pause(210);
}
ben.say({t:"arm", w:extra[4].id, mods:82});
await ann.next(m => m.t === "arm" && m.w === extra[4].id);
shoot(ben, extra[4].id, -1);
assert((await ann.next(m => m.t==="shot" && m.w===extra[4].id)).seed===31951, "new rifle fires in the other direction");
// Inventory clients use actual server-owned pickups. Only their temporary
// Creative room allows grants, even for another player or after switching rooms.
const caps = { gunParts: 1, itemCamo: 1, creativeVersion: 1 };
const da = await guest("Dale", caps), el = await guest("Elle", caps);
da.say({ t: "create", name: "Supply", access: "private" });
const survival = (await da.next(m => m.t === "welcome")).server;
assert(!survival.creative, "new servers default to Survival");
const drops = [];
for (let i = 0; i < 12; i++) drops.push((await da.next(m => m.t === "item" && m.item.id >= 71)).item);
assert(new Set(drops.map(p => p.id)).size === 12 && drops.every(p => p.h && p.a === 1 && (p.id < 80 || p.id > 82) && p.camo>=1 && p.camo<=3), "12 distinct, hashed, single parts");
el.say({ t: "join", server: survival.id });
await el.next(m => m.t === "welcome");
assert((await el.next(m => m.t === "world")).items.filter(p => p.id >= 71).length === 12, "late join sees the same pickups");
da.say({ t: "creative_item", id: 71, room: survival.id });
assert(await da.none(m => m.t === "given", 180), "Survival denies creative grants");
const aim = (c, mods) => c.say({ t: "arm", w: PISTOL, aim: true, mods });
aim(da, 262143-192);
assert((await el.next(m => m.t === "arm")).mods === 0, "cannot equip missing parts");
const dot = drops.find(p => p.id === 71);
da.say({ t: "take", n: dot.n });
await da.next(m => m.t === "took" && m.n === dot.n);
aim(da, 253+(dot.camo<<10));
assert((await el.next(m => m.t === "arm")).mods === (193+(dot.camo<<10)), "owned optic and independent finishes relayed");
el.say({ t: "create", name: "Workshop", creative: true });
const ownerJoin = await el.next(m => m.t === "welcome");
const workshop = ownerJoin.server;
assert(workshop.creative, "creator gets a Creative room");
da.say({ t: "join", server: workshop.id });
const guestJoin = await da.next(m => m.t === "welcome");
assert(guestJoin.server.creative, "guest joins Creative");
da.say({ t: "creative_item", id: 82, room: workshop.id, a: 90 });
assert(await da.none(m=>m.t==="given",180),"Creative no longer grants loose camo");
const pull = {t:"vector", room:workshop.id, id:ownerJoin.id, x:1, y:2, z:3};
da.say(pull);
assert(await el.none(m=>m.t==="vector",120),"no pull before grant");
da.say({t:"creative_item",room:workshop.id,id:89,a:100});
assert((await da.next(m=>m.t==="given" && m.id===89)).a===1,"temporary tool");
da.say({t:"arm",w:"vector"});
await el.next(m=>m.t==="arm" && m.w==="vector");
da.say({...pull,x:999});
da.say({...pull,room:survival.id});
da.say({...pull,x:"1"});
assert(await el.none(m=>m.t==="vector",150),"range, room and numeric bounds");
da.say(pull);
assert((await el.next(m=>m.t==="vector")).y===2,"player gets pull target");
da.say({...pull,stop:true});
assert((await el.next(m=>m.t==="vector")).stop,"release");
await pause(100);
da.say(pull);
await el.next(m=>m.t==="vector");
el.say({t:"vector",room:workshop.id,escape:true});
await pause(100);
da.say(pull);
assert(await el.none(m=>m.t==="vector",120),"jump escape and immunity");
aim(da, 193);
assert((await el.next(m => m.t === "arm")).mods === 192, "Creative cannot see the original inventory");
await pause(125); // Creative grants have a 100 ms cooldown
da.say({t:"creative_item",id:88,room:workshop.id});
await da.next(m=>m.t==="given");
aim(da, 262143);
assert((await el.next(m => m.t === "arm")).mods === (960+(3<<16)), "grip and camo together with unowned attachments excluded");
for (const w of knives) {
  await pause(125);
  da.say({ t: "creative_item", id: w.legacy, room: workshop.id });
  assert((await da.next(m => m.t === "given")).a === 1, "one knife per grant");
  da.say({ t: "arm", w: w.id });
  await el.next(m => m.t === "arm" && m.w === w.id);
}
el.say({ t: "creative_item", id: 73, room: workshop.id, spawn: true });
assert((await da.next(m => m.t === "item" && m.item.id === 73)).item.a === 1, "spawn visible to both players");
da.say({ t: "join", server: survival.id });
await da.next(m => m.t === "welcome");
el.say({ t: "join", server: survival.id });
await el.next(m => m.t === "welcome");
aim(da, 193);
assert((await el.next(m => m.t === "arm")).mods === 193, "Survival ledger restored without Creative hardware");
da.ws.close(); el.ws.close();
for (const p of procs) p.kill("SIGKILL");
console.log("weapons: all checks passed");
process.exit(0);
