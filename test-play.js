// Local checks for play.js and community.js: lobby types, matchmaking, chat,
// ping, movement checks, shared items and chests, health and PvP, saved
// progress, version checks, idle kicks and player-hosted servers.
import { spawn } from "node:child_process";
import http from "node:http";
import WebSocket from "ws";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ---- Stand-in Supabase for saved progress: one account ----
const saved = { "user-sam": { inv: [1, 2], pos: { Courtyard: [1, 0, 2, 90] } } };
let lastSave = null;
const mock = http.createServer(async (req, res) => {
  const reply = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  let raw = ""; for await (const chunk of req) raw += chunk;
  const auth = (req.headers.authorization || "").replace("Bearer ", "");
  const who = auth === "tok-sam" ? "user-sam" : auth === "tok-mo" ? "user-mo" : null;
  if (!who) return reply(401, { msg: "bad token" });
  const mo = who === "user-mo";
  if (req.url === "/auth/v1/user") return reply(200, { id: mo ? "00000000-0000-0000-0000-0000000000b2" : "00000000-0000-0000-0000-0000000000a1", email: "x@x.com", user_metadata: { username: mo ? "mo" : "sam" } });
  if (req.url.startsWith("/rest/v1/profiles")) return reply(200, [{ username: mo ? "mo" : "sam", display_name: mo ? "Mo" : "Sam", role: mo ? "moderator" : "player" }]);
  if (req.url === "/rest/v1/rpc/my_ban") return reply(200, []);
  if (req.url === "/rest/v1/rpc/friend_ids") return reply(200, []);
  if (req.url === "/rest/v1/rpc/load_player_state") return reply(200, saved[who] ?? null);
  if (req.url === "/rest/v1/rpc/save_player_state") { lastSave = JSON.parse(raw).state; return reply(200, null); }
  reply(404, {});
});
await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
const SUPA = `http://127.0.0.1:${mock.address().port}`;

