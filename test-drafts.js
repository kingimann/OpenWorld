// Local checks for drafts.js: private editing in Create mode (a copy of the
// placed objects only the player sees), publishing it into the live world with
// conflict checks, discarding it, and what stays live-only.
import { spawn } from "node:child_process";
import http from "node:http";
import WebSocket from "ws";
import { createDrafts } from "./drafts.js";
import { sendText } from "./transfer.js";
import { createPlaced } from "./placed.js";
import { createBuild } from "./build.js";
import { createVehicles } from "./vehicles.js";
import { createPerms } from "./perms.js";

const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); for (const p of procs) p.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const procs = [];

// A private editor triggers filtered delivery for everyone else. Preserve
// negotiated transfer framing in this path, including legacy peers.
{
  function peer(bulk) {
    const messages = [];
    return { messages, ws: { client: { bulk }, readyState: 1, OPEN: 1, send: text => messages.push(text) } };
  }
  const editor = { ...peer(true), draft: {} }, modern = peer(true), old = peer(false), omitted = peer(true);
  const room = { players: new Map([editor, modern, old, omitted].map((p, i) => [i, p])) };
  const drafts = createDrafts({ sendText });
  const obj = { t: "fx_put", items: [{ data: "large".repeat(15000) }] };
  drafts.quiet(() => { throw Error("must filter live edits"); })(room, obj, omitted);
  const text = JSON.stringify(obj);
  const decoded = Buffer.concat(modern.messages.map(m => Buffer.from(m.split(":")[3], "base64"))).toString();
  assert(modern.messages.length > 1 && decoded === text && old.messages.length === 1 && old.messages[0] === text,
         "filtered broadcasts frame large updates only for peers who negotiated them");
  assert(!editor.messages.length && !omitted.messages.length, "private and excluded recipients still hear no live edits");
}

// Both forms of storage can be filled live after an editor deletes an empty copy.
{
  const live = { id: "town", name: "Town", players: new Map(), placedLoaded: true };
  const c = { user: "sam", name: "Sam", room: live.id, ws: [] };
  const send = (ws, m) => ws.push(m);
  const placed = createPlaced({ send });
  const drafts = createDrafts({ servers: new Map([[live.id, live]]), placed, send });
  placed.put(live, { id: "rack", cat: "fx", kind: "Shelving" });
  placed.put(live, { id: "box", cat: "build", kind: "Equipment case" });
  drafts.handle(c, { t: "draft_on" });
  await Promise.resolve();
  const full = JSON.stringify({ shelfStorage: true, rev: 1, items: [{ id: 2, a: 1 }] });
  for (const id of ["rack", "box"]) {
    placed.drop(c.draft, id);
    placed.setState(live, id, full);
  }
  drafts.handle(c, { t: "draft_publish" });
  assert(c.ws.find(m => m.t === "draft_published").skipped.length === 2 &&
    ["rack", "box"].every(id => placed.get(live, id)?.state === full), "publish protects live deposits after private removal");
  for (const id of ["rack", "box"]) placed.setState(live, id, '{"items":[]}');
  drafts.handle(c, { t: "draft_publish" });
  assert(placed.list(live).length === 0, "the same removals can publish once the live storage is empty");
  drafts.closed(live);
}

