// Local check: starts the server with guests allowed and a stand-in for
// Supabase, then checks the relay, friends presence and parties.
import { spawn } from "node:child_process";
import http from "node:http";
import WebSocket from "ws";

// ---- Stand-in Supabase: three accounts, Alice and Dan are friends ----
const ID = { alice: "00000000-0000-0000-0000-00000000000a", dan: "00000000-0000-0000-0000-00000000000d",
             erin: "00000000-0000-0000-0000-00000000000e", fay: "00000000-0000-0000-0000-00000000000f",
             gil: "00000000-0000-0000-0000-000000000011" };
const tokens = { "tok-alice": ID.alice, "tok-alice-2": ID.alice, "tok-dan": ID.dan, "tok-erin": ID.erin, "tok-fay": ID.fay, "tok-gil": ID.gil };
const names = { [ID.alice]: "Alice", [ID.dan]: "Dan", [ID.erin]: "Erin", [ID.fay]: "Fay", [ID.gil]: "Gil" };
const friends = new Set([`${ID.alice}|${ID.dan}`, `${ID.dan}|${ID.alice}`, `${ID.fay}|${ID.gil}`, `${ID.gil}|${ID.fay}`]);
const mock = http.createServer((req, res) => {
  const who = tokens[(req.headers.authorization || "").replace("Bearer ", "")];
  const reply = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (!who) return reply(401, { msg: "bad token" });
  if (req.url === "/auth/v1/user") return reply(200, { id: who, email: names[who].toLowerCase() + "@x.com", user_metadata: { username: "meta" } });
  if (req.url.startsWith("/rest/v1/profiles")) return reply(200, [{ username: names[who] }]);
  if (req.url === "/rest/v1/rpc/friend_ids") return reply(200, Object.values(ID).filter((o) => friends.has(`${who}|${o}`)));
  reply(404, {});
});
await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
const SUPA = `http://127.0.0.1:${mock.address().port}`;

const PORT = 18080 + Math.floor(Math.random() * 1000);
const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: SUPA, SUPABASE_KEY: "test-key", PARTY_LIMIT: "3" }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((ok) => proc.stdout.on("data", (d) => { if (String(d).includes("Listening")) ok(); }));

const url = `ws://127.0.0.1:${PORT}/ws`;
function client(first) {
  const ws = new WebSocket(url);
  const inbox = [];
  const waiters = [];
  ws.on("message", (d) => { const m = JSON.parse(d); const w = waiters.findIndex((x) => x.pred(m)); if (w >= 0) waiters.splice(w, 1)[0].ok(m); else inbox.push(m); });
  ws.on("open", () => ws.send(JSON.stringify(first)));
  const next = (pred, ms = 3000) => new Promise((ok, no) => {
    const i = inbox.findIndex(pred); if (i >= 0) return ok(inbox.splice(i, 1)[0]);
    waiters.push({ pred, ok }); setTimeout(() => no(new Error("timeout waiting")), ms);
  });
  const say = (m) => ws.send(JSON.stringify(m));
  const drain = (t) => { for (let i = inbox.length - 1; i >= 0; i--) if (!t || inbox[i].t === t) inbox.splice(i, 1); };
  return { ws, next, say, drain };
}
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); proc.kill(); process.exit(1); } console.log("ok  ", msg); };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

// ---- Relay ----
const a = client({ t: "hello", token: "guest:Alicia", room: "courtyard", x: 1, y: 0, z: 2, h: 90, o: 1 });
const wa = await a.next((m) => m.t === "welcome");
assert(wa.name === "Alicia" && wa.players.length === 0 && wa.user.startsWith("guest-"), "first player welcomed into empty room with a user id");

const b = client({ t: "hello", token: "guest:Bob", room: "courtyard", x: 3, y: 0, z: 4, h: 0, o: 2 });
const wb = await b.next((m) => m.t === "welcome");
assert(wb.players.length === 1 && wb.players[0].name === "Alicia" && wb.players[0].o === 1 && wb.players[0].user === wa.user, "second player sees the first with outfit and user id");
const join = await a.next((m) => m.t === "join");
assert(join.name === "Bob" && join.x === 3 && join.user === wb.user, "first player told about the join");

b.say({ t: "s", x: 5.123456, y: 0, z: 6, vx: 1, vz: 0, h: 45, yw: 40, mx: 0, my: 1, f: 1 | 4, r: 4, o: 2 });
const s = await a.next((m) => m.t === "s");
assert(s.id === wb.id && s.x === 5.123 && s.f === 5 && s.r === 4, "state relayed with id, rounding and flags");