const procs = [];
process.on("exit",()=>{for(const p of procs)if(!p.killed)p.kill();});
async function start(port, env) {
  const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(port), ALLOW_GUESTS: "1", SUPABASE_URL: SUPA, SUPABASE_KEY: "k", ...env },
                                                       stdio: ["ignore", "pipe", "inherit"] });
  procs.push(proc);
  await new Promise((ok) => proc.stdout.on("data", (d) => { if (String(d).includes("Listening")) ok(); }));
  return proc;
}
const PORT = 21000 + Math.floor(Math.random() * 1000);
await start(PORT, { STARTER_ITEMS: "3=3", COMMUNITY_ALLOW_LOCAL: "1", MATCH_SIZE: "3" });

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
// Real sockets, distinct accounts, exact style and item conservation.
dee.say({t:"s",x:at.x+1,y:at.y,z:at.z});
cal.say({t:"wear_init",shoes:570,hat:574});
dee.say({t:"wear_init",shoes:184,hat:571});
await pause(120);
cal.say({t:"wear_trade",action:"offer",to:dee.lobby.user,id:570});
const sent=await cal.next(m=>m.t==="wear_offer"||m.t==="wear_closed");
assert(sent.action==="wait","send nearby offer "+JSON.stringify(sent));
const offer=await dee.next(m=>m.t==="wear_offer");
assert(offer.want===570 && offer.action==="counter","shoe style is visible to the other player");
dee.say({t:"wear_trade",action:"counter",id:571,seq:offer.seq});
const bid=await cal.next(m=>m.t==="wear_offer" && m.action==="accept");
assert(bid.want===571 && bid.id===570,"hat counteroffer still requires owner confirmation");
cal.say({t:"wear_trade",action:"accept",seq:bid.seq,id:570,want:571});
assert((await cal.next(m=>m.t==="wear_done")).want===571 && (await dee.next(m=>m.t==="wear_done")).want===570,"both sides receive the exact agreed items");
cal.say({t:"wear_trade",action:"accept",seq:bid.seq,id:570,want:571});
await cal.next(m=>m.t==="wear_closed");
cal.say({t:"wear_init",shoes:570,hat:574});
const dropWear=(p,id,ref)=>p.say({t:"drop",id,ref,a:99,x:at.x,y:at.y,z:at.z,inner:[{id:1,a:20}]});
dropWear(cal,570,80);
assert(await dee.none(m=>m.t==="item" && m.ref===80),"replaying starter issue cannot duplicate traded shoes");
dropWear(dee,570,81);
const pair=await cal.next(m=>m.t==="item" && m.ref===81);
await dee.next(m=>m.t==="item" && m.ref===81);
assert(pair.item.a===1 && !pair.item.inner && pair.item.id===570,"a dropped pair is one non-container item");
cal.say({t:"take",n:pair.item.n});await cal.next(m=>m.t==="took" && m.n===pair.item.n);
await dee.next(m=>m.t==="item_gone" && m.n===pair.item.n);
dropWear(cal,571,82);
const cap=await dee.next(m=>m.t==="item" && m.ref===82);
await cal.next(m=>m.t==="item" && m.ref===82);
dee.say({t:"take",n:cap.item.n});await dee.next(m=>m.t==="took" && m.n===cap.item.n);
await cal.next(m=>m.t==="item_gone" && m.n===cap.item.n);
assert(cap.item.id===571,"a second player loots the correct helmet");
cal.say({ t: "drop", ref: 3, id: 3, a: 3, x: at.x + 1, y: at.y, z: at.z, seed: true });
const seeded = await dee.next((m) => m.t === "item");
await cal.next((m) => m.t === "item" && m.ref === 3);
assert(seeded.item.id === 3 && seeded.item.a === 3, "the first player in seeds an item of the starting set");
cal.say({ t: "drop", ref: 4, id: 4, a: 50, x: at.x + 1, y: at.y, z: at.z + 1, seed: true });
assert(await dee.none((m) => m.t === "item"), "a seed that isn't part of the starting set goes through the item ledger (and is refused here)");
cal.say({ t: "take", n: seeded.item.n });
await cal.next((m) => m.t === "took" && m.n === seeded.item.n);
await dee.next((m) => m.t === "item_gone");
cal.say({ t: "drop", ref: 7, id: 2, a: 3, x: at.x + 0.5, y: at.y, z: at.z, ry: 30 });
const seen = await dee.next((m) => m.t === "item");
const mine = await cal.next((m) => m.t === "item" && m.ref === 7);
assert(seen.item.id === 2 && seen.item.a === 3 && mine.ref === 7 && mine.item.n === seen.item.n, "a dropped item reaches everyone and the dropper can match it");
cal.say({ t: "drop", id: 99, a: 1, x: 1, y: 0, z: 1 });
assert(await dee.none((m) => m.t === "item"), "unknown item ids are refused");
cal.say({ t: "take", n: seen.item.n });
dee.say({ t: "take", n: seen.item.n });
const won = await cal.next((m) => m.t === "took");
const lost = await dee.next((m) => m.t === "take_denied");
assert(won.n === seen.item.n && lost.n === seen.item.n, "two grabs at once: the first gets it, the second is told");
const eve = await guest("Eve");
cal.say({ t: "drop", id: 15, a: 1, x: at.x, y: at.y, z: at.z + 0.5, inner: [{ id: 1, a: 2, x: 0, y: 0 }, { id: 9999 }] });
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

