// Checks for dedicated servers (dedicated.js) and the server dashboard (admin.js):
// signing in, status, players, kick/ban/unban, messages, settings that are
// saved and survive a restart, the sky, local saves and backups.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); for (const p of procs) p.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

// ---- Local saves, without a server ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ow-admin-"));
process.env.DATA_DIR = tmp;
const { createLocalStore } = await import("./dedicated.js");
const store = createLocalStore(path.join(tmp, "unit"));
await store.call("save_placed", { p_world: "o:keep", p_items: [{ id: "a", cat: "build", ownerName: "Kim", x: 1 }, { id: "b", cat: "build", x: 2 }] });
await store.call("remove_placed", { p_world: "o:keep", p_ids: ["b"] });
const again = createLocalStore(path.join(tmp, "unit"));
const rows = await again.call("load_placed", { p_world: "o:keep" });
assert(rows.length === 1 && rows[0].id === "a" && rows[0].owner_name === "Kim", "placed objects are saved to files and read back after a restart");
assert((await again.call("load_placed", { p_world: "o:other" })).length === 0, "each world has its own file");

// ---- A main server and a player-hosted server ----
const procs = [];
async function start(port, env) {
  const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(port), ALLOW_GUESTS: "1", SUPABASE_URL: "", SUPABASE_KEY: "", SUPABASE_SECRET: "", ...env },
                                                       stdio: ["ignore", "pipe", "inherit"] });
  procs.push(proc);
  proc.out = "";
  await new Promise((ok) => proc.stdout.on("data", (d) => { proc.out += d; if (proc.out.includes("Listening")) ok(); }));
  return proc;
}
const MASTER = 24000 + Math.floor(Math.random() * 1000);
const HOST = MASTER + 1000;
await start(MASTER, { COMMUNITY_ALLOW_LOCAL: "1", MASTER_URL: "", ADMIN_TOKEN: "" });
const DATA = path.join(tmp, "host");
const hostEnv = { MASTER_URL: `http://127.0.0.1:${MASTER}`, PUBLIC_URL: `ws://127.0.0.1:${HOST}/ws`, HOST_NAME: "Kim's Keep", DATA_DIR: DATA, ADMIN_TOKEN: "" };
let host = await start(HOST, hostEnv);
await pause(300);

