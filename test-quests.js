// Local checks for quests.js: rewards paid once into the anti-cheat ledger,
// repeatable cooldowns, claims remembered from saved progress and stamped on
// every save, and party quest progress and sharing.
import { spawn } from "node:child_process";
import http from "node:http";
import WebSocket from "ws";

// ---- Stand-in Supabase: Sam already finished "settling_in" ----
const saved = { "user-sam": { ids: [], amounts: [], worn: [], quests: JSON.stringify({ v: 1, done: ["settling_in"] }) } };
let lastSave = null;
const mock = http.createServer(async (req, res) => {
  const reply = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  let raw = ""; for await (const chunk of req) raw += chunk;
  const auth = (req.headers.authorization || "").replace("Bearer ", "");
  const who = auth === "tok-sam" ? "user-sam" : null;
  if (!who) return reply(401, { msg: "bad token" });
  if (req.url === "/auth/v1/user") return reply(200, { id: "00000000-0000-0000-0000-0000000000a1", email: "x@x.com", user_metadata: { username: "sam" } });
  if (req.url.startsWith("/rest/v1/profiles")) return reply(200, [{ username: "sam", display_name: "Sam", role: "player" }]);
  if (req.url === "/rest/v1/rpc/my_ban") return reply(200, []);
  if (req.url === "/rest/v1/rpc/friend_ids") return reply(200, []);
  if (req.url === "/rest/v1/rpc/blocked_ids") return reply(200, []);
  if (req.url === "/rest/v1/rpc/load_player_state") return reply(200, saved[who] ?? null);
  if (req.url === "/rest/v1/rpc/save_player_state") { lastSave = JSON.parse(raw).state; return reply(200, null); }
  reply(404, {});
});
await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
const SUPA = `http://127.0.0.1:${mock.address().port}`;

const PORT = 23000 + Math.floor(Math.random() * 1000);
const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: SUPA, SUPABASE_KEY: "k" },
                                                     stdio: ["ignore", "pipe", "inherit"] });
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
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); proc.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const guest = async (name) => { const c = client({ t: "hello", token: "guest:" + name, v: 2 }); c.lobby = await c.next((m) => m.t === "lobby"); return c; };

// ---- Rewards ----
const ann = await guest("Ann");
ann.say({ t: "quest_claim", q: "fists_and_steel" });
const outside = await ann.next((m) => m.t === "quest_reward");
assert(!outside.ok && /inside a server/.test(outside.why), "rewards are only paid inside a server");
ann.say({ t: "create", name: "Quest hall", max: 4, access: "public" });
const hall = await ann.next((m) => m.t === "welcome");
const ben = await guest("Ben");
ben.say({ t: "join", server: hall.server.id });
await ben.next((m) => m.t === "welcome");

ann.say({ t: "quest_claim", q: "no_such_quest" });
assert(!(await ann.next((m) => m.t === "quest_reward")).ok, "an unknown quest pays nothing");
ann.say({ t: "quest_claim", q: "fists_and_steel" });
const paid = await ann.next((m) => m.t === "quest_reward");
assert(paid.ok && paid.q === "fists_and_steel", "a finished quest's reward is paid");
ann.say({ t: "quest_claim", q: "fists_and_steel" });
const twice = await ann.next((m) => m.t === "quest_reward");
assert(!twice.ok && /already/.test(twice.why), "a quest's reward is paid only once");

// The reward is in the ledger: 12 starting bandages + 3 from the quest can be put down, not one more.
ann.say({ t: "drop", ref: 1, id: 6, a: 15, x: 0.5, y: 0, z: 0 });
assert((await ben.next((m) => m.t === "item")).item.a === 15, "rewarded items may be dropped (they are in the anti-cheat ledger)");
await ann.next((m) => m.t === "item");
ben.say({ t: "drop", ref: 2, id: 6, a: 15, x: 0.5, y: 0, z: 0 });
assert(await ann.none((m) => m.t === "item"), "without the reward the same drop is refused");

// Repeatable quests wait for their cooldown.
ann.say({ t: "quest_claim", q: "herbalist" });
assert((await ann.next((m) => m.t === "quest_reward")).ok, "a repeatable job pays");
ann.say({ t: "quest_claim", q: "herbalist" });
const soon = await ann.next((m) => m.t === "quest_reward");
assert(!soon.ok && /later/.test(soon.why), "and pays again only after its cooldown");

// ---- Party quests ----
ann.say({ t: "party_invite", to: ben.lobby.user });
const inv = await ben.next((m) => m.t === "invite");
ben.say({ t: "party_accept", party: inv.party });
await ann.next((m) => m.t === "party" && m.members?.length === 2);
ann.say({ t: "quest_progress", q: "patrol_together", o: 1, n: 1 });
const step = await ben.next((m) => m.t === "quest_progress");
assert(step.q === "patrol_together" && step.o === 1 && step.n === 1 && step.from === ann.lobby.user && step.name === "Ann", "party quest progress reaches party members in the server");
assert(await ann.none((m) => m.t === "quest_progress"), "the sender doesn't get it back");
ann.say({ t: "quest_progress", q: "scavenger", o: 0, n: 1 });
assert(await ben.none((m) => m.t === "quest_progress"), "progress on a quest that isn't a party quest is not relayed");
ann.say({ t: "quest_progress", q: "patrol_together", o: 9, n: 1 });
assert(await ben.none((m) => m.t === "quest_progress"), "objectives the quest doesn't have are refused");
ben.say({ t: "quest_share", q: "patrol_together" });
const offer = await ann.next((m) => m.t === "quest_share");
assert(offer.q === "patrol_together" && offer.name === "Ben", "a shared quest reaches the party");

// ---- Saved claims ----
const sam = client({ t: "hello", token: "tok-sam", v: 2 });
await sam.next((m) => m.t === "lobby");
await sam.next((m) => m.t === "saved");
sam.say({ t: "join", server: hall.server.id });
await sam.next((m) => m.t === "welcome");
sam.say({ t: "quest_claim", q: "settling_in" });
const again = await sam.next((m) => m.t === "quest_reward");
assert(!again.ok, "a reward already paid in an earlier session (saved progress) is refused");
sam.say({ t: "quest_claim", q: "beyond_the_walls" });
assert((await sam.next((m) => m.t === "quest_reward")).ok, "a new quest still pays");
sam.say({ t: "save", data: { ids: [], amounts: [], worn: [], quests: JSON.stringify({ v: 1, done: [] }) } });
sam.say({ t: "leave_server" });
sam.ws.close();
for (let i = 0; i < 30 && !lastSave; i++) await pause(100);
const stamped = lastSave && JSON.parse(lastSave.quests || "{}");
assert(stamped?.done?.includes("settling_in") && stamped.done.includes("beyond_the_walls"), "every save is stamped with the rewards already paid, whatever the game sent");

proc.kill("SIGKILL");
mock.close();
console.log("quests: all checks passed");
process.exit(0);
