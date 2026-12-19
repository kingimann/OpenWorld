// Local checks for apartments.js: renting with shop coins, guests refused, a
// purse that can't cover it, one flat per player, extending up to the cap,
// reach, the door lock, party access, the locker (rev and item ledger),
// furniture (place, move, remove, refunds, the piece limit, inside the flat),
// respawn at home, flats kept private from placed_world, persistence across a
// restart, moving out, and expiry (things kept for the owner, an empty flat for
// a new tenant, records cleaned after the keep period). Runs two servers on a
// stand-in Supabase: the second with very short rental days.
import { spawn } from "node:child_process";
import http from "node:http";
import WebSocket from "ws";
import { recordId, FURNITURE } from "./apartments.js";

const procs = [];
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); for (const p of procs) p.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

// ---- Stand-in Supabase: Sam, Ann (rich), Bob (a starting purse), Gus (an anonymous guest) ----
const USERS = {
  "tok-sam": { id: "00000000-0000-0000-0000-0000000000a1", name: "Sam", coins: 5000 },
  "tok-ann": { id: "00000000-0000-0000-0000-0000000000a2", name: "Ann", coins: 5000 },
  "tok-bob": { id: "00000000-0000-0000-0000-0000000000a3", name: "Bob", coins: 25 },
  "tok-gus": { id: "00000000-0000-0000-0000-0000000000c1", name: "Gus", guest: true },
};
const saved = new Map();
const mock = http.createServer(async (req, res) => {
  const reply = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const auth = (req.headers.authorization || "").replace("Bearer ", "");
  if (auth === "sk-test") {
    const b = raw ? JSON.parse(raw) : {};
    if (req.url.startsWith("/rest/v1/rpc/progress_")) return reply(200, null);
    const rows = saved.get(b.p_world) || new Map();
    saved.set(b.p_world, rows);
    if (req.url === "/rest/v1/rpc/load_placed") return reply(200, [...rows.values()]);
    if (req.url === "/rest/v1/rpc/save_placed") { for (const i of b.p_items) rows.set(i.id, { ...i, owner_name: i.ownerName }); return reply(200, b.p_items.length); }
    if (req.url === "/rest/v1/rpc/remove_placed") { for (const id of b.p_ids) rows.delete(id); return reply(200, b.p_ids.length); }
    return reply(200, null);
  }
  const u = USERS[auth];
  if (!u) return reply(401, { msg: "bad token" });
  if (req.url === "/auth/v1/user") return reply(200, u.guest ? { id: u.id, is_anonymous: true, user_metadata: { name: u.name } } : { id: u.id, email: "x@x.com", user_metadata: { username: u.name.toLowerCase() } });
  if (req.url.startsWith("/rest/v1/profiles")) return reply(200, [{ username: u.name.toLowerCase(), display_name: u.name, role: "player" }]);
  if (req.url === "/rest/v1/rpc/load_player_state") return reply(200, { coins: u.coins });
  if (req.url === "/rest/v1/rpc/my_ban") return reply(200, []);
  if (req.url === "/rest/v1/rpc/friend_ids") return reply(200, []);
  reply(200, null);
});
await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
let PORT = 0;
async function start(env = {}) {
  PORT = 24000 + Math.floor(Math.random() * 1000);
  const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT), SUPABASE_URL: `http://127.0.0.1:${mock.address().port}`, SUPABASE_KEY: "k",
                                                               SUPABASE_SECRET: "sk-test", PLACED_FLUSH_MS: "200", SPAWN_POINTS: "0,0,0,0", AC_STARTER_ALLOWANCE: "3", ...env },
                                                       stdio: ["ignore", "pipe", "inherit"] });
  procs.push(proc);
  await new Promise((ok) => proc.stdout.on("data", (d) => { if (String(d).includes("Listening")) ok(); }));
  return proc;
}

