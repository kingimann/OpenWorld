// Local checks for scripts.js: graph checks, who may build and edit, event
// relay with shared sequence numbers, Give item rewards and their limits,
// live object state for late joiners and keeping objects across a restart
// (placed.js with a stand-in Supabase).
import { spawn } from "node:child_process";
import http from "node:http";
import WebSocket from "ws";
import { checkGraph, isStarter } from "./scripts.js";

const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); for (const p of procs) p.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const procs = [];

// ---- Graph checks (no server needed) ----
const node = (id, type, values = [], x = 0, y = 0) => ({ id, type, x, y, values });
const giveGraph = (count = 2, item = "Apple") => JSON.stringify({
  v: 1, name: "Gift", nextId: 3,
  nodes: [node(1, "OnInteract", ["Take"]), node(2, "Give", ["", item, String(count), ""], 300, 0)],
  links: [{ a: 1, ap: 0, b: 2, bp: 0 }], notes: [{ x: 0, y: 0, w: 300, h: 200, text: "Hand <b>out</b> apples" }], vars: [{ name: "Count", type: "Number", value: "0" }],
});
let r = checkGraph(giveGraph());
assert(r.graph && JSON.parse(r.graph).nodes.length === 2, "a small graph passes the check");
assert(!JSON.parse(r.graph).notes[0].text.includes("<"), "rich text brackets are stripped from comments");
{
  const g = JSON.parse(giveGraph());
  g.links[0].via = [{ x: 10, y: 20 }, { x: "bad", y: 1 }, ...Array.from({ length: 12 }, (_, i) => ({ x: i, y: 1e9 }))];
  g.notes.push({ x: 5, y: 5, w: 200, h: 100, text: "Sticky", kind: 1, color: 42 });
  const out = JSON.parse(checkGraph(JSON.stringify(g)).graph);
  assert(out.links[0].via.length === 8 && out.links[0].via[0].x === 10 && out.links[0].via[1].y === 20000, "reroute points are kept, cleaned and capped at 8 per link");
  assert(out.notes[0].kind === 0 && out.notes[1].kind === 1 && out.notes[1].color === 0, "note kind and colour are kept and clamped");
}
assert(/Unknown node/.test(checkGraph(JSON.stringify({ nodes: [node(1, "RunCSharp")] })).error), "an unknown node type is refused");
assert(/at most 5/.test(checkGraph(giveGraph(50)).error), "Give item can't hand out more than 5");
assert(/plain supplies/.test(checkGraph(giveGraph(1, "Hiking pack")).error), "Give item can't hand out bags, clothing or the hatchet");
assert(/broken link/.test(checkGraph(JSON.stringify({ nodes: [node(1, "OnStart")], links: [{ a: 1, ap: 0, b: 9, bp: 0 }] })).error), "a link to a missing node is refused");
assert(/broken link/.test(checkGraph(JSON.stringify({ nodes: [node(1, "OnStart"), node(2, "Log")], links: [{ a: 1, ap: 5, b: 2, bp: 0 }] })).error), "a link to a port that doesn't exist is refused");
const many = { nodes: [] };
for (let i = 1; i <= 201; i++) many.nodes.push(node(i, "Number", ["1"]));
assert(/at most 200 nodes/.test(checkGraph(JSON.stringify(many)).error), "more than 200 nodes is refused");
assert(/too big/.test(checkGraph("x".repeat(60 * 1024)).error), "a graph over 48 KB is refused");
assert(/valid/.test(checkGraph("{not json").error), "text that isn't JSON is refused");
assert(checkGraph("").graph === "", "an empty script is allowed");