// ---- Building doors ----
cal.say({ t: "door", id: "c0_1/b2/d0", s: 1 });
const d1 = await dee.next((m) => m.t === "door");
assert(d1.id === "c0_1/b2/d0" && d1.s === 1 && d1.by && typeof d1.by === "string", "an opened door reaches everyone with who opened it");
cal.say({ t: "door", id: "bad id <x>", s: 1 });
cal.say({ t: "door", id: "c0_1/b2/d1", s: 5 });
assert(await dee.none((m) => m.t === "door"), "bad door ids and states are ignored");
cal.say({ t: "door", id: "c0_1/b2/d1", s: -1 });
await dee.next((m) => m.t === "door" && m.id === "c0_1/b2/d1");
cal.say({ t: "door", id: "c0_1/b2/d1", s: 0 });
await dee.next((m) => m.t === "door" && m.id === "c0_1/b2/d1" && m.s === 0);
const gil = await guest("Gil");
gil.say({ t: "join", server: quiet.server.id });
await gil.next((m) => m.t === "welcome");
const w4 = await gil.next((m) => m.t === "world");
assert(w4.doors.length === 1 && w4.doors[0] === "c0_1/b2/d0" && w4.doorStates[0] === 1, "players who join later get the open doors (closed ones are forgotten)");

// ---- Chat ----
cal.say({ t: "chat", text: "hello <b>all</b>" });
const heard = await eve.next((m) => m.t === "chat");
assert(heard.ch === "server" && heard.name === "Cal" && heard.text === "hello ball/b", "server chat reaches everyone in the server, tags stripped");
ann.say({ t: "chat", ch: "whisper", to: eve.lobby.user, text: "psst" });
const w = await eve.next((m) => m.t === "chat" && m.ch === "whisper");
assert(w.text === "psst" && w.name === "Ann", "whispers reach players in other servers");
eve.say({t:"chat",ch:"whisper",to:ann.lobby.user,text:"thanks",reply:w.mid,reaction:2,clan:"FAKE"});
const reaction=await ann.next(m=>m.t==="chat"&&m.reply===w.mid);
assert(reaction.text==="Thanks" && reaction.reaction===2 && reaction.clan!== "FAKE" && reaction.mid!==w.mid,"reactions reference the original DM and use server profile");
cal.say({t:"chat",text:"ok",reply:heard.mid});
assert((await eve.next(m=>m.t==="chat"&&m.text==="ok")).reply===heard.mid,"replies carry a message reference");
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
const correction = await dee.next(m => m.t === "spawn" && m.reason === "teleport");
assert(correction.entity.id === deeIn.id && correction.entity.x === 0.3, "owner receives last accepted position");
assert(await cal.none(m => m.t === "s" && m.x > 300 || m.t === "spawn" && m.reason === "teleport"), "no distant movement or resync reaches observers");
dee.say({t:"s",x:0.4,y:0,z:0});
assert((await cal.next(m => m.t === "s" && m.x === 0.4)).id === deeIn.id, "ordinary movement resumes");

{
  // A slow arrival (loading screen, Voxel ground): the first report comes after the
  // grace and higher than the spawn point. Accepted near the spawn, not far away.
  const gil = await guest("Gil");
  gil.say({ t: "join", server: quiet.server.id });
  const gilIn = await gil.next((m) => m.t === "welcome");
  const sp = gilIn.spawn;
  await pause(3200);
  gil.say({ t: "s", x: sp.x + 0.5, y: sp.y + 6, z: sp.z });
  assert(!!(await cal.next((m) => m.t === "s" && m.y === sp.y + 6)), "the first report after a slow arrival may be higher than the spawn");
  const hank = await guest("Hank");
  hank.say({ t: "join", server: quiet.server.id });
  const hankIn = await hank.next((m) => m.t === "welcome");
  await pause(3200);
  hank.say({ t: "s", x: hankIn.spawn.x + 300, y: hankIn.spawn.y, z: hankIn.spawn.z });
  assert(await cal.none((m) => m.t === "s" && m.x === hankIn.spawn.x + 300), "but not far from the spawn");
  gil.ws.close(); hank.ws.close();
}

