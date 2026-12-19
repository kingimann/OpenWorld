// Server dashboard: a web page for whoever runs a dedicated server.
//
// A self-hosted server (on a VPS or a spare PC, see DEDICATED.md) has nobody
// playing on the machine, so this page is how its host looks after it from a
// browser: status, players (kick, ban, message), the live console, settings
// (name, password, player limit, PvP, listing, owner, message of the day),
// time and weather, bans, saving, backups and restarts.
//
//   GET  /admin                  the page (it signs in with the key, then uses the API)
//   POST /admin/login {token}    sets an HttpOnly cookie; POST /admin/logout clears it
//   GET  /admin/api/status | players | logs?after=n | bans?server= | backup?server=
//   POST /admin/api/kick {server, id | user, ban, minutes, reason} | unban {server, user}
//        say {server, text, to} | settings {...} | sky {server, time, weather, lock, dayMinutes}
//        save | restart | stop | restore {server, items}
//
// The key is ADMIN_TOKEN, or one made on the first start and kept in
// DATA_DIR/admin-token (printed in the console). API calls send it as
// "authorization: Bearer <key>" or carry the cookie; POSTs also need the
// header "x-dashboard: 1", which other sites can't add (no CSRF). Ten wrong
// keys from one address lock that address out for ten minutes.
//
// Kicks, bans and the sky go through the same modules as in-game staff
// actions (perms.js, sky.js), acting as a built-in "Server" account with the
// owner rank. ADMIN_PORT puts the dashboard on its own port instead (bound
// to ADMIN_HOST, default 127.0.0.1: reach it with an SSH tunnel).
import os from "node:os";
import crypto from "node:crypto";
import { SETTINGS, settings, saveSettings, logsAfter, DATA_DIR } from "./dedicated.js";
import { DROP_MODES, MIN_MINUTES, MAX_MINUTES, defaultDrops, dropsText } from "./drops.js";

const COOKIE = "ow_admin";
const FAIL_LIMIT = 10, FAIL_MS = 10 * 60_000;
const WEATHERS = ["clear", "cloudy", "rain", "storm", "fog"];
const MAPS = ["city", "flat", "voxel"];   // server.js MAPS / the game's StudioMapType
const json = (res, code, body, headers = {}) => {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
};

function readBody(req, limit) {
  return new Promise((ok) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => { size += c.length; if (size > limit) { req.destroy(); ok(null); } else chunks.push(c); });
    req.on("end", () => { try { ok(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch { ok(null); } });
    req.on("error", () => ok(null));
  });
}

const sameKey = (a, b) => {
  const x = crypto.createHash("sha256").update(String(a)).digest(), y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
const cookieOf = (req) => {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return decodeURIComponent(v.join("="));
  }
  return "";
};
const cleanText = (v, max) => String(v ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, max);

