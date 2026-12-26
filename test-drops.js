// Checks for the dropped items setting (drops.js, play.js): destroyed straight
// away, gone after a while, saved across restarts (files on a player-hosted
// server), owner-only changes in game and the dashboard setting.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import WebSocket from "ws";

const procs = [];
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); for (const p of procs) p.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function start(port, env) {
  const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(port), ALLOW_GUESTS: "1", SUPABASE_URL: "", SUPABASE_KEY: "", SUPABASE_SECRET: "",
                                                               MASTER_URL: "", ADMIN_TOKEN: "", DROP_MINUTE_MS: "400", PLACED_FLUSH_MS: "200", ...env },
                                                       stdio: ["ignore", "pipe", "inherit"] });
  procs.push(proc);
  proc.out = "";
  proc.exited = new Promise((ok) => proc.on("exit", ok));
  await new Promise((ok) => proc.stdout.on("data", (d) => { proc.out += d; if (proc.out.includes("Listening")) ok(); }));
  return proc;
}
function client(first, port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const inbox = [], waiters = [];
  ws.on("message", (d) => { const m = JSON.parse(d); const w = waiters.findIndex((x) => x.pred(m)); if (w >= 0) waiters.splice(w, 1)[0].ok(m); else inbox.push(m); });
  ws.on("open", () => ws.send(JSON.stringify(first)));
  const next = (pred, ms = 3000) => new Promise((ok, no) => {
    const i = inbox.findIndex(pred); if (i >= 0) return ok(inbox.splice(i, 1)[0]);
    const w = { pred, ok }; waiters.push(w);
    setTimeout(() => { const at = waiters.indexOf(w); if (at >= 0) { waiters.splice(at, 1); no(new Error("timeout waiting")); } }, ms);
  });
  const none = async (pred, ms = 500) => { try { await next(pred, ms); return false; } catch { return true; } };
  return { ws, next, none, say: (m) => ws.send(JSON.stringify(m)) };
}
const guest = (name, port) => client({ t: "hello", token: "guest:" + name, v: 2, gunParts: 1, itemCamo: 1 }, port);

// ---- Servers made in game ----
const MAIN = 26000 + Math.floor(Math.random() * 1000);
await start(MAIN, { COMMUNITY_ALLOW_LOCAL: "1" });
const ann = guest("Ann", MAIN), ben = guest("Ben", MAIN);
await ann.next((m) => m.t === "lobby"); await ben.next((m) => m.t === "lobby");
ann.say({ t: "create", name: "Ann's dump", access: "public", map: "flat", drops: "destroy" });
const aw = await ann.next((m) => m.t === "welcome");
assert(aw.server.drops === "destroy" && aw.server.dropMinutes === 30, "the create dialog's choice is kept and shown in the server info");
const world = await ann.next((m) => m.t === "world");
assert(world.drops === "destroy", "the world message says what happens to dropped items");
ben.say({ t: "join", server: aw.server.id });
await ben.next((m) => m.t === "welcome");
const second = await ben.next((m) => m.t === "world");
assert(!world.seed && !second.seed && !world.items.length && !second.items.length, "a fresh flat room has no starter piles for either player");
assert(await ann.none(m => m.t === "item"), "no delayed attachment ring on first arrival");
const at = aw.spawn || { x: 0, y: 0, z: 0 };
ann.say({ t: "drop", ref: 5, id: 4, a: 1, x: at.x, y: at.y, z: at.z });
const gone = await ann.next((m) => m.t === "item_destroyed");
assert(gone.ref === 5, "destroy: the dropper is told the item was destroyed");
assert(await ben.none((m) => m.t === "item"), "destroy: nobody sees the item");

ben.say({ t: "server_settings", drops: "save" });
assert(await ann.none((m) => m.t === "drops"), "only the owner changes the setting");
ann.say({ t: "server_settings", drops: "expire", dropMinutes: 1 });
const note = await ben.next((m) => m.t === "drops");
assert(note.drops === "expire" && note.dropMinutes === 1 && /1 minute/.test(note.text), "everyone in the server hears the new setting");
const info = await ben.next((m) => m.t === "server" && m.server.drops === "expire");
assert(info.server.dropMinutes === 1, "the server info follows");
ann.say({ t: "server_settings", drops: "melt", dropMinutes: 99999 });
assert(await ben.none((m) => m.t === "drops"), "bad values are ignored");
ann.say({ t: "drop", ref: 7, id: 2, a: 2, x: at.x, y: at.y, z: at.z });
const dropped = await ben.next((m) => m.t === "item");
assert(dropped.item.id === 2, "expire: the item lies on the ground");
const expired = await ben.next((m) => m.t === "item_gone" && m.n === dropped.item.n, 8000);
assert(!!expired, "expire: it disappears after the owner's time");
ben.say({ t: "take", n: dropped.item.n });
assert(!!(await ben.next((m) => m.t === "take_denied")), "an expired item can't be picked up");

