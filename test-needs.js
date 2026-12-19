// Local checks for needs.js: the hunger and thirst ceiling draining over
// time, reports above it corrected with needs_fix, eating checked against the
// item ledger and rate limits, starvation damage down to a knockout, the
// refill on respawn, saves kept at or below the ceiling, and NEEDS=off.
import { spawn } from "node:child_process";
import http from "node:http";
import WebSocket from "ws";
import { FOOD } from "./food-table.js";
import { isItem } from "./weapon-table.js";
import * as odhash from "./odhash.js";

// ---- Stand-in Supabase for saved progress: one account ----
let lastSave = null;
const mock = http.createServer(async (req, res) => {
  const reply = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  let raw = ""; for await (const chunk of req) raw += chunk;
  const auth = (req.headers.authorization || "").replace("Bearer ", "");
  if (auth !== "tok-sam") return reply(401, { msg: "bad token" });
  if (req.url === "/auth/v1/user") return reply(200, { id: "00000000-0000-0000-0000-0000000000a1", email: "x@x.com", user_metadata: { username: "sam" } });
  if (req.url.startsWith("/rest/v1/profiles")) return reply(200, [{ username: "sam", display_name: "Sam", role: "player" }]);
  if (req.url === "/rest/v1/rpc/my_ban") return reply(200, []);
  if (req.url === "/rest/v1/rpc/friend_ids") return reply(200, []);
  if (req.url === "/rest/v1/rpc/load_player_state") return reply(200, { hunger: 40, thirst: 70 });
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
}

function client(first, port) {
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
  const none = async (pred, ms = 600) => { try { await next(pred, ms); return false; } catch { return true; } };
  const say = (m) => ws.send(JSON.stringify(m));
  const flush = () => { inbox.length = 0; };
  return { ws, next, none, say, flush };
}
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); for (const p of procs) p.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
process.on("unhandledRejection", (e) => { console.error("FAIL", e.message); for (const p of procs) p.kill("SIGKILL"); process.exit(1); });
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function enter(name, port, server) {
  const c = client({ t: "hello", token: "guest:" + name, v: 2 }, port);
  await c.next((m) => m.t === "lobby");
  c.say({ t: "create", name: server, access: "public" });
  c.welcome = await c.next((m) => m.t === "welcome");
  return c;
}
const base = 26000 + Math.floor(Math.random() * 900);

// ---- Tables ----
assert(Object.keys(FOOD).map(Number).sort((a, b) => a - b).join() === "1,2,28,29,30,31,32,33,34,35,36,37,38,39,42,43", "the food table lists water, apples, items 28-33, raw fish 34-39 and raw and cooked meat 42-43");
assert(isItem(28) && isItem(33) && isItem(41) && isItem(44) && isItem(45) && !isItem(46) && !isItem(16), "items 28-45 are ordinary items (the hatchet still isn't)");
for (const [id, f] of Object.entries(FOOD)) assert(odhash.itemId({ h: odhash.generate(f.name) }) === Number(id), `${f.name} resolves by hash to item ${id}`);

// ---- Drain, reports and eating (1 hunger and 2 thirst a second, no spare ledger) ----
await start(base, { NEEDS_HUNGER_PER_MINUTE: "60", NEEDS_THIRST_PER_MINUTE: "120", NEEDS_SLACK: "1", AC_STARTER_ALLOWANCE: "0", STARTER_ITEMS: "28=2,2=2" });   // seeds may only be the starting set (play.js)
const ann = await enter("Ann", base, "Pantry");
const hello = await ann.next((m) => m.t === "needs");
assert(hello.hu === 100 && hello.th === 100 && hello.hp === undefined, "entering a world sends needs 100/100");

await pause(1500);
ann.say({ t: "needs", hu: 100, th: 100 });
let fix = await ann.next((m) => m.t === "needs_fix");
assert(fix.hu < 99.5 && fix.hu > 96 && fix.th < 98.5 && fix.th > 93, `the ceiling drains over time (${fix.hu}/${fix.th})`);

ann.say({ t: "needs", hu: 100, th: 100 });
assert(await ann.none((m) => m.t === "needs_fix", 300), "reports closer than 500 ms are dropped");

await pause(300);
ann.say({ t: "needs", hu: 50, th: "x" });
assert(await ann.none((m) => m.t === "needs_fix", 300), "a report under the ceiling is accepted quietly (non-finite fields ignored)");
await pause(300);
ann.say({ t: "needs", hu: 52, th: 10 });
fix = await ann.next((m) => m.t === "needs_fix");
assert(fix.hu <= 50 && fix.hu > 48 && fix.th === 10, "a lower report becomes the ceiling and a higher one is corrected");

ann.say({ t: "eat", id: 28 });
fix = await ann.next((m) => m.t === "needs_fix");
assert(await ann.none((m) => m.t === "ate", 300) && fix.hu <= 50, "eating food the server never saw them get is refused");