b.say({ t: "s", x: 1e9, y: "bad", z: NaN, f: 9999, r: 77, o: 9 });
const s2 = await a.next((m) => m.t === "s");
assert(s2.x === 5000 && s2.y === 0 && s2.f === 0 && s2.r === -1 && s2.o === 2, "bad values clamped");

const c = client({ t: "hello", token: "not-a-real-token-123", room: "courtyard" });
const err = await c.next((m) => m.t === "error");
assert(/not accepted/.test(err.msg), "unverified token rejected");

const other = client({ t: "hello", token: "guest:Carol", room: "elsewhere" });
const wc = await other.next((m) => m.t === "welcome");
assert(wc.players.length === 0, "rooms are separate");

// ---- Parties among players in the same room ----
a.say({ t: "party_invite", to: wb.user });
const inv = await b.next((m) => m.t === "invite");
assert(inv.from === wa.user && inv.name === "Alicia", "invite reaches a player in the same room");
const p1 = await a.next((m) => m.t === "party" && m.id);
assert(p1.leader === wa.user && p1.members.length === 1, "inviting starts a party led by the inviter");
b.say({ t: "party_accept", party: inv.party });
const p2 = await b.next((m) => m.t === "party" && m.members?.length === 2);
assert(p2.id === inv.party && p2.members.every((x) => x.online), "accepting joins the party");
await a.next((m) => m.t === "party" && m.members?.length === 2);

a.say({ t: "party_invite", to: wc.user });
const far = await a.next((m) => m.t === "notice" && /friends, or/.test(m.msg));
assert(/friends, or players in the same place/.test(far.msg), "strangers in another room cannot be invited");

b.say({ t: "party_kick", to: wa.user });
await pause(150);
a.say({ t: "party_lead", to: wb.user });
const p3 = await b.next((m) => m.t === "party" && m.leader === wb.user);
assert(p3.members.length === 2, "only the leader can kick, and the leader can hand over");

// Drop and reconnect inside the grace minute keeps the place.
b.ws.close();
const left = await a.next((m) => m.t === "leave");
assert(left.id === wb.id, "leave broadcast on disconnect");
const p4 = await a.next((m) => m.t === "party" && m.members?.some((x) => !x.online));
assert(p4.leader === wa.user && p4.members.length === 2, "dropped leader keeps a place and the lead moves on");

a.say({ t: "party_leave" });
const gone = await a.next((m) => m.t === "party" && m.id === null);
assert(gone.id === null, "leaving a party of two ends it");

// ---- Friends ----
const al = client({ t: "hello", token: "tok-alice", room: "courtyard" });
const wal = await al.next((m) => m.t === "welcome");
assert(wal.name === "Alice" && wal.user === ID.alice, "name comes from the profiles table");
const pres0 = await al.next((m) => m.t === "presence");
assert(pres0.online.length === 0, "no friends online yet");

const dan = client({ t: "hello", token: "tok-dan", room: "lake" });
await dan.next((m) => m.t === "welcome");
const presDan = await dan.next((m) => m.t === "presence");
assert(presDan.online.length === 1 && presDan.online[0].name === "Alice" && presDan.online[0].server === "courtyard" && presDan.online[0].room === "Courtyard", "friend sees an online friend and their room");
const presAl = await al.next((m) => m.t === "presence" && m.online.length === 1);
assert(presAl.online[0].user === ID.dan, "friends are told when a friend comes online");

const erin = client({ t: "hello", token: "tok-erin", room: "lake" });
await erin.next((m) => m.t === "welcome");
const presErin = await erin.next((m) => m.t === "presence");
assert(presErin.online.length === 0, "non-friends get no presence");

// Invite a friend in another room.
al.say({ t: "party_invite", to: ID.dan });
const dinv = await dan.next((m) => m.t === "invite");
assert(dinv.name === "Alice", "friends can be invited from another room");
dan.say({ t: "party_decline", party: dinv.party });
const dec = await al.next((m) => m.t === "notice" && /declined/.test(m.msg));
assert(/Dan declined/.test(dec.msg), "inviter hears about a decline");
await al.next((m) => m.t === "party" && m.id === null);

// Erin is not a friend and is in another room.
al.say({ t: "party_invite", to: ID.erin });
const no = await al.next((m) => m.t === "notice" && /friends, or players/.test(m.msg));
assert(no, "non-friend in another room cannot be invited");