// ---- Respawn choices must be made while alive ----
assert(w2.bedFixtures,"room advertises support for furniture checkpoints");
cal.say({t:"fx_place",items:[{id:"f00000bed",kind:"Workshop",x:1.5,y:0,z:0,sx:1,sy:1,sz:1,data:JSON.stringify({variant:13})}]});
await dee.next(m=>m.t==="fx_put" && m.items.some(f=>f.id==="f00000bed"));
const bedside={t:"bed",fixture:"f00000bed",x:.3,y:0,z:0,h:90};
dee.say(bedside);
assert((await dee.next(m=>m.t==="bed")).bed?.fixture===bedside.fixture,"second player uses a placed double bed");
cal.say({t:"bed",remove:true});
assert(!(await cal.next(m=>m.t==="bed")).bed,"each player has an independent checkpoint");
dee.say({...bedside,fixture:"missing"});
assert((await dee.next(m=>m.t==="bed")).bed?.fixture===bedside.fixture,"unknown object cannot replace checkpoint");
cal.say({t:"fx_remove",ids:[bedside.fixture]});
await dee.next(m=>m.t==="fx_gone" && m.ids.includes(bedside.fixture));
assert(!(await dee.next(m=>m.t==="bed",6500)).bed,"removing furniture clears its checkpoint");
dee.say({ t: "bed", x: 1, y: 0, z: 1, h: 45 });
const bedOk = await dee.next((m) => m.t === "bed");
assert(bedOk.bed && bedOk.bed.x === 1 && bedOk.bed.h === 45, "a sleeping bag can be placed next to the player");
dee.say({ t: "bed", x: 480, y: 0, z: 1, h: 0 });
assert((await dee.next((m) => m.t === "bed")).bed.x === 1, "a sleeping bag can't be placed far away");
dee.say({t:"bed",remove:true});
assert(!(await dee.next(m=>m.t==="bed")).bed,"pickup clears a personal bag");
dee.say({ t: "bed", x: 1, y: 0, z: 1, h: 45 });
await dee.next(m=>m.t==="bed" && m.bed?.x===1);

// ---- Health and PvP ----
dee.say({ t: "hp", hp: 61 });
assert((await cal.next((m) => m.t === "hp")).hp === 61, "health changes reach the server");
for (let i = 0; i < 3; i++) cal.say({ t: "s", x: 0.6, y: 0, z: 0 });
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
assert(!!(await dee.next((m) => m.t === "pvp" && m.pvp === true)), "turning PvP on is announced in the server");
assert(hurt.hp === 49, "the server keeps health and applies the damage (61 - 12)");
assert((await cal.next((m) => m.t === "hp" && m.id === deeId && m.hp === 49)).hp === 49, "everyone else sees the new health");
dee.say({ t: "hp", hp: 100 });
const fix = await dee.next((m) => m.t === "hp_fix");
assert(fix.hp === 99, "health can only rise out of the heal budget (49 + 50)");
dee.say({ t: "hp", hp: 100 });
assert(await dee.none((m) => m.t === "hp_fix" && m.hp === 100), "an empty heal budget refuses more healing");
for (let i = 0; i < 4; i++) { await pause(470); cal.say({ t: "hit", id: deeId, k: 2 }); }
const down = await cal.next((m) => m.t === "downed", 4000);
assert(down.id === deeId && down.byName === "Cal", "four hatchet hits knock a player out, with credit to the hitter");
let last = null;
for (let i = 0; i < 4; i++) last = await dee.next((m) => m.t === "hurt");
assert(last.hp === 0 && last.k === 2, "the victim is told they are at zero");
await pause(470);
cal.say({ t: "hit", id: deeId, k: 0 });
assert(await dee.none((m) => m.t === "hurt"), "a knocked-out player can't be hit again");

