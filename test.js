// Local check: starts the server with guests allowed and a stand-in for
// Supabase, then checks the relay, friends presence and parties.
import { spawn } from "node:child_process";
import http from "node:http";
import WebSocket from "ws";

// ---- Stand-in Supabase: three accounts, Alice and Dan are friends ----
const ID = { alice: "00000000-0000-0000-0000-00000000000a", dan: "00000000-0000-0000-0000-00000000000d",
             erin: "00000000-0000-0000-0000-00000000000e", fay: "00000000-0000-0000-0000-00000000000f",
             gil: "00000000-0000-0000-0000-000000000011",
             owen: "00000000-0000-0000-0000-000000000021", moe: "00000000-0000-0000-0000-000000000022",
             pat: "00000000-0000-0000-0000-000000000023", bea: "00000000-0000-0000-0000-000000000024" };
const tokens = { "tok-alice": ID.alice, "tok-alice-2": ID.alice, "tok-dan": ID.dan, "tok-erin": ID.erin, "tok-fay": ID.fay, "tok-gil": ID.gil,
                 "tok-owen": ID.owen, "tok-moe": ID.moe, "tok-pat": ID.pat, "tok-bea": ID.bea };
const names = { [ID.alice]: "Alice", [ID.dan]: "Dan", [ID.erin]: "Erin", [ID.fay]: "Fay", [ID.gil]: "Gil",
                [ID.owen]: "Owen", [ID.moe]: "Moe", [ID.pat]: "Pat", [ID.bea]: "Bea" };
const roles = { [ID.owen]: "owner", [ID.moe]: "moderator" };
const bans = { [ID.bea]: { reason: "griefing", until: null } };
const idByName = (n) => Object.keys(names).find((k) => names[k].toLowerCase() === String(n).toLowerCase());
const friends = new Set([`${ID.alice}|${ID.dan}`, `${ID.dan}|${ID.alice}`, `${ID.fay}|${ID.gil}`, `${ID.gil}|${ID.fay}`]);
// Spawn and identity checks use their own three accounts.
Object.assign(ID, { sam: "00000000-0000-0000-0000-000000000031", tia: "00000000-0000-0000-0000-000000000032", uma: "00000000-0000-0000-0000-000000000033" });
Object.assign(tokens, { "tok-sam": ID.sam, "tok-sam-2": ID.sam, "tok-tia": ID.tia, "tok-uma": ID.uma });
Object.assign(names, { [ID.sam]: "Sam", [ID.tia]: "Tia", [ID.uma]: "Uma" });

// Guests: Supabase anonymous sign-in (is_anonymous). tok-vic-account is the same
// user after they added an email and password.
Object.assign(ID, { vic: "00000000-0000-0000-0000-000000000041", wes: "00000000-0000-0000-0000-000000000042" });
Object.assign(tokens, { "tok-vic": ID.vic, "tok-vic-account": ID.vic, "tok-wes": ID.wes });
Object.assign(names, { [ID.vic]: "Victor", [ID.wes]: "Wes" });
const anonTokens = new Set(["tok-vic", "tok-wes"]);
const guestNames = { "tok-vic": "Visitor_1", "tok-wes": "<b>Wes</b>" };