// A new friendship: Supabase changes, then the game tells the server.
friends.add(`${ID.alice}|${ID.erin}`); friends.add(`${ID.erin}|${ID.alice}`);
al.drain("presence");
al.say({ t: "friends", with: ID.erin });
const ping = await erin.next((m) => m.t === "friends");
assert(ping.from === ID.alice && ping.name === "Alice", "the other player is told to refresh their friends");
const presErin2 = await erin.next((m) => m.t === "presence" && m.online.length === 1);
assert(presErin2.online[0].user === ID.alice, "new friend's presence arrives");
const presAl2 = await al.next((m) => m.t === "presence" && m.online.length === 2);
assert(presAl2.online.length === 2, "own presence updates after a new friend");

// Party limit of 3 (set for this test).
al.say({ t: "party_invite", to: ID.dan });
al.say({ t: "party_invite", to: ID.erin });
const i1 = await dan.next((m) => m.t === "invite");
const i2 = await erin.next((m) => m.t === "invite");
dan.say({ t: "party_accept", party: i1.party });
erin.say({ t: "party_accept", party: i2.party });
const full = await al.next((m) => m.t === "party" && m.members?.length === 3);
assert(full.limit === 3, "party fills to the limit");
const gb = client({ t: "hello", token: "guest:Gus", room: "courtyard" });
const wg = await gb.next((m) => m.t === "welcome");
al.say({ t: "party_invite", to: wg.user });
const isFull = await al.next((m) => m.t === "notice" && /full/.test(m.msg));
assert(isFull, "a full party cannot invite more");

// Signing in again elsewhere keeps the party place.
const al2 = client({ t: "hello", token: "tok-alice-2", room: "courtyard" });
await al2.next((m) => m.t === "welcome");
const back = await al2.next((m) => m.t === "party" && m.id === full.id);
assert(back.members.length === 3 && back.members.every((x) => x.online), "a new session rejoins the party");

// Leader leaves: lead passes on.
dan.drain("party");
al2.say({ t: "party_leave" });
const after = await dan.next((m) => m.t === "party" && m.members?.length === 2);
assert(after.leader !== ID.alice, "when the leader leaves, another member leads");

// Token updates are checked against the account.
dan.say({ t: "token", token: "tok-erin" });
await pause(200);


// ---- Server list ----
const h1 = client({ t: "hello", token: "guest:Hana" });
const lob = await h1.next((m) => m.t === "lobby");
assert(lob.name === "Hana" && lob.user.startsWith("guest-"), "a hello without a room lands in the lobby");
const list0 = await h1.next((m) => m.t === "servers");
assert(list0.servers.some((x) => x.id === "courtyard" && x.official && x.name === "Courtyard"), "the list shows the official server");

const h2 = client({ t: "hello", token: "guest:Ivan" });
await h2.next((m) => m.t === "servers");
h1.say({ t: "create", name: "Hana's  place!", max: 3, password: "pine", x: 1, y: 0, z: 1, h: 0, o: 0 });
const made = await h1.next((m) => m.t === "welcome");
assert(made.server.name === "Hana's place!" && made.server.locked && made.server.max === 3 && made.server.owner === lob.user, "creating a server joins it as owner");
const sid = made.server.id;
const pushed = await h2.next((m) => m.t === "servers" && m.servers.some((x) => x.id === sid));
const row = pushed.servers.find((x) => x.id === sid);
assert(row.players === 1 && row.locked && row.ownerName === "Hana", "players on the list get the new server");

h2.say({ t: "join", server: sid });
const f1 = await h2.next((m) => m.t === "join_failed");
assert(/needs a password/.test(f1.msg), "a locked server asks for the password");
h2.say({ t: "join", server: sid, password: "oak" });
const f2 = await h2.next((m) => m.t === "join_failed");
assert(/Wrong password/.test(f2.msg), "a wrong password is refused");
h2.say({ t: "join", server: sid, password: "pine", x: 2, y: 0, z: 2 });
const in2 = await h2.next((m) => m.t === "welcome");
assert(in2.players.length === 1 && in2.players[0].name === "Hana", "the right password joins and sees the owner");
const j2 = await h1.next((m) => m.t === "join" && m.name === "Ivan");
h2.say({ t: "s", x: 9, y: 0, z: 9, f: 1 });
const rs = await h1.next((m) => m.t === "s" && m.id === in2.id);
assert(rs.x === 9, "movement is relayed inside a created server");