// ---- Death bags, sleeping bags and respawn ----
dee.say({t:"bed", x:0, y:0, z:0, h:0});
assert((await dee.next(m=>m.t==="bed")).bed.x===1,"a knocked-out player cannot move their checkpoint");
dee.say({ t: "bag_drop", ref: 3, x: 0.4, y: 0, z: 0.3, items: [{ id: 1, a: 2, x: 0, y: 0 }, { id: 99, a: 1 }] });
const bagMine = await dee.next((m) => m.t === "bag");
const bagSeen = await cal.next((m) => m.t === "bag");
assert(bagMine.ref === 3 && bagMine.b === bagSeen.b && bagSeen.items.length === 1 && bagSeen.name === "Dee's bag", "a death bag reaches everyone with valid contents and the dropper can match it");
cal.say({ t: "bag_set", b: bagSeen.b, rev: 0, items: [] });
assert((await cal.next((m) => m.t === "bag" && m.refused)).items.length === 1, "a change to a bag made from old contents is refused");
cal.say({ t: "bag_set", b: bagSeen.b, rev: 1, items: [{ id: 1, a: 1, x: 0, y: 0 }] });
assert((await dee.next((m) => m.t === "bag" && m.rev === 2)).items[0].a === 1, "taking from a death bag reaches everyone");
cal.say({ t: "bag_set", b: bagSeen.b, rev: 2, items: [] });
assert((await dee.next((m) => m.t === "bag_gone")).b === bagSeen.b, "an emptied death bag goes for everyone");
dee.say({ t: "respawn", at: "bed" });
assert(await cal.none((m) => m.t === "spawn" && m.reason === "respawn", 1200), "the respawn waits out the short death time");
assert((await cal.next((m) => m.t === "hp" && m.id === deeId && m.hp === 100, 6000)).hp === 100, "a respawn after a knockout restores full health");
const reborn = await cal.next((m) => m.t === "spawn" && m.reason === "respawn");
assert(reborn.entity.x === 1 && reborn.entity.z === 1, "a player can respawn at their sleeping bag");
const shield = await cal.next((m) => m.t === "shield" && m.id === deeId);
assert(shield.s === 8, "a respawned player is protected for a few seconds");
await pause(150);
cal.say({ t: "hit", id: deeId, k: 0 });
assert((await cal.next((m) => m.t === "shield" && m.id === deeId)).s > 0, "hitting a protected player is refused and the hitter told why");
assert(await dee.none((m) => m.t === "hurt"), "protected players take no damage");
dee.say({ t: "hit", id: quiet.id, k: 0 });
assert((await cal.next((m) => m.t === "shield" && m.id === deeId)).s === 0, "attacking ends your own protection");
assert((await cal.next((m) => m.t === "hurt")).dmg === 8, "and the attack lands");

// ---- Hatchet on the ground ----
cal.say({ t: "gear", g: 1, x: 0, y: 0, z: 1, ry: 90 });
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

// ---- Party waypoint (map) ----
gus.say({ t: "waypoint", x: 120.5, z: -40 });
const wp = await ivy.next((m) => m.t === "waypoint");
assert(wp.from === gus.lobby.user && Math.abs(wp.x - 120.5) < .01 && wp.z === -40 && !wp.clear, "a waypoint reaches party members in the same server");
assert(await gus.none((m) => m.t === "waypoint"), "the one who set it doesn't get it back");
ivy.say({ t: "waypoint", clear: true });
assert((await gus.next((m) => m.t === "waypoint")).clear === true, "any member can clear it for the party");
gus.say({ t: "waypoint", x: 7, z: 9 });
await ivy.next((m) => m.t === "waypoint" && m.x === 7);
ivy.say({ t: "leave_server" });
await ivy.next((m) => m.t === "left");
ivy.say({ t: "join", server: found.server });
await ivy.next((m) => m.t === "welcome");
const kept = await ivy.next((m) => m.t === "waypoint");
assert(kept.x === 7 && kept.z === 9, "a member who joins later gets the party's waypoint");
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
sam.say({t:"create",name:"Gear save",access:"private"});
await sam.next(m=>m.t==="welcome");
sam.say({t:"wear_init",shoes:185,hat:573});
sam.say({ t: "save", data: { ids: [5, 2, 573], amounts: [3, 1, 1], worn: [11,185], hp: 70 } });
await pause(100);
sam.say({ t:"save", data:{ ids:[], amounts:[],worn:[11,185,186], hp:1 } });
await pause(100);
sam.say({ t: "save", data: { ids: [3], amounts: [500], hp: 100 } });   // more than the server ever saw: refused
await pause(150);
sam.ws.close();
await pause(400);
assert(lastSave?.hp === 70 && lastSave.ids[0] === 5, "progress is written to Supabase when the player leaves");
assert(lastSave?.amounts?.[0] === 3, "a save holding items the player never had is not kept");
assert(lastSave.apparel===true && lastSave.worn.includes(185) && !lastSave.ids.includes(185) && lastSave.ids.includes(573),"save distinguishes equipped shoes and packed helmet");
// The purse is the server's: a cash drop is written even when the game never sends a save
// (otherwise the cash came back at the next sign-in while someone else kept it).
lastSave = null;
const moP = client({ t: "hello", token: "tok-mo", v: 2, room: "purse-yard" });
const moWelcome = await moP.next((m) => m.t === "welcome");
const moStart = (await moP.next((m) => m.t === "wallet")).coins;
const ms = moWelcome.spawn;
moP.say({ t: "drop", ref: 1, id: 45, a: 5, x: ms.x, y: ms.y, z: ms.z });
await moP.next((m) => m.t === "item" && m.item.id === 45);
moP.ws.close();
await pause(400);
assert(lastSave?.coins === moStart - 5 && !lastSave.ids, "a cash drop is saved without a save from the game (new account: only the purse is written)");

