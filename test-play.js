// Local checks for play.js and community.js: lobby types, matchmaking, chat,
// ping, movement checks, shared items and chests, health and PvP, saved
// progress, version checks, idle kicks and player-hosted servers.
import { spawn } from "node:child_process";
import http from "node:http";
import WebSocket from "ws";

// ---- Stand-in Supabase for saved progress: one account ----
const saved = { "user-sam": { inv: [1, 2], pos: { Courtyard: [1, 0, 2, 90] } } };
let lastSave = null;
const mock = http.createServer(async (req, res) => {
  const reply = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  let raw = ""; for await (const chunk of req) raw += chunk;
  const auth = (req.headers.authorization || "").replace("Bearer ", "");
  const who = auth === "tok-sam" ? "user-sam" : null;
  if (!who) return reply(401, { msg: "bad token" });
  if (req.url === "/auth/v1/user") return reply(200, { id: "00000000-0000-0000-0000-0000000000a1", email: "sam@x.com", user_metadata: { username: "sam" } });
  if (req.url.startsWith("/rest/v1/profiles")) return reply(200, [{ username: "sam", display_name: "Sam", role: "player" }]);
  if (req.url === "/rest/v1/rpc/my_ban") return reply(200, []);
  if (req.url === "/rest/v1/rpc/friend_ids") return reply(200, []);
  if (req.url === "/rest/v1/rpc/load_player_state") return reply(200, saved[who]);
  if (req.url === "/rest/v1/rpc/save_player_state") { lastSave = JSON.parse(raw).state; return reply(200, null); }
  reply(404, {});
});
await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
const SUPA = `http://127.0.0.1:${mock.address().port}`;

const procs = [];
async function start(port, env) {
  const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(port), ALLOW_GUESTS: "1", SUPABASE_URL: SUPA, SUPABASE_KEY: "k", ...env },
                                                       stdio: ["ignore", "pipe", "inherit"] });
  procs.push(proc);
  await new Promise((ok) => proc.stdout.on("data", (d) => { if (String(d).includes("Listening")) ok(); }));
  return proc;
}
const PORT = 21000 + Math.floor(Math.random() * 1000);
await start(PORT, { COMMUNITY_ALLOW_LOCAL: "1", MATCH_SIZE: "3" });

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
  const closed = new Promise((ok) => ws.on("close", (code, reason) => ok({ code, reason: String(reason) })));
  return { ws, next, none, say, closed };
}
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); for (const p of procs) p.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const guest = async (name, port) => { const c = client({ t: "hello", token: "guest:" + name, v: 2 }, port); c.lobby = await c.next((m) => m.t === "lobby"); return c; };

// ---- Public, private and invite-only lobbies ----
const ann = await guest("Ann");
const ben = await guest("Ben");
assert(ann.lobby.protocol === 2, "the lobby message carries the protocol version");
ann.say({ t: "create", name: "Ann's den", max: 4, access: "invite" });
const den = await ann.next((m) => m.t === "welcome");
assert(den.server.access === "invite" && !den.server.listed, "an invite-only server is created and stays off the list");
ben.say({ t: "join", server: den.server.id });
const refused = await ben.next((m) => m.t === "join_failed");
assert(/invite only/.test(refused.msg), "an invite-only server refuses its code without an invite");
ann.say({ t: "server_invite", to: ben.lobby.user });
const card = await ben.next((m) => m.t === "server_invite");
assert(card.server === den.server.id && card.fromName === "Ann" && card.access === "invite", "the owner's invite reaches the player");
ben.say({ t: "join", server: card.server });
const inDen = await ben.next((m) => m.t === "welcome");
assert(inDen.server.id === den.server.id, "an invited player gets in");
ann.say({ t: "server_settings", access: "public" });
const opened = await ben.next((m) => m.t === "server" && m.server.access === "public");
assert(opened.server.listed, "the owner can make the server public");

const cal = await guest("Cal");
cal.say({ t: "create", name: "Quiet corner", access: "private", password: "" });
const quiet = await cal.next((m) => m.t === "welcome");
assert(quiet.server.access === "private" && !quiet.server.locked, "a private server needs no password");
const dee = await guest("Dee");
const list = await dee.next((m) => m.t === "servers");
assert(!list.servers.some((s) => s.id === quiet.server.id) && list.servers.some((s) => s.access === "public"), "private servers stay off the list; public ones show their type");
dee.say({ t: "join", server: quiet.server.id });
const deeIn = await dee.next((m) => m.t === "welcome");
assert(deeIn.server.id === quiet.server.id, "a private server is joined by its code");

