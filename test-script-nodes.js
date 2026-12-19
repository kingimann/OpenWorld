// Local checks for the extra visual-scripting nodes (script-nodes.js, the
// game's ScriptNodesMore.cs): every new type passes the graph check with its
// ports, bad names/keys/items/props are refused, and the new player events
// (key, hurt) are relayed only to scripts that listen, with hurt clamped.
import { spawn } from "node:child_process";
import http from "node:http";
import WebSocket from "ws";
import { checkGraph, NODE_TYPES } from "./scripts.js";
import { MORE_NODES, GAME_NODES } from "./script-nodes.js";

const procs = [];
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); for (const p of procs) p.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
const node = (id, type, values = [], x = 0, y = 0) => ({ id, type, x, y, values });
const graph = (nodes, links = []) => JSON.stringify({ v: 1, nodes, links });

// ---- Graph checks ----
assert(Object.keys(MORE_NODES).length === 119 && Object.keys(GAME_NODES).length === 20, "96 extra, 3 cash and 20 ready-made node types are known");
assert(Object.keys(MORE_NODES).every((t) => NODE_TYPES[t] === MORE_NODES[t]), "every extra type is in NODE_TYPES with the same ports");
const all = Object.keys(MORE_NODES).map((t, i) => node(i + 1, t));
assert(!!checkGraph(graph(all)).graph, "a graph using all 116 new nodes (default fields) passes");
// Ports: chain Switch's last output (4) into Log, and CallFunction's Result (1) into Log's message.
const fn = [node(1, "OnStart"), node(2, "Switch", ["", "2"]), node(3, "CallFunction", ["", "Add one", "4"]), node(4, "Function", ["Add one"]), node(5, "Return"), node(6, "Log")];
const links = [{ a: 1, ap: 0, b: 2, bp: 0 }, { a: 2, ap: 4, b: 3, bp: 0 }, { a: 4, ap: 0, b: 5, bp: 0 }, { a: 4, ap: 1, b: 5, bp: 1 }, { a: 3, ap: 1, b: 6, bp: 1 }];
assert(JSON.parse(checkGraph(graph(fn, links)).graph).links.length === 5, "links to the new nodes' last ports pass");
assert(/broken link/.test(checkGraph(graph(fn, [{ a: 2, ap: 5, b: 3, bp: 0 }])).error), "a link past Switch's 5 outputs is refused");
assert(/broken link/.test(checkGraph(graph([node(1, "Return"), node(2, "Log")], [{ a: 1, ap: 0, b: 2, bp: 0 }])).error), "Return has no outputs");
assert(/Variable names/.test(checkGraph(graph([node(1, "SetSceneVar", ["", "High<>score", "1"])])).error) === false, "rich text is stripped before the name check");
assert(/Variable names/.test(checkGraph(graph([node(1, "SetSaved", ["", "a/b", "1"])])).error), "saved variable names can't hold slashes");
assert(/Variable names/.test(checkGraph(graph([node(1, "GetObjectVar", ["", "x".repeat(30)])])).error), "object variable names are at most 24 letters");
assert(/Function names/.test(checkGraph(graph([node(1, "Function", ["run();"])])).error), "function names use plain letters");
assert(/Unknown key/.test(checkGraph(graph([node(1, "OnKey", ["Escape"])])).error), "On key only listens to keys from Controls");
assert(/Unknown key/.test(checkGraph(graph([node(1, "KeyHeld", ["F12"])])).error), "Key held only reads keys from Controls");
assert(!!checkGraph(graph([node(1, "OnKey", ["Use", "10"])])).graph, "On key with Use passes");
assert(/plain supplies/.test(checkGraph(graph([node(1, "TakeItem", ["", "Hatchet", "1"])])).error), "Take item only takes plain supplies");
assert(/at most 5/.test(checkGraph(graph([node(1, "TakeItem", ["", "Apple", "9"])])).error), "Take item takes at most 5");
assert(/plain supplies/.test(checkGraph(graph([node(1, "HasItem", ["Hiking pack"])])).error), "Item count only knows plain supplies");
assert(/Unknown prop/.test(checkGraph(graph([node(1, "SpawnAt", ["", "Tank", ""])])).error), "Spawn prop at only spawns known props");
assert(/Sunrise or Sunset/.test(checkGraph(graph([node(1, "OnDayNight", ["Noon"])])).error), "On sunrise/sunset needs Sunrise or Sunset");

// Ready-made nodes
assert(!!checkGraph(graph([node(1, "KeyDoor", ["Open", "Gold key", "Yes", "5"]), node(2, "Pickup", ["1.5", "Apple", "2", "Gold key", "1", "Score", "30"])])).graph, "a locked door and a key pickup pass");
assert(/plain supplies/.test(checkGraph(graph([node(1, "Pickup", ["1.5", "Hatchet"])])).error), "pickups only give plain supplies");
assert(/at most 5/.test(checkGraph(graph([node(1, "Pickup", ["1.5", "Apple", "50"])])).error), "pickups give at most 5");
assert(/Unknown prop/.test(checkGraph(graph([node(1, "Spawner", ["Tank"])])).error), "the spawner only spawns known props");
assert(/names use letters/.test(checkGraph(graph([node(1, "AddScore", ["", "score<script>/x"])])).error), "score names are plain");
assert(/names use letters/.test(checkGraph(graph([node(1, "KeyDoor", ["Open", "key;drop"])])).error), "key names are plain");
assert(/choice/.test(checkGraph(graph([node(1, "Patrol", ["0,0,0; 1,0,0", "2", "1", "Teleport"])])).error), "unknown choices are refused");
assert(!!checkGraph(graph([node(1, "ResetGame", ["", ""])])).graph, "Reset game with no score name (reset all) passes");