// ---- Player-hosted servers ----
const HOST = PORT + 1000;
await start(HOST, { MASTER_URL: `http://127.0.0.1:${PORT}`, PUBLIC_URL: `ws://127.0.0.1:${HOST}/ws`, HOST_NAME: "Kim's Keep", HOST_OWNER: "Kim",
                    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "ow-play-")),   // dedicated.js keeps settings and saves here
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
const outdated = await old.next((m) => m.t === "error");
assert(/out of date/.test(outdated.msg) && outdated.update === true && outdated.minClient === 2, "games older than MIN_CLIENT are asked to update");
assert((await (await fetch(`http://127.0.0.1:${HOST}/version`)).json()).minClient === 2, "GET /version tells the updater the minimum build");
const kim = client({ t: "hello", token: "guest:Kim", v: 2 }, HOST);
const kw = await kim.next((m) => m.t === "welcome");
assert(kw.server.name === "Kim's Keep" && kw.server.owner === kw.user, "joining a hosted server goes straight in, and the host owns it");
const idle = await kim.next((m) => m.t === "notice" && /away/.test(m.msg), 9000);
assert(!!idle, "idle players are warned");

// ---- Anti-cheat (a server with low thresholds) ----
const ACP = PORT + 2000;
await start(ACP, { AC_WARN: "5", AC_KICK: "12", AC_BAN: "22", AC_BAN_MINUTES: "5", AC_STARTER_ALLOWANCE: "3" });
const mo = client({ t: "hello", token: "tok-mo", v: 2 }, ACP);
const moLobby = await mo.next((m) => m.t === "lobby");
const zed = await guest("Zed", ACP);
zed.say({ t: "create", name: "Zed zone", access: "public" });
const zw = await zed.next((m) => m.t === "welcome");
const zs = zw.spawn;
zed.say({ t: "drop", id: 4, a: 3, x: zs.x, y: zs.y, z: zs.z });
assert(!!(await zed.next((m) => m.t === "item")), "items from the starting pack can be dropped");
zed.say({ t: "drop", id: 4, a: 1, x: zs.x, y: zs.y, z: zs.z });
assert(await zed.none((m) => m.t === "item"), "dropping more than the server saw the player get is refused");
const alert1 = await mo.next((m) => m.t === "ac_alert" && m.kind === "items" && m.action === "warn");
assert(alert1.name === "Zed", "staff are alerted when a player reaches the warning line");
assert(!!(await zed.next((m) => m.t === "notice" && /unusual/.test(m.msg))), "the player is warned");
zed.say({ t: "integrity", flags: ["timescale", "debugger"] });
await pause(3100);
for (let i = 0; i < 3; i++) zed.say({ t: "s", x: zs.x + 300, y: 0, z: zs.z });
const kicked = await zed.next((m) => m.t === "left");
assert(/anti-cheat/.test(kicked.msg), "a higher score sends the player back to the list");
mo.say({ t: "ac_log" });
const logRows = await mo.next((m) => m.t === "ac_log");
assert(logRows.entries.some((e) => e.kind === "teleport") && logRows.entries.some((e) => e.kind === "integrity"), "staff can read the anti-cheat log");
for (let round = 1; round <= 2; round++) {
  zed.say({ t: "join", server: zw.server.id });
  const again = await zed.next((m) => m.t === "welcome");
  await pause(3100);
  for (let i = 0; i < 3; i++) zed.say({ t: "s", x: again.spawn.x + 300, y: 0, z: again.spawn.z });
  if (round === 1) assert(/anti-cheat/.test((await zed.next((m) => m.t === "left")).msg), "a second offence kicks again");
}
const gone = await zed.closed;
assert(gone.code === 4001 && /banned/.test(gone.reason), "the third anti-cheat kick in ten minutes becomes a ban");
const back = client({ t: "hello", token: "guest:Zed", v: 2 }, ACP);
const again = await Promise.race([back.next((m) => m.t === "error"), back.next((m) => m.t === "lobby")]);
assert(again.t === "lobby", "guests get a new id each time, so the in-memory ban only holds accounts");
back.ws.close();