// Direct routing checks with the real permissions, building and vehicle modules.
{
  const live = { id: "home", name: "Home", owner: "owner", players: new Map(), placedLoaded: true };
  const servers = new Map([[live.id, live]]);
  const c = { user: "bob", id: "one", name: "Bob", room: live.id, ws: [], state: { x: 0, y: 0, z: 0 } };
  const send = (ws, m) => ws.push(m);
  const shared = [], broadcast = (w, m) => { if (w === live) shared.push(m); };
  const placed = createPlaced({ send });
  const rank = () => 0;
  const ledger = [];
  const ac = { spend: (...args) => { ledger.push(args); return true; }, gained: (...args) => ledger.push(args) };
  const ctx = { servers, placed, send, rank, broadcast, ac };
  createPerms(ctx);
  const drafts = createDrafts(ctx);
  const build = createBuild({ ...ctx, servers: drafts.view(servers), broadcast: drafts.quiet(broadcast) });
  const vehicles = createVehicles(ctx);
  function action(m) {
    if (drafts.handle(c, m) || drafts.refuse(c, m)) return;
    if (!drafts.run(c, () => build.handle(c, m))) vehicles.handle(c, m);
  }
  const grant = (...flags) => placed.meta(live, "perms", { everyone: [], users: { bob: { flags } } });
  grant("build");
  placed.meta(live, "build.free", false);
  const car = { t: "veh_place", id: "b12345678", k: 0, x: 1, y: 0, z: 1 };
  action(car);
  const parked = JSON.stringify(placed.get(live, car.id));
  assert(parked && shared.at(-1).t === "veh_place", "delegated builder can place a vehicle in Live");
  shared.length = 0;
  action({ t: "draft_on" });
  action({ ...car, id: "b00000000" });
  assert(c.ws.at(-1)?.t === "veh_deny" && !placed.get(live, "b00000000"), "vehicle placement cannot race draft entry");
  await Promise.resolve();
  for (const ask of [{ ...car, id: "b12345677" }, { ...car, t: "veh_move", x: 8 },
                     { ...car, t: "veh_lock", on: 1 }, { ...car, t: "veh_remove" }]) {
    c.ws.length = 0;
    action(ask);
    assert(c.ws.at(-1)?.t === "veh_deny" && c.ws.at(-1)?.id === ask.id && !shared.length &&
      JSON.stringify(placed.get(live, car.id)) === parked && !placed.get(live, "b12345677"), ask.t + " does not alter or broadcast a private vehicle edit");
  }
  const wall = { t: "build_place", kind: "Wall", x: 1, y: 0, z: 3, mode: "create" };
  action(wall);
  const piece = placed.list(c.draft, "build")[0];
  assert(piece && JSON.parse(piece.data).freePlacement && !ledger.length && !placed.get(live, piece.id),
         "delegated Create placement stays private without charging");
  action({ t: "build_grade", id: piece.id, grade: 1, mode: "create" });
  assert(JSON.parse(placed.get(c.draft, piece.id).data).grade === 1 && !ledger.length, "Create upgrades use the same free path");
  for (const t of ["build_place", "build_remove", "build_repair", "build_grade"]) {
    action({ ...wall, id: piece.id, grade: 2, x: 2, mode: "survival", t });
    assert(c.ws.at(-1)?.about === t && !ledger.length, t + " in a draft cannot debit or refund live supplies");
  }
  action({ t: "script_cash", r: 7, op: "take" });
  assert(c.ws.at(-1)?.r === 7 && c.ws.at(-1)?.ok === false && !ledger.length, "draft cash requests cannot change a real wallet");
  grant();
  action({ ...wall, x: 4 });
  assert(c.ws.at(-1)?.t === "build_error" && placed.list(c.draft, "build").length === 1, "revoked grants apply immediately to an open draft");
  action({ t: "draft_publish" });
  assert(c.ws.at(-1)?.error && !placed.get(live, piece.id), "publication rechecks room grants without losing the draft");
  grant("build");
  action({ t: "draft_publish" });
  assert(placed.get(live, piece.id) && !ledger.length, "restoring permission allows publication");
  placed.put(c.draft, { id: "custom", cat: "mdef", data: "custom", owner: c.user });
  placed.put(c.draft, { id: "instance", cat: "model", kind: "custom", owner: c.user });
  action({ t: "draft_publish" });
  assert(c.ws.at(-1)?.error && !placed.get(live, "custom") && !placed.get(live, "instance"), "import rights are checked before publishing dependent instances");
  action({ t: "draft_off", discard: true });
  action({ ...wall, x: 4, mode: "survival" });
  assert(ledger.length > 0, "survival in Live still charges supplies");
  action({ ...car, t: "veh_move", x: 4 });
  assert(placed.get(live, car.id).x === 4, "editing a live vehicle still works after leaving Private");
  action({ t: "draft_on" });
  action({ t: "draft_off" });
  await Promise.resolve();
  assert(!c.draft && !c.draftJoining, "a late draft entry cannot reopen a closed private session");
  drafts.closed(live);
}

// ---- Stand-in Supabase: Sam (player) and Mo (moderator) ----
const saved = new Map();   // stand-in placed_objects: world key -> Map id -> row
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
  const who = auth === "tok-sam" ? "sam" : auth === "tok-mo" ? "mo" : null;
  if (!who) return reply(401, { msg: "bad token" });
  if (req.url === "/auth/v1/user") return reply(200, { id: who === "mo" ? "00000000-0000-0000-0000-0000000000b2" : "00000000-0000-0000-0000-0000000000a1", email: "x@x.com", user_metadata: { username: who } });
  if (req.url.startsWith("/rest/v1/profiles")) return reply(200, [{ username: who, display_name: who === "mo" ? "Mo" : "Sam", role: who === "mo" ? "moderator" : "player" }]);
  if (req.url === "/rest/v1/rpc/my_ban") return reply(200, []);
  if (req.url === "/rest/v1/rpc/friend_ids") return reply(200, []);
  if (req.url === "/rest/v1/rpc/load_player_state") return reply(200, null);
  reply(200, null);
});
await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
let PORT = 0;
async function start() {
  PORT = 23000 + Math.floor(Math.random() * 1000);
  const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: `http://127.0.0.1:${mock.address().port}`, SUPABASE_KEY: "k",
                                                               SUPABASE_SECRET: "sk-test", PLACED_FLUSH_MS: "200" },
                                                       stdio: ["ignore", "pipe", "inherit"] });
  procs.push(proc);
  await new Promise((ok) => proc.stdout.on("data", (d) => { if (String(d).includes("Listening")) ok(); }));
  return proc;
}
const first = await start();