const base = `http://127.0.0.1:${HOST}`;
assert(!(await (await fetch(`http://127.0.0.1:${MASTER}/admin`)).text()).includes("dashboard"), "the main server has no dashboard without ADMIN_TOKEN");
const token = fs.readFileSync(path.join(DATA, "admin-token"), "utf8").trim();
assert(token.length >= 16 && host.out.includes(token), "a dashboard key is made on the first start, saved and printed");
const page = await fetch(`${base}/admin`);
assert(page.status === 200 && (await page.text()).includes("OpenWorld server dashboard"), "GET /admin serves the dashboard page");
assert((await fetch(`${base}/admin/api/status`)).status === 401, "the API needs the key");
assert((await fetch(`${base}/admin/login`, { method: "POST", body: JSON.stringify({ token: "nope" }) })).status === 401, "a wrong key is refused");
const login = await fetch(`${base}/admin/login`, { method: "POST", body: JSON.stringify({ token }) });
const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
assert(login.ok && cookie.startsWith("ow_admin=") && /HttpOnly/.test(login.headers.get("set-cookie")), "the right key signs in with an HttpOnly cookie");
const get = async (p) => (await fetch(`${base}/admin/api/${p}`, { headers: { cookie } })).json();
const post = async (p, body, headers = { "x-dashboard": "1" }) => {
  const r = await fetch(`${base}/admin/api/${p}`, { method: "POST", headers: { cookie, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: r.status, ...(await r.json()) };
};
assert((await post("say", { text: "hi" }, {})).status === 403, "changes need the x-dashboard header (no cross-site requests)");
const bearer = await fetch(`${base}/admin/api/status`, { headers: { authorization: `Bearer ${token}` } });
assert(bearer.ok, "scripts can use the key as a Bearer token");

let st = null;
for (let i = 0; i < 20; i++) { st = await get("status"); if (st.listing.state === "listed") break; await pause(250); }
assert(st.hosting && st.store === "files" && st.settings.name === "Kim's Keep" && st.worlds.length === 1, "status shows a player-hosted server saving to files");
assert(st.listing.state === "listed" && st.listing.id.startsWith("c-"), "status shows it is on the main server list");
const conf = JSON.parse(fs.readFileSync(path.join(DATA, "server.json"), "utf8"));
assert(conf.HOST_WORLD_ID === st.worlds[0].id, "the world id is saved on the first start");

// ---- Players ----
function client(first, port = HOST) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const inbox = [], waiters = [];
  ws.on("message", (d) => { const m = JSON.parse(d); const w = waiters.findIndex((x) => x.pred(m)); if (w >= 0) waiters.splice(w, 1)[0].ok(m); else inbox.push(m); });
  ws.on("open", () => ws.send(JSON.stringify(first)));
  const next = (pred, ms = 3000) => new Promise((ok, no) => {
    const i = inbox.findIndex(pred); if (i >= 0) return ok(inbox.splice(i, 1)[0]);
    const w = { pred, ok }; waiters.push(w);
    setTimeout(() => { const at = waiters.indexOf(w); if (at >= 0) { waiters.splice(at, 1); no(new Error("timeout waiting")); } }, ms);
  });
  return { ws, next, say: (m) => ws.send(JSON.stringify(m)) };
}
const ann = client({ t: "hello", token: "guest:Ann", v: 2 });
const aw = await ann.next((m) => m.t === "welcome");
const ben = client({ t: "hello", token: "guest:Ben", v: 2 });
const bw = await ben.next((m) => m.t === "welcome");
let pl = (await get("players")).players;
assert(pl.length === 2 && pl.some((p) => p.name === "Ann" && p.user === aw.user && p.server === st.worlds[0].id), "the players list shows who is on");

const said = await post("say", { text: "Restart at <b>noon</b>" });
const ann1 = await ann.next((m) => m.t === "announce");
assert(said.ok && ann1.from === "Server" && ann1.msg === "Restart at bnoon/b", "a message reaches everyone, without markup");
await post("say", { to: bw.user, text: "Just you" });
assert(/Just you/.test((await ben.next((m) => m.t === "notice")).msg), "a message can go to one player");

const k = await post("kick", { id: aw.id });
assert(k.ok && /Server removed you/.test((await ann.next((m) => m.t === "left")).msg), "kick removes a player and tells them");
const b = await post("kick", { id: bw.id, ban: true, minutes: 0, reason: "griefing" });
assert(b.ok, "ban answers ok");
let bans = await get("bans");
assert(bans.bans.some((x) => x.user === bw.user && x.reason === "griefing" && x.by === "Server"), "the ban shows in the ban list");
const ub = await post("unban", { user: bw.user });
bans = await get("bans");
assert(ub.ok && !bans.bans.some((x) => x.user === bw.user), "unban takes it off");
const offline = await post("kick", { user: "someone-offline", ban: true, minutes: 60 });
assert(offline.ok && (await get("bans")).bans.some((x) => x.user === "someone-offline" && x.until > Date.now()), "players who are offline can be banned by account id");

// ---- Sky ----
const sky = await post("sky", { time: 21, weather: "rain", lock: true });
st = await get("status");
assert(sky.ok && st.sky.weather === "rain" && st.sky.locked, "time and weather can be set");

// ---- Settings ----
const bad = await post("settings", { max: 999 });
assert(!bad.ok && /Players/.test(bad.error), "settings are checked");
const set = await post("settings", { name: "Kim's Fort", max: 10, pvp: true, motd: "Be nice", listed: false, password: "secret", createForAll: true, map: "voxel" });
st = await get("status");
assert(set.ok && st.settings.name === "Kim's Fort" && st.settings.max === 10 && st.settings.pvp && st.settings.hasPassword && st.worlds[0].name === "Kim's Fort",
       "settings change the running world");
assert(st.restart.includes("SCRIPTS_OFFICIAL") && st.restart.includes("HOST_MAP") && st.settings.map === "voxel" && st.worlds[0].map === "city", "settings that need a restart (Create mode, the map) say so");
assert(!(await post("settings", { map: "moon" })).ok, "only known maps");
assert(!(await post("settings", { seed: "abc" })).ok && !(await post("settings", { seed: "0" })).ok, "the world seed is a whole number from 1");
const seedSet = await post("settings", { seed: "98765" });
st = await get("status");
assert(seedSet.ok && st.settings.seed === "98765" && st.restart.includes("HOST_SEED") && st.settings.seedNow === 1931, "a new world seed waits for a restart");
const saved = JSON.parse(fs.readFileSync(path.join(DATA, "server.json"), "utf8"));
assert(saved.HOST_NAME === "Kim's Fort" && saved.HOST_PVP === "1" && saved.SCRIPTS_OFFICIAL === "all" && (process.platform === "win32" || (fs.statSync(path.join(DATA, "server.json")).mode & 0o077) === 0),   // Windows has no POSIX file modes
       "settings are saved to server.json, readable only by its owner");
let hidden = false;
for (let i = 0; i < 60 && !hidden; i++) {
  await pause(250);
  const s = await get("status");
  hidden = s.listing.state === "unlisted";
}
assert(hidden, "turning the listing off takes the server off the main list");
const cal = client({ t: "hello", token: "guest:Cal", v: 2, password: "secret" });
await cal.next((m) => m.t === "welcome");
assert(/Be nice/.test((await cal.next((m) => m.t === "notice")).msg), "players get the message of the day when they join");

// ---- Saves and backups ----
await post("kick", { user: "keeps-after-restart", ban: true });
const saveNow = await post("save", {});
assert(saveNow.ok, "save now works");
const backup = await fetch(`${base}/admin/api/backup`, { headers: { cookie } });
const bk = await backup.json();
assert(/attachment/.test(backup.headers.get("content-disposition")) && bk.kind === "world-backup" && bk.items.some((r) => r.id === "m:perms"),
       "a backup downloads the world's saved objects (bans included)");

// ---- Restart keeps everything ----
const restart = await post("restart", {});
assert(restart.ok, "restart answers before the server stops");
await new Promise((ok) => host.on("exit", ok));
host = await start(HOST, { ...hostEnv, HOST_NAME: "Ignored env name" });
await pause(300);
st = await get("status");
assert(st.worlds[0].map === "voxel", "after the restart the world runs the picked map");
assert(st.worlds[0].seed === 98765 && st.settings.seedNow === 98765, "after the restart the world runs the picked seed");
assert(st.settings.name === "Kim's Fort" && st.worlds[0].id === conf.HOST_WORLD_ID && st.settings.pvp && st.settings.createForAll && st.restart.length === 0,
       "after a restart the dashboard's settings win over the environment, and the world keeps its id");
assert((await get("bans")).bans.some((x) => x.user === "keeps-after-restart"), "bans saved to files survive the restart");

const restored = await post("restore", { items: bk.items.filter((r) => r.id !== "m:perms") });
assert(restored.ok && !(await get("bans")).bans.some((x) => x.user === "keeps-after-restart"), "a backup can be restored");

for (const c of [ann, ben, cal]) c.ws.close();
for (const p of procs) p.kill("SIGKILL");
fs.rmSync(tmp, { recursive: true, force: true });
console.log("All dashboard checks passed");
process.exit(0);