h2.say({ t: "leave_server" });
const l2 = await h2.next((m) => m.t === "left");
await h2.next((m) => m.t === "servers");
const lv = await h1.next((m) => m.t === "leave");
assert(l2 && lv.id === in2.id, "leaving returns to the list and tells the others");

h2.say({ t: "join", server: sid, password: "pine" });
const in3 = await h2.next((m) => m.t === "welcome");
h1.say({ t: "kick", id: in3.id });
const kicked = await h2.next((m) => m.t === "left");
assert(/removed you/.test(kicked.msg), "the owner can remove a player");
h2.say({ t: "join", server: sid, password: "pine" });
const banned = await h2.next((m) => m.t === "join_failed");
assert(/removed from that server/.test(banned.msg), "a removed player cannot come back");

const h3 = client({ t: "hello", token: "guest:Jules" });
await h3.next((m) => m.t === "servers");
h3.say({ t: "join", server: sid, password: "pine" });
await h3.next((m) => m.t === "welcome");
h1.say({ t: "leave_server" });
await h1.next((m) => m.t === "left");
const owner = await h3.next((m) => m.t === "server");
const told = await h3.next((m) => m.t === "notice" && /own this server/.test(m.msg));
assert(owner.server.ownerName === "Jules" && told, "ownership passes on when the owner leaves");
h1.drain();
h1.say({ t: "join", server: sid, password: "pine" });
await h1.next((m) => m.t === "welcome");
h3.say({ t: "close_server" });
const closed = await h1.next((m) => m.t === "left");
assert(/closed/.test(closed.msg), "the owner can close the server and everyone returns to the list");
const gone2 = await h1.next((m) => m.t === "servers" && !m.servers.some((x) => x.id === sid));
assert(gone2, "a closed server leaves the list");

h2.drain();
h2.say({ t: "create", name: "Hidden grove", max: 2, listed: false });
const hid = await h2.next((m) => m.t === "welcome");
await pause(1200);
h1.drain("servers");
h1.say({ t: "list" });
const l3 = await h1.next((m) => m.t === "servers");
assert(!l3.servers.some((x) => x.id === hid.server.id), "unlisted servers stay off the list");
h1.say({ t: "join", server: hid.server.id.toUpperCase() });
const in4 = await h1.next((m) => m.t === "welcome");
assert(in4.server.id === hid.server.id, "an unlisted server can be joined by its code");
h3.drain();
h3.say({ t: "join", server: hid.server.id });
const full2 = await h3.next((m) => m.t === "join_failed");
assert(/full/.test(full2.msg), "a full server refuses more players");

h3.say({ t: "quick" });
const q = await h3.next((m) => m.t === "welcome");
assert(!q.server.locked && q.server.listed, "quick join picks an open public server");

// A party leader brings the party along, password or not.
const fay = client({ t: "hello", token: "tok-fay" });
await fay.next((m) => m.t === "servers");
const gil = client({ t: "hello", token: "tok-gil" });
await gil.next((m) => m.t === "servers");
fay.say({ t: "party_invite", to: ID.gil });
const gi = await gil.next((m) => m.t === "invite");
gil.say({ t: "party_accept", party: gi.party });
await fay.next((m) => m.t === "party" && m.members?.length === 2);
fay.say({ t: "create", name: "Fay and Gil", max: 4, password: "secret" });
await fay.next((m) => m.t === "welcome");
const fol = await gil.next((m) => m.t === "follow");
assert(fol.leader === "Fay" && fol.name === "Fay and Gil", "party members are told to follow the leader");
gil.say({ t: "join", server: fol.server });
const gin = await gil.next((m) => m.t === "welcome");
assert(gin.players.some((x) => x.name === "Fay"), "a following member joins without the password");
const pw = await fay.next((m) => m.t === "party" && m.members?.every((x) => x.server === fol.server));
assert(pw.members.every((x) => x.room === "Fay and Gil"), "the party shows which server each member is in");
const pres = await gil.next((m) => m.t === "presence" && m.online.some((x) => x.server === fol.server));
assert(pres, "friends see which server a friend is in");

for (const x of [h1, h2, h3, fay, gil]) x.ws.close();
await pause(200);

const health = await (await fetch(`http://127.0.0.1:${PORT}/health`)).json();
assert(health.ok && health.parties >= 1 && health.servers >= 1, "health endpoint counts parties and servers");

for (const x of [a, other, c, al, al2, dan, erin, gb]) x.ws.close();
proc.kill();
mock.close();
console.log("All server checks passed");