function client(first) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const inbox = [], waiters = [];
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


const node = (id, type, values = [], x = 0, y = 0) => ({ id, type, x, y, values });
const giveGraph = () => JSON.stringify({ v: 1, name: "Gift", nextId: 3, nodes: [node(1, "OnInteract", ["Take"]), node(2, "Give", ["", "Apple", "1", ""], 300, 0)],
                                         links: [{ a: 1, ap: 0, b: 2, bp: 0 }] });

const sam = client({ t: "hello", token: "tok-sam", v: 2 });
await sam.next((m) => m.t === "lobby");
sam.say({ t: "create", name: "Sam's studio", max: 8, access: "public" });
const made = await sam.next((m) => m.t === "welcome");
const at = made.spawn;
const mo = client({ t: "hello", token: "tok-mo", v: 2 });
await mo.next((m) => m.t === "lobby");
mo.say({ t: "join", server: made.server.id });
await mo.next((m) => m.t === "welcome");
const gus = client({ t: "hello", token: "guest:Gus", v: 2 });
await gus.next((m) => m.t === "lobby");
gus.say({ t: "join", server: made.server.id });
await gus.next((m) => m.t === "welcome");

sam.say({ t: "script_hello" });
await sam.next((m) => m.t === "placed_world");
sam.say({ t: "script_place", kind: "Block", label: "Live box", x: at.x + 1, y: at.y, z: at.z, ry: 0 });
const liveBox = (await mo.next((m) => m.t === "script_thing" && m.thing.label === "Live box")).thing;
await sam.next((m) => m.t === "script_thing" && m.thing.label === "Live box");
sam.say({ t: "script_place", kind: "Block", label: "Old sign", x: at.x + 2, y: at.y, z: at.z, ry: 0 });
const oldSign = (await mo.next((m) => m.t === "script_thing" && m.thing.label === "Old sign")).thing;
await sam.next((m) => m.t === "script_thing" && m.thing.label === "Old sign");
sam.say({ t: "script_place", kind: "Block", label: "Gift", x: at.x + 3, y: at.y, z: at.z, ry: 0, graph: giveGraph() });
const gift = (await sam.next((m) => m.t === "script_thing" && m.thing.label === "Gift")).thing;
await mo.next((m) => m.t === "script_thing" && m.thing.label === "Gift");

sam.say({ t: "draft_on" });
const on = await sam.next((m) => m.t === "draft_state");
assert(on.on === true && on.changes === 0 && on.resumed === false, "private editing starts with no changes");
await sam.next((m) => m.t === "world_reload");
sam.say({ t: "script_hello" });
const draftWorld = (await sam.next((m) => m.t === "placed_world")).items;
assert(draftWorld.length === 3 && draftWorld.some((r) => r.id === liveBox.id), "the private copy starts as the live world");

await pause(3100);   // scripts.js allows 3 places, then one a second
sam.say({ t: "script_place", kind: "Crate", label: "Draft crate", x: at.x, y: at.y, z: at.z + 2, ry: 0 });
const crate = (await sam.next((m) => m.t === "script_thing" && m.thing.label === "Draft crate")).thing;
assert(await mo.none((m) => m.t === "script_thing"), "objects placed in a private copy aren't sent to anyone else");
sam.say({ t: "script_update", id: liveBox.id, label: "Moved box", x: liveBox.x, y: liveBox.y, z: liveBox.z + 3, ry: 90 });
await sam.next((m) => m.t === "script_thing" && m.thing.id === liveBox.id);
sam.say({ t: "script_update", id: oldSign.id, label: "New sign", x: oldSign.x, y: oldSign.y, z: oldSign.z, ry: 45 });
await sam.next((m) => m.t === "script_thing" && m.thing.id === oldSign.id);
assert(await mo.none((m) => m.t === "script_thing"), "edits to live objects in a private copy stay private");
const counted = await sam.next((m) => m.t === "draft_state" && m.changes === 3);
assert(counted.on === true, "the game hears how many changes are waiting");

