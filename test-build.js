// Local checks for build.js: costs and free building, who may build, reach,
// overlapping pieces, doors in doorways, claims and authorization, locked
// doors, damage with and without PvP, box changes through the item ledger,
// removing, and pieces coming back after a restart (placed.js with a
// stand-in Supabase).
import { spawn } from "node:child_process";
import http from "node:http";
import WebSocket from "ws";

const procs = [];
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); for (const p of procs) p.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

// ---- Stand-in Supabase: Sam and Ann (players), Mo (moderator) ----
// (Guests are refused like in scripts.js; the test login "guest:x" is a plain player.)
const USERS = {
  "tok-sam": { id: "00000000-0000-0000-0000-0000000000a1", name: "Sam", role: "player" },
  "tok-ann": { id: "00000000-0000-0000-0000-0000000000a2", name: "Ann", role: "player" },
  "tok-mo": { id: "00000000-0000-0000-0000-0000000000b2", name: "Mo", role: "moderator" },
};
const saved = new Map();
const mock = http.createServer(async (req, res) => {
  const reply = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const auth = (req.headers.authorization || "").replace("Bearer ", "");
  if (auth === "sk-test") {
    const b = raw ? JSON.parse(raw) : {};
    if (req.url.startsWith("/rest/v1/rpc/progress_")) return reply(200, null);   // progress.js saves (not placed objects)
    const rows = saved.get(b.p_world) || new Map();
    saved.set(b.p_world, rows);
    if (req.url === "/rest/v1/rpc/load_placed") return reply(200, [...rows.values()]);
    if (req.url === "/rest/v1/rpc/save_placed") { for (const i of b.p_items) rows.set(i.id, { ...i, owner_name: i.ownerName }); return reply(200, b.p_items.length); }
    if (req.url === "/rest/v1/rpc/remove_placed") { for (const id of b.p_ids) rows.delete(id); return reply(200, b.p_ids.length); }
    return reply(200, null);
  }
  const u = USERS[auth];
  if (!u) return reply(401, { msg: "bad token" });
  if (req.url === "/auth/v1/user") return reply(200, { id: u.id, email: "x@x.com", user_metadata: { username: u.name.toLowerCase() } });
  if (req.url.startsWith("/rest/v1/profiles")) return reply(200, [{ username: u.name.toLowerCase(), display_name: u.name, role: u.role }]);
  if (req.url === "/rest/v1/rpc/my_ban") return reply(200, []);
  if (req.url === "/rest/v1/rpc/friend_ids") return reply(200, []);
  reply(200, null);
});
await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
let PORT = 0;
async function start() {
  PORT = 24000 + Math.floor(Math.random() * 1000);
  const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: `http://127.0.0.1:${mock.address().port}`, SUPABASE_KEY: "k",
                                                               SUPABASE_SECRET: "sk-test", PLACED_FLUSH_MS: "200", SPAWN_POINTS: "0,0,0,0", AC_STARTER_ALLOWANCE: "3" },
                                                       stdio: ["ignore", "pipe", "inherit"] });
  procs.push(proc);
  await new Promise((ok) => proc.stdout.on("data", (d) => { if (String(d).includes("Listening")) ok(); }));
  return proc;
}
const first = await start();

function client(hello) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const inbox = [], waiters = [];
  ws.on("message", (d) => { const m = JSON.parse(d); const w = waiters.findIndex((x) => x.pred(m)); if (w >= 0) waiters.splice(w, 1)[0].ok(m); else inbox.push(m); });
  ws.on("open", () => ws.send(JSON.stringify(hello)));
  const next = (pred, ms = 3000) => new Promise((ok, no) => {
    const i = inbox.findIndex(pred); if (i >= 0) return ok(inbox.splice(i, 1)[0]);
    const w = { pred, ok }; waiters.push(w);
    setTimeout(() => { const at = waiters.indexOf(w); if (at >= 0) { waiters.splice(at, 1); no(new Error("timeout waiting for " + pred)); } }, ms);
  });
  const none = async (pred, ms = 400) => { try { await next(pred, ms); return false; } catch { return true; } };
  const say = (m) => ws.send(JSON.stringify(m));
  const drain = () => { inbox.length = 0; };
  return { ws, next, none, say, drain };
}
const join = async (who, server) => {
  const c = client({ t: "hello", token: who, v: 2 });
  await c.next((m) => m.t === "lobby");
  c.say({ t: "join", server });
  await c.next((m) => m.t === "welcome");
  return c;
};
const err = (c) => c.next((m) => m.t === "build_error");
const piece = (c, kind) => c.next((m) => m.t === "build_piece" && m.piece.kind === kind);