// Username sign-in: login_email needs the secret key; two accounts, one unconfirmed.
const emails = { iman: "iman@x.com", newbie: "newbie@x.com" };
function mockAuth(req, res, reply) {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const body = JSON.parse(raw || "{}");
    if (req.url === "/rest/v1/rpc/login_email") {
      if (req.headers.authorization !== "Bearer test-secret" || req.headers.apikey !== "test-secret") return reply(401, { msg: "secret required" });
      return reply(200, emails[String(body.p_login).toLowerCase()] ?? null);
    }
    if (req.headers.apikey !== "test-key") return reply(401, { msg: "bad apikey" });
    if (body.email === "newbie@x.com") return reply(400, { error_code: "email_not_confirmed", msg: "Email not confirmed" });
    if (body.email === "iman@x.com" && body.password === "right-password")
      return reply(200, { access_token: "tok-iman", refresh_token: "ref-iman", expires_in: 3600, user: { id: "iman-id", email: "iman@x.com", user_metadata: { username: "iman" } } });
    reply(400, { error_code: "invalid_credentials", msg: "Invalid login credentials" });
  });
}
const blocked = new Set();   // "blocker|blocked"
const mock = http.createServer(async (req, res) => {
  const reply = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (req.url === "/rest/v1/rpc/login_email" || req.url.startsWith("/auth/v1/token")) return mockAuth(req, res, reply);
  if (req.url.startsWith("/manifest.json")) return reply(200, { game: "OpenWorld", build: 9, minBuild: 7, version: "1.0.9", files: [] });
  let raw = ""; for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  if (req.headers.authorization === "Bearer test-secret" && req.headers.apikey === "test-secret") {
    if (req.url === "/rest/v1/rpc/load_placed") return reply(200, []);
    if (req.url === "/rest/v1/rpc/save_placed") return reply(200, body.p_items.length);
    if (req.url === "/rest/v1/rpc/remove_placed") return reply(200, body.p_ids.length);
  }
  const who = tokens[(req.headers.authorization || "").replace("Bearer ", "")];
  if (!who) return reply(401, { msg: "bad token" });
  if (req.url === "/rest/v1/rpc/load_player_state" || req.url === "/rest/v1/rpc/save_player_state") return reply(200, null);
  const tokenUsed = (req.headers.authorization || "").replace("Bearer ", "");
  if (req.url === "/auth/v1/user" && anonTokens.has(tokenUsed)) return reply(200, { id: who, email: "", is_anonymous: true, user_metadata: { name: guestNames[tokenUsed], guest: true } });
  if (req.url === "/auth/v1/user") return reply(200, { id: who, email: names[who].toLowerCase() + "@x.com", is_anonymous: false, user_metadata: { username: "meta" } });
  if (req.url.startsWith("/rest/v1/profiles")) return reply(200, [{ username: names[who], display_name: who === ID.dan ? "  Dan the\n <i>Man</i>  " : null, role: roles[who] || "player" }]);
  if (req.url === "/rest/v1/rpc/my_ban") return reply(200, bans[who] ? [bans[who]] : []);
  const denied = () => reply(400, { code: "P0001", message: "You do not have permission to do that." });
  if (req.url === "/rest/v1/rpc/ban_player") {
    const target = idByName(body.target_name);
    if (!roles[who] || !target) return denied();
    bans[target] = { reason: body.reason, until: body.minutes > 0 ? new Date(Date.now() + body.minutes * 60000).toISOString() : null };
    return reply(200, [{ user_id: target, username: names[target], display_name: names[target], until: bans[target].until }]);
  }
  if (req.url === "/rest/v1/rpc/unban_player") { const t = idByName(body.target_name); const had = !!bans[t]; delete bans[t]; return reply(200, had ? "unbanned" : "not banned"); }
  if (req.url === "/rest/v1/rpc/set_role") {
    const target = idByName(body.target_name);
    if (roles[who] !== "owner" || !target) return denied();
    roles[target] = body.new_role;
    return reply(200, [{ user_id: target, username: names[target], display_name: names[target], role: body.new_role }]);
  }
  if (req.url === "/rest/v1/rpc/blocked_ids") return reply(200, Object.values(ID).filter((o) => blocked.has(`${who}|${o}`)));
  if (req.url === "/rest/v1/rpc/friend_ids") return reply(200, Object.values(ID).filter((o) => friends.has(`${who}|${o}`)));
  reply(404, {});
});
await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
const SUPA = `http://127.0.0.1:${mock.address().port}`;

const PORT = 18080 + Math.floor(Math.random() * 1000);
const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: SUPA, SUPABASE_KEY: "test-key", SUPABASE_SECRET: "test-secret", PARTY_LIMIT: "3", REJOIN_GRACE_MS: "1500" }, stdio: ["ignore", "pipe", "inherit"] });
process.on("exit", () => proc.kill());
await new Promise((ok) => proc.stdout.on("data", (d) => { if (String(d).includes("Listening")) ok(); }));