function client(hello) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const inbox = [], waiters = [];
  ws.on("message", (d) => { const m = JSON.parse(d); const w = waiters.findIndex((x) => x.pred(m)); if (w >= 0) waiters.splice(w, 1)[0].ok(m); else inbox.push(m); });
  ws.on("open", () => ws.send(JSON.stringify(hello)));
  const next = (pred, ms = 3000) => new Promise((ok, no) => {
    const i = inbox.findIndex(pred); if (i >= 0) return ok(inbox.splice(i, 1)[0]);
    const w = { pred, ok }; waiters.push(w);
    setTimeout(() => { const at = waiters.indexOf(w); if (at >= 0) { waiters.splice(at, 1); no(new Error("timeout waiting for " + pred)); } }, ms);
  });
  const none = async (pred, ms = 400) => { try { await next(pred, ms); return false; } catch { return true; } };
  const say = (m) => ws.send(JSON.stringify(m));
  const drain = () => { inbox.length = 0; };
  let r = 0;
  // A request with an r, answered by apt_result.
  const ask = (m) => { const rr = ++r; say({ ...m, r: rr }); return next((x) => x.t === "apt_result" && x.r === rr); };
  return { ws, next, none, say, drain, ask };
}
const signIn = async (tok) => { const c = client({ t: "hello", token: tok, v: 2 }); await c.next((m) => m.t === "lobby"); await c.next((m) => m.t === "wallet"); return c; };
const join = async (tok, server) => { const c = await signIn(tok); c.say({ t: "join", server }); await c.next((m) => m.t === "welcome"); return c; };
const aptOf = (c, id) => c.next((m) => m.t === "apt" && m.a.id === id);
const hello = async (c) => { c.say({ t: "apt_hello" }); return (await c.next((m) => m.t === "apts")).list; };

const A1 = "0_0/b1/a1", A2 = "0_0/b1/a2", A3 = "0_0/b1/a3";
const DOOR = { x: 3, y: 0, z: 0 };
const SPOT = { sx: 5, sy: 0, sz: 2 };
const PRICE = 120;

// ================= Server one: normal rental days =================
await start();
const sam = await signIn("tok-sam");
sam.say({ t: "create", name: "Sam flats", max: 8, access: "public" });
const made = await sam.next((m) => m.t === "welcome");
const ann = await join("tok-ann", made.server.id);
const bob = await join("tok-bob", made.server.id);

// Guests, and renting from the server list.
const gus = await signIn("tok-gus");
let res = await gus.ask({ t: "apt_rent", id: A3, ...DOOR, ...SPOT });
assert(!res.ok && /inside a server/.test(res.why), "flats are rented inside a server, not from the list");
gus.say({ t: "join", server: made.server.id });
await gus.next((m) => m.t === "welcome");
res = await gus.ask({ t: "apt_rent", id: A3, ...DOOR, ...SPOT });
assert(!res.ok && res.why === "Make an account to rent a flat.", "guests can't rent");

res = await bob.ask({ t: "apt_rent", id: A3, ...DOOR, ...SPOT });
assert(!res.ok && /enough coins/.test(res.why) && res.coins === 25, "a purse that can't cover the rent is refused and untouched");