const sam = client({ t: "hello", token: "tok-sam", v: 2 });
await sam.next((m) => m.t === "lobby");
sam.say({ t: "create", name: "Sam's base", max: 8, access: "public" });
const made = await sam.next((m) => m.t === "welcome");
const ann = await join("tok-ann", made.server.id);
const mo = await join("tok-mo", made.server.id);

sam.say({ t: "build_hello" });
const rules = await sam.next((m) => m.t === "build_rules");
assert(rules.free === false && rules.officialAll === true, "pieces cost materials by default and official servers allow building");

sam.say({ t: "build_place", kind: "Foundation", x: 2, y: 0.3, z: 2, ry: 0, r: 1 });
assert(/materials/.test((await err(sam)).msg), "a piece the player can't pay for is refused");
sam.say({ t: "build_place", kind: "Wall", x: -2, y: 0.3, z: -2, ry: 0, r: 9 });
const paid = (await piece(sam, "Wall")).piece;
sam.say({ t: "build_place", kind: "Wall", x: -2, y: 0.3, z: -5, ry: 0 });
assert(/materials/.test((await err(sam)).msg), "materials are taken from the item ledger: three firewood buy one wall, not two");
sam.say({ t: "build_remove", id: paid.id });
const back1 = await sam.next((m) => m.t === "build_refund");
assert(back1.kind === "Wall" && back1.share === 0.5, "removing a piece gives half its cost back");

ann.say({ t: "build_free", free: true });
assert(/server owner/.test((await err(ann)).msg), "only the server owner changes building costs");
sam.say({ t: "build_free", free: true });
assert((await ann.next((m) => m.t === "build_rules")).free === true, "the owner can switch to free building and everyone hears it");


sam.say({ t: "build_place", kind: "Foundation", x: 2, y: 0.3, z: 2, ry: 0, r: 2 });
const found = await piece(ann, "Foundation");
assert(/^b[0-9a-z]+$/.test(found.piece.id) && found.piece.ownerName === "Sam" && JSON.parse(found.piece.state).hp === 500, "a foundation reaches everyone with its owner and full health");
const mine = await piece(sam, "Foundation");
assert(mine.ref === 2, "the builder gets their reference back (so the game takes the materials then)");

sam.say({ t: "build_place", kind: "Foundation", x: 2.1, y: 0.3, z: 2, ry: 0 });
assert(/already there/.test((await err(sam)).msg), "two pieces can't share a spot");
sam.say({ t: "build_place", kind: "Wall", x: 200, y: 0.3, z: 2, ry: 0 });
assert(/far/.test((await err(sam)).msg), "pieces must be placed near the player");
sam.say({ t: "build_place", kind: "Door", x: 2, y: 0.3, z: 3.5, ry: 0 });
assert(/doorway/.test((await err(sam)).msg), "a door needs a doorway");
await pause(1500);   // placing is limited to a few pieces a second
sam.say({ t: "build_place", kind: "Doorway", x: 2, y: 0.3, z: 3.5, ry: 0 });
const doorway = (await piece(sam, "Doorway")).piece;
sam.say({ t: "build_place", kind: "Door", x: 2, y: 0.3, z: 3.5, ry: 0 });
const door = (await piece(sam, "Door")).piece;
assert(door.x === 2 && door.z === 3.5, "a door goes into an empty doorway");

sam.say({ t: "build_place", kind: "Wall", x: 0.5, y: 0.3, z: 2, ry: 90 });
const wall = (await piece(sam, "Wall")).piece;