const url = `ws://127.0.0.1:${PORT}/ws`;
function client(first, to = url) {
  const ws = new WebSocket(to);
  const inbox = [];
  const waiters = [];
  ws.on("message", (d) => { const m = JSON.parse(d); const w = waiters.findIndex((x) => x.pred(m)); if (w >= 0) waiters.splice(w, 1)[0].ok(m); else inbox.push(m); });
  ws.on("open", () => ws.send(JSON.stringify(first)));
  const next = (pred, ms = 3000) => new Promise((ok, no) => {
    const i = inbox.findIndex(pred); if (i >= 0) return ok(inbox.splice(i, 1)[0]);
    waiters.push({ pred, ok }); setTimeout(() => no(new Error("timeout waiting for "+pred.toString())), ms);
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
assert(join.name === "Bob" && join.user === wb.user && join.x === wb.spawn.x, "first player told about the join, at the server-picked spawn");

b.say({ t: "s", x: 5.123456, y: 0, z: 6, vx: 1, vz: 0, h: 45, yw: 40, mx: 0, my: 1, f: 1 | 4, r: 4, o: 2 });
const s = await a.next((m) => m.t === "s");
assert(s.id === wb.id && s.x === 5.123 && s.f === 5 && s.r === 4, "state relayed with id, rounding and flags");

b.say({ t: "s", x: 1e9, y: "bad", z: NaN, f: 9999, r: 77, o: 999 });
b.say({ t:"s", x:5, y:0, z:6, f:9999, r:77, o:999 });
const s2 = await a.next((m) => m.t === "s");
assert(s2.x === 5 && s2.y === 0 && s2.f === 0 && s2.r === -1 && s2.o === 2, "bad values clamped");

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
assert(wal.name === "Alice" && wal.username === "Alice" && wal.user === ID.alice, "name comes from the profiles table, display name falls back to the username");
const pres0 = await al.next((m) => m.t === "presence");
assert(pres0.online.length === 0, "no friends online yet");

const dan = client({ t: "hello", token: "tok-dan", room: "lake" });
await dan.next((m) => m.t === "welcome");
const presDan = await dan.next((m) => m.t === "presence");
assert(presDan.online.length === 1 && presDan.online[0].name === "Alice" && presDan.online[0].server === "courtyard" && presDan.online[0].room === "Courtyard", "friend sees an online friend and their room");
const presAl = await al.next((m) => m.t === "presence" && m.online.length === 1);
assert(presAl.online[0].user === ID.dan, "friends are told when a friend comes online");
assert(presAl.online[0].name === "Dan the iMan/i" && presAl.online[0].username === "Dan", "display names are cleaned and sent with the username");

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
assert(dec.msg.startsWith("Dan the iMan/i declined"), "inviter hears about a decline");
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

// ---- Blocking ----
// Dan leads a party of Dan and Erin, both in the lake. Erin blocks Dan.
assert(after.leader === ID.dan && after.members.some((x) => x.user === ID.erin), "Dan leads Erin before the block");
blocked.add(`${ID.erin}|${ID.dan}`);
erin.drain(); dan.drain();
erin.say({ t: "blocks", with: ID.dan });
const split = await erin.next((m) => m.t === "party" && m.id === null);
assert(split, "blocking someone in your party (not as leader) leaves it");
await dan.next((m) => m.t === "party" && m.id === null);
dan.say({ t: "party_invite", to: ID.erin });
const refused = await dan.next((m) => m.t === "notice" && /can't invite/.test(m.msg));
assert(refused, "a blocked player cannot invite the player who blocked them");
erin.say({ t: "party_invite", to: ID.dan });
const unblockFirst = await erin.next((m) => m.t === "notice" && /Unblock/.test(m.msg));
assert(unblockFirst, "the blocker is told to unblock first");
blocked.delete(`${ID.erin}|${ID.dan}`);
erin.say({ t: "blocks", with: ID.dan });
await pause(300);
erin.say({ t: "party_invite", to: ID.dan });
const ok2 = await dan.next((m) => m.t === "invite" && m.from === ID.erin);
assert(ok2, "unblocking allows invites again");
erin.say({ t: "party_cancel", to: ID.dan });
const un = await dan.next((m) => m.t === "uninvite");
assert(un.party === ok2.party, "a sent invite can be taken back");

// Pending invites show in the party.
al2.drain("party");
al2.say({ t: "party_invite", to: wg.user });
const pend = await al2.next((m) => m.t === "party" && m.invited?.length === 1);
assert(pend.invited[0].name === "Gus" && pend.invited[0].seconds > 50 && pend.members.length === 1, "the party lists invites still waiting");
al2.say({ t: "party_invite", to: wg.user });
const twice = await al2.next((m) => m.t === "notice" && /already has an invite/.test(m.msg));
assert(twice, "inviting twice is refused while the first invite waits");
al2.say({ t: "party_cancel", to: wg.user });
await gb.next((m) => m.t === "uninvite");
const ended = await al2.next((m) => m.t === "party" && m.id === null);
assert(ended, "taking back the only invite ends a party of one");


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
assert(made.map === "city" && made.server.map === "city", "a server made without a map is the city");
assert(made.seed === 1931 && made.server.seed === 1931, "a server made without a seed gets the default world (1931)");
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
h2.say({ t: "s", x: 2, y: 0, z: 0, f: 1 });
const rs = await h1.next((m) => m.t === "s" && m.id === in2.id);
assert(rs.x === 2, "movement is relayed inside a created server");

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

// ---- World seed ----
const sd = client({ t: "hello", token: "guest:Seeda" });
await sd.next((m) => m.t === "servers");
sd.say({ t: "create", name: "Seed test", max: 2, seed: 424242 });
const sw = await sd.next((m) => m.t === "welcome");
assert(sw.seed === 424242 && sw.server.seed === 424242, "an owner can pick the world seed when making a server");
sd.say({ t: "leave_server" });
await pause(300);
sd.drain();
await pause(10_100);   // one new server per 10 s
sd.say({ t: "create", name: "Seed test", max: 2, seed: 7 });
const sw2 = await sd.next((m) => m.t === "welcome");
assert(sw2.seed === 424242, "a world made again under the same name keeps its saved seed");
assert(/keeps it/.test((await sd.next((m) => m.t === "notice" && /seed/.test(m.msg))).msg), "the owner is told why the seed didn't change");
const sd2 = client({ t: "hello", token: "guest:Seedb" });
await sd2.next((m) => m.t === "servers");
sd2.say({ t: "create", name: "Bad seed", max: 2, seed: -5 });
const sw3 = await sd2.next((m) => m.t === "welcome");
assert(sw3.seed === 1931, "a bad seed falls back to the default world");
sd2.say({ t: "close_server" });
sd.say({ t: "close_server" });
await pause(200);
sd.ws.close(); sd2.ws.close();

h2.drain();
h2.say({ t: "create", name: "Hidden grove", max: 2, listed: false, map: "flat" });
const hid = await h2.next((m) => m.t === "welcome");
assert(hid.map === "flat" && hid.server.map === "flat", "a server made with map: flat is the green flats map");
await pause(1200);
h1.drain("servers");
h1.say({ t: "list" });
const l3 = await h1.next((m) => m.t === "servers");
assert(!l3.servers.some((x) => x.id === hid.server.id), "unlisted servers stay off the list");
h1.say({ t: "join", server: hid.server.id.toUpperCase() });
const in4 = await h1.next((m) => m.t === "welcome");
assert(in4.server.id === hid.server.id, "an unlisted server can be joined by its code");
assert(in4.map === "flat", "joining a flat server tells the game its map");
assert(in4.seed === 1931, "joining tells the game the world seed");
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
gil.say({ t: "list" });
const gl = await gil.next((m) => m.t === "servers" && m.servers.some((x) => x.id === fol.server));
const fr = gl.servers.find((x) => x.id === fol.server);
assert(fr.friends === 1 && fr.friendNames.length === 1 && fr.friendNames[0] === "Fay" && gl.servers[0].id === "courtyard", "the list names friends inside each server");
gil.say({ t: "join", server: fol.server });
const gin = await gil.next((m) => m.t === "welcome");
assert(gin.players.some((x) => x.name === "Fay"), "a following member joins without the password");
const pw = await fay.next((m) => m.t === "party" && m.members?.every((x) => x.server === fol.server));
assert(pw.members.every((x) => x.room === "Fay and Gil"), "the party shows which server each member is in");
const pres = await gil.next((m) => m.t === "presence" && m.online.some((x) => x.server === fol.server));
assert(pres, "friends see which server a friend is in");

for (const x of [h1, h2, h3, fay, gil]) x.ws.close();
await pause(200);

// ---- Roles and staff tools ----
{
const owen = client({ t: "hello", token: "tok-owen" });
const lo = await owen.next((m) => m.t === "lobby");
assert(lo.role === "owner", "the lobby tells a player their role");
const moe = client({ t: "hello", token: "tok-moe" });
await moe.next((m) => m.t === "lobby");
const pat = client({ t: "hello", token: "tok-pat" });
const lp = await pat.next((m) => m.t === "lobby");
assert(lp.role === "player", "players without a role are players");
const bea = client({ t: "hello", token: "tok-bea" });
const beaOut = await bea.next((m) => m.t === "error");
assert(/banned/.test(beaOut.msg) && /griefing/.test(beaOut.msg), "banned accounts are turned away with the reason");

pat.say({ t: "quick" });
const patW = await pat.next((m) => m.t === "welcome");
moe.say({ t: "join", server: patW.server.id });
const moeW = await moe.next((m) => m.t === "welcome");
assert(moeW.players.some((x) => x.user === ID.pat && x.role === "player"), "players in a server carry their role");
const seen = await pat.next((m) => m.t === "join" && m.user === ID.moe);
assert(seen.role === "moderator", "join messages carry the role");

pat.say({ t: "staff_kick", to: ID.moe });
pat.say({ t: "announce", text: "hello" });
const noAnnounce = await pat.next((m) => m.t === "notice" && /Only admins/.test(m.msg));
assert(noAnnounce, "players cannot announce or kick");
moe.say({ t: "announce", text: "hi" });
await moe.next((m) => m.t === "notice" && /Only admins/.test(m.msg));
owen.say({ t: "announce", text: "  Server <b>restart</b>\n soon " });
const ann = await pat.next((m) => m.t === "announce");
assert(ann.msg === "Server brestart/b soon" && ann.role === "owner", "admins and owners can announce to everyone, cleaned");

moe.say({ t: "staff_kick", to: ID.owen });
const higher = await moe.next((m) => m.t === "notice" && /higher role/.test(m.msg));
assert(higher, "staff cannot act on a higher role");
moe.say({ t: "staff_kick", to: ID.pat, reason: "calm down" });
const kicked = await pat.next((m) => m.t === "left");
assert(/Moderator Moe removed you/.test(kicked.msg) && /calm down/.test(kicked.msg), "moderators can send a player back to the list");

moe.say({ t: "set_role", name: "Pat", role: "admin" });
await pause(200);
owen.say({ t: "set_role", name: "Pat", role: "moderator" });
const promoted = await pat.next((m) => m.t === "notice" && /made you a moderator/.test(m.msg));
assert(promoted, "owners can hand out roles; moderators cannot");
const roleMsg = await moe.next((m) => m.t === "role" && m.user === ID.pat);
assert(roleMsg.role === "moderator", "everyone hears about role changes");
owen.say({ t: "set_role", name: "Pat", role: "player" });
await pat.next((m) => m.t === "role" && m.role === "player");

moe.say({ t: "ban", to: ID.pat, reason: "spam", minutes: 60 });
const out = await pat.next((m) => m.t === "error");
assert(/banned until/.test(out.msg) && /spam/.test(out.msg), "a ban disconnects the player straight away");
const again = client({ t: "hello", token: "tok-pat" });
const still = await again.next((m) => m.t === "error");
assert(/banned/.test(still.msg), "a banned player cannot sign back in");
moe.say({ t: "unban", name: "Pat" });
const unb = await moe.next((m) => m.t === "notice" && /Unbanned Pat/.test(m.msg));
assert(unb, "staff can unban");

for (const x of [owen, moe, bea, again]) x.ws.close();
}

const health = await (await fetch(`http://127.0.0.1:${PORT}/health`)).json();
assert(health.roadLayouts === 7, "server advertises seven road layouts");
assert(health.ok && health.parties >= 1 && health.servers >= 1, "health endpoint counts parties and servers");

// ---- Spawning and identity ----
const spread = (p, q) => Math.hypot(p.x - q.x, p.z - q.z);
const sam = client({ t: "hello", token: "tok-sam", room: "spawnyard", user: ID.tia, netId: 99, id: "fake", x: 40, y: 0, z: 40 });
const ws1 = await sam.next((m) => m.t === "welcome");
assert(ws1.user === ID.sam && ws1.yourNetId === 1 && ws1.snapshot.length === 0, "identity and netId come from the server, not the hello");
assert(spread(ws1.spawn, { x: 40, z: 40 }) > 30, "the server picks the spawn point, not the client");
const tia = client({ t: "hello", token: "tok-tia", room: "spawnyard", o: 2 });
const wt = await tia.next((m) => m.t === "welcome");
const seenTia = await sam.next((m) => m.t === "spawn" && m.entity.user === ID.tia);
assert(wt.yourNetId === 2 && seenTia.reason === "join" && seenTia.entity.netId === 2 && seenTia.entity.o === 2, "a new player spawns for the others with netId and outfit");
assert(wt.snapshot.length === 1 && wt.snapshot[0].netId === 1 && wt.snapshot[0].user === ID.sam && wt.snapshot[0].x === ws1.spawn.x, "a late joiner gets a snapshot of everyone already there");
assert(spread(ws1.spawn, wt.spawn) > 3, "spawn points are spread away from other players");
tia.say({ t: "s", x: 7, y: 0, z: 0, h: 30, o: 2, user: ID.sam, netId: 1 });
const ts = await sam.next((m) => m.t === "s" && m.netId === 2);
assert(ts.id === wt.id && ts.x === 7, "state carries the sender's own netId whatever the client claims");
tia.say({ t: "respawn" });
const r1 = await tia.next((m) => m.t === "spawn" && m.reason === "respawn");
const r2 = await sam.next((m) => m.t === "spawn" && m.reason === "respawn");
assert(r1.entity.netId === 2 && r2.entity.netId === 2 && r1.entity.x === r2.entity.x && r1.entity.z === r2.entity.z, "respawn is broadcast with the same place to everyone");
const respawnedAt = r1.entity;
tia.ws.close();
const away = await sam.next((m) => m.t === "away");
assert(away.netId === 2, "a dropped player is marked away, not removed at once");
const tia2 = client({ t: "hello", bulk: 1, token: "tok-tia", room: "spawnyard" });
const wt2 = await tia2.next((m) => m.t === "welcome");
const back2 = await sam.next((m) => m.t === "spawn" && m.reason === "rejoin");
assert(wt2.yourNetId === 2 && back2.entity.netId === 2 && wt2.spawn.x === respawnedAt.x && wt2.spawn.z === respawnedAt.z, "rejoining within the grace keeps the netId and the place");
const uma = client({ t: "hello", token: "tok-uma", room: "spawnyard" });
const wu = await uma.next((m) => m.t === "welcome");
assert(wu.yourNetId === 3 && wu.snapshot.length === 2, "netIds are never reused");
uma.ws.close();
const goneUma = await sam.next((m) => m.t === "despawn" && m.netId === 3, 5000);
assert(goneUma.reason === "disconnected", "after the grace a dropped player despawns as disconnected");
const sam2 = client({ t: "hello", bulk: 1, token: "tok-sam-2", room: "spawnyard" });
const ws2 = await sam2.next((m) => m.t === "welcome");
const replaced = await tia2.next((m) => m.t === "despawn" && m.netId === 1);
assert(replaced.reason === "replaced" && ws2.yourNetId === 4, "signing in again replaces the old entity");
tia2.say({ t: "leave_server" });
const leftTia = await sam2.next((m) => m.t === "despawn" && m.netId === 2);
assert(leftTia.reason === "left", "leaving despawns with the reason left");
sam2.say({ t: "create", name: "Spawn Test", max: 4 });
const own = await sam2.next((m) => m.t === "welcome" && m.server?.name === "Spawn Test");
tia2.say({ t: "join", server: own.server.id });
const wt3 = await tia2.next((m) => m.t === "welcome" && m.server?.id === own.server.id);
sam2.say({ t: "kick", id: wt3.id });
const kickedTia = await sam2.next((m) => m.t === "despawn" && m.netId === wt3.yourNetId);
assert(kickedTia.reason === "kicked" && own.yourNetId === 1, "a removed player despawns as kicked, and each server counts its own netIds");
// Two real sockets and one observer. A consumed invite retains its place
// until the reconnect grace expires, even if another invited user tries first.
await tia2.next(m=>m.t==="bulk_ready");
tia2.say({t:"create",name:"Build together",access:"invite",max:2,o:387});
const testRoom = await tia2.next(m=>m.t==="welcome" && m.server.name==="Build together");
const testId = testRoom.server.id;
tia2.say({t:"server_invite",to:ID.sam});
await sam2.next(m=>m.t==="server_invite" && m.server===testId);
const mixed = 1000 + 387*228*132 + 227*132 + 131;
sam2.say({t:"join",server:testId,o:mixed});
const invited = await sam2.next(m=>m.t==="welcome" && m.server.id===testId);
assert(invited.snapshot[0].o===387 && (await tia2.next(m=>m.t==="spawn"&&m.entity?.o===mixed)).entity.user===ID.sam,"late join and mixed outfits");
const doc = JSON.stringify({v:1,name:"Grid",mode:"Screen",elements:Array.from({length:24},(_,i)=>({
  kind:"Text",name:"Title"+i,id:i+1,text:"a".repeat(110),options:"x".repeat(570),w:160,h:40
}))});
const wire = Buffer.from(JSON.stringify({t:"ui_place",id:"uabac0001",data:doc,...testRoom.spawn}));
assert(wire.length>16384, "sample exceeds single frame");
for(let p=0;p<wire.length;p+=12000) tia2.ws.send("~1:"+p+":"+wire.length+":"+wire.toString("base64",p,p+12000));
const response = await tia2.next(m=>m.t==="ui_doc"||m.t==="ui_error"||m.t==="notice"&&m.msg.includes("upload"));
assert(response.t==="ui_doc",response.msg || "large UI placement");
const echoed = await sam2.next(m=>m.t==="ui_doc"&&m.doc.id===response.doc.id);
assert(echoed.doc.data===response.doc.data&&JSON.parse(echoed.doc.data).elements.length===24,"large edit reaches another client intact");
const outsider = client({t:"hello",token:"guest:Visitor"});
const otherId = (await outsider.next(m=>m.t==="lobby")).user;
tia2.say({t:"server_invite",to:otherId});
await outsider.next(m=>m.t==="server_invite");
sam2.ws.close();
await tia2.next(m=>m.t==="away" && m.netId===invited.yourNetId);
outsider.say({t:"join",server:testId});
assert((await outsider.next(m=>m.t==="join_failed")).msg.includes("full"),"temporary disconnect reserves capacity");
const backGuest = client({t:"hello",token:"tok-sam-2"});
await backGuest.next(m=>m.t==="lobby");
backGuest.say({t:"join",server:testId});
const again = await backGuest.next(m=>m.t==="welcome"||m.t==="join_failed");
assert(again.t==="welcome" && again.yourNetId===invited.yourNetId,"invite-only room reconnects after consuming the invite");
const fast = client({t:"hello",token:"tok-sam-2"});
await fast.next(m=>m.t==="lobby");
fast.say({t:"join",server:testId});
const fastReturn=await fast.next(m=>m.t==="welcome"||m.t==="join_failed");
assert(fastReturn.t==="welcome" && fastReturn.yourNetId===invited.yourNetId,"fast reconnect before old socket close retains invite and entity");
tia2.ws.send("~1:0:"+wire.length+":"+wire.toString("base64",0,12000));
tia2.say({t:"leave_server"});
await fast.next(m=>m.t==="despawn" && m.netId===testRoom.yourNetId);
assert(true,"leave after an abandoned partial edit is handled");
for (const x of [tia2,fast,backGuest,outsider]) x.ws.close();

// ---- Guest play (Supabase anonymous sign-in) ----
const vic = client({ t: "hello", token: "tok-vic" });
const lvic = await vic.next((m) => m.t === "lobby");
assert(lvic.guest === true && lvic.user === ID.vic && lvic.name === "Visitor_1", "an anonymous Supabase token is accepted and flagged as a guest");
vic.say({ t: "create", name: "Guest Place", max: 4 });
const noHost = await vic.next((m) => m.t === "notice" && /host/.test(m.msg));
assert(noHost.msg === "Guests can join servers. Create an account to host one.", "guests cannot create servers");
vic.say({ t: "friends", with: ID.alice });
const noFriends = await vic.next((m) => m.t === "notice" && /friends/.test(m.msg));
assert(noFriends.msg === "Create an account to add friends.", "guests cannot use friends");
const host = client({ t: "hello", token: "tok-uma", room: "guestyard" });
const lh = await host.next((m) => m.t === "lobby");
const wh = await host.next((m) => m.t === "welcome");
assert(lh.guest === false && wh.guest === false, "a player with an account is not a guest");
vic.say({ t: "join", server: "guestyard" });
const wv = await vic.next((m) => m.t === "welcome");
const seenVic = await host.next((m) => m.t === "spawn" && m.entity.user === ID.vic);
assert(wv.guest === true && seenVic.entity.guest === true && seenVic.entity.name === "Visitor_1", "guests can join a server, and others see them marked as guests");
host.say({ t: "party_invite", to: ID.vic });
const gInv = await vic.next((m) => m.t === "invite");
vic.say({ t: "party_accept", party: gInv.party });
const gParty = await host.next((m) => m.t === "party" && m.members?.length === 2);
assert(gParty.members.some((x) => x.user === ID.vic), "guests can join a party in the same server");
vic.say({ t: "token", token: "tok-vic-account" });
const acct = await vic.next((m) => m.t === "account");
assert(acct.guest === false && acct.name === "Victor", "a guest who makes an account keeps their user id and loses the guest limits");
for (const x of [vic, host]) x.ws.close();

// ---- Username or email sign-in over HTTPS (auth.js) ----
const signIn = (login, password, from = "198.51.100.1", port = PORT) => fetch(`http://127.0.0.1:${port}/auth/login`, {
  method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `${from}, 10.0.0.1` }, body: JSON.stringify({ login, password }) })
  .then(async (r) => ({ status: r.status, body: await r.json() }));
const byName = await signIn("iman", "right-password");
assert(byName.status === 200 && byName.body.access_token === "tok-iman" && byName.body.refresh_token === "ref-iman", "username sign-in returns the Supabase session");
const byEmail = await signIn("iman@x.com", "right-password");
assert(byEmail.status === 200 && byEmail.body.access_token === "tok-iman", "email sign-in through the server works too");
const unknown = await signIn("nobody", "right-password");
const wrong = await signIn("iman", "wrong-password");
assert(unknown.status === 401 && wrong.status === 401 && unknown.body.error === wrong.body.error, "unknown name and wrong password get the same reply");
const unconfirmed = await signIn("newbie", "anything");
assert(unconfirmed.status === 403 && unconfirmed.body.code === "email_not_confirmed", "unconfirmed email is reported");
const big = await fetch(`http://127.0.0.1:${PORT}/auth/login`, { method: "POST", headers: { "x-forwarded-for": "198.51.100.2" }, body: "x".repeat(5000) }).catch(() => ({ status: 0 }));
assert(big.status === 400 || big.status === 0, "oversized body refused");
const statuses = [];
for (let i = 0; i < 11; i++) statuses.push((await signIn("iman", "wrong-password", "203.0.113.9")).status);
assert(statuses.slice(0, 10).every((x) => x === 401) && statuses[10] === 429, "11th attempt from one address in 10 minutes is rate-limited");
assert((await signIn("iman", "right-password", "203.0.113.10")).status === 200, "other addresses are not affected by the limit");
const page = await fetch(`http://127.0.0.1:${PORT}/confirmed`);
const html = await page.text();
assert(page.status === 200 && html.includes("Email confirmed") && !html.includes("test-secret"), "confirmation page served without the secret");

const PORT2 = PORT + 1000;
const proc2 = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT2), ALLOW_GUESTS: "1", SUPABASE_URL: SUPA, SUPABASE_KEY: "test-key", SUPABASE_SECRET: "", GUEST_LIMIT: "1" }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((ok) => proc2.stdout.on("data", (d) => { if (String(d).includes("Listening")) ok(); }));
const noSecret = await signIn("iman", "right-password", "198.51.100.3", PORT2);
assert(noSecret.status === 503 && /email/i.test(noSecret.body.error), "username sign-in without SUPABASE_SECRET asks for the email");
assert((await signIn("iman@x.com", "right-password", "198.51.100.3", PORT2)).status === 200, "email sign-in works without the secret");
const url2 = `ws://127.0.0.1:${PORT2}/ws`;
const wes = client({ t: "hello", token: "tok-wes" }, url2);
const lw = await wes.next((m) => m.t === "lobby");
assert(lw.guest === true && lw.name === "bWesb", "guest names from metadata are cleaned like other names");
const vic2 = client({ t: "hello", token: "tok-vic" }, url2);
const capped = await vic2.next((m) => m.t === "error");
assert(/Guest spots are full/.test(capped.msg), "GUEST_LIMIT caps guests online");
const erin2 = client({ t: "hello", token: "tok-erin" }, url2);
assert((await erin2.next((m) => m.t === "lobby")).guest === false, "GUEST_LIMIT does not affect players with accounts");
for (const x of [wes, vic2, erin2]) x.ws.close();
proc2.kill();

// ---- Version check (updates.js): MIN_CLIENT plus the published manifest's minBuild ----
const PORT3 = PORT + 2000;
const proc3 = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT3), ALLOW_GUESTS: "1", SUPABASE_URL: SUPA, SUPABASE_KEY: "test-key",
  MIN_CLIENT: "5", UPDATE_MANIFEST: `${SUPA}/manifest.json` }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((ok) => proc3.stdout.on("data", (d) => { if (String(d).includes("Listening")) ok(); }));