// ---- Staff chat commands: /tp, /bring, /heal, /give ----
const pip = await guest("Pip", ACP);
pip.say({ t: "create", name: "Pip patch", access: "public" });
const pw = await pip.next((m) => m.t === "welcome");
pip.say({ t: "staff_tp", x: 50, y: 0, z: 50 });
assert(!!(await pip.next((m) => m.t === "notice" && /Only staff/.test(m.msg))), "players can't teleport");
mo.say({ t: "join", server: pw.server.id });
await mo.next((m) => m.t === "welcome");
await pause(200);
mo.say({ t: "staff_tp", to: pip.lobby.user });
const moved = await mo.next((m) => m.t === "spawn" && m.reason === "teleport");
assert(moved.entity.user === moLobby.user && Math.hypot(moved.entity.x - pw.spawn.x, moved.entity.z - pw.spawn.z) < 2, "staff teleport next to a player");
await pause(600);
mo.say({ t: "staff_tp", who: pip.lobby.user, x: 12, y: 3, z: -7 });
const pipMoved = await pip.next((m) => m.t === "spawn" && m.reason === "teleport" && m.entity.user === pip.lobby.user);
assert(pipMoved.entity.x === 12 && pipMoved.entity.y === 3 && pipMoved.entity.z === -7, "staff move a player they outrank to a point, and the player is told where");
assert(!!(await pip.next((m) => m.t === "notice" && /moved you/.test(m.msg))), "the moved player gets a notice");
pip.say({ t: "staff_tp", who: moLobby.user, to: pip.lobby.user });
assert(!!(await pip.next((m) => m.t === "notice" && /Only staff/.test(m.msg))), "a player can't move staff");
mo.say({ t: "staff_heal", to: pip.lobby.user });
assert((await pip.next((m) => m.t === "healed")).hp === 100, "staff heal a player");
mo.say({ t: "staff_give", to: pip.lobby.user, id: 2, a: 5 });
assert(!!(await mo.next((m) => m.t === "notice" && /Only admins/.test(m.msg))), "moderators can't give items");
pip.say({ t: "staff_give", id: 2, a: 5 });
assert(await pip.none((m) => m.t === "given"), "players can't give themselves items");
pip.ws.close();

for (const c of [ann, ben, cal, dee, eve, fay, gus, ivy, kim, mo]) c.ws.close();
for (const p of procs) p.kill("SIGKILL");
mock.close();
console.log("All play checks passed");
process.exit(0);