// Without a claim anyone may open the door; Sam's pieces don't take Ann's blows without PvP.
ann.say({ t: "build_door", id: door.id });
assert(JSON.parse((await sam.next((m) => m.t === "build_state" && m.id === door.id)).state).open === true, "outside a claim anyone can open a door");
ann.say({ t: "build_hit", id: wall.id, k: 2 });
assert(await sam.none((m) => m.t === "build_state" && m.id === wall.id), "others' pieces take no damage while PvP is off");
sam.say({ t: "build_hit", id: wall.id, k: 2 });
assert(JSON.parse((await ann.next((m) => m.t === "build_state" && m.id === wall.id)).state).hp === 375, "the owner's hatchet blow takes 25 off their wall");
sam.say({ t: "build_repair", id: wall.id });
assert(/moments ago/.test((await err(sam)).msg), "a piece can't be repaired right after a hit");
// Weapons from the weapon slots (weapon-table.js): melee by its pieces factor, shots never.
await pause(500);
sam.say({ t: "arm", w: "90b8b1764e0eb970" });   // weapons.js only takes hits from the drawn weapon
await pause(100);
sam.say({ t: "build_hit", id: wall.id, k: 10, w: "90b8b1764e0eb970" });   // crowbar: 24 x 1.5
assert(JSON.parse((await ann.next((m) => m.t === "build_state" && m.id === wall.id)).state).hp === 339, "a crowbar pries 36 off a wall");
await pause(900);
sam.say({ t: "build_hit", id: wall.id, k: 11, w: "4013a010fe11cbc5" });
assert(await ann.none((m) => m.t === "build_state" && m.id === wall.id), "bullets don't break walls");
sam.say({ t: "build_hit", id: wall.id, k: 10, w: "4013a010fe11cbc5" });
assert(await ann.none((m) => m.t === "build_state" && m.id === wall.id), "a pistol isn't a melee weapon");

await pause(1000);
// A claim post: Ann can't build or open the door until she authorizes.
sam.say({ t: "build_place", kind: "Claim post", x: 3, y: 0.3, z: 1, ry: 0 });
const claim = (await piece(sam, "Claim post")).piece;
assert(JSON.parse(claim.data).auth[0] === made.user, "the claim post's builder is authorized on it");
sam.say({ t: "build_place", kind: "Claim post", x: 6, y: 0.3, z: 1, ry: 0 });
assert(/another claim/.test((await err(sam)).msg), "claim posts keep their distance");
ann.say({ t: "build_place", kind: "Wall", x: 3.5, y: 0.3, z: 2, ry: 90 });
assert(/claim/.test((await err(ann)).msg), "others can't build inside a claim");
ann.say({ t: "build_door", id: door.id });
assert(/Locked/.test((await err(ann)).msg), "doors inside a claim are locked to others");
ann.say({ t: "build_remove", id: wall.id });
assert(/authorized/.test((await err(ann)).msg), "others can't remove pieces inside a claim");
ann.say({ t: "build_auth", id: claim.id, on: true });
const authed = await piece(sam, "Claim post");
assert(JSON.parse(authed.piece.data).auth.length === 2 && JSON.parse(authed.piece.data).names.includes("Ann"), "anyone at the post can authorize themselves");
ann.say({ t: "build_door", id: door.id });
assert(JSON.parse((await sam.next((m) => m.t === "build_state" && m.id === door.id)).state).open === false, "an authorized player can use the door");
ann.say({ t: "build_place", kind: "Wall", x: 3.5, y: 0.3, z: 2, ry: 90 });
assert((await piece(sam, "Wall")).piece.ownerName === "Ann", "an authorized player can build in the claim");
ann.drain();
sam.say({ t: "build_auth", id: claim.id, clear: true });
assert(JSON.parse((await piece(ann, "Claim post")).piece.data).auth.length === 0, "an authorized player can clear the list");
sam.say({ t: "build_auth", id: claim.id, on: true });
await piece(ann, "Claim post");

