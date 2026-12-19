// Local checks for sky.js: the shared time of day and weather, who may change
// them, the weather cycle and its lock, lightning and the rate limit.
import { spawn } from "node:child_process";
import http from "node:http";
import WebSocket from "ws";
import { gameTime, nextWeather } from "./sky.js";

// ---- Stand-in Supabase: an ordinary account that hosts a server, and a moderator ----
const accounts = {
  "tok-olly": { id: "00000000-0000-0000-0000-0000000000b1", username: "olly", role: "player" },
  "tok-mo": { id: "00000000-0000-0000-0000-0000000000b2", username: "mo", role: "moderator" },
};
const mock = http.createServer(async (req, res) => {
  const reply = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  for await (const _ of req);
  const who = accounts[(req.headers.authorization || "").replace("Bearer ", "")];
  if (!who) return reply(401, { msg: "bad token" });
  if (req.url === "/auth/v1/user") return reply(200, { id: who.id, email: who.username + "@x.com", user_metadata: { username: who.username } });
  if (req.url.startsWith("/rest/v1/profiles")) return reply(200, [{ username: who.username, display_name: null, role: who.role }]);
  if (req.url === "/rest/v1/rpc/my_ban") return reply(200, []);
  if (req.url === "/rest/v1/rpc/friend_ids") return reply(200, []);
  if (req.url === "/rest/v1/rpc/load_player_state") return reply(200, null);
  if (req.url === "/rest/v1/rpc/save_player_state") return reply(200, null);
  reply(404, {});
});
await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
const SUPA = `http://127.0.0.1:${mock.address().port}`;

const PORT = 23000 + Math.floor(Math.random() * 1000);
const proc = spawn(process.execPath, ["server.js"], {
  env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: SUPA, SUPABASE_KEY: "k",
         OFFICIAL_SERVERS: "Courtyard,Harbour", DAY_MINUTES: "1", START_HOUR: "9",
         WEATHER_MIN: "0.02", WEATHER_MAX: "0.03", LIGHTNING_MIN: "0.3", LIGHTNING_MAX: "0.6" },
  stdio: ["ignore", "pipe", "inherit"] });
await new Promise((ok) => proc.stdout.on("data", (d) => { if (String(d).includes("Listening")) ok(); }));

function client(first) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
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
  const drop = (pred) => { for (let i = inbox.length - 1; i >= 0; i--) if (pred(inbox[i])) inbox.splice(i, 1); };
  return { ws, next, none, say, drop };
}
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); proc.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const signIn = async (token) => { const c = client({ t: "hello", token, v: 2 }); c.lobby = await c.next((m) => m.t === "lobby"); return c; };
const join = async (c, server) => { c.say({ t: "join", server }); c.welcome = await c.next((m) => m.t === "welcome"); return c; };
const isSky = (m) => m.t === "sky";
const notice = (re) => (m) => m.t === "notice" && re.test(m.msg);
const WEATHERS = ["clear", "cloudy", "rain", "storm", "fog"];

// ---- Pure helpers ----
assert(gameTime({ base: 86000, anchorAt: 0, speed: 30 }, 20_000) === 200, "game time runs at its speed and wraps at midnight");
assert(nextWeather("clear", 12 * 3600, 0.9) === "cloudy" && nextWeather("clear", 5 * 3600, 0.9) === "fog", "fog only starts in the early morning");

// ---- The sky on joining ----
const ann = await join(await signIn("guest:Ann"), "courtyard");
const s1 = await ann.next(isSky);
assert(s1.time >= 0 && s1.time < 86400 && s1.speed === 1440 && WEATHERS.includes(s1.weather) && s1.blend === 0
       && s1.locked === false && Math.abs(s1.at - Date.now()) < 2000, "the sky arrives on joining with sane fields");
assert(Math.abs(s1.time - 9 * 3600) < 1440 * 3, "an official server starts at START_HOUR");

// ---- The clock runs at the configured speed ----
ann.drop(isSky);
ann.say({ t: "sky_get" });
const g1 = await ann.next(isSky);
await pause(1000);
ann.say({ t: "sky_get" });
const g2 = await ann.next(isSky);
const ran = ((g2.time - g1.time) % 86400 + 86400) % 86400;
assert(Math.abs(ran - (g2.at - g1.at) / 1000 * 1440) < 1, "time advances at DAY_MINUTES speed between two sky_get replies");
assert(g1.blend === 0 && g2.blend === 0, "sky_get replies have no blend");

// ---- Players can't change it ----
ann.say({ t: "sky_set", time: 21, weather: "rain" });
assert(!!(await ann.next(notice(/Only staff or the server owner/))), "a player who doesn't own the server is refused");
const lobbyOnly = await signIn("guest:Lou");
lobbyOnly.say({ t: "sky_set", time: 12 });
assert(!!(await lobbyOnly.next(notice(/Join a server first/))), "outside a server, sky_set asks to join one");

