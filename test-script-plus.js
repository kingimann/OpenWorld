// Local checks for script-plus.js (the game's ScriptNodesPlus.cs / ScriptModels.cs):
// the new node types pass the graph check with their ports, bad values are
// refused, model kinds ("Model:<name>") can be placed, Quest giver / Challenge
// hear interact events, and a Quest giver's reward is granted like Give item.
import { spawn } from "node:child_process";
import http from "node:http";
import WebSocket from "ws";
import { checkGraph, NODE_TYPES, isKind } from "./scripts.js";
import { PLUS_NODES, isModelKind } from "./script-plus.js";

const procs = [];
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); for (const p of procs) p.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
const node = (id, type, values = [], x = 0, y = 0) => ({ id, type, x, y, values });
const graph = (nodes, links = []) => JSON.stringify({ v: 1, nodes, links });

// ---- Graph checks ----
assert(Object.keys(PLUS_NODES).length === 13, "13 new node types are known");
assert(Object.keys(PLUS_NODES).every((t) => NODE_TYPES[t] === PLUS_NODES[t]), "every new type is in NODE_TYPES with the same ports");
assert(!!checkGraph(graph(Object.keys(PLUS_NODES).map((t, i) => node(i + 1, t)))).graph, "a graph using every new node (default fields) passes");
const idle = graph([node(1, "OnLoad"), node(2, "PlayModelAnim", ["", "", "Idle", "Yes", "0.25"]), node(3, "OnModelAnimDone", ["Wave"]), node(4, "Log")],
                   [{ a: 1, ap: 0, b: 2, bp: 0 }, { a: 3, ap: 0, b: 4, bp: 0 }, { a: 3, ap: 1, b: 4, bp: 1 }]);
assert(JSON.parse(checkGraph(idle).graph).links.length === 3, "On load -> Play model animation, and On model animation done's clip name, wire up");
assert(/broken link/.test(checkGraph(graph([node(1, "QuestGiver"), node(2, "Log")], [{ a: 1, ap: 4, b: 2, bp: 0 }])).error), "Quest giver has 4 outputs");
assert(/Loop is Yes or No/.test(checkGraph(graph([node(1, "PlayModelAnim", ["", "", "Idle", "Forever"])])).error), "Loop is Yes or No");
assert(!!checkGraph(graph([node(1, "SpawnModel", ["", "Old fox_2", "0,0,2"])])).graph, "Spawn model with a plain name passes");
assert(/Model names/.test(checkGraph(graph([node(1, "SpawnModel", ["", "a/b"])])).error), "model names can't hold slashes");
assert(/plain supplies/.test(checkGraph(graph([node(1, "QuestGiver", ["Talk", "Hatchet", "1"])])).error), "quest rewards are plain supplies");
assert(/at most 5/.test(checkGraph(graph([node(1, "QuestGiver", ["Talk", "Apple", "9"])])).error), "quest rewards are at most 5");
assert(!!checkGraph(graph([node(1, "QuestGiver", ["Talk", "None", "1", "Coin hunt", "Collect 5 coins", "5"])])).graph, "a quest with no reward passes");
assert(/1 to 1000 steps/.test(checkGraph(graph([node(1, "QuestGiver", ["Talk", "Apple", "1", "Q", "G", "5000"])])).error), "a quest needs at most 1000 steps");
assert(/Score names/.test(checkGraph(graph([node(1, "Challenge", ["Go", "30", "score;drop"])])).error), "challenge score names are plain");
assert(/5 to 600 seconds/.test(checkGraph(graph([node(1, "Challenge", ["Go", "2", "Coins"])])).error), "a challenge lasts at least 5 seconds");
assert(isKind("Door") && isKind("Key") && isKind("Model:Fox") && isKind("Model:Old man_2") && !isKind("Model:") && !isKind("Model:a/b") && !isKind("Tank"), "model kinds are names after Model:");
assert(!isModelKind("Model:" + "x".repeat(33)), "model names are at most 32 letters");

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
sam.say({ t: "script_place", kind: "Model:Fox", label: "Fox", x: at.x + 1, y: at.y, z: at.z, ry: 0, graph: idle });
const fox = (await gus.next((m) => m.t === "script_thing" && m.thing.label === "Fox")).thing;
assert(fox.kind === "Model:Fox", "a model can be placed and everyone gets it");
sam.say({ t: "script_place", kind: "Model:../x", label: "Bad", x: at.x + 1, y: at.y, z: at.z, ry: 0 });
const bad = await sam.next((m) => m.t === "script_error");
assert(/Unknown object/.test(bad.msg), "a bad model name is refused");

const questGraph = graph([node(1, "QuestGiver", ["Talk", "Apple", "2", "Coin hunt", "Collect 5 coins", "5"]), node(2, "Challenge", ["Go", "30", "Coins", "10"])]);
sam.say({ t: "script_place", kind: "Sign", label: "Quest board", x: at.x + 2, y: at.y, z: at.z, ry: 0, graph: questGraph });
const board = (await gus.next((m) => m.t === "script_thing" && m.thing.label === "Quest board")).thing;
sam.say({ t: "script_event", id: board.id, ev: "interact", node: 0 });
const f = await gus.next((m) => m.t === "script_fire");
assert(f.ev === "interact", "interact events reach a script that only has Quest giver / Challenge");
sam.say({ t: "script_event", id: fox.id, ev: "interact", node: 0 });
assert(await gus.none((m) => m.t === "script_fire"), "interact events for a model script without interact nodes are dropped");
sam.say({ t: "script_give", id: board.id, node: 1, item: 2, n: 2 });
const got = await sam.next((m) => m.t === "script_given" || m.t === "script_error");
assert(got.t === "script_given" && got.item === 2 && got.n === 2, "a Quest giver's reward is granted by the server");
sam.say({ t: "script_give", id: board.id, node: 1, item: 2, n: 3 });
assert(await sam.none((m) => m.t === "script_given"), "a reward that doesn't match the Quest giver is refused");

sam.close(); gus.close();
proc.kill("SIGKILL"); mock.close();
console.log("script plus: all checks passed");
process.exit(0);