let ver = null;
for (let i = 0; i < 40 && !(ver && ver.latest === 9); i++) { ver = await (await fetch(`http://127.0.0.1:${PORT3}/version`)).json(); if (ver.latest !== 9) await new Promise((r) => setTimeout(r, 50)); }
assert(ver.minClient === 7 && ver.protocol === 2 && ver.latest === 9 && ver.version === "1.0.9", "GET /version reports the manifest's minBuild over a lower MIN_CLIENT");
const url3 = `ws://127.0.0.1:${PORT3}/ws`;
const oldGame = client({ t: "hello", token: "tok-erin", v: 6 }, url3);
const outdated = await oldGame.next((m) => m.t === "error");
assert(outdated.update === true && outdated.minClient === 7 && outdated.latest === 9 && /out of date/.test(outdated.msg), "an old build is told to update (update: true)");
const noVersion = client({ t: "hello", token: "tok-fay" }, url3);
assert((await noVersion.next((m) => m.t === "error")).update === true, "a game that sends no build number counts as build 0");
const current = client({ t: "hello", token: "tok-gil", v: 7 }, url3);
assert((await current.next((m) => m.t === "lobby")).t === "lobby", "the minimum build is let in");
for (const x of [oldGame, noVersion, current]) x.ws.close();
proc3.kill();

for (const x of [a, other, c, al, al2, dan, erin, gb]) x.ws.close();
proc.kill();
mock.close();
console.log("All server checks passed");