mo.say({ t: "script_hello" });
const liveNow = (await mo.next((m) => m.t === "placed_world")).items;
assert(!liveNow.some((r) => r.label === "Draft crate") && liveNow.find((r) => r.id === liveBox.id).label === "Live box", "the live world doesn't have private changes");
mo.say({ t: "script_place", kind: "Lamp", label: "Mo lamp", x: at.x - 2, y: at.y, z: at.z, ry: 0 });
await mo.next((m) => m.t === "script_thing" && m.thing.label === "Mo lamp");
assert(await sam.none((m) => m.t === "script_thing" && m.thing.label === "Mo lamp"), "live edits by others don't land in a private copy");
mo.say({ t: "script_update", id: oldSign.id, label: "Mo's sign", x: oldSign.x, y: oldSign.y, z: oldSign.z, ry: 0 });
await mo.next((m) => m.t === "script_thing" && m.thing.id === oldSign.id);

sam.say({ t: "script_give", id: gift.id, node: 2, item: 1, n: 1 });
assert(/live world/.test((await sam.next((m) => m.t === "draft_note")).text), "script gives are refused while editing privately");
assert(await sam.none((m) => m.t === "script_given"), "so no real items come out of a private copy");

sam.say({ t: "draft_publish" });
const pub = await sam.next((m) => m.t === "draft_published");
assert(pub.put === 2 && pub.removed === 0 && pub.skipped.length === 1 && pub.skipped[0].id === oldSign.id && /someone else/.test(pub.skipped[0].why),
       "publish copies changes into the live world and skips an object someone else changed meanwhile");
const reload = await mo.next((m) => m.t === "world_reload");
assert(reload.by === "Sam", "everyone else is told to load the world again");
mo.say({ t: "script_hello" });
const after = (await mo.next((m) => m.t === "placed_world")).items;
assert(after.some((r) => r.id === crate.id) && after.find((r) => r.id === liveBox.id).label === "Moved box" && after.find((r) => r.id === oldSign.id).label === "Mo's sign",
       "after publishing the live world has the private changes and keeps the other player's edit");
const left = await sam.next((m) => m.t === "draft_state" && m.on === true && m.changes === 1);
assert(left, "the skipped change stays in the private copy");

sam.say({ t: "script_remove", id: crate.id });
await sam.next((m) => m.t === "script_gone" && m.id === crate.id);
sam.say({ t: "draft_off" });
const off = await sam.next((m) => m.t === "draft_state" && m.on === false);
assert(off.changes === 2, "switching back to live keeps the private copy for later");
await sam.next((m) => m.t === "world_reload");
sam.say({ t: "script_hello" });
const liveAgain = (await sam.next((m) => m.t === "placed_world")).items;
assert(liveAgain.some((r) => r.id === crate.id) && liveAgain.some((r) => r.label === "Mo lamp"), "back in live the player sees the live world");
await pause(1100);
sam.say({ t: "script_place", kind: "Block", label: "Seen live", x: at.x, y: at.y, z: at.z - 2, ry: 0 });
assert((await mo.next((m) => m.t === "script_thing" && m.thing.label === "Seen live")).thing, "live editing works as before");

sam.say({ t: "draft_on" });
const back = await sam.next((m) => m.t === "draft_state" && m.on === true && "resumed" in m);
assert(back.resumed === true && back.changes === 2, "turning private editing on again resumes the copy");
sam.say({ t: "draft_off", discard: true });
const gone = await sam.next((m) => m.t === "draft_state" && m.on === false);
assert(gone.changes === 0, "discard throws the private copy away");
sam.say({ t: "draft_on" });
assert((await sam.next((m) => m.t === "draft_state" && m.on === true && "resumed" in m)).resumed === false, "after discarding, a new copy starts from the live world");
sam.say({ t: "draft_off" });
await sam.next((m) => m.t === "draft_state" && m.on === false);

await pause(500);
assert(![...saved.keys()].some((k) => k.startsWith("d:")), "private copies are never saved to Supabase");
const liveRows = saved.get([...saved.keys()].find((k) => k.startsWith("p:")));
assert(liveRows && [...liveRows.values()].some((r) => r.label === "Moved box"), "published changes are saved like any live edit");

for (const p of procs) p.kill("SIGKILL");
mock.close();
console.log("drafts: all checks passed");
process.exit(0);