res = await sam.ask({ t: "apt_rent", id: "not a flat", ...DOOR, ...SPOT });
assert(!res.ok && /isn't a flat/.test(res.why), "a bad unit id is refused");

// Renting.
const before = Date.now();
res = await sam.ask({ t: "apt_rent", id: A1, ...DOOR, ...SPOT });
assert(res.ok && res.why === "" && res.coins === 5000 - PRICE, "renting takes the price from the purse");
assert((await sam.next((m) => m.t === "wallet")).coins === 5000 - PRICE, "the renter hears the new purse (wallet)");
const forSam = await aptOf(sam, A1), forAnn = await aptOf(ann, A1);
assert(forSam.a.mine && forSam.a.access && forSam.a.owner === USERS["tok-sam"].id && forSam.a.ownerName === "Sam" && Array.isArray(forSam.a.furn) && forSam.a.furn.length === 0,
       "the tenant hears their flat: mine, access, no furniture yet");
assert(!forAnn.a.mine && !forAnn.a.access && forAnn.a.party === false, "another player hears the flat is rented, without access");
const week = forSam.a.until - before;
assert(week >= 7 * 86_400_000 - 5000 && week <= 7 * 86_400_000 + 5000, "the rent lasts seven days");

res = await ann.ask({ t: "apt_rent", id: A1, ...DOOR, ...SPOT });
assert(!res.ok && /taken/.test(res.why) && res.coins === 5000, "someone else's flat can't be rented");
res = await sam.ask({ t: "apt_rent", id: A2, ...DOOR, ...SPOT });
assert(!res.ok && /already rent/.test(res.why) && res.coins === 5000 - PRICE, "one flat per player per server");

// Extending: 7 + 7 + 7 + 7 = 28 days, the cap.
let coins = 5000 - PRICE;
for (let i = 0; i < 3; i++) {
  await pause(1100);   // renting is limited to about one a second
  res = await sam.ask({ t: "apt_rent", id: A1, ...DOOR, ...SPOT });
  coins -= PRICE;
  assert(res.ok && res.coins === coins, `extending adds seven days (${14 + i * 7} ahead)`);
}
const ext = (await hello(ann))[0];
assert(Math.abs(ext.until - forSam.a.until - 21 * 86_400_000) < 1000, "three extensions add 21 days to `until`");
await pause(1100);
res = await sam.ask({ t: "apt_rent", id: A1, ...DOOR, ...SPOT });
assert(!res.ok && /28 days ahead/.test(res.why) && res.coins === coins, "extending past 28 days ahead is refused and costs nothing");

// Reach and the spawn spot.
res = await ann.ask({ t: "apt_rent", id: A3, x: 30, y: 0, z: 0, ...SPOT });
assert(!res.ok && /Walk up/.test(res.why), "renting from far from the door is refused");
await pause(1100);
res = await ann.ask({ t: "apt_rent", id: A3, ...DOOR, sx: 40, sy: 0, sz: 0 });
assert(!res.ok && /inside the flat/.test(res.why), "a respawn spot outside the flat is refused");

// The list.
let list = await hello(ann);
assert(list.length === 1 && list[0].id === A1 && list[0].access === false && list[0].mine === false, "apt_hello lists rented flats per viewer");

// The door lock.
ann.drain(); sam.drain();
ann.say({ t: "door", id: A1 + "/door", s: 1, px: 3, py: 1, pz: 0 });
let back = await ann.next((m) => m.t === "door" && m.id === A1 + "/door");
assert(back.s === 0 && back.by === "", "a rented flat's door stays shut for a player without a key");
assert(await sam.none((m) => m.t === "door" && m.id === A1 + "/door"), "nobody else sees the refused door move");
sam.say({ t: "door", id: A1 + "/door", s: 1, px: 3, py: 1, pz: 0 });
back = await ann.next((m) => m.t === "door" && m.id === A1 + "/door");
assert(back.s === 1 && back.by !== "", "the tenant opens their door for everyone");
sam.say({ t: "door", id: A1 + "/door", s: 0, px: 3, py: 1, pz: 0 });
await ann.next((m) => m.t === "door" && m.id === A1 + "/door" && m.s === 0);
ann.say({ t: "door", id: A2 + "/door", s: 1, px: 3, py: 1, pz: 0 });
assert((await sam.next((m) => m.t === "door" && m.id === A2 + "/door")).s === 1, "a free flat's door opens for anyone");
const longUnit = "c12_-34/" + "b".repeat(48) + "/a12";
ann.say({ t: "door", id: longUnit + "/door", s: 1, px: 3, py: 1, pz: 0 });
assert((await sam.next((m) => m.t === "door" && m.id === longUnit + "/door")).s === 1, "door ids as long as the longest unit id + /door are accepted");

// Party access.
sam.say({ t: "party_invite", to: USERS["tok-ann"].id });
const inv = await ann.next((m) => m.t === "invite");
ann.say({ t: "party_accept", party: inv.party });
await pause(300);
list = await hello(ann);
assert(list[0].access === false, "a party member has no key while the flat isn't shared");
ann.drain(); bob.drain();
res = await ann.ask({ t: "apt_share", id: A1, party: true });
assert(!res.ok && /Only the tenant/.test(res.why), "only the tenant can share the flat");
res = await sam.ask({ t: "apt_share", id: A1, party: true });
assert(res.ok, "the tenant shares the flat with their party");
const shared = await aptOf(ann, A1);
assert(shared.a.party === true && shared.a.access === true && shared.a.mine === false, "the party member hears they have a key now");
assert((await aptOf(bob, A1)).a.access === false, "players outside the party still have none");
ann.say({ t: "door", id: A1 + "/door", s: 1, px: 3, py: 1, pz: 0 });
assert((await sam.next((m) => m.t === "door" && m.id === A1 + "/door")).s === 1, "the party member can open the door");

// The locker.
ann.say({ t: "apt_open", id: A1 });
let box = await ann.next((m) => m.t === "apt_box" && m.id === A1);
assert(box.rev === 0 && Array.isArray(box.items) && box.items.length === 0, "a key-holder opens the empty locker");
bob.say({ t: "apt_open", id: A1 });
box = await bob.next((m) => m.t === "apt_box" && m.id === A1);
assert(box.items.length === 0, "a player without a key sees nothing in the locker");
sam.say({ t: "apt_box", id: A1, rev: 0, items: [{ id: 2, a: 5, x: 0, y: 0 }] });
box = await sam.next((m) => m.t === "apt_box" && m.id === A1);
assert(box.rev === 0 && box.items.length === 0, "the locker can't take items the player never had (item ledger)");
sam.say({ t: "apt_box", id: A1, rev: 0, items: [{ id: 2, a: 2, x: 0, y: 0 }] });
box = await sam.next((m) => m.t === "apt_box" && m.id === A1);
assert(box.rev === 1 && box.items.length === 1 && box.items[0].id === 2 && box.items[0].a === 2, "a change within the ledger is kept with the next rev");
box = await ann.next((m) => m.t === "apt_box" && m.id === A1);
assert(box.rev === 1 && box.items[0].a === 2, "other key-holders see the new contents");
assert(await bob.none((m) => m.t === "apt_box"), "players without a key don't hear locker changes");
sam.say({ t: "apt_box", id: A1, rev: 0, items: [] });
box = await sam.next((m) => m.t === "apt_box" && m.id === A1);
assert(box.rev === 1 && box.items.length === 1, "a change from an old rev gets the locker's contents back");
bob.say({ t: "apt_box", id: A1, rev: 1, items: [] });
box = await bob.next((m) => m.t === "apt_box" && m.id === A1);
assert(box.items.length === 0, "a player without a key can't take from the locker");
sam.say({ t: "apt_box", id: A1, rev: 1, items: Array.from({ length: 60 }, (_, i) => ({ id: 1, a: 1, x: i % 8, y: 0 })) });
box = await sam.next((m) => m.t === "apt_box" && m.id === A1);
assert(box.rev === 1, "more stacks than the ledger allows are refused");
res = await sam.ask({ t: "apt_leave", id: A1 });
assert(!res.ok && /Empty the locker/.test(res.why), "moving out needs an empty locker");
ann.say({ t: "apt_box", id: A1, rev: 1, items: [] });
box = await ann.next((m) => m.t === "apt_box" && m.id === A1 && m.rev === 2);
assert(box.items.length === 0, "a party key-holder takes the items out (into their ledger)");
await sam.next((m) => m.t === "apt_box" && m.rev === 2);

// Furniture.
ann.drain(); sam.drain();
res = await ann.ask({ t: "apt_furn", id: A1, f: { k: "Bed", x: 6, y: 0, z: 3, ry: 90 } });
assert(res.ok && res.coins === 5000 - FURNITURE.Bed, "a key-holder buys a bed for the flat");
let fa = await aptOf(sam, A1);
const bedN = fa.a.furn[0]?.n;
assert(fa.a.furn.length === 1 && fa.a.furn[0].k === "Bed" && fa.a.furn[0].x === 6 && fa.a.furn[0].ry === 90 && Number.isInteger(bedN), "everyone hears the new piece with its number");
res = await ann.ask({ t: "apt_furn", id: A1, f: { k: "Bed", x: 30, y: 0, z: 0, ry: 0 } });
assert(!res.ok && /inside the flat/.test(res.why) && res.coins === 5000 - FURNITURE.Bed, "furniture far from the flat is refused and free");
res = await ann.ask({ t: "apt_furn", id: A1, f: { k: "Bed", x: 6, y: 9, z: 0, ry: 0 } });
assert(!res.ok && /inside the flat/.test(res.why), "furniture on another floor is refused");
res = await ann.ask({ t: "apt_furn", id: A1, f: { k: "Throne", x: 6, y: 0, z: 0, ry: 0 } });
assert(!res.ok && /Unknown/.test(res.why), "unknown furniture kinds are refused");
res = await bob.ask({ t: "apt_furn", id: A1, f: { k: "Chair", x: 6, y: 0, z: 0, ry: 0 } });
assert(!res.ok && /key/.test(res.why) && res.coins === 25, "players without a key can't furnish");
res = await ann.ask({ t: "apt_furn", id: A1, f: { n: bedN, k: "Bed", x: 7, y: 0, z: 4, ry: 180 } });
assert(res.ok && res.coins === 5000 - FURNITURE.Bed, "moving a piece is free");
fa = await aptOf(sam, A1);
assert(fa.a.furn.length === 1 && fa.a.furn[0].x === 7 && fa.a.furn[0].z === 4 && fa.a.furn[0].ry === 180, "everyone hears the piece moved");
res = await ann.ask({ t: "apt_furn", id: A1, f: { n: 999, k: "Bed", x: 7, y: 0, z: 4, ry: 0 } });
assert(!res.ok && /isn't here/.test(res.why), "moving a piece that isn't there is refused");
res = await ann.ask({ t: "apt_furn_del", id: A1, n: bedN });
assert(res.ok && res.coins === 5000 - FURNITURE.Bed + FURNITURE.Bed / 2, "removing a piece gives half the price back");
res = await ann.ask({ t: "apt_furn", id: A1, f: { k: "Chair", x: 4, y: 0, z: 1, ry: 0 } });
assert(res.ok, "a chair");
res = await ann.ask({ t: "apt_furn_del", id: A1, n: bedN + 1 });
assert(res.ok && res.coins === 5000 - FURNITURE.Bed + FURNITURE.Bed / 2 - FURNITURE.Chair + Math.floor(FURNITURE.Chair / 2), "refunds round down (a chair gives 4 back)");
// The piece limit: 40 lamps (furnishing is limited to a few pieces a second).
await pause(2600);
let placedOk = 0;
for (let i = 0; i < 40; i++) {
  res = await sam.ask({ t: "apt_furn", id: A1, f: { k: "Plant", x: 4 + (i % 8), y: 0, z: Math.floor(i / 8), ry: 0 } });
  if (res.ok) placedOk++;
  else if (/Slow down/.test(res.why)) { await pause(300); i--; }
  else break;
}
res = await sam.ask({ t: "apt_furn", id: A1, f: { k: "Plant", x: 4, y: 0, z: 0, ry: 0 } });
while (!res.ok && /Slow down/.test(res.why)) { await pause(300); res = await sam.ask({ t: "apt_furn", id: A1, f: { k: "Plant", x: 4, y: 0, z: 0, ry: 0 } }); }
assert(placedOk === 40 && !res.ok && /at most 40/.test(res.why), "a flat holds at most 40 pieces");
// Back down to one bed for the respawn check.
list = await hello(sam);
for (const f of list[0].furn) {
  res = await sam.ask({ t: "apt_furn_del", id: A1, n: f.n });
  while (!res.ok && /Slow down/.test(res.why)) { await pause(300); res = await sam.ask({ t: "apt_furn_del", id: A1, n: f.n }); }
}
await pause(2600);
res = await sam.ask({ t: "apt_furn", id: A1, f: { k: "Bed", x: 8, y: 0.2, z: 4, ry: 45 } });
assert(res.ok, "the tenant buys a bed");

// Respawn at home.
sam.drain(); ann.drain();
sam.say({ t: "respawn", at: "home" });
let sp = await sam.next((m) => m.t === "spawn" && m.entity.name === "Sam");
assert(sp.entity.x === 8 && sp.entity.z === 4 && Math.abs(sp.entity.y - 0.8) < 0.01, "respawn at home puts the tenant on their bed");
bob.say({ t: "respawn", at: "home" });
const note = await bob.next((m) => m.t === "notice" && /flat/.test(m.msg));
sp = await bob.next((m) => m.t === "spawn" && m.entity.name === "Bob");
assert(/don't rent a flat/.test(note.msg) && Math.hypot(sp.entity.x, sp.entity.z) < 1, "without a flat, respawn at home wakes at a spawn point");

// Private records.
sam.say({ t: "placed_hello" });
const pw = await sam.next((m) => m.t === "placed_world");
assert(Array.isArray(pw.items) && !pw.items.some((r) => r.cat === "apt"), "placed_world never sends the flats (cat apt)");
await pause(600);
const rows = [...saved.values()].find((m) => m.has(recordId(A1)));
const row = rows?.get(recordId(A1));
assert(row && row.cat === "apt" && row.owner === USERS["tok-sam"].id && /^apt:[0-9a-f]{8}$/.test(row.id) && JSON.parse(row.data).unit === A1, "the flat is saved in the placed store as apt:<fnv-1a> with its owner");
const d = JSON.parse(row.data);
assert(d.party === true && d.spawn.x === 5 && d.door.x === 3 && d.furn.length === 1 && Array.isArray(d.items) && d.rev === 2 && Number.isInteger(d.nextF), "the record holds unit, until, party, spawn, door, furn, items, rev, nextF");

for (const c of [sam, ann, bob, gus]) c.ws.close();
await new Promise((ok) => { procs[0].once("exit", ok); procs[0].kill(); });

// ================= Server two: very short rental days =================
// APT_DAYS 0.00002 days is about 1.7 s, APT_KEEP_DAYS about 3.5 s.
await start({ APT_DAYS: "0.00002", APT_KEEP_DAYS: "0.00004", APT_SWEEP_MS: "150" });
const sam2 = await signIn("tok-sam");
sam2.say({ t: "create", name: "Sam flats", max: 8, access: "public" });
const made2 = await sam2.next((m) => m.t === "welcome");
const ann2 = await join("tok-ann", made2.server.id);
const bob2 = await join("tok-bob", made2.server.id);
list = await hello(sam2);
assert(list.length === 1 && list[0].id === A1 && list[0].mine && list[0].furn.length === 1 && list[0].furn[0].k === "Bed", "the flat and its furniture come back after a restart");
ann2.say({ t: "door", id: A1 + "/door", s: 1, px: 3, py: 1, pz: 0 });
assert((await ann2.next((m) => m.t === "door" && m.id === A1 + "/door")).s === 0, "the door lock holds after a restart (Ann is no longer in Sam's party)");

// Moving out sells the furniture back at half price.
res = await ann2.ask({ t: "apt_leave", id: A1 });
assert(!res.ok && /Only the tenant/.test(res.why), "only the tenant can move out");
const purse = res.coins;
res = await sam2.ask({ t: "apt_leave", id: A1 });
assert(res.ok && res.coins === 5000 + FURNITURE.Bed / 2, "moving out works with an empty locker and pays half the furniture back");
assert((await aptOf(ann2, A1)).a.owner === "", "everyone hears the flat is free again (owner \"\")");
assert(purse === 5000, "Ann's purse is her own");

// Expiry: kept for the owner who comes back in time.
ann2.drain();
res = await sam2.ask({ t: "apt_rent", id: A1, ...DOOR, ...SPOT });
assert(res.ok, "Sam rents again (short days)");
res = await sam2.ask({ t: "apt_furn", id: A1, f: { k: "Rug", x: 4, y: 0, z: 0, ry: 0 } });
assert(res.ok, "Sam lays a rug");
sam2.say({ t: "apt_box", id: A1, rev: 0, items: [{ id: 3, a: 1, x: 0, y: 0 }] });
box = await sam2.next((m) => m.t === "apt_box" && m.id === A1);
assert(box.rev === 1 && box.items.length === 1, "Sam puts a stone in the locker");
const freed = await ann2.next((m) => m.t === "apt" && m.a.id === A1 && m.a.owner === "", 4000);
assert(freed.a.until === 0 && freed.a.access === false && freed.a.furn.length === 0, "an expired flat is announced free to everyone");
list = await hello(ann2);
assert(list.length === 0, "expired flats aren't listed");
bob2.say({ t: "door", id: A1 + "/door", s: 1, px: 3, py: 1, pz: 0 });
assert((await ann2.next((m) => m.t === "door" && m.id === A1 + "/door")).s === 1, "an expired flat's door opens for anyone");
res = await ann2.ask({ t: "apt_furn", id: A1, f: { k: "Lamp", x: 4, y: 0, z: 0, ry: 0 } });
assert(!res.ok && /isn't rented/.test(res.why), "an expired flat can't be furnished");
sam2.say({ t: "respawn", at: "home" });
assert(/don't rent/.test((await sam2.next((m) => m.t === "notice" && /flat/.test(m.msg))).msg), "an expired flat is no home to respawn at");
res = await sam2.ask({ t: "apt_rent", id: A1, ...DOOR, ...SPOT });
assert(res.ok, "the owner rents the expired flat again within the keep period");
sam2.say({ t: "apt_open", id: A1 });
box = await sam2.next((m) => m.t === "apt_box" && m.id === A1);
list = await hello(sam2);
const a1 = list.find((x) => x.id === A1);
assert(box.items.length === 1 && box.items[0].id === 3 && box.rev === 1 && a1.furn.length === 1 && a1.furn[0].k === "Rug", "the owner gets the locker and furniture back");

// Expired again: a new tenant gets it empty.
await ann2.next((m) => m.t === "apt" && m.a.id === A1 && m.a.owner === "", 4000);
await pause(200);
res = await ann2.ask({ t: "apt_rent", id: A1, ...DOOR, ...SPOT });
assert(res.ok, "another player rents the expired flat");
list = await hello(ann2);
const mine2 = list.find((x) => x.id === A1);
ann2.say({ t: "apt_open", id: A1 });
box = await ann2.next((m) => m.t === "apt_box" && m.id === A1);
assert(mine2.mine && mine2.furn.length === 0 && box.items.length === 0 && box.rev === 0, "a new tenant gets the flat empty");

// After expiry + the keep period the record is removed from the store.
await pause(1900 + 3500 + 800);
const left = [...saved.values()].some((m) => m.has(recordId(A1)));
assert(!left, "expired records are cleaned after the keep period");

console.log("all apartment checks passed");
// Let the servers shut down (they log while saving) before this process goes.
await Promise.all(procs.map((p) => (p.exitCode !== null || p.signalCode !== null ? null : new Promise((ok) => { p.once("exit", ok); p.kill(); }))));
mock.close();
process.exit(0);