// ---- World: shared items, first grab wins ----
const w1 = await cal.next((m) => m.t === "world");
assert(w1.seed === true && w1.items.length === 0, "the first player in a new server is asked to seed the starting items");
const w2 = await dee.next((m) => m.t === "world");
assert(w2.seed === false, "later players are not");
const at = quiet.spawn || { x: 0, y: 0, z: 0 };   // drops happen next to the player
cal.say({ t: "drop", ref: 7, id: 2, a: 3, x: at.x + 0.5, y: at.y, z: at.z, ry: 30 });
const seen = await dee.next((m) => m.t === "item");
const mine = await cal.next((m) => m.t === "item");
assert(seen.item.id === 2 && seen.item.a === 3 && mine.ref === 7 && mine.item.n === seen.item.n, "a dropped item reaches everyone and the dropper can match it");
cal.say({ t: "drop", id: 99, a: 1, x: 1, y: 0, z: 1 });
assert(await dee.none((m) => m.t === "item"), "unknown item ids are refused");
cal.say({ t: "take", n: seen.item.n });
dee.say({ t: "take", n: seen.item.n });
const won = await cal.next((m) => m.t === "took");
const lost = await dee.next((m) => m.t === "take_denied");
assert(won.n === seen.item.n && lost.n === seen.item.n, "two grabs at once: the first gets it, the second is told");
const eve = await guest("Eve");
cal.say({ t: "drop", id: 15, a: 1, x: at.x, y: at.y, z: at.z + 0.5, inner: [{ id: 1, a: 2, x: 0, y: 0 }, { id: 77 }] });
await cal.next((m) => m.t === "item");
eve.say({ t: "join", server: quiet.server.id });
await eve.next((m) => m.t === "welcome");
const w3 = await eve.next((m) => m.t === "world");
assert(w3.items.length === 1 && w3.items[0].inner.length === 1, "joining players get the items on the ground, bags keep valid contents");

// ---- Chests ----
cal.say({ t: "chest", c: 2, rev: 0, items: [{ id: 4, a: 2, x: 1, y: 0 }] });
const ch1 = await dee.next((m) => m.t === "chest");
assert(ch1.c === 2 && ch1.rev === 1 && ch1.items[0].id === 4, "a chest change reaches everyone with a new revision");
dee.say({ t: "chest", c: 2, rev: 0, items: [] });
const stale = await dee.next((m) => m.t === "chest" && m.refused);
assert(stale.rev === 1 && stale.items.length === 1, "a change made from old contents is refused and the current contents returned");

// ---- Chat ----
cal.say({ t: "chat", text: "hello <b>all</b>" });
const heard = await eve.next((m) => m.t === "chat");
assert(heard.ch === "server" && heard.name === "Cal" && heard.text === "hello ball/b", "server chat reaches everyone in the server, tags stripped");
ann.say({ t: "chat", ch: "whisper", to: eve.lobby.user, text: "psst" });
const w = await eve.next((m) => m.t === "chat" && m.ch === "whisper");
assert(w.text === "psst" && w.name === "Ann", "whispers reach players in other servers");
for (let i = 0; i < 6; i++) dee.say({ t: "chat", text: "spam " + i });
const slow = await dee.next((m) => m.t === "notice" && /too fast/.test(m.msg));
assert(slow, "the sixth quick message is refused");
const fay = await guest("Fay");
fay.say({ t: "join", server: quiet.server.id });
const hist = await fay.next((m) => m.t === "chat_history");
assert(hist.messages.length >= 5 && hist.messages[0].text.startsWith("hello"), "joining players see recent chat");

// ---- Ping ----
fay.say({ t: "ping", c: 123.5, ms: 42 });
assert((await fay.next((m) => m.t === "pong")).c === 123.5, "ping is answered");
const pings = await cal.next((m) => m.t === "pings" && m.list.some((p) => p.ms === 42), 7000);
assert(pings, "everyone in the server sees each player's ping");

// ---- Movement checks ----
dee.say({ t: "s", x: 0, y: 0, z: 0 });
await pause(3100);   // past the arrival grace
dee.say({ t: "s", x: 0.3, y: 0, z: 0 });
await cal.next((m) => m.t === "s" && m.x === 0.3);
dee.say({ t: "s", x: 400, y: 0, z: 0 });
assert(await cal.none((m) => m.t === "s" && m.x === 400), "an impossible jump is not relayed");
dee.say({ t: "s", x: 400.2, y: 0, z: 0 });
dee.say({ t: "s", x: 400.4, y: 0, z: 0 });
assert((await cal.next((m) => m.t === "s" && m.x === 400.4)).id, "staying at the new place is taken as a teleport");

