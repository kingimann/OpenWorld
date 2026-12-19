// Local checks for scripts.js: graph checks, who may build and edit, event
// relay with shared sequence numbers, Give item rewards and their limits.
import { spawn } from "node:child_process";
import http from "node:http";
import WebSocket from "ws";
import { checkGraph } from "./scripts.js";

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

// ---- Stand-in Supabase: Sam (player) and Mo (moderator) ----
const mock = http.createServer(async (req, res) => {
  const reply = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  for await (const _ of req);
  const auth = (req.headers.authorization || "").replace("Bearer ", "");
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
const PORT = 23000 + Math.floor(Math.random() * 1000);
const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: `http://127.0.0.1:${mock.address().port}`, SUPABASE_KEY: "k" },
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
assert(world.things.length === 0 && world.everyone === true && world.official === false, "a new server starts with no objects and everyone may build");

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
await sam.next((m) => m.t === "script_thing");
late.say({ t: "join", server: made.server.id });
await late.next((m) => m.t === "welcome");
late.say({ t: "script_hello" });
const lateWorld = await late.next((m) => m.t === "script_world");
assert(lateWorld.things.length === 2 && lateWorld.things.some((t) => t.kind === "Lamp") && lateWorld.everyone === false, "a player who joins later gets the objects and rules");

// Official servers: staff only by default.
sam.say({ t: "leave_server" });
await pause(150);
sam.say({ t: "join", server: "courtyard" });
const official = await sam.next((m) => m.t === "welcome");
sam.say({ t: "script_place", kind: "Block", x: official.spawn.x, y: official.spawn.y, z: official.spawn.z, ry: 0 });
assert(/official servers/.test((await sam.next((m) => m.t === "script_error")).msg), "players can't build on official servers");

for (const p of procs) p.kill("SIGKILL");
mock.close();
console.log("all script checks passed");
process.exit(0);
