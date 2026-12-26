// Standalone loopback integration test with the same mock auth fixture as test.js.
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
    if (req.url === "/rest/v1/rpc/progress_load") return reply(200, []);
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

const login = name => client({t:"hello", token:"tok-"+name,v:2,creativeVersion:1,studioVersion:1});
const a=login("alice"), b=login("dan"), c=login("erin");
try {
  await Promise.all([a,b,c].map(x=>x.next(m=>m.t==="lobby")));
  a.say({t:"chat",ch:"whisper",to:ID.dan,text:"Meet in the studio"});
  assert((await b.next(m=>m.t==="chat" && m.ch==="whisper")).text==="Meet in the studio","menu private message");
  a.say({t:"party_invite",to:ID.dan});
  b.say({t:"party_accept",party:(await b.next(m=>m.t==="invite")).party});
  await a.next(m=>m.t==="party" && m.members?.length===2);
  b.say({t:"create_studio",name:"Workshop"});
  await b.next(m=>m.t==="join_failed");
  a.say({t:"create_studio",name:"Workshop",access:"public",pvp:true});
  const w=await a.next(m=>m.t==="welcome");
  const server=w.server.id;
  assert(w.server.studio && !w.server.testing && w.server.creative && w.server.access==="invite" && !w.server.pvp && w.server.key.startsWith("studio:"),"private project, separate save");
  c.say({t:"join",server});
  await c.next(m=>m.t==="join_failed");
  assert((await b.next(m=>m.t==="follow")).server===server,"party follow and non-member denied");
  b.say({t:"join",server});
  await b.next(m=>m.t==="welcome");
  const at=w.spawn;
  a.say({t:"script_place",kind:"Block",label:"Our block",x:at.x+2,y:at.y,z:at.z,ry:0});
  const block=(await b.next(m=>m.t==="script_thing" && m.thing.label==="Our block")).thing;
  b.say({t:"script_update",id:block.id,label:"Moved",x:at.x+3,y:at.y,z:at.z,ry:0});
  await a.next(m=>m.t==="script_thing" && m.thing.label==="Moved");
  console.log("ok   second builder edits host block");
  b.say({t:"studio_phase",server,testing:true});
  await b.next(m=>m.t==="notice" && /Only the host/.test(m.msg));
  for(const testing of [true,false]){
    a.say({t:"studio_phase",server,testing});
    await Promise.all([a,b].map(x=>x.next(m=>m.t==="server" && m.server.id===server && m.server.testing===testing)));
    console.log("ok   synchronized",testing?"playtest":"edit");
    await pause(550);
  }
} finally {
  for(const p of [a,b,c])p.ws.close();
  proc.kill();mock.close();
}