// ---- Health and PvP ----
dee.say({ t: "hp", hp: 61 });
assert((await cal.next((m) => m.t === "hp")).hp === 61, "health changes reach the server");
for (let i = 0; i < 3; i++) cal.say({ t: "s", x: 400.6, y: 0, z: 0 });
await pause(200);
const deeId = deeIn.id;
cal.say({ t: "hit", id: deeId, k: 1 });
assert(await dee.none((m) => m.t === "hurt"), "no damage while PvP is off");
cal.say({ t: "server_settings", pvp: true });
await dee.next((m) => m.t === "server" && m.server.pvp);
await pause(500);
cal.say({ t: "hit", id: deeId, k: 1 });
const hurt = await dee.next((m) => m.t === "hurt");
assert(hurt.dmg === 12 && hurt.name === "Cal", "with PvP on, a kick in range hurts");

// ---- Hatchet on the ground ----
cal.say({ t: "gear", g: 1, x: 400, y: 0, z: 1, ry: 90 });
const g = await dee.next((m) => m.t === "gear");
assert(g.g === 1 && g.ry === 90, "a dropped hatchet shows where it lies");

// ---- Matchmaking ----
const gus = await guest("Gus");
gus.say({ t: "match" });
const found = await gus.next((m) => m.t === "match");
assert(found.state === "found" && (await gus.next((m) => m.t === "welcome")).server.access === "public", "find match puts the player in a public server");
const ivy = await guest("Ivy");
ivy.say({ t: "join", server: found.server });
await ivy.next((m) => m.t === "welcome");
// A party of two forms in the same server, then the leader searches.
gus.say({ t: "party_invite", to: ivy.lobby.user });
const pinv = await ivy.next((m) => m.t === "invite");
ivy.say({ t: "party_accept", party: pinv.party });
await gus.next((m) => m.t === "party" && m.members?.length === 2);
ivy.say({ t: "match" });
assert(!!(await ivy.next((m) => m.t === "notice" && /party leader/.test(m.msg))), "only the party leader can search");
gus.say({ t: "leave_server" });
await gus.next((m) => m.t === "left");
gus.say({ t: "match" });
const pm = await gus.next((m) => m.t === "match" && m.state === "found");
const follow = pm.server === found.server ? null : await ivy.next((m) => m.t === "follow");
assert(pm.server === found.server || follow?.server === pm.server, "the party is matched into a server with room for both");

// ---- Saved progress ----
const sam = client({ t: "hello", token: "tok-sam", v: 2 });
const loaded = await sam.next((m) => m.t === "saved");
assert(loaded.data?.pos?.Courtyard?.[3] === 90, "saved progress is loaded at sign-in");
sam.say({ t: "save", data: { inv: [5], hp: 70 } });
await pause(150);
sam.ws.close();
await pause(400);
assert(lastSave?.hp === 70 && lastSave.inv[0] === 5, "progress is written to Supabase when the player leaves");

// ---- Player-hosted servers ----
const HOST = PORT + 1000;
await start(HOST, { MASTER_URL: `http://127.0.0.1:${PORT}`, PUBLIC_URL: `ws://127.0.0.1:${HOST}/ws`, HOST_NAME: "Kim's Keep", HOST_OWNER: "Kim",
                    MIN_CLIENT: "2", AFK_MINUTES: "1.05" });
let listed = null;
for (let i = 0; i < 20 && !listed; i++) {
  ann.say({ t: "leave_server" });
  ann.say({ t: "list" });
  const l = await ann.next((m) => m.t === "servers");
  listed = l.servers.find((s) => s.community);
  if (!listed) await pause(250);
}
assert(listed && listed.name === "Kim's Keep" && listed.url === `ws://127.0.0.1:${HOST}/ws` && listed.id.startsWith("c-"), "a player-hosted server shows on the main list with its address");
const fake = await fetch(`http://127.0.0.1:${PORT}/community/announce`, { method: "POST", body: JSON.stringify({ key: "x".repeat(40), name: "Fake", url: `ws://127.0.0.1:${HOST}/ws` }) });
assert(fake.status === 400, "nobody else can list that address");
ann.say({ t: "join", server: listed.id });
assert(/Update/.test((await ann.next((m) => m.t === "join_failed")).msg), "the main server explains that its id is joined directly");
const old = client({ t: "hello", token: "guest:Olaf" }, HOST);
assert(/out of date/.test((await old.next((m) => m.t === "error")).msg), "games older than MIN_CLIENT are asked to update");
const kim = client({ t: "hello", token: "guest:Kim", v: 2 }, HOST);
const kw = await kim.next((m) => m.t === "welcome");
assert(kw.server.name === "Kim's Keep" && kw.server.owner === kw.user, "joining a hosted server goes straight in, and the host owns it");
const idle = await kim.next((m) => m.t === "notice" && /away/.test(m.msg), 9000);
assert(!!idle, "idle players are warned");

for (const c of [ann, ben, cal, dee, eve, fay, gus, ivy, kim]) c.ws.close();
for (const p of procs) p.kill("SIGKILL");
mock.close();
console.log("All play checks passed");
process.exit(0);