// ---- Event relay (key, hurt) on a real server with a stand-in Supabase ----
const mock = http.createServer(async (req, res) => {
  const reply = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  for await (const _ of req);
  const auth = (req.headers.authorization || "").replace("Bearer ", "");
  if (auth !== "tok-sam") return reply(auth === "k" ? 200 : 401, auth === "k" ? null : { msg: "bad token" });
  if (req.url === "/auth/v1/user") return reply(200, { id: "00000000-0000-0000-0000-0000000000a1", email: "x@x.com", user_metadata: { username: "sam" } });
  if (req.url.startsWith("/rest/v1/profiles")) return reply(200, [{ username: "sam", display_name: "Sam", role: "player" }]);
  if (req.url === "/rest/v1/rpc/my_ban" || req.url === "/rest/v1/rpc/friend_ids") return reply(200, []);
  reply(200, null);
});
await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
const PORT = 24000 + Math.floor(Math.random() * 1000);
const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: `http://127.0.0.1:${mock.address().port}`, SUPABASE_KEY: "k", SUPABASE_SECRET: "" },
                                                     stdio: ["ignore", "pipe", "inherit"] });
procs.push(proc);
await new Promise((ok) => proc.stdout.on("data", (d) => { if (String(d).includes("Listening")) ok(); }));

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
  return { next, none, say: (m) => ws.send(JSON.stringify(m)), close: () => ws.close() };
}

const sam = client({ t: "hello", token: "tok-sam", v: 2 });
await sam.next((m) => m.t === "lobby");
sam.say({ t: "create", name: "Sam's lab", max: 8, access: "public" });
const made = await sam.next((m) => m.t === "welcome");
const gus = client({ t: "hello", token: "guest:Gus", v: 2 });
await gus.next((m) => m.t === "lobby");
gus.say({ t: "join", server: made.server.id });
await gus.next((m) => m.t === "welcome");
sam.say({ t: "script_hello" });
await sam.next((m) => m.t === "placed_world");

const at = made.spawn;
const keyGraph = graph([node(1, "OnKey", ["Use", "10"]), node(2, "OnPlayerHurt", ["10"]), node(3, "Log")], [{ a: 1, ap: 0, b: 3, bp: 0 }, { a: 2, ap: 0, b: 3, bp: 0 }]);
sam.say({ t: "script_place", kind: "Block", label: "Key box", x: at.x + 1, y: at.y, z: at.z, ry: 0, graph: keyGraph });
const box = (await gus.next((m) => m.t === "script_thing" && m.thing.label === "Key box")).thing;
sam.say({ t: "script_place", kind: "Block", label: "Plain box", x: at.x + 2, y: at.y, z: at.z, ry: 0, graph: graph([node(1, "OnStart")]) });
const plain = (await gus.next((m) => m.t === "script_thing" && m.thing.label === "Plain box")).thing;

sam.say({ t: "script_event", id: box.id, ev: "key", node: 1 });
const k = await gus.next((m) => m.t === "script_fire");
assert(k.ev === "key" && k.node === 1 && k.amount === 0, "a key press on an On key object is numbered and relayed");
sam.say({ t: "script_event", id: box.id, ev: "hurt", node: 2, amount: 9999 });
const h = await gus.next((m) => m.t === "script_fire");
assert(h.ev === "hurt" && h.amount === 200 && h.seq === k.seq + 1, "a hurt event is relayed with the damage clamped to 200");
sam.say({ t: "script_event", id: plain.id, ev: "key", node: 1 });
assert(await gus.none((m) => m.t === "script_fire"), "key events for a script without On key are dropped");
sam.say({ t: "script_event", id: box.id, ev: "keylogger", node: 1 });
assert(await gus.none((m) => m.t === "script_fire"), "unknown event names are dropped");

// Ready-made events: a Pickup listens for enter, Health for hit, Door (with key) for interact; a Pickup may give its item.
const kitGraph = graph([node(1, "Pickup", ["1.5", "Apple", "2", "", "1", "Score", "0"]), node(2, "Health", ["30"]), node(3, "KeyDoor", ["Open"])]);
sam.say({ t: "script_place", kind: "Crate", label: "Kit box", x: at.x + 3, y: at.y, z: at.z, ry: 0, graph: kitGraph });
const kit = (await gus.next((m) => m.t === "script_thing" && m.thing.label === "Kit box")).thing;
for (const ev of ["enter", "hit", "interact"]) {
  sam.say({ t: "script_event", id: kit.id, ev, node: 0, amount: 5 });
  const f = await gus.next((m) => m.t === "script_fire");
  assert(f.ev === ev, `${ev} events reach a script that only has ready-made nodes`);
}
sam.say({ t: "script_event", id: plain.id, ev: "enter", node: 1 });
assert(await gus.none((m) => m.t === "script_fire"), "enter events for a script without enter nodes are dropped");
sam.say({ t: "script_give", id: kit.id, node: 1, item: 2, n: 2 });
const got = await sam.next((m) => m.t === "script_given" || m.t === "script_error");
assert(got.t === "script_given" && got.item === 2 && got.n === 2, "a Pickup's item is granted by the server");
sam.say({ t: "script_give", id: kit.id, node: 2, item: 2, n: 2 });
assert(await sam.none((m) => m.t === "script_given"), "a give from a node that isn't a Give or Pickup is refused");

sam.close(); gus.close();
proc.kill("SIGKILL"); mock.close();
console.log("script nodes: all checks passed");
process.exit(0);