// ---- The owner of a player server ----
const olly = await signIn("tok-olly");
olly.say({ t: "create", name: "Olly's Isle", max: 6, access: "public" });
olly.welcome = await olly.next((m) => m.t === "welcome");
const isle = olly.welcome.server.id;
const os = await olly.next(isSky);
assert(os.time >= 7 * 3600 - 1440 && os.time <= 17 * 3600 + 1440 * 3, "a player server starts between 7:00 and 17:00");
const ben = await join(await signIn("guest:Ben"), isle);
await ben.next(isSky);
ann.drop(isSky);
olly.drop(isSky);
olly.say({ t: "sky_set", time: 21, weather: "rain" });
const bs = await ben.next((m) => isSky(m) && m.blend === 8);
const ob = await olly.next((m) => isSky(m) && m.blend === 8);
// Game time runs 30x real time (48-minute days), so allow ~4 real seconds of delivery lag under load.
assert(Math.abs(bs.time - 21 * 3600) < 120 && bs.weather === "rain" && bs.blend === 8 && ob.weather === "rain", "the owner sets time and weather and everyone in the server sees it");
assert(!!(await olly.next(notice(/^Set Olly's Isle to 21:00, rain\.$/))), "the owner gets a short summary");
assert(await ann.none((m) => isSky(m) && m.weather === "rain" && Math.abs(m.time - 21 * 3600) < 120), "other servers are unaffected");
ben.say({ t: "sky_set", weather: "clear" });
assert(!!(await ben.next(notice(/Only staff or the server owner/))), "a guest in the owner's server can't change it");

// ---- Invalid values ----
await pause(1100);
olly.say({ t: "sky_set", time: 99, speed: -5, dayMinutes: 0, weather: "snow", lock: "yes" });
assert(!!(await olly.next(notice(/^Nothing to change\.$/))), "nothing valid: Nothing to change.");
await pause(1100);
olly.drop(isSky);
olly.say({ t: "sky_set", time: 30, speed: 10000, dayMinutes: 24, weather: "fog", lock: true });
const half = await olly.next((m) => isSky(m) && m.locked);
const expect = (ob.time + (half.at - ob.at) / 1000 * 1440) % 86400;
assert(half.speed === 60 && half.weather === "fog" && Math.abs(half.time - expect) < 5, "invalid fields are ignored, valid ones applied (dayMinutes becomes speed)");

// ---- Staff ----
await pause(1100);
const mo = await signIn("tok-mo");
ann.drop(isSky);
mo.say({ t: "sky_set", server: "courtyard", time: 6.5, speed: 0, weather: "cloudy", lock: true });
const ms = await ann.next((m) => isSky(m) && m.locked);
assert(ms.time === 6.5 * 3600 && ms.speed === 0 && ms.weather === "cloudy" && ms.locked === true, "staff can set any server by id, from the list");
assert(!!(await mo.next(notice(/^Set Courtyard to 06:30, cloudy, time frozen \(locked\)\.$/))), "staff get a summary");

// ---- Lock stops the cycle; unlocked servers change ----
const hal = await join(await signIn("guest:Hal"), "harbour");
const h0 = await hal.next(isSky);
let changed = null;
for (let i = 0; i < 30 && !changed; i++) {
  const m = await hal.next(isSky, 3000).catch(() => null);
  if (m && m.weather !== h0.weather && m.blend === 45) changed = m;
}
assert(!!changed, "an unlocked server's weather changes by itself, blending over 45 seconds");
ann.drop(isSky);
assert(await ann.none((m) => isSky(m), 2500), "a locked server keeps its weather");
ann.say({ t: "sky_get" });
const still = await ann.next(isSky);
assert(still.weather === "cloudy" && still.time === 6.5 * 3600, "...and frozen time stays put");

// ---- Lightning ----
await pause(1100);
mo.say({ t: "sky_set", server: "courtyard", weather: "storm", lock: true });
await ann.next((m) => isSky(m) && m.weather === "storm");
const f1 = await ann.next((m) => m.t === "sky_flash", 3000);
const f2 = await ann.next((m) => m.t === "sky_flash", 3000);
assert(Number.isInteger(f1.seed) && f1.seed >= 0 && f1.seed < 2 ** 31 && f1.dist >= 0.2 && f1.dist <= 1 && f2.seed !== f1.seed, "a storm brings lightning with a seed and distance");
const cal = await join(await signIn("guest:Cal"), "courtyard");
const cf = await cal.next((m) => m.t === "sky_flash", 3000);
assert(!!(await ann.next((m) => m.t === "sky_flash" && m.seed === cf.seed, 3000)), "everyone in the server sees the same flash");
olly.drop((m) => m.t === "sky_flash");   // from before the owner locked fog in
assert(await olly.none((m) => m.t === "sky_flash", 1200), "other servers stay calm");

// ---- Rate limit ----
await pause(1100);
olly.drop((m) => isSky(m) || m.t === "notice");
olly.say({ t: "sky_set", time: 12, lock: true });
olly.say({ t: "sky_set", time: 13 });
olly.say({ t: "sky_set", time: 14 });
await olly.next(notice(/^Set Olly's Isle to 12:00/));
assert(await olly.none((m) => m.t === "notice" && /^Set/.test(m.msg), 600), "more than one sky_set a second is dropped");

for (const c of [ann, lobbyOnly, olly, ben, mo, hal, cal]) c.ws.close();
proc.kill("SIGKILL");
mock.close();
console.log("All sky checks passed");
process.exit(0);