// ---- A player-hosted server: saved across restarts, set from the dashboard ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ow-drops-"));
const HOST = MAIN + 1000;
const hostEnv = { MASTER_URL: `http://127.0.0.1:${MAIN}`, PUBLIC_URL: `ws://127.0.0.1:${HOST}/ws`, HOST_NAME: "Kim's Keep", DATA_DIR: tmp, HOST_DROPS: "save", SPAWN_POINTS: "0,0,0,0" };
let host = await start(HOST, hostEnv);
const kim = guest("Kim", HOST);
const kw = await kim.next((m) => m.t === "welcome");
const kworld = await kim.next((m) => m.t === "world");
assert(kw.server.drops === "save" && kworld.drops === "save", "HOST_DROPS sets a dedicated server's policy");
const ks = kw.spawn || { x: 0, y: 0, z: 0 };
kim.say({ t: "drop", ref: 1, id: 4, a: 2, x: ks.x + 1, y: ks.y, z: ks.z });
const kept = (await kim.next((m) => m.t === "item")).item;
kim.say({ t: "drop", ref: 2, id: 2, a: 3, x: ks.x, y: ks.y, z: ks.z + 1 });
const part = (await kim.next((m) => m.t === "item")).item;
kim.say({ t: "take", n: part.n, left: 1 });
await kim.next((m) => m.t === "item" && m.item.n === part.n && m.item.a === 1);
await pause(4500);   // a sweep runs: saved items don't expire
assert(await kim.none((m) => m.t === "item_gone"), "save: saved items don't expire");
host.kill("SIGTERM");
await host.exited;
host = await start(HOST, hostEnv);
await pause(300);
const kim2 = guest("Kim", HOST);
await kim2.next((m) => m.t === "welcome");
const back = await kim2.next((m) => m.t === "world");
const ids = back.items.map((i) => i.n).sort();
assert(ids.length === 2 && ids.includes(kept.n) && ids.includes(part.n), "save: dropped items are still there after a restart");
assert(back.items.find((i) => i.n === part.n).a === 1 && back.items.find((i) => i.n === kept.n).id === 4, "save: amounts left after a partial pick-up are saved too");
assert(back.seed === false, "save: restored items include the starting items, so they aren't seeded again");
kim2.say({ t: "take", n: kept.n });
assert((await kim2.next((m) => m.t === "took")).n === kept.n, "a restored item can be picked up");
kim2.say({ t: "drop", ref: 3, id: 4, a: 2, x: ks.x, y: ks.y, z: ks.z });
assert(!!(await kim2.next((m) => m.t === "item")), "and dropped again (the item ledger credited the pick-up)");
await pause(300);