export function createAdmin(ctx) {
  const { servers, byUser, perms, sky, placed, play, progress, community, local, info, broadcast, notice, leaveServer,
          hash, cleanTitle, roomLimit, protocol, shutdown, CONSOLE, token, hosting } = ctx;
  const started = Date.now();
  const atStart = Object.fromEntries(Object.keys(SETTINGS).map((k) => [k, process.env[k] || ""]));
  const fails = new Map();   // address -> { n, until }

  const addressOf = (req) => String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  const hosted = () => [...servers.values()].find((w) => w.official) || null;
  const worldOf = (id) => (typeof id === "string" && id ? servers.get(id) : null) || hosted() || servers.values().next().value || null;

  function signedIn(req) {
    const auth = String(req.headers.authorization || "");
    const key = auth.startsWith("Bearer ") ? auth.slice(7).trim() : cookieOf(req);
    return !!key && sameKey(key, token);
  }

  // Runs a module call as the Server account and returns what it answered.
  async function asConsole(world, fn) {
    if (world) await placed.ready(world);
    CONSOLE.outbox.length = 0;
    CONSOLE.room = world?.id ?? null;
    try { await fn(); } finally { CONSOLE.room = null; }
    const out = CONSOLE.outbox.splice(0);
    const error = out.find((m) => m.t === "perm_error");
    if (error) return { ok: false, error: error.msg };
    const said = out.filter((m) => m.t === "notice").map((m) => m.msg);
    return { ok: true, msg: said.join(" ") };
  }

  // ---------------- Read ----------------

  function status() {
    const mem = process.memoryUsage();
    const s = settings();
    const store = local ? "files" : process.env.SUPABASE_SECRET ? "supabase" : "memory";
    const restart = Object.entries(SETTINGS).filter(([k, d]) => !d.live && (process.env[k] || "") !== atStart[k]).map(([k]) => k);
    const w = hosted();
    return {
      hosting, protocol, node: process.version, platform: `${os.type()} ${os.release()}`, host: os.hostname(),
      started, uptime: Date.now() - started, online: byUser.size,
      memory: { rss: mem.rss, heap: mem.heapUsed, total: os.totalmem(), free: os.freemem() },
      load: os.loadavg(), cpus: os.cpus().length,
      worlds: [...servers.values()].map((x) => ({ ...info(x), key: undefined, created: x.created })),
      listing: community.status(), store, dataDir: hosting ? DATA_DIR : "",
      settings: hosting ? {
        name: w?.name || s.HOST_NAME || process.env.HOST_NAME || "", hasPassword: !!w?.secret, max: w?.max || roomLimit, roomLimit,
        pvp: !!w?.pvp, listed: process.env.HOST_LISTED !== "0", region: process.env.HOST_REGION || "", owner: process.env.HOST_OWNER || "",
        motd: process.env.HOST_MOTD || "", publicUrl: process.env.PUBLIC_URL || "",
        createForAll: (process.env.SCRIPTS_OFFICIAL || "staff").toLowerCase() === "all",
        buildForAll: (process.env.BUILD_OFFICIAL || "all").toLowerCase() === "all",
        afkMinutes: Number(process.env.AFK_MINUTES) || 0,
        map: MAPS.includes(process.env.HOST_MAP) ? process.env.HOST_MAP : "city", mapNow: w?.map || "city",
        drops: (w?.drops || defaultDrops()).mode, dropMinutes: (w?.drops || defaultDrops()).minutes,   // dropped items (drops.js)
      } : null,
      restart, weathers: WEATHERS, sky: w ? sky.stateOf(w) : null,
    };
  }

  function players() {
    const out = [];
    for (const w of servers.values())
      for (const c of w.players.values())
        out.push({ id: c.id, user: c.user, name: c.name, username: c.username || "", role: c.role, guest: !!c.guest, ms: c.ms || 0,
                   hp: Number.isFinite(c.hp) ? c.hp : null, x: c.state?.x ?? 0, y: c.state?.y ?? 0, z: c.state?.z ?? 0,
                   server: w.id, serverName: w.name, since: c.enteredAt || 0, owner: w.owner === c.user });
    return out.sort((a, b) => a.since - b.since);
  }

  async function bans(world) {
    if (!world) return { users: [], bans: [] };
    await placed.ready(world);
    const v = perms.view(CONSOLE, world);
    return { users: v.users || [], bans: v.bans || [], everyone: v.everyone, flags: v.flags };
  }

  // ---------------- Change ----------------

  async function kick(m) {
    const world = worldOf(m.server);
    if (!world) return { ok: false, error: "No world is running." };
    return asConsole(world, () => perms.handle(CONSOLE, world, { t: "perm_kick", id: m.id, user: m.user, ban: m.ban === true,
                                                              minutes: Number(m.minutes) || 0, reason: cleanText(m.reason, 120) }));
  }

  async function unban(m) {
    const world = worldOf(m.server);
    if (!world) return { ok: false, error: "No world is running." };
    return asConsole(world, () => perms.handle(CONSOLE, world, { t: "perm_unban", user: m.user }));
  }

  function say(m) {
    const msg = cleanText(m.text, 200);
    if (!msg) return { ok: false, error: "Write a message first." };
    if (m.to) {
      const c = byUser.get(String(m.to));
      if (!c) return { ok: false, error: "That player is not online." };
      notice(c.user, `[Server] ${msg}`);
      console.log(`Dashboard to ${c.name}: ${msg}`);
      return { ok: true, msg: `Sent to ${c.name}.` };
    }
    const worlds = m.server ? [servers.get(m.server)].filter(Boolean) : [...servers.values()];
    for (const w of worlds) broadcast(w, { t: "announce", from: "Server", role: "admin", msg });
    console.log(`Dashboard announcement: ${msg}`);
    return { ok: true, msg: "Sent to everyone." };
  }

  async function skySet(m) {
    const world = worldOf(m.server);
    if (!world) return { ok: false, error: "No world is running." };
    const msg = { t: "sky_set", server: world.id };
    if (Number.isFinite(m.time)) msg.time = m.time;
    if (WEATHERS.includes(m.weather)) msg.weather = m.weather;
    if (typeof m.lock === "boolean") msg.lock = m.lock;
    if (Number.isFinite(m.dayMinutes)) msg.dayMinutes = m.dayMinutes;
    CONSOLE.skySetAt = 0;
    return asConsole(null, () => sky.handle(CONSOLE, msg));
  }

  function changeSettings(m) {
    if (!hosting) return { ok: false, error: "Settings are for player-hosted servers (MASTER_URL set)." };
    const world = hosted();
    if (!world) return { ok: false, error: "No world is running." };
    const patch = {};
    const problems = [];
    let announced = false;
    if (m.name !== undefined) {
      const t = cleanTitle(m.name);
      if (!t) problems.push("The name needs 3–32 letters or numbers.");
      else if (t !== world.name) { patch.HOST_NAME = t; world.name = t; announced = true; }
    }
    if (m.clearPassword === true) { patch.HOST_PASSWORD = ""; world.secret = null; announced = true; }
    else if (typeof m.password === "string" && m.password) { const p = m.password.slice(0, 64); patch.HOST_PASSWORD = p; world.secret = hash(p); announced = true; }
    if (m.max !== undefined) {
      const n = Number(m.max);
      if (!Number.isInteger(n) || n < 2 || n > roomLimit) problems.push(`Players must be 2–${roomLimit} (ROOM_LIMIT).`);
      else { patch.HOST_MAX = String(n); world.max = Math.max(n, world.players.size); announced = true; }
    }
    if (typeof m.pvp === "boolean" && m.pvp !== !!world.pvp) {
      patch.HOST_PVP = m.pvp ? "1" : "0"; world.pvp = m.pvp; broadcast(world, { t: "pvp", pvp: world.pvp }); announced = true;
    }
    if (typeof m.listed === "boolean") patch.HOST_LISTED = m.listed ? "1" : "0";
    if (m.region !== undefined) patch.HOST_REGION = String(m.region || "").replace(/[^A-Za-z0-9 -]/g, "").slice(0, 16);
    if (m.owner !== undefined) {
      const o = String(m.owner || "").trim();
      if (o && !/^[A-Za-z0-9_]{3,20}$/.test(o)) problems.push("The owner is a username: 3–20 letters, numbers or _.");
      else {
        patch.HOST_OWNER = o;
        const c = o ? [...world.players.values()].find((p) => String(p.username || "").toLowerCase() === o.toLowerCase()) : null;
        if (c) { world.owner = c.user; world.ownerName = c.name; notice(c.user, "You own this server now."); perms.tellAll(world); }
      }
    }
    if (m.motd !== undefined) patch.HOST_MOTD = cleanText(m.motd, 200);
    if (m.publicUrl !== undefined) {
      const u = String(m.publicUrl || "").trim();
      let ok = !u;
      try { if (u) { const url = new URL(u); ok = /^wss?:$/.test(url.protocol) && !url.username && !url.password; } } catch { ok = false; }
      if (!ok) problems.push("The public address looks like ws://203.0.113.5:10000/ws (or wss:// behind HTTPS).");
      else patch.PUBLIC_URL = u;
    }
    if (m.map !== undefined) {
      if (!MAPS.includes(m.map)) problems.push("Pick City, Green flats or Voxel land.");
      else patch.HOST_MAP = m.map;
    }
    // Dropped items: saved, gone after some minutes, or destroyed (drops.js). Live.
    if (m.drops !== undefined || m.dropMinutes !== undefined) {
      const now = play.drops(world);
      const mode = m.drops === undefined ? now.mode : m.drops;
      const minutes = m.dropMinutes === undefined ? now.minutes : Number(m.dropMinutes);
      if (!DROP_MODES.includes(mode)) problems.push("Dropped items are saved, expire or destroy.");
      else if (!Number.isInteger(minutes) || minutes < MIN_MINUTES || minutes > MAX_MINUTES) problems.push(`Dropped items last ${MIN_MINUTES}–${MAX_MINUTES} minutes.`);
      else { patch.HOST_DROPS = mode; patch.HOST_DROP_MINUTES = String(minutes); }
    }
    if (typeof m.createForAll === "boolean") patch.SCRIPTS_OFFICIAL = m.createForAll ? "all" : "staff";
    if (typeof m.buildForAll === "boolean") patch.BUILD_OFFICIAL = m.buildForAll ? "all" : "staff";
    if (m.afkMinutes !== undefined) {
      const n = Number(m.afkMinutes);
      if (!Number.isInteger(n) || n < 0 || n > 240) problems.push("AFK minutes must be 0–240 (0 = never).");
      else patch.AFK_MINUTES = String(n);
    }
    if (problems.length) return { ok: false, error: problems.join(" ") };
    if (patch.HOST_DROPS) {
      const next = { mode: patch.HOST_DROPS, minutes: Number(patch.HOST_DROP_MINUTES) };
      if (play.setDrops(world, next)) { console.log(`Dashboard: ${dropsText(next)}`); announced = true; }
    }
    saveSettings(patch);
    if (announced) broadcast(world, { t: "server", server: info(world) });
    community.refresh();
    const changed = Object.keys(patch).filter((k) => k !== "HOST_PASSWORD").map((k) => `${k}=${patch[k]}`);
    if (Object.keys(patch).length) console.log(`Dashboard changed settings: ${changed.join(", ")}${patch.HOST_PASSWORD !== undefined ? " (password)" : ""}`);
    return { ok: true, msg: "Saved.", restart: status().restart };
  }

  async function saveNow() {
    await play.saveAll?.().catch(() => {});
    await progress.saveAll?.().catch(() => {});
    await placed.flushAll();
    console.log("Dashboard: saved everything");
    return { ok: true, msg: "Saved." };
  }

  async function backup(world) {
    if (!world) return null;
    await placed.ready(world);
    await placed.flushAll();
    const key = placed.keyOf(world);
    const items = local ? local.backup(key).items : null;
    return { game: "OpenWorld", kind: "world-backup", v: 1, server: world.name, key, saved: new Date().toISOString(),
             items: items ?? placed.list(world).concat(placed.list(world, "meta")).map((r) => ({ ...r, owner_name: r.ownerName })) };
  }

  // Puts a backup back: everyone in the world goes to the list first, so
  // nobody keeps a stale copy of what changed.
  async function restore(m) {
    const world = worldOf(m.server);
    if (!world) return { ok: false, error: "No world is running." };
    if (!local) return { ok: false, error: "Restore works on servers that save to files (no SUPABASE_SECRET)." };
    if (!Array.isArray(m.items) || m.items.length > 50_000) return { ok: false, error: "That isn't a world backup." };
    for (const c of [...world.players.values()]) leaveServer(c, "The server is loading a saved world. Join again in a moment.", "closed");
    await placed.flushAll();
    const n = await local.restore(placed.keyOf(world), m.items);
    world.placed?.clear();
    world.placedLoaded = false;
    await placed.ready(world);
    console.log(`Dashboard restored ${n} saved objects into ${world.name}`);
    return { ok: true, msg: `Restored ${n} objects.` };
  }

  // ---------------- HTTP ----------------

  async function api(req, res, path, query) {
    const get = req.method === "GET";
    if (!get && req.headers["x-dashboard"] !== "1") return json(res, 403, { error: "Missing x-dashboard header." });
    switch (`${req.method} ${path}`) {
      case "GET status": return json(res, 200, status());
      case "GET players": return json(res, 200, { players: players() });
      case "GET logs": return json(res, 200, { lines: logsAfter(Number(query.get("after")) || 0) });
      case "GET bans": return json(res, 200, await bans(worldOf(query.get("server"))));
      case "GET backup": {
        const b = await backup(worldOf(query.get("server")));
        if (!b) return json(res, 404, { error: "No world is running." });
        const file = `openworld-${(b.server || "world").replace(/[^A-Za-z0-9_-]+/g, "-")}-${b.saved.slice(0, 10)}.json`;
        return json(res, 200, b, { "content-disposition": `attachment; filename="${file}"` });
      }
      case "POST save": return json(res, 200, await saveNow());
      case "POST stop":   // the Windows tray app's Quit: save, then stop for good
        console.log("Dashboard: stopping");
        json(res, 200, { ok: true, msg: "Stopping." });
        setTimeout(() => shutdown("The server is shutting down."), 200);
        return;
      case "POST restart":
        console.log("Dashboard: restarting");
        json(res, 200, { ok: true, msg: "Restarting. The page reconnects by itself." });
        setTimeout(() => shutdown("The server is restarting. You will be reconnected in a moment."), 200);
        return;
    }
    const m = await readBody(req, path === "restore" ? 32 * 1024 * 1024 : 16 * 1024);
    if (!m || typeof m !== "object") return json(res, 400, { error: "Bad request." });
    let out;
    switch (`${req.method} ${path}`) {
      case "POST kick": out = await kick(m); break;
      case "POST unban": out = await unban(m); break;
      case "POST say": out = say(m); break;
      case "POST settings": out = changeSettings(m); break;
      case "POST sky": out = await skySet(m); break;
      case "POST restore": out = await restore(m); break;
      default: return json(res, 404, { error: "Unknown call." });
    }
    json(res, out.ok ? 200 : 400, out);
  }

  async function login(req, res) {
    const address = addressOf(req);
    const f = fails.get(address);
    if (f && f.n >= FAIL_LIMIT && f.until > Date.now()) return json(res, 429, { error: "Too many wrong keys. Try again in ten minutes." });
    const m = await readBody(req, 1024);
    if (!m || typeof m.token !== "string" || !sameKey(m.token.trim(), token)) {
      const n = (f && f.until > Date.now() ? f.n : 0) + 1;
      fails.set(address, { n, until: Date.now() + FAIL_MS });
      if (n === FAIL_LIMIT) console.warn(`Dashboard: ${address} locked out after ${n} wrong keys`);
      return json(res, 401, { error: "That key is not right." });
    }
    fails.delete(address);
    const secure = req.headers["x-forwarded-proto"] === "https" || req.socket.encrypted ? "; Secure" : "";
    json(res, 200, { ok: true }, { "set-cookie": `${COOKIE}=${encodeURIComponent(token)}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=2592000${secure}` });
  }

  // Returns true when it answered the request.
  function route(req, res) {
    const url = new URL(req.url, "http://x");
    const p = url.pathname;
    if (p !== "/admin" && p !== "/admin/" && !p.startsWith("/admin/")) return false;
    const run = async () => {
      if (p === "/admin" || p === "/admin/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY",
                             "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'" });
        return res.end(PAGE);
      }
      if (p === "/admin/login" && req.method === "POST") return login(req, res);
      if (p === "/admin/logout" && req.method === "POST")
        return json(res, 200, { ok: true }, { "set-cookie": `${COOKIE}=; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=0` });
      if (!p.startsWith("/admin/api/")) return json(res, 404, { error: "Not found." });
      if (!signedIn(req)) return json(res, 401, { error: "Sign in with the dashboard key." });
      return api(req, res, p.slice("/admin/api/".length), url.searchParams);
    };
    run().catch((e) => { console.error(`Dashboard: ${e.message}`); try { json(res, 500, { error: "Something went wrong." }); } catch {} });
    return true;
  }

  return { route, status, players };
}