// Seed two tins of beans and an apple (first player in), pick them up: now they're on the ledger.
const S = ann.welcome.spawn;
ann.say({ t: "drop", id: 28, a: 2, x: S.x + 1, y: S.y, z: S.z, seed: true, ref: 1 });
const beans = (await ann.next((m) => m.t === "item" && m.ref === 1)).item;
ann.say({ t: "drop", h: odhash.generate("item/apple"), a: 1, x: S.x + 1, y: S.y, z: S.z + 1, seed: true, ref: 2 });
const apple = (await ann.next((m) => m.t === "item" && m.ref === 2)).item;
ann.say({ t: "take", n: beans.n });
ann.say({ t: "take", n: apple.n });
await ann.next((m) => m.t === "took" && m.n === beans.n);
await ann.next((m) => m.t === "took" && m.n === apple.n);

await pause(450);
ann.say({ t: "eat", id: 28, h: odhash.generate("food/canned_beans") });
let ate = await ann.next((m) => m.t === "ate");
assert(ate.id === 28 && ate.hu > 86 && ate.hu <= 90 && ate.th > 7 && ate.th <= 10, `beans add 40 hunger (${ate.hu}/${ate.th})`);
ann.say({ t: "eat", h: odhash.generate("item/apple") });
fix = await ann.next((m) => m.t === "needs_fix");
assert(await ann.none((m) => m.t === "ate", 200), "eats closer than 400 ms are refused");
await pause(450);
ann.say({ t: "eat", h: odhash.generate("item/apple") });
ate = await ann.next((m) => m.t === "ate");
assert(ate.id === 2 && ate.hu === 100 && ate.th > 11 && ate.th <= 15, `an apple adds 30 hunger (capped at 100) and 5 thirst (${ate.hu}/${ate.th})`);
await pause(450);
ann.say({ t: "eat", id: 5 });
await ann.next((m) => m.t === "needs_fix");
assert(await ann.none((m) => m.t === "ate", 200), "things that aren't food can't be eaten");

// ---- Starvation (hunger empties at once, 60 hp a second) ----
await start(base + 1, { NEEDS_HUNGER_PER_MINUTE: "600000", NEEDS_THIRST_PER_MINUTE: "0", NEEDS_SLACK: "1", NEEDS_STARVE_DAMAGE: "60" });
const bo = await enter("Bob", base + 1, "Famine");
await bo.next((m) => m.t === "needs");
const hurt = await bo.next((m) => m.t === "needs" && m.hp !== undefined);
assert(hurt.hu === 0 && hurt.th === 100 && hurt.hp === 40 && hurt.why === "hunger", `starving costs health through needs {hp, why} (${hurt.hp})`);
const down = await bo.next((m) => m.t === "downed", 3000);
assert(down.id === bo.welcome.id, "starving to zero knocks the player out");
const after = await bo.next((m) => m.t === "needs" && m.hp === 0);
assert(after.hp === 0, "the last needs message carries hp 0");
assert(await bo.none((m) => m.t === "needs" && m.hp !== undefined, 1500), "no more damage while knocked out");
bo.flush();
await pause(4200);
bo.say({ t: "respawn" });
// Wait for the refill itself: a needs message without hp can also arrive just before it.
const fresh = await bo.next((m) => m.t === "needs" && m.hp === undefined && m.hu === 100, 3000).catch(() => ({ hu: -1, th: -1 }));
assert(fresh.hu === 100 && fresh.th === 100, "a respawn after a knockout refills hunger and thirst");

// ---- Saves (Sam's save has hunger 40, thirst 70) ----
const sam = client({ t: "hello", token: "tok-sam", v: 2 }, base);
await sam.next((m) => m.t === "saved");
sam.say({ t: "create", name: "Sam's", access: "public" });
await sam.next((m) => m.t === "welcome");
const loaded = await sam.next((m) => m.t === "needs");
assert(loaded.hu <= 40 && loaded.hu > 38 && loaded.th <= 70 && loaded.th > 67, `saved hunger and thirst are the starting ceiling (${loaded.hu}/${loaded.th})`);
sam.say({ t: "save", data: { hunger: 100, thirst: 12, coins: 9999 } });
await pause(200);
sam.ws.close();
for (let i = 0; i < 30 && !lastSave; i++) await pause(100);
assert(lastSave && lastSave.hunger <= 40 && lastSave.hunger > 36 && lastSave.thirst === 12, `saves hold no more than the ceiling (${lastSave?.hunger}/${lastSave?.thirst})`);

// ---- NEEDS=off ----
await start(base + 2, { NEEDS: "off", NEEDS_HUNGER_PER_MINUTE: "600000", NEEDS_STARVE_DAMAGE: "60" });
const cy = await enter("Cyd", base + 2, "Plenty");
assert(await cy.none((m) => m.t === "needs", 1500), "NEEDS=off: no needs message and no starvation");
cy.say({ t: "needs", hu: 100, th: 100 });
cy.say({ t: "eat", id: 2 });
assert(await cy.none((m) => m.t === "needs_fix" || m.t === "ate"), "NEEDS=off: reports and eating are ignored");

console.log("all needs checks passed");
for (const p of procs) p.kill();
mock.close();
process.exit(0);