// The dashboard: read and change the setting.
const token = fs.readFileSync(path.join(tmp, "admin-token"), "utf8").trim();
const base = `http://127.0.0.1:${HOST}`;
const login = await fetch(`${base}/admin/login`, { method: "POST", body: JSON.stringify({ token }) });
const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
const get = async (p) => (await fetch(`${base}/admin/api/${p}`, { headers: { cookie } })).json();
const post = async (p, body) => (await fetch(`${base}/admin/api/${p}`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-dashboard": "1" }, body: JSON.stringify(body) })).json();
let st = await get("status");
assert(st.settings.drops === "save" && st.worlds[0].drops === "save", "the dashboard shows the setting");
assert((await post("settings", { drops: "expire", dropMinutes: 0 })).ok === false, "the dashboard refuses a bad time");
const changed = await post("settings", { drops: "expire", dropMinutes: 1 });
const told = await kim2.next((m) => m.t === "drops");
assert(changed.ok && told.drops === "expire", "the dashboard changes it live and players hear it");
const conf = JSON.parse(fs.readFileSync(path.join(tmp, "server.json"), "utf8"));
assert(conf.HOST_DROPS === "expire" && conf.HOST_DROP_MINUTES === "1", "the dashboard saves it to server.json");
await pause(500);
const worldFile = fs.readdirSync(path.join(tmp, "worlds")).map((f) => fs.readFileSync(path.join(tmp, "worlds", f), "utf8")).join("");
assert(!worldFile.includes('"cat":"drop"') && !worldFile.includes('"cat": "drop"'), "leaving save mode removes the saved items from the store");
assert(!!(await kim2.next((m) => m.t === "item_gone", 9000)), "the items left on the ground now expire");
st = await get("status");
assert(st.settings.drops === "expire" && st.settings.dropMinutes === 1, "the dashboard shows the new setting");

// ---- An official server on the main server (DROP_MODE=save, placed store in a stand-in Supabase) ----
// Saved ground items come back after a restart there too, not only on player-made and player-hosted servers.
const rows = new Map();   // stand-in placed_objects: world key -> Map id -> row
const supa = http.createServer(async (req, res) => {
  let raw = ""; for await (const chunk of req) raw += chunk;
  const reply = (body) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const b = raw ? JSON.parse(raw) : {};
  const world = rows.get(b.p_world) || new Map();
  rows.set(b.p_world, world);
  if (req.url === "/rest/v1/rpc/load_placed") return reply([...world.values()]);
  if (req.url === "/rest/v1/rpc/save_placed") { for (const i of b.p_items) world.set(i.id, { ...i, owner_name: i.ownerName }); return reply(b.p_items.length); }
  if (req.url === "/rest/v1/rpc/remove_placed") { for (const id of b.p_ids) world.delete(id); return reply(b.p_ids.length); }
  reply(null);
});
await new Promise((ok) => supa.listen(0, "127.0.0.1", ok));
const OFF = MAIN + 2000;
const offEnv = { OFFICIAL_SERVERS: "Yard", DROP_MODE: "save", SUPABASE_URL: `http://127.0.0.1:${supa.address().port}`, SUPABASE_KEY: "k", SUPABASE_SECRET: "sk-test", SPAWN_POINTS: "0,0,0,0" };
let off = await start(OFF, offEnv);
const oli = guest("Oli", OFF);
await oli.next((m) => m.t === "lobby");
oli.say({ t: "join", server: "yard" });
const ow = await oli.next((m) => m.t === "welcome");
assert((await oli.next((m) => m.t === "world")).drops === "save", "DROP_MODE=save sets an official server's policy");
const os0 = ow.spawn || { x: 0, y: 0, z: 0 };
oli.say({ t: "drop", ref: 1, id: 4, a: 2, x: os0.x + 1, y: os0.y, z: os0.z });
const oItem = (await oli.next((m) => m.t === "item")).item;
const worn = { t: "drop", ref: 2, id: 53, a: 3, wear: 7312, x: os0.x, y: os0.y, z: os0.z };
oli.say(worn);
const firearm = (await oli.next(m => m.t === "item" && m.ref === 2)).item;
assert(firearm.a === 1 && firearm.wear === 7312, "a dropped firearm keeps its condition and cannot stack");
const tools = [7, 8, 10, 40, 21, 27, 53, 64].map((id, x) => ({ id, a: 2, wear: x ? 1000 + x : 12000, x }));
oli.say({ ...worn, ref: 3, id: 15, a: 1, inner: [...tools, { id: 4, a: 2, wear: 90 }, { id: 22, wear: -5 }, { id: 23, wear: 1.5 }] });
const backpack = (await oli.next(m => m.t === "item" && m.ref === 3)).item;
assert(!backpack.wear && tools.every((t, i) => backpack.inner[i].a === 1 && backpack.inner[i].wear === Math.min(10000, t.wear)),
       "tools and weapon families retain bounded wear inside bags");
assert(backpack.inner[tools.length].a === 2 && backpack.inner.slice(tools.length).every(i => i.wear === undefined),
       "stackable goods and invalid wear remain unchanged");
await pause(600);   // written to the store (PLACED_FLUSH_MS)
off.kill("SIGTERM");
await off.exited;
off = await start(OFF, offEnv);
await pause(300);
const oli2 = guest("Oli", OFF);
await oli2.next((m) => m.t === "lobby");
oli2.say({ t: "join", server: "yard" });
await oli2.next((m) => m.t === "welcome");
const oBack = await oli2.next((m) => m.t === "world");
assert(oBack.items.some((i) => i.n === oItem.n && i.id === 4 && i.a === 2), "save: an official server's dropped items are still there after a restart");
assert(oBack.items.some(i => i.n === firearm.n && i.a === 1 && i.wear === 7312), "dropped weapon condition survives a server restart");
assert(JSON.stringify(oBack.items.find(i => i.n === backpack.n)?.inner) === JSON.stringify(backpack.inner), "conditioned bag contents survive a server restart");
assert(oBack.seed === false, "save: an official server doesn't seed its starting items again on top of the restored ones");
supa.close();

for (const p of procs) p.kill("SIGKILL");
fs.rmSync(tmp, { recursive: true, force: true });
console.log("All dropped item checks passed.");
process.exit(0);