// ---------------- The page ----------------
// One file, no build step, no outside requests (the CSP blocks them anyway).
const PAGE = /* html */ `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>OpenWorld server</title>
<style>
:root{--bg:#0f1115;--panel:#171a21;--line:#262b36;--text:#e6e8ee;--dim:#8b93a7;--acc:#5b9cff;--ok:#3ecf8e;--warn:#f5b041;--bad:#ef5b5b}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
header{display:flex;align-items:center;gap:14px;padding:14px 22px;border-bottom:1px solid var(--line);background:var(--panel);position:sticky;top:0;z-index:2}
header h1{font-size:16px;margin:0;font-weight:650}header .dot{width:9px;height:9px;border-radius:50%;background:var(--dim)}
header .grow{flex:1}nav{display:flex;gap:4px;padding:10px 22px;border-bottom:1px solid var(--line);overflow-x:auto}
nav button{background:none;border:0;color:var(--dim);padding:7px 12px;border-radius:7px;cursor:pointer;font:inherit;white-space:nowrap}
nav button.on{background:#222836;color:var(--text)}main{padding:20px 22px;max-width:1150px;margin:0 auto}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:11px;padding:14px 16px}
.card h3{margin:0 0 4px;font-size:12px;color:var(--dim);font-weight:500;text-transform:uppercase;letter-spacing:.04em}
.big{font-size:24px;font-weight:650}.sub{color:var(--dim);font-size:12.5px}section{display:none}section.on{display:block}
h2{font-size:15px;margin:22px 0 10px}table{width:100%;border-collapse:collapse;background:var(--panel);border:1px solid var(--line);border-radius:11px;overflow:hidden}
th,td{text-align:left;padding:9px 12px;border-bottom:1px solid var(--line);vertical-align:middle}th{color:var(--dim);font-weight:500;font-size:12.5px}
tr:last-child td{border-bottom:0}.tag{display:inline-block;padding:1px 7px;border-radius:99px;font-size:11.5px;background:#222836;color:var(--dim);margin-left:4px}
.tag.ok{color:var(--ok)}.tag.bad{color:var(--bad)}.tag.warn{color:var(--warn)}
button.b{background:#222836;border:1px solid var(--line);color:var(--text);padding:6px 11px;border-radius:7px;cursor:pointer;font:inherit}
button.b:hover{border-color:#3a4252}button.p{background:var(--acc);border-color:var(--acc);color:#fff}button.r{color:var(--bad)}
input,select,textarea{background:#0f1218;border:1px solid var(--line);color:var(--text);border-radius:7px;padding:7px 9px;font:inherit;width:100%}
label{display:block;margin:0 0 12px}label span{display:block;color:var(--dim);font-size:12.5px;margin-bottom:4px}
.row{display:flex;gap:8px;align-items:center}.row>*{flex:1}.row>.fit{flex:0 0 auto}
.check{display:flex;gap:9px;align-items:center;margin:0 0 12px}.check input{width:auto}
#log{background:#0b0d11;border:1px solid var(--line);border-radius:11px;height:58vh;overflow:auto;padding:10px 12px;font:12.5px/1.5 ui-monospace,Consolas,monospace;white-space:pre-wrap}
#log .warn{color:var(--warn)}#log .error{color:var(--bad)}#log time{color:#596074;margin-right:8px}
#toast{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);background:#222836;border:1px solid var(--line);padding:9px 16px;border-radius:9px;display:none;z-index:9}
#login{max-width:380px;margin:12vh auto}.empty{color:var(--dim);padding:18px;text-align:center}
.two{display:grid;grid-template-columns:1fr 1fr;gap:16px}@media(max-width:760px){.two{grid-template-columns:1fr}}
.note{color:var(--dim);font-size:12.5px;margin:-4px 0 12px}
</style></head><body>
<div id="login" class="card" hidden>
  <h2 style="margin-top:0">OpenWorld server dashboard</h2>
  <p class="sub">Enter the dashboard key. The server printed it when it started, and it is in <code>data/admin-token</code> next to the server.</p>
  <form id="loginForm"><label><span>Dashboard key</span><input id="key" type="password" autocomplete="current-password" autofocus></label>
  <button class="b p" style="width:100%">Sign in</button><p id="loginErr" class="sub" style="color:var(--bad)"></p></form>
</div>
<div id="app" hidden>
<header><span class="dot" id="dot"></span><h1 id="title">Server</h1><span class="sub" id="headSub"></span><span class="grow"></span>
<button class="b" id="logout">Sign out</button></header>
<nav id="tabs"><button data-t="overview" class="on">Overview</button><button data-t="players">Players</button><button data-t="console">Console</button>
<button data-t="settings">Settings</button><button data-t="world">World</button><button data-t="bans">Bans</button></nav>
<main>
<section id="overview" class="on">
  <div class="grid" id="stats"></div>
  <h2>Server list</h2><div class="card" id="listing"></div>
  <h2>Worlds</h2><div id="worlds"></div>
  <h2>Message everyone</h2>
  <form id="sayForm" class="row"><input id="sayText" maxlength="200" placeholder="Shows on every player's screen"><button class="b p fit">Send</button></form>
</section>
<section id="players"><div id="playerTable"></div></section>
<section id="console"><div id="log"></div>
  <div class="row" style="margin-top:10px"><label class="check fit" style="margin:0"><input type="checkbox" id="follow" checked> Follow new lines</label><span></span>
  <button class="b fit" id="saveNow">Save now</button><button class="b r fit" id="restart">Restart server</button></div></section>
<section id="settings"><form id="setForm" class="two">
  <div class="card">
    <label><span>Server name</span><input name="name" maxlength="32"></label>
    <label><span>Password</span><input name="password" type="password" maxlength="64" placeholder="Leave empty to keep it" autocomplete="new-password"></label>
    <label class="check"><input type="checkbox" name="clearPassword"> Remove the password</label>
    <label><span>Most players</span><input name="max" type="number" min="2"></label>
    <label class="check"><input type="checkbox" name="pvp"> PvP (players can hurt each other)</label>
    <label class="check"><input type="checkbox" name="listed"> Show in the in-game server list</label>
    <label><span>Items players drop on the ground</span><select name="drops"><option value="expire">Disappear after a while</option><option value="save">Saved (kept, even across restarts)</option><option value="destroy">Destroyed straight away</option></select></label>
    <label id="dropMinutesRow"><span>Minutes before dropped items disappear</span><input name="dropMinutes" type="number" min="1" max="1440"></label>
    <label><span>Message of the day (shown when a player joins)</span><textarea name="motd" maxlength="200" rows="2"></textarea></label>
  </div>
  <div class="card">
    <label><span>Owner (OpenWorld username; they can do everything in game)</span><input name="owner" maxlength="20"></label>
    <label><span>Map <span class="tag warn">restart</span></span><select name="map"><option value="city">City</option><option value="flat">Green flats</option><option value="voxel">Voxel land</option></select></label>
    <label><span>Region tag shown in the list</span><input name="region" maxlength="16" placeholder="EU, US East…"></label>
    <label><span>Public address players connect to</span><input name="publicUrl" placeholder="ws://203.0.113.5:10000/ws"></label>
    <p class="note">Use wss:// when the server is behind HTTPS (Caddy, nginx, Cloudflare).</p>
    <label class="check"><input type="checkbox" name="createForAll"> Everyone may use Create mode <span class="tag warn">restart</span></label>
    <label class="check"><input type="checkbox" name="buildForAll"> Everyone may build bases <span class="tag warn">restart</span></label>
    <label><span>Move idle players to the list after (minutes, 0 = never) <span class="tag warn">restart</span></span><input name="afkMinutes" type="number" min="0" max="240"></label>
    <button class="b p" style="width:100%">Save settings</button>
    <p class="sub" id="setNote"></p>
  </div>
</form></section>
<section id="world"><div class="two">
  <div class="card"><h3>Time and weather</h3>
    <div class="sub" id="skyNow" style="margin:4px 0 12px"></div>
    <form id="skyForm">
    <label><span>Time of day (hours, 0–24)</span><input name="time" type="number" min="0" max="24" step="0.25" placeholder="Keep"></label>
    <label><span>Weather</span><select name="weather"><option value="">Keep</option></select></label>
    <label><span>Length of a day (real minutes)</span><input name="dayMinutes" type="number" min="1" max="1440" placeholder="Keep"></label>
    <label class="check"><input type="checkbox" name="lock"> Lock the weather</label>
    <button class="b p" style="width:100%">Apply</button></form></div>
  <div class="card"><h3>Saves and backups</h3>
    <p class="sub" id="storeNote"></p>
    <div class="row" style="margin-bottom:12px"><button class="b" id="saveNow2">Save now</button><button class="b" id="backup">Download backup</button></div>
    <label><span>Restore a backup (players are sent to the server list first)</span><input type="file" id="restoreFile" accept=".json,application/json"></label>
    <button class="b r" id="restore" style="width:100%">Restore</button></div>
</div></section>
<section id="bans"><div id="banTable"></div>
  <h2>Ban someone who is offline</h2>
  <p class="note">Bans need the player's account id (shown in the Players tab while they are online).</p>
  <form id="banForm" class="row"><input name="user" placeholder="Account id"><input name="reason" placeholder="Reason (optional)" maxlength="120">
  <select name="minutes" class="fit"><option value="0">For good</option><option value="60">1 hour</option><option value="1440">1 day</option><option value="10080">7 days</option></select>
  <button class="b r fit">Ban</button></form>
</section>
</main></div>
<div id="toast"></div>
<script>
const $=(s,r=document)=>r.querySelector(s),$$=(s,r=document)=>[...r.querySelectorAll(s)];
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
let S=null,tab="overview",logAfter=0,settingsLoaded=false;
function toast(t,bad){const e=$("#toast");e.textContent=t;e.style.color=bad?"var(--bad)":"";e.style.display="block";clearTimeout(toast.t);toast.t=setTimeout(()=>e.style.display="none",3200)}
async function call(path,body){
  const r=await fetch("/admin/"+path,body===undefined?{credentials:"same-origin"}:{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json","x-dashboard":"1"},body:JSON.stringify(body)});
  if(r.status===401&&path.startsWith("api/")){show(false);throw new Error("signed out")}
  const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||("Error "+r.status));return j}
async function act(path,body){try{const j=await call("api/"+path,body);toast(j.msg||"Done.");refresh();return j}catch(e){if(e.message!=="signed out")toast(e.message,true)}}
function show(on){$("#login").hidden=on;$("#app").hidden=!on}
const dur=ms=>{const s=Math.floor(ms/1000),d=Math.floor(s/86400),h=Math.floor(s%86400/3600),m=Math.floor(s%3600/60);return d?d+"d "+h+"h":h?h+"h "+m+"m":m+"m "+(s%60)+"s"};
const mb=b=>(b/1048576).toFixed(0)+" MB";const ago=t=>t?dur(Date.now()-t):"";
function stat(t,v,s){return '<div class="card"><h3>'+esc(t)+'</h3><div class="big">'+esc(v)+'</div><div class="sub">'+esc(s||"")+'</div></div>'}
function render(){
  const w=S.worlds[0]||{};$("#title").textContent=(S.settings?.name||w.name||"Server");
  const L=S.listing||{};const good=!S.hosting||L.state==="listed";$("#dot").style.background=good?"var(--ok)":L.state==="error"?"var(--bad)":"var(--warn)";
  $("#headSub").textContent=(S.hosting?"Player-hosted":"Main server")+" · up "+dur(S.uptime);
  const players=S.worlds.reduce((a,x)=>a+x.players,0),max=S.worlds.reduce((a,x)=>a+x.max,0);
  $("#stats").innerHTML=stat("Players",players+" / "+max,S.online+" connected")+stat("Uptime",dur(S.uptime),new Date(S.started).toLocaleString())
   +stat("Memory",mb(S.memory.rss),"server · "+mb(S.memory.total-S.memory.free)+" of "+mb(S.memory.total)+" used on the machine")
   +stat("CPU load",S.load[0].toFixed(2),S.cpus+" cores · "+S.platform)+stat("Saves",{files:"Files",supabase:"Supabase",memory:"Memory only"}[S.store],S.dataDir||"")
   +stat("Version","Protocol "+S.protocol,"Node "+S.node);
  $("#listing").innerHTML=!S.hosting?'<span class="sub">This is the main server; it keeps the list.</span>':
    ({listed:'<span class="tag ok">Listed</span> Players can find it in the server list'+(L.id?' as <code>'+esc(L.id)+'</code>':''),
      unlisted:'<span class="tag">Hidden</span> Not in the server list (turn it on in Settings)',
      starting:'<span class="tag warn">Starting</span> Announcing to the server list…',
      error:'<span class="tag bad">Problem</span> '+esc(L.error)}[L.state]||esc(L.state))+'<div class="sub" style="margin-top:6px">'+esc(L.url||"No public address set")+(L.detected?' (detected)':'')+' → '+esc(L.master)+(L.at?' · checked '+ago(L.at)+' ago':'')+'</div>';
  const MAPN={city:"City",flat:"Green flats",voxel:"Voxel land"};$("#worlds").innerHTML='<table><tr><th>World</th><th>Map</th><th>Players</th><th>Access</th><th>PvP</th><th>Dropped items</th><th>Owner</th></tr>'+S.worlds.map(x=>'<tr><td>'+esc(x.name)+'<span class="tag">'+esc(x.id)+'</span>'+(x.locked?'<span class="tag warn">password</span>':'')+'</td><td>'+esc(MAPN[x.map]||"City")+'</td><td>'+x.players+' / '+x.max+'</td><td>'+esc(x.access)+'</td><td>'+(x.pvp?"On":"Off")+'</td><td>'+(x.drops==="save"?"Saved":x.drops==="destroy"?"Destroyed":"Gone after "+(x.dropMinutes||30)+" min")+'</td><td>'+esc(x.ownerName||"—")+'</td></tr>').join("")+'</table>';
  if(S.restart.length)$("#setNote").innerHTML='<span class="tag warn">Restart needed</span> for '+S.restart.map(esc).join(", ");else $("#setNote").textContent="";
  const sk=S.sky;if(sk){const h=Math.floor(sk.base/3600)||0;$("#skyNow").textContent="Weather: "+sk.weather+(sk.locked?" (locked)":"")}
  $("#storeNote").textContent={files:"Builds, world edits and bans are saved to "+S.dataDir+"/worlds every few seconds.",supabase:"Saved to Supabase.",memory:"Saved in memory only: they are lost when the server stops."}[S.store];
  $("#restore").disabled=S.store!=="files";
  if(!settingsLoaded&&S.settings){settingsLoaded=true;const f=$("#setForm"),s=S.settings;
    f.name.value=s.name;f.max.value=s.max;f.max.max=s.roomLimit;f.pvp.checked=s.pvp;f.listed.checked=s.listed;f.motd.value=s.motd;f.owner.value=s.owner;f.region.value=s.region;
    f.publicUrl.value=s.publicUrl;f.createForAll.checked=s.createForAll;f.buildForAll.checked=s.buildForAll;f.afkMinutes.value=s.afkMinutes;f.map.value=s.map;f.drops.value=s.drops;f.dropMinutes.value=s.dropMinutes;dropRow();
    f.password.placeholder=s.hasPassword?"Leave empty to keep it":"No password";}
  if(!S.settings)$('[data-t="settings"]').style.display="none";
  const sel=$("#skyForm").weather;if(sel.options.length<2)for(const x of S.weathers)sel.add(new Option(x,x));
}
async function players(){
  const {players:P}=await call("api/players");
  $("#playerTable").innerHTML=P.length?'<table><tr><th>Player</th><th>World</th><th>Ping</th><th>Position</th><th>Here for</th><th></th></tr>'+P.map(p=>'<tr><td><b>'+esc(p.name)+'</b>'+(p.username?' <span class="sub">@'+esc(p.username)+'</span>':'')+(p.role!=="player"?'<span class="tag warn">'+esc(p.role)+'</span>':'')+(p.guest?'<span class="tag">guest</span>':'')+(p.owner?'<span class="tag ok">owner</span>':'')+'<div class="sub">'+esc(p.user)+'</div></td><td>'+esc(p.serverName)+'</td><td>'+(p.ms?p.ms+" ms":"—")+'</td><td class="sub">'+[p.x,p.y,p.z].map(v=>Math.round(v)).join(", ")+'</td><td>'+ago(p.since)+'</td><td style="white-space:nowrap;text-align:right"><button class="b" data-msg="'+esc(p.user)+'" data-name="'+esc(p.name)+'">Message</button> <button class="b" data-kick="'+esc(p.id)+'" data-s="'+esc(p.server)+'">Kick</button> <button class="b r" data-ban="'+esc(p.id)+'" data-s="'+esc(p.server)+'" data-name="'+esc(p.name)+'">Ban</button></td></tr>').join("")+'</table>':'<div class="card empty">Nobody is playing right now.</div>';
}
async function bans(){
  const b=await call("api/bans");
  $("#banTable").innerHTML=b.bans.length?'<table><tr><th>Player</th><th>Until</th><th>Reason</th><th>By</th><th></th></tr>'+b.bans.map(x=>'<tr><td>'+esc(x.name||"—")+'<div class="sub">'+esc(x.user)+'</div></td><td>'+(x.until?new Date(x.until).toLocaleString():"For good")+'</td><td>'+esc(x.reason||"—")+'</td><td>'+esc(x.by||"—")+'</td><td style="text-align:right"><button class="b" data-unban="'+esc(x.user)+'">Unban</button></td></tr>').join("")+'</table>':'<div class="card empty">Nobody is banned.</div>';
}
async function logs(){
  const {lines}=await call("api/logs?after="+logAfter);if(!lines.length)return;const box=$("#log"),atEnd=box.scrollTop+box.clientHeight>=box.scrollHeight-30;
  for(const l of lines){logAfter=l.n;const d=document.createElement("div");d.className=l.level;d.innerHTML='<time>'+new Date(l.at).toLocaleTimeString()+'</time>'+esc(l.text);box.appendChild(d)}
  while(box.childElementCount>1500)box.firstChild.remove();if($("#follow").checked||atEnd)box.scrollTop=box.scrollHeight;
}
async function refresh(){try{S=await call("api/status");render();if(tab==="players")await players();if(tab==="bans")await bans();if(tab==="console")await logs()}catch(e){if(e.message!=="signed out")$("#dot").style.background="var(--bad)"}}
$("#tabs").onclick=e=>{const t=e.target.dataset.t;if(!t)return;tab=t;$$("#tabs button").forEach(b=>b.classList.toggle("on",b.dataset.t===t));$$("main section").forEach(s=>s.classList.toggle("on",s.id===t));refresh()};
document.addEventListener("click",async e=>{const d=e.target.dataset;if(!d)return;
  if(d.kick){if(confirm("Kick this player? They can come back."))await act("kick",{server:d.s,id:d.kick});players()}
  if(d.ban){const why=prompt("Ban "+d.name+" for good? Reason (optional):","");if(why!==null)await act("kick",{server:d.s,id:d.ban,ban:true,minutes:0,reason:why});players()}
  if(d.msg){const t=prompt("Message to "+d.name+":");if(t)act("say",{to:d.msg,text:t})}
  if(d.unban){await act("unban",{user:d.unban});bans()}});
$("#loginForm").onsubmit=async e=>{e.preventDefault();try{await call("login",{token:$("#key").value});$("#loginErr").textContent="";show(true);settingsLoaded=false;refresh()}catch(err){$("#loginErr").textContent=err.message}};
$("#logout").onclick=async()=>{await call("logout",{}).catch(()=>{});show(false)};
$("#sayForm").onsubmit=async e=>{e.preventDefault();const t=$("#sayText").value.trim();if(t&&await act("say",{text:t}))$("#sayText").value=""};
$("#setForm").onsubmit=async e=>{e.preventDefault();const f=e.target,s=S.settings,b={};
  const put=(k,v,old)=>{if(v!==old)b[k]=v};put("name",f.name.value.trim(),s.name);put("max",Number(f.max.value),s.max);put("pvp",f.pvp.checked,s.pvp);put("listed",f.listed.checked,s.listed);
  put("motd",f.motd.value.trim(),s.motd);put("owner",f.owner.value.trim(),s.owner);put("region",f.region.value.trim(),s.region);put("publicUrl",f.publicUrl.value.trim(),s.publicUrl);
  put("createForAll",f.createForAll.checked,s.createForAll);put("buildForAll",f.buildForAll.checked,s.buildForAll);put("afkMinutes",Number(f.afkMinutes.value),s.afkMinutes);put("map",f.map.value,s.map);
  put("drops",f.drops.value,s.drops);if(f.drops.value!=="save")put("dropMinutes",Number(f.dropMinutes.value),s.dropMinutes);
  if(f.clearPassword.checked)b.clearPassword=true;else if(f.password.value)b.password=f.password.value;
  if(!Object.keys(b).length)return toast("Nothing changed.");if(await act("settings",b)){f.password.value="";f.clearPassword.checked=false;settingsLoaded=false}};
function dropRow(){const f=$("#setForm");$("#dropMinutesRow").style.display=f.drops.value==="save"?"none":""}
$("#setForm").drops.onchange=dropRow;
$("#skyForm").onsubmit=e=>{e.preventDefault();const f=e.target,b={lock:f.lock.checked};if(f.time.value!=="")b.time=Number(f.time.value);if(f.weather.value)b.weather=f.weather.value;if(f.dayMinutes.value!=="")b.dayMinutes=Number(f.dayMinutes.value);act("sky",b)};
$("#saveNow").onclick=$("#saveNow2").onclick=()=>act("save",{});
$("#restart").onclick=async()=>{if(!confirm("Restart the server? Players are reconnected after a few seconds."))return;await act("restart",{});const wait=setInterval(async()=>{try{await call("api/status");clearInterval(wait);toast("The server is back.");settingsLoaded=false;refresh()}catch{}},2000)};
$("#backup").onclick=()=>{location.href="/admin/api/backup"};
$("#restore").onclick=async()=>{const file=$("#restoreFile").files[0];if(!file)return toast("Pick a backup file first.",true);
  let data;try{data=JSON.parse(await file.text())}catch{return toast("That file isn't a backup.",true)}
  if(!Array.isArray(data.items))return toast("That file isn't a world backup.",true);
  if(confirm("Replace this world with the backup from "+(data.saved||"?")+" ("+data.items.length+" objects)? Everyone in it goes back to the server list."))act("restore",{items:data.items})};
$("#banForm").onsubmit=async e=>{e.preventDefault();const f=e.target;if(!f.user.value.trim())return;await act("kick",{user:f.user.value.trim(),ban:true,minutes:Number(f.minutes.value),reason:f.reason.value});f.reset();bans()};
(async()=>{const h=new URLSearchParams(location.hash.slice(1)).get("key");if(h){history.replaceState(null,"",location.pathname);try{await call("login",{token:h})}catch{}}
try{await call("api/status");show(true);refresh()}catch{show(false)}setInterval(()=>{if(!$("#app").hidden)refresh()},3000)})();
</script></body></html>`;