await pause(800);
// Boxes: only items the player was seen getting can go in; a stale revision is refused.
sam.say({ t: "build_place", kind: "Storage box", x: 1.5, y: 0.3, z: 1.5, ry: 0 });
const box = (await piece(sam, "Storage box")).piece;
sam.say({ t: "build_box", id: box.id, rev: 0, items: [{ id: 2, a: 5, x: 0, y: 0 }] });
const refused = await sam.next((m) => m.t === "build_state" && m.id === box.id);
assert(refused.refused === true && !(JSON.parse(refused.state).items || []).length, "a box can't take items the player never had");
sam.say({ t: "build_box", id: box.id, rev: 7, items: [] });
assert((await sam.next((m) => m.t === "build_state" && m.id === box.id)).refused === true, "a change from an old revision gets the box's contents back");
// Food, ammo and weapons fit in boxes too (ids past 15 used to be dropped).
{
  sam.drain();
  sam.say({ t: "build_box", id: box.id, rev: 0, items: [{ id: 28, a: 2, x: 0, y: 0 }, { id: 18, a: 3, x: 1, y: 0 }] });
  const kept = await sam.next((m) => m.t === "build_state" && m.id === box.id);
  const ids = (JSON.parse(kept.state).items || []).map((i) => i.id).sort((a, b) => a - b);
  assert(!kept.refused && ids.join() === "18,28", "a box keeps food and ammo");
}

// Breaking the door: ten hatchet blows, at most one per swing.
sam.drain();
for (let i = 0; i < 10; i++) { sam.say({ t: "build_hit", id: door.id, k: 2 }); await pause(470); }
assert((await ann.next((m) => m.t === "build_gone" && m.id === door.id, 4000)).id === door.id, "a door breaks after enough blows");

// Removing the doorway, and staff may remove anything.
sam.say({ t: "build_remove", id: doorway.id });
assert((await ann.next((m) => m.t === "build_gone" && m.id === doorway.id)).id === doorway.id, "the owner can remove a piece");
// Create mode edit lock: while Sam has the wall selected, even staff can't remove it.
sam.say({ t: "placed_lock", id: wall.id, on: true });
await ann.next((m) => m.t === "placed_locked" && m.id === wall.id);
mo.say({ t: "build_remove", id: wall.id });
assert(/editing/.test((await err(mo)).msg), "a piece someone has selected in Create mode can't be removed by others");
sam.say({ t: "placed_lock", id: wall.id, on: false });
await ann.next((m) => m.t === "placed_locked" && m.id === wall.id && !m.user);
mo.say({ t: "build_remove", id: wall.id });
assert((await ann.next((m) => m.t === "build_gone" && m.id === wall.id)).id === wall.id, "staff can remove any piece");

// The snapshot carries pieces; after a restart they come back with the server.
const late = await join("tok-mo", made.server.id).catch(() => null);
await pause(700);
const key = [...saved.keys()].find((k) => k.startsWith("p:"));
const rows = key ? [...saved.get(key).values()].filter((r) => r.cat === "build") : [];
assert(rows.length === 4, "pieces are written to Supabase (foundation, claim post, Ann's wall, box)");
first.kill("SIGKILL");
await start();
const sam2 = client({ t: "hello", token: "tok-sam", v: 2 });
await sam2.next((m) => m.t === "lobby");
sam2.say({ t: "create", name: "Sam's base", max: 8, access: "public" });
await sam2.next((m) => m.t === "welcome");
sam2.say({ t: "placed_hello" });
const back = (await sam2.next((m) => m.t === "placed_world")).items.filter((r) => r.cat === "build");
assert(back.length === 4 && back.some((r) => r.kind === "Claim post" && JSON.parse(r.data).auth.length === 1), "after a restart the base comes back with its claim");
sam2.say({ t: "build_hello" });
assert((await sam2.next((m) => m.t === "build_rules")).free === true, "and so does the free building setting");

for (const p of procs) p.kill("SIGKILL");
mock.close();
console.log("all build checks passed");
process.exit(0);