// The game's own starter scripts (ScriptWorld.Starter), as its JsonUtility writes them.
{
  const n = (id, type, x, y, values) => ({ id, type, x: x + 0.0, y, values, title: "", collapsed: false });
  const lamp = { v: 1, name: "Lamp script", nextId: 4, notes: [], vars: [], comment: "",
    nodes: [n(1, "OnInteract", 0, 0, ["Switch", ""]), n(2, "FlipFlop", 280, 0, []), n(3, "Light", 520, 0, ["", "Warm", "1", "8"])],
    links: [{ a: 1, ap: 0, b: 2, bp: 0, via: [] }, { a: 2, ap: 0, b: 3, bp: 0, via: [] }, { a: 2, ap: 1, b: 3, bp: 0, via: [] }, { a: 2, ap: 2, b: 3, bp: 2, via: [] }] };
  assert(isStarter("Lamp", JSON.stringify(lamp)), "the game's own Lamp script counts as the starter");
  const crate = { v: 1, name: "Crate script", nextId: 4, notes: [], vars: [],
    nodes: [n(1, "OnInteract", 0, 0, ["Use"]), n(2, "Notify", 300, 0, ["", "Hello from your crate!", "4"]), n(3, "Sound", 300, 240, ["", "Chime"])],
    links: [{ a: 1, ap: 0, b: 2, bp: 0, via: [] }, { a: 2, ap: 0, b: 3, bp: 0, via: [] }] };
  assert(isStarter("Crate", JSON.stringify(crate)), "the game's default script for other kinds counts as the starter");
  const changed = JSON.parse(JSON.stringify(crate)); changed.nodes[1].values[1] = "Something else";
  assert(!isStarter("Crate", JSON.stringify(changed)), "a starter with changed text is a written script");
  const relinked = JSON.parse(JSON.stringify(lamp)); relinked.links[3].bp = 1;
  assert(!isStarter("Lamp", JSON.stringify(relinked)) && !isStarter("Door", JSON.stringify(lamp)), "other links or another kind's starter are written scripts");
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
async function start(extra = {}) {
  PORT = 23000 + Math.floor(Math.random() * 1000);
  const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: `http://127.0.0.1:${mock.address().port}`, SUPABASE_KEY: "k",
                                                               SUPABASE_SECRET: "sk-test", PLACED_FLUSH_MS: "200", ...extra },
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

const sam = client({ t: "hello", token: "tok-sam", v: 2 });
await sam.next((m) => m.t === "lobby");
sam.say({ t: "create", name: "Sam's workshop", max: 8, access: "public" });
const made = await sam.next((m) => m.t === "welcome");
const at = made.spawn;
const gus = client({ t: "hello", token: "guest:Gus", v: 2 });
await gus.next((m) => m.t === "lobby");
gus.say({ t: "join", server: made.server.id });
const gusIn = await gus.next((m) => m.t === "welcome");
const mo = client({ t: "hello", token: "tok-mo", v: 2 });
await mo.next((m) => m.t === "lobby");
mo.say({ t: "join", server: made.server.id });
await mo.next((m) => m.t === "welcome");

sam.say({ t: "script_hello" });
const world = await sam.next((m) => m.t === "script_world");
const empty = await sam.next((m) => m.t === "placed_world");
assert(empty.items.length === 0 && world.everyone === true && world.official === false, "a new server starts with no objects and everyone may build");

gus.say({ t: "script_place", kind: "Crate", x: gusIn.spawn.x, y: gusIn.spawn.y, z: gusIn.spawn.z, ry: 0 });
const crate = await sam.next((m) => m.t === "script_thing");
assert(crate.thing.kind === "Crate" && crate.thing.ownerName === "Gus", "any player can build on a player server by default");

sam.say({ t: "script_place", kind: "Block", label: "Gift box", x: at.x + 1, y: at.y, z: at.z, ry: 30, graph: giveGraph() });
const placed = await gus.next((m) => m.t === "script_thing" && m.thing.label === "Gift box");
assert(placed.thing.owner === made.user && placed.thing.label === "Gift box" && placed.thing.graph.includes("OnInteract"), "a placed object with its script reaches everyone in the server");
const id = placed.thing.id;

sam.say({ t: "script_place", kind: "Block", x: at.x + 500, y: at.y, z: at.z, ry: 0 });
assert(/close to you/.test((await sam.next((m) => m.t === "script_error")).msg), "objects must be placed near the player");

sam.say({ t: "script_update", id, graph: JSON.stringify({ nodes: [node(1, "Eval", ["process.exit()"])] }), x: placed.thing.x, y: placed.thing.y, z: placed.thing.z, ry: 30 });
assert(/Unknown node/.test((await sam.next((m) => m.t === "script_error")).msg), "an edit with an unknown node is refused");

gus.say({ t: "script_event", id, ev: "interact", node: 0 });
const fired = await sam.next((m) => m.t === "script_fire");
const firedMo = await mo.next((m) => m.t === "script_fire");
assert(fired.id === id && fired.by === gusIn.id && fired.seq === 1 && firedMo.seq === 1, "an interact event is numbered and relayed to everyone");
gus.say({ t: "script_event", id, ev: "hit", amount: 9 });
assert(await sam.none((m) => m.t === "script_fire"), "events the script doesn't listen for are dropped");

const giveNode = JSON.parse(placed.thing.graph).nodes.find((n) => n.type === "Give").id;
sam.say({ t: "script_give", id, node: giveNode, item: 2, n: 2 });
const given = await sam.next((m) => m.t === "script_given");
assert(given.item === 2 && given.n === 2, "Give item is granted when the script really gives it");
sam.say({ t: "script_give", id, node: giveNode, item: 2, n: 2 });
assert(/too often/.test((await sam.next((m) => m.t === "script_error")).msg), "Give item has a cooldown");
await pause(2100);
sam.say({ t: "script_give", id, node: giveNode, item: 5, n: 5 });
assert(await sam.none((m) => m.t === "script_given"), "a Give the script doesn't contain is refused");

gus.say({ t: "script_update", id, label: "Mine now", x: placed.thing.x, y: placed.thing.y, z: placed.thing.z, ry: 0 });
assert(/Only the owner/.test((await gus.next((m) => m.t === "script_error")).msg), "other players can't edit someone's object");
mo.say({ t: "script_update", id, label: "Checked by staff", x: placed.thing.x, y: placed.thing.y, z: placed.thing.z, ry: 30 });
const renamed = await sam.next((m) => m.t === "script_thing" && m.thing.id === id && m.thing.label !== "Gift box");
assert(renamed.thing.label === "Checked by staff", "staff can edit any object");

gus.say({ t: "script_rules", everyone: false });
assert(/server owner/.test((await gus.next((m) => m.t === "script_error")).msg), "only the server owner changes who builds");
sam.say({ t: "script_rules", everyone: false });
assert((await mo.next((m) => m.t === "script_rules")).everyone === false, "the owner can limit building to themselves");
gus.say({ t: "script_place", kind: "Block", x: gusIn.spawn.x, y: gusIn.spawn.y, z: gusIn.spawn.z, ry: 0 });
assert(/server owner can build/.test((await gus.next((m) => m.t === "script_error")).msg), "then other players can't place objects");

gus.say({ t: "script_remove", id });
assert(/Only the owner/.test((await gus.next((m) => m.t === "script_error")).msg), "other players can't remove someone's object");
sam.say({ t: "script_remove", id });
assert((await mo.next((m) => m.t === "script_gone")).id === id, "the owner can remove an object");

const late = client({ t: "hello", token: "guest:Luna", v: 2 });
await late.next((m) => m.t === "lobby");
sam.say({ t: "script_place", kind: "Lamp", x: at.x, y: at.y, z: at.z + 1, ry: 0 });
const lamp = (await sam.next((m) => m.t === "script_thing" && m.thing.kind === "Lamp")).thing;
assert(/^t[0-9a-f]{8}$/.test(lamp.id), "object ids are random, so they don't clash after a restart");

// Create mode: the game picks the id, and objects can be turned any way and resized.
sam.say({ t: "script_place", id: "t0000beef", kind: "Pillar", x: at.x + 2, y: at.y, z: at.z, rx: 10, ry: 380, rz: -30, sx: 2, sy: 50, sz: 0, graph: "" });
const pillar = (await sam.next((m) => m.t === "script_thing" && m.thing.kind === "Pillar")).thing;
assert(pillar.id === "t0000beef" && pillar.ry === 20 && pillar.rz === 330 && pillar.sx === 2 && pillar.sy === 50 && pillar.sz === 1 && pillar.graph === "",
       "a placed object keeps the game's id, its full turn and its size (including values above 10)");
sam.say({ t: "script_place", id: "t0000beef", kind: "Pillar", x: at.x + 2, y: at.y, z: at.z });
const second = (await sam.next((m) => m.t === "script_thing" && m.thing.kind === "Pillar")).thing;
assert(second.id !== "t0000beef" && /^t[0-9a-f]{8}$/.test(second.id), "an id that is already taken gets a fresh one");
sam.say({ t: "script_update", id: pillar.id, x: at.x + 20, y: at.y, z: at.z, rx: 0, ry: 90, rz: 0, sx: 0.5, sy: 1001, sz: 0.02 });
const resized = (await sam.next((m) => m.t === "script_thing" && m.thing.id === pillar.id)).thing;
assert(resized.x > at.x + 19 && resized.ry === 90 && resized.sx === 0.5 && resized.sy === 1000 && resized.sz === 0.1, "objects can be moved up to 30 m away, turned and resized");
sam.say({ t: "script_remove", id: pillar.id });
await sam.next((m) => m.t === "script_gone" && m.id === pillar.id);
sam.say({ t: "script_remove", id: second.id });
await sam.next((m) => m.t === "script_gone" && m.id === second.id);

// Live state: only the keeper (longest in the server, here Sam) reports it.
gus.say({ t: "placed_state", id: lamp.id, state: JSON.stringify({ l: 1, c: "Red" }) });
assert(await mo.none((m) => m.t === "placed_state"), "live state from a player who isn't the keeper is ignored");
sam.say({ t: "placed_state", id: lamp.id, state: "not json" });
assert(await mo.none((m) => m.t === "placed_state"), "live state that isn't JSON is ignored");
sam.say({ t: "placed_state", id: lamp.id, state: JSON.stringify({ l: 0, c: "Blue" }) });
const lampState = await mo.next((m) => m.t === "placed_state");
assert(lampState.id === lamp.id && JSON.parse(lampState.state).c === "Blue", "the keeper's live state reaches the others");

late.say({ t: "join", server: made.server.id });
await late.next((m) => m.t === "welcome");
late.say({ t: "script_hello" });
const lateWorld = await late.next((m) => m.t === "script_world");
const lateItems = (await late.next((m) => m.t === "placed_world")).items;
const lateLamp = lateItems.find((t) => t.id === lamp.id);
assert(lateItems.length === 2 && lateLamp && JSON.parse(lateLamp.state).l === 0 && lateWorld.everyone === false, "a player who joins later gets the objects, their current state and the rules");

// Edit locks: while Mo has the lamp selected nobody else changes it.
mo.say({ t: "placed_lock", id: lamp.id, on: true });
const locked = await sam.next((m) => m.t === "placed_locked" && m.id === lamp.id);
assert(locked.name === "Mo" && locked.user, "selecting an object locks it and everyone sees who is editing it");
sam.say({ t: "script_update", id: lamp.id, x: lamp.x + 1, y: lamp.y, z: lamp.z, ry: 0 });
assert(/Mo is editing/.test((await sam.next((m) => m.t === "script_error")).msg), "others can't change a locked object");
const snapped = (await sam.next((m) => m.t === "script_thing" && m.thing.id === lamp.id)).thing;
assert(Math.abs(snapped.x - lamp.x) < 0.01, "a refused change sends the server's copy back so the object snaps back");
gus.say({ t: "placed_lock", id: lamp.id, on: true });
assert((await gus.next((m) => m.t === "placed_locked")).name === "Mo", "trying to lock a locked object tells you who has it");
mo.say({ t: "placed_lock", id: lamp.id, on: false });
assert((await sam.next((m) => m.t === "placed_locked" && m.id === lamp.id)).user === "", "releasing the lock tells everyone");

// Conflicts: a script saved from an older version by someone else is refused.
const lampGraph = (n) => JSON.stringify({ v: 1, name: "Lamp", nextId: 2, nodes: [node(1, "Log", ["v" + n])], links: [] });
sam.say({ t: "script_update", id: lamp.id, graph: lampGraph(1), x: lamp.x, y: lamp.y, z: lamp.z, base: snapped.rev });
const v1 = (await sam.next((m) => m.t === "script_thing" && m.thing.id === lamp.id)).thing;
assert(v1.rev === snapped.rev + 1, "each change bumps the object's revision");
mo.say({ t: "script_update", id: lamp.id, graph: lampGraph(2), x: lamp.x, y: lamp.y, z: lamp.z, base: v1.rev });
await sam.next((m) => m.t === "script_thing" && m.thing.id === lamp.id && m.thing.rev === v1.rev + 1);
sam.say({ t: "script_update", id: lamp.id, graph: lampGraph(3), x: lamp.x, y: lamp.y, z: lamp.z, base: v1.rev });
assert(/changed this script first/.test((await sam.next((m) => m.t === "script_error")).msg), "saving over someone else's newer script is refused");
const kept = (await sam.next((m) => m.t === "script_thing" && m.thing.id === lamp.id)).thing;
assert(kept.graph.includes("v2"), "and the newer script is sent back to you");
sam.say({ t: "script_update", id: lamp.id, x: lamp.x + 1, y: lamp.y, z: lamp.z, ry: 0, base: v1.rev });
assert((await sam.next((m) => m.t === "script_thing" && m.thing.id === lamp.id)).thing.x > lamp.x + 0.5, "moving doesn't need the latest revision");
sam.say({ t: "placed_state", id: lamp.id, state: JSON.stringify({ l: 0, c: "Blue" }) });   // the new script started fresh; report the lamp again
await mo.next((m) => m.t === "placed_state" && m.id === lamp.id);

// Official servers: staff only by default.
sam.say({ t: "leave_server" });
await pause(150);
sam.say({ t: "join", server: "courtyard" });
const official = await sam.next((m) => m.t === "welcome");
sam.say({ t: "script_place", kind: "Block", x: official.spawn.x, y: official.spawn.y, z: official.spawn.z, ry: 0 });
assert(/official servers/.test((await sam.next((m) => m.t === "script_error")).msg), "players can't build on official servers");
sam.say({ t: "script_hello" });
assert((await sam.next((m) => m.t === "script_world")).official === true, "an official server tells the game building is for staff");

// Restart: the objects (with state and rules) come back from Supabase when
// Sam creates a server with the same name again.
await pause(600);   // let the batched write go out
const key = [...saved.keys()].find((k) => k.startsWith("p:"));
assert(key && [...saved.get(key).values()].filter((r) => r.id !== "m:seed").length === 3 && [...saved.get(key).values()].some((r) => r.cat === "meta"), "placed objects and rules are written to Supabase");
assert([...saved.get(key).values()].some((r) => r.id === "m:seed" && JSON.parse(r.data) === 1931), "the world seed is saved with the world");
first.kill("SIGKILL");
await start();
const sam2 = client({ t: "hello", token: "tok-sam", v: 2 });
await sam2.next((m) => m.t === "lobby");
sam2.say({ t: "create", name: "Sam's workshop", max: 8, access: "public" });
await sam2.next((m) => m.t === "welcome");
sam2.say({ t: "script_hello" });
const backRules = await sam2.next((m) => m.t === "script_world");
const back = (await sam2.next((m) => m.t === "placed_world")).items;
const backLamp = back.find((t) => t.id === lamp.id);
assert(back.length === 2 && backLamp && backLamp.kind === "Lamp" && JSON.parse(backLamp.state).c === "Blue" && backRules.everyone === false,
       "after a restart the server's objects, their state and its rules come back");
sam2.say({ t: "script_remove", id: lamp.id });
await sam2.next((m) => m.t === "script_gone");
await pause(600);
assert(!saved.get(key).has(lamp.id), "removing an object removes it from Supabase too");

// SCRIPTS_OFFICIAL=all: everyone may build on official servers, and the game is
// told so (it blocks Create mode on its own side when script_world says official).
for (const p of procs) p.kill("SIGKILL");
await start({ SCRIPTS_OFFICIAL: "all" });
const ann = client({ t: "hello", token: "tok-sam", v: 2 });
await ann.next((m) => m.t === "lobby");
ann.say({ t: "join", server: "courtyard" });
const annIn = await ann.next((m) => m.t === "welcome");
ann.say({ t: "script_hello" });
const openRules = await ann.next((m) => m.t === "script_world");
assert(openRules.official === false, "with SCRIPTS_OFFICIAL=all an official server doesn't block building in the game");
ann.say({ t: "script_place", kind: "Block", x: annIn.spawn.x, y: annIn.spawn.y, z: annIn.spawn.z, ry: 0 });
assert((await ann.next((m) => m.t === "script_thing" || m.t === "script_error")).t === "script_thing", "with SCRIPTS_OFFICIAL=all a player can build on an official server");

for (const p of procs) p.kill("SIGKILL");
mock.close();
console.log("all script checks passed");
process.exit(0);
