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
//   GET  /admin/api/loading?server= | loading/picture?server=&id=   the server's loading screen (loading.js)
//   POST /admin/api/loading {server, config} | loading/upload {server, name, data (base64)}
//        loading/drop {server, id} | loading/reset {server}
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
import { SETTINGS, settings, saveSettings, logsAfter, DATA_DIR, validWorldItems } from "./dedicated.js";
import { STYLES, LOADING_LIMITS, pictureBytes } from "./loading.js";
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
  const { servers, byUser, perms, sky, placed, play, loading, progress, community, local, info, broadcast, notice, leaveServer,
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
        seed: process.env.HOST_SEED || "", seedNow: w?.seed || 0,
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
    if (m.seed !== undefined) {
      const t = String(m.seed ?? "").trim();
      const n = Number(t);
      if (t && !(/^\d{1,10}$/.test(t) && n >= 1 && n <= 2147483647)) problems.push("The world seed is a whole number from 1 to 2147483647 (empty = the default world, 1931).");
      else patch.HOST_SEED = t;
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

  const unsaved = { ok: false, error: "Some world changes are still waiting to be saved. Please retry." };

  async function saveNow() {
    await play.saveAll?.().catch(() => {});
    await progress.saveAll?.().catch(() => {});
    if (!await placed.flushAll({ attempts: 3 })) return unsaved;
    console.log("Dashboard: saved everything");
    return { ok: true, msg: "Saved." };
  }

  async function backup(world) {
    if (!world) return null;
    await placed.ready(world);
    if (!await placed.flushAll({ attempts: 3 })) return unsaved;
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
    if (!validWorldItems(m.items) || m.items.length > 50_000) return { ok: false, error: "That isn't a world backup." };
    for (const c of [...world.players.values()]) leaveServer(c, "The server is loading a saved world. Join again in a moment.", "closed");
    if (!await placed.flushAll({ attempts: 3 })) return unsaved;
    const n = await local.restore(placed.keyOf(world), m.items);
    world.placed?.clear();
    world.placedLoaded = false;
    await placed.ready(world);
    console.log(`Dashboard restored ${n} saved objects into ${world.name}`);
    return { ok: true, msg: `Restored ${n} objects.` };
  }

  // ---------------- Loading screen (loading.js) ----------------

  async function loadingGet(world) {
    if (!world || !loading) return { ok: false, error: "No world is running." };
    await placed.ready(world);
    return { ok: true, server: world.id, name: world.name, config: loading.config(world), pictures: loading.pictureList(world),
             sounds: loading.soundList(world), styles: STYLES, limits: { pictures: LOADING_LIMITS.pictures, slides: LOADING_LIMITS.slides,
             bytes: LOADING_LIMITS.pictureBytes, side: LOADING_LIMITS.pictureSide, tips: LOADING_LIMITS.tips } };
  }
  async function loadingSet(m) {
    const world = worldOf(m.server);
    if (!world || !loading) return { ok: false, error: "No world is running." };
    await placed.ready(world);
    loading.set(world, m.config);
    console.log("Dashboard: loading screen changed");
    return { ok: true, msg: "Loading screen saved. Players see it the next time they join." };
  }
  async function loadingUpload(m) {
    const world = worldOf(m.server);
    if (!world || !loading) return { ok: false, error: "No world is running." };
    if (typeof m.data !== "string" || !/^[A-Za-z0-9+/=]+$/.test(m.data)) return { ok: false, error: "That isn't a picture." };
    await placed.ready(world);
    const out = loading.addPicture(world, Buffer.from(m.data, "base64"), cleanText(m.name, 32) || "Picture", CONSOLE.user);
    if (out.error) return { ok: false, error: out.error };
    loading.set(world, {});   // tells the players in game (editors get the new picture list)
    return { ok: true, id: out.id, msg: out.existed ? "That picture is already there." : "Picture added." };
  }
  async function loadingDrop(m) {
    const world = worldOf(m.server);
    if (!world || !loading) return { ok: false, error: "No world is running." };
    await placed.ready(world);
    if (!loading.dropPicture(world, m.id)) return { ok: false, error: "That picture is already gone." };
    loading.set(world, {});
    return { ok: true, msg: "Picture removed." };
  }
  async function loadingPicture(res, world, id) {
    if (!world || typeof id !== "string" || !/^l[0-9a-f]{16}$/.test(id)) return json(res, 404, { error: "Not found." });
    await placed.ready(world);
    const rec = placed.get(world, id);
    const buf = rec ? pictureBytes(placed, world, rec) : null;
    if (!buf) return json(res, 404, { error: "Not found." });
    const png = buf[0] === 0x89;
    res.writeHead(200, { "content-type": png ? "image/png" : "image/jpeg", "content-length": buf.length, "cache-control": "private, max-age=86400" });
    res.end(buf);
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
        if (b === unsaved) return json(res, 503, unsaved);
        if (!b) return json(res, 404, { error: "No world is running." });
        const file = `openworld-${(b.server || "world").replace(/[^A-Za-z0-9_-]+/g, "-")}-${b.saved.slice(0, 10)}.json`;
        return json(res, 200, b, { "content-disposition": `attachment; filename="${file}"` });
      }
      case "GET loading": { const out = await loadingGet(worldOf(query.get("server"))); return json(res, out.ok ? 200 : 404, out); }
      case "GET loading/picture": return loadingPicture(res, worldOf(query.get("server")), query.get("id"));
      case "POST loading/reset": {
        const world = worldOf(query.get("server"));
        if (!world || !loading) return json(res, 404, { error: "No world is running." });
        await placed.ready(world);
        loading.reset(world);
        return json(res, 200, { ok: true, msg: "Back to the game's own loading screen." });
      }
      case "POST save": {
        const saved = await saveNow();
        return json(res, saved.ok ? 200 : 503, saved);
      }
      case "POST stop":   // save, then stop for good (the tray app quits too; systemd leaves it stopped)
        console.log("Dashboard: stopping");
        json(res, 200, { ok: true, msg: "Stopping." });
        setTimeout(() => shutdown("The server is shutting down.", 3), 200);   // exit 3: stay stopped
        return;
      case "POST restart":
        console.log("Dashboard: restarting");
        json(res, 200, { ok: true, msg: "Restarting. The page reconnects by itself." });
        setTimeout(() => shutdown("The server is restarting. You will be reconnected in a moment."), 200);
        return;
    }
    const m = await readBody(req, path === "restore" ? 32 * 1024 * 1024 : path === "loading/upload" ? 600 * 1024 : 16 * 1024);
    if (!m || typeof m !== "object") return json(res, 400, { error: "Bad request." });
    let out;
    switch (`${req.method} ${path}`) {
      case "POST kick": out = await kick(m); break;
      case "POST unban": out = await unban(m); break;
      case "POST say": out = say(m); break;
      case "POST settings": out = changeSettings(m); break;
      case "POST sky": out = await skySet(m); break;
      case "POST restore": out = await restore(m); break;
      case "POST loading": out = await loadingSet(m); break;
      case "POST loading/upload": out = await loadingUpload(m); break;
      case "POST loading/drop": out = await loadingDrop(m); break;
      default: return json(res, 404, { error: "Unknown call." });
    }
    json(res, out.ok ? 200 : out === unsaved ? 503 : 400, out);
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
.styles{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:12px}.styles button{text-align:left;padding:9px 10px;line-height:1.3}
.styles button.on{border-color:var(--acc);background:#1b2433}.styles small{display:block;color:var(--dim);font-size:11.5px}
.pics{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;margin:8px 0 12px}
.pic{background:#0f1218;border:1px solid var(--line);border-radius:9px;overflow:hidden}.pic img{width:100%;aspect-ratio:16/9;object-fit:cover;display:block;background:#000}
.pic .in{padding:7px 8px}.pic .in input{padding:4px 6px;font-size:12.5px;margin:4px 0}.pic .bar{display:flex;gap:4px;flex-wrap:wrap}.pic .bar button{padding:3px 7px;font-size:12px}
.pic.used{border-color:var(--acc)}.prev{position:relative;aspect-ratio:16/9;border-radius:9px;overflow:hidden;background:#06070a;color:#e9e4da;font-family:Segoe UI,system-ui,sans-serif;border:1px solid var(--line)}
.prev *{position:absolute;margin:0}.prev .bg{inset:0;background-size:cover;background-position:center;transition:opacity .8s}.prev .shade{inset:0}
.prev .t{font-size:clamp(14px,3.2vw,30px);font-weight:300;letter-spacing:.02em}.prev .s{font-size:clamp(9px,1.2vw,13px);opacity:.75}
.prev .m{font-size:clamp(8px,1vw,12px);opacity:.8;white-space:pre-wrap;line-height:1.4}.prev .tip{font-size:clamp(8px,1vw,12px);opacity:.6}
.prev .track{height:3px;background:rgba(255,255,255,.14);border-radius:2px;overflow:hidden}.prev .fill{left:0;top:0;bottom:0;width:62%}
.prev .logo{object-fit:contain}.prev .box{background:rgba(10,11,13,.82)}.prev .lb{left:0;right:0;height:12%;background:#000}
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
<button data-t="settings">Settings</button><button data-t="world">World</button><button data-t="loading">Loading screen</button><button data-t="bans">Bans</button></nav>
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
    <label><span>World seed <span class="tag warn">restart</span></span><span style="display:flex;gap:6px"><input name="seed" inputmode="numeric" maxlength="10" placeholder="Default world (1931)" style="flex:1"><button type="button" class="b" id="seedRandom">Random</button></span></label>
    <p class="note">The same seed always builds the same city. A new seed is a different city: world edits made on the old one won't line up. <span id="seedNow"></span></p>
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
<section id="loading"><div class="two">
  <div>
    <div class="card"><h3>Layout</h3><div class="styles" id="ldStyles"></div>
      <form id="ldForm">
      <label><span>Title (empty = the server's name)</span><input name="title" maxlength="40"></label>
      <label><span>Subtitle</span><input name="subtitle" maxlength="80"></label>
      <label><span>Message (rules, news, a welcome; shown on Split and Classic)</span><textarea name="message" maxlength="600" rows="4"></textarea></label>
      <label><span>Tips, one per line (shown one at a time)</span><textarea name="tips" rows="4"></textarea></label>
      <div class="row"><label><span>Accent</span><input name="accent" type="color"></label><label><span>Background</span><input name="background" type="color"></label><label><span>Text</span><input name="text" type="color"></label></div>
      <label class="check"><input type="checkbox" name="useColours"> Use these colours (off = the game's own)</label>
      <div class="row"><label><span>Darken pictures</span><input name="dim" type="range" min="0" max="0.9" step="0.05"></label><label><span>Seconds per slide</span><input name="slideSeconds" type="number" min="3" max="30"></label></div>
      <div class="row"><label><span>Music (an imported sound, loops)</span><select name="music"><option value="">None</option></select></label><label><span>Music volume</span><input name="volume" type="range" min="0" max="1" step="0.05"></label></div>
      <label><span>Show the screen for at least (seconds, 0–10)</span><input name="minSeconds" type="number" min="0" max="10" step="0.5"></label>
      <label class="check"><input type="checkbox" name="showTips"> Show tips</label>
      <label class="check"><input type="checkbox" name="showName"> Show the server's name</label>
      <div class="row"><button class="b p">Save loading screen</button><button type="button" class="b r fit" id="ldReset">Reset</button></div>
      </form></div>
  </div>
  <div>
    <div class="card"><h3>Preview</h3><div class="prev" id="ldPrev"></div><p class="note" style="margin:8px 0 0">Roughly how it looks in game while joining.</p></div>
    <div class="card" style="margin-top:12px"><h3>Pictures</h3>
      <p class="note" id="ldPicNote" style="margin:4px 0 8px"></p>
      <input type="file" id="ldFile" accept="image/png,image/jpeg" multiple>
      <div class="pics" id="ldPics"></div></div>
  </div>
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
  const MAPN={city:"City",flat:"Green flats",voxel:"Voxel land"};$("#worlds").innerHTML='<table><tr><th>World</th><th>Map</th><th>Seed</th><th>Players</th><th>Access</th><th>PvP</th><th>Dropped items</th><th>Owner</th></tr>'+S.worlds.map(x=>'<tr><td>'+esc(x.name)+'<span class="tag">'+esc(x.id)+'</span>'+(x.locked?'<span class="tag warn">password</span>':'')+'</td><td>'+esc(MAPN[x.map]||"City")+'</td><td>'+(x.seed||1931)+'</td><td>'+x.players+' / '+x.max+'</td><td>'+esc(x.access)+'</td><td>'+(x.pvp?"On":"Off")+'</td><td>'+(x.drops==="save"?"Saved":x.drops==="destroy"?"Destroyed":"Gone after "+(x.dropMinutes||30)+" min")+'</td><td>'+esc(x.ownerName||"—")+'</td></tr>').join("")+'</table>';
  if(S.restart.length)$("#setNote").innerHTML='<span class="tag warn">Restart needed</span> for '+S.restart.map(esc).join(", ");else $("#setNote").textContent="";
  const sk=S.sky;if(sk){const h=Math.floor(sk.base/3600)||0;$("#skyNow").textContent="Weather: "+sk.weather+(sk.locked?" (locked)":"")}
  $("#storeNote").textContent={files:"Builds, world edits and bans are saved to "+S.dataDir+"/worlds every few seconds.",supabase:"Saved to Supabase.",memory:"Saved in memory only: they are lost when the server stops."}[S.store];
  $("#restore").disabled=S.store!=="files";
  if(!settingsLoaded&&S.settings){settingsLoaded=true;const f=$("#setForm"),s=S.settings;
    f.name.value=s.name;f.max.value=s.max;f.max.max=s.roomLimit;f.pvp.checked=s.pvp;f.listed.checked=s.listed;f.motd.value=s.motd;f.owner.value=s.owner;f.region.value=s.region;
    f.publicUrl.value=s.publicUrl;f.createForAll.checked=s.createForAll;f.buildForAll.checked=s.buildForAll;f.afkMinutes.value=s.afkMinutes;f.map.value=s.map;f.seed.value=s.seed;$("#seedNow").textContent=s.seedNow?"Running now: "+s.seedNow+".":"";f.drops.value=s.drops;f.dropMinutes.value=s.dropMinutes;dropRow();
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
async function refresh(){try{S=await call("api/status");render();if(tab==="loading"&&!LD)await loadingLoad();if(tab==="players")await players();if(tab==="bans")await bans();if(tab==="console")await logs()}catch(e){if(e.message!=="signed out")$("#dot").style.background="var(--bad)"}}
$("#tabs").onclick=e=>{const t=e.target.dataset.t;if(!t)return;tab=t;$$("#tabs button").forEach(b=>b.classList.toggle("on",b.dataset.t===t));$$("main section").forEach(s=>s.classList.toggle("on",s.id===t));refresh()};
document.addEventListener("click",async e=>{const d=e.target.dataset;if(!d)return;
  if(d.kick){if(confirm("Kick this player? They can come back."))await act("kick",{server:d.s,id:d.kick});players()}
  if(d.ban){const why=prompt("Ban "+d.name+" for good? Reason (optional):","");if(why!==null)await act("kick",{server:d.s,id:d.ban,ban:true,minutes:0,reason:why});players()}
  if(d.msg){const t=prompt("Message to "+d.name+":");if(t)act("say",{to:d.msg,text:t})}
  if(d.unban){await act("unban",{user:d.unban});bans()}});
$("#loginForm").onsubmit=async e=>{e.preventDefault();try{await call("login",{token:$("#key").value});$("#loginErr").textContent="";show(true);settingsLoaded=false;refresh()}catch(err){$("#loginErr").textContent=err.message}};
$("#logout").onclick=async()=>{await call("logout",{}).catch(()=>{});show(false)};
$("#sayForm").onsubmit=async e=>{e.preventDefault();const t=$("#sayText").value.trim();if(t&&await act("say",{text:t}))$("#sayText").value=""};
$("#seedRandom").onclick=()=>{$("#setForm").seed.value=String(1+Math.floor(Math.random()*2147483646))};
$("#setForm").onsubmit=async e=>{e.preventDefault();const f=e.target,s=S.settings,b={};
  const put=(k,v,old)=>{if(v!==old)b[k]=v};put("name",f.name.value.trim(),s.name);put("max",Number(f.max.value),s.max);put("pvp",f.pvp.checked,s.pvp);put("listed",f.listed.checked,s.listed);
  put("motd",f.motd.value.trim(),s.motd);put("owner",f.owner.value.trim(),s.owner);put("region",f.region.value.trim(),s.region);put("publicUrl",f.publicUrl.value.trim(),s.publicUrl);
  put("createForAll",f.createForAll.checked,s.createForAll);put("buildForAll",f.buildForAll.checked,s.buildForAll);put("afkMinutes",Number(f.afkMinutes.value),s.afkMinutes);put("map",f.map.value,s.map);put("seed",f.seed.value.trim(),s.seed);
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
// ---- Loading screen ----
const LDS={classic:["Classic","The game's centred screen"],picture:["Picture","One full-screen picture"],slideshow:["Slideshow","Pictures that fade and zoom"],split:["Split","Picture left, message right"],cinematic:["Cinematic","Letterbox, big title"],minimal:["Minimal","Plain colour, thin bar"]};
let LD=null,ldSlide=0;
async function loadingLoad(){try{LD=await call("api/loading");ldFill()}catch(e){if(e.message!=="signed out")toast(e.message,true)}}
function ldFill(){const c=LD.config,f=$("#ldForm");f.title.value=c.title;f.subtitle.value=c.subtitle;f.message.value=c.message;f.tips.value=c.tips.join("\\n");
  f.useColours.checked=!!(c.accent||c.background||c.text);f.accent.value=c.accent||"#c9b48a";f.background.value=c.background||"#0b0c0e";f.text.value=c.text||"#ece7dc";
  f.dim.value=c.dim;f.slideSeconds.value=c.slideSeconds;f.volume.value=c.volume;f.minSeconds.value=c.minSeconds;f.showTips.checked=c.showTips;f.showName.checked=c.showName;
  const sel=f.music;sel.length=1;for(const x of LD.sounds)sel.add(new Option(x.name,"snd:"+x.id));sel.value=c.music;ldStyles();ldPics();ldPreview()}
function ldConfig(){const f=$("#ldForm"),c=LD.config,u=f.useColours.checked;
  return {...c,title:f.title.value,subtitle:f.subtitle.value,message:f.message.value,tips:f.tips.value.split("\\n").map(t=>t.trim()).filter(Boolean),
   accent:u?f.accent.value:"",background:u?f.background.value:"",text:u?f.text.value:"",dim:Number(f.dim.value),slideSeconds:Number(f.slideSeconds.value)||7,
   music:f.music.value,volume:Number(f.volume.value),minSeconds:Number(f.minSeconds.value)||0,showTips:f.showTips.checked,showName:f.showName.checked}}
function ldStyles(){$("#ldStyles").innerHTML=LD.styles.map(s=>'<button type="button" class="b'+(LD.config.style===s?" on":"")+'" data-ldstyle="'+s+'">'+esc(LDS[s][0])+'<small>'+esc(LDS[s][1])+'</small></button>').join("")}
const ldImg=id=>"/admin/api/loading/picture?server="+encodeURIComponent(LD.server)+"&id="+id;
function ldPics(){const c=LD.config,used=new Set(c.pictures.map(p=>p.id));
  $("#ldPicNote").textContent=LD.pictures.length+" of "+LD.limits.pictures+" kept · up to "+LD.limits.slides+" in the slideshow · pictures are shrunk to fit 1920×1080 and "+Math.round(LD.limits.bytes/1024)+" KB";
  $("#ldPics").innerHTML=LD.pictures.map(p=>{const i=c.pictures.findIndex(x=>x.id===p.id),cap=i>=0?c.pictures[i].caption:"";return '<div class="pic'+(i>=0?" used":"")+'"><img src="'+ldImg(p.id)+'" alt=""><div class="in"><div class="sub">'+esc(p.name)+' · '+p.w+'×'+p.h+(c.logo===p.id?' · <b>logo</b>':'')+'</div>'
   +(i>=0?'<input placeholder="Caption (slideshow)" maxlength="80" value="'+esc(cap)+'" data-ldcap="'+p.id+'">':'')
   +'<div class="bar"><button type="button" class="b" data-ldshow="'+p.id+'">'+(i>=0?"Shown "+(i+1):"Show")+'</button>'+(i>0?'<button type="button" class="b" data-ldup="'+p.id+'">↑</button>':'')
   +'<button type="button" class="b" data-ldlogo="'+p.id+'">'+(c.logo===p.id?"No logo":"Logo")+'</button><button type="button" class="b r" data-lddrop="'+p.id+'">Remove</button></div></div></div>'}).join("")||'<div class="sub">No pictures yet.</div>'}
function ldPreview(){if(!LD)return;const c=ldConfig(),st=LD.config.style,box=$("#ldPrev"),acc=c.accent||"#c9b48a",bg=c.background||"#0b0c0e",tx=c.text||"#ece7dc";
  const pics=LD.config.pictures,pic=pics.length?pics[ldSlide%pics.length]:null,title=esc(c.title||LD.name),tip=c.showTips&&c.tips.length?esc(c.tips[0]):"",dim="rgba(0,0,0,"+c.dim+")";
  const bgEl=pic&&st!=="minimal"&&st!=="classic"?'<div class="bg" style="background-image:url(\\''+ldImg(pic.id)+'\\')'+(st==="split"?';right:38%':'')+'"></div><div class="shade" style="background:linear-gradient(transparent 40%,'+dim+'),'+dim+(st==="split"?';right:38%':'')+'"></div>':'';
  const logo=c.logo?'<img class="logo" src="'+ldImg(c.logo)+'" style="WHERE">':"";let h='<div class="bg" style="background:'+bg+'"></div>'+bgEl;
  const bar=(css)=>'<div class="track" style="'+css+'"><div class="fill" style="background:'+acc+'"></div></div>';
  if(st==="classic")h+=(logo?logo.replace("WHERE","left:44%;width:12%;top:14%;height:16%"):'<div style="left:48.5%;top:30%;width:3%;aspect-ratio:1;border:2px solid '+acc+'33;border-top-color:'+acc+';border-radius:50%"></div>')+'<div class="t" style="left:0;right:0;top:40%;text-align:center;color:'+tx+'">'+title+'</div><div class="s" style="left:0;right:0;top:53%;text-align:center;color:'+tx+'">'+esc(c.subtitle||"Downloading server content")+'</div>'+bar("left:25%;right:25%;top:63%")+(tip?'<div class="tip" style="left:6%;right:6%;bottom:8%;text-align:center;color:'+tx+'">Tip: '+tip+'</div>':'');
  else if(st==="picture"||st==="slideshow")h+=(logo?logo.replace("WHERE","left:5%;top:7%;width:14%;height:14%"):'')+'<div class="t" style="left:5%;bottom:24%;color:'+tx+'">'+title+'</div><div class="s" style="left:5%;bottom:18%;color:'+tx+'">'+esc(st==="slideshow"&&pic&&pic.caption?pic.caption:c.subtitle)+'</div>'+bar("left:5%;right:5%;bottom:11%")+(tip?'<div class="tip" style="left:5%;right:30%;bottom:4%;color:'+tx+'">'+tip+'</div>':'')+'<div class="tip" style="right:5%;bottom:4%;color:'+tx+'">62%</div>';
  else if(st==="split")h+='<div class="box" style="left:62%;right:0;top:0;bottom:0;background:'+bg+'"></div>'+(logo?logo.replace("WHERE","left:66%;top:8%;width:12%;height:12%"):'')+'<div class="t" style="left:66%;right:4%;top:24%;color:'+tx+';font-size:clamp(12px,2.2vw,22px)">'+title+'</div><div class="s" style="left:66%;right:4%;top:36%;color:'+tx+'">'+esc(c.subtitle)+'</div><div class="m" style="left:66%;right:4%;top:44%;bottom:30%;overflow:hidden;color:'+tx+'">'+esc(c.message)+'</div>'+(tip?'<div class="tip" style="left:66%;right:4%;bottom:20%;color:'+tx+'">Tip: '+tip+'</div>':'')+bar("left:66%;right:4%;bottom:10%");
  else if(st==="cinematic")h+='<div class="lb" style="top:0"></div><div class="lb" style="bottom:0"></div>'+(logo?logo.replace("WHERE","left:43%;top:24%;width:14%;height:16%"):'')+'<div class="t" style="left:0;right:0;top:42%;text-align:center;color:'+tx+';font-size:clamp(18px,4.4vw,42px);letter-spacing:.12em">'+title.toUpperCase()+'</div><div class="s" style="left:0;right:0;top:57%;text-align:center;color:'+tx+'">'+esc(c.subtitle)+'</div>'+(tip?'<div class="tip" style="left:0;right:0;bottom:3.5%;text-align:center;color:'+tx+'">'+tip+'</div>':'')+bar("left:0;right:0;bottom:12%;height:2px");
  else h+=(logo?logo.replace("WHERE","left:5%;top:8%;width:8%;height:10%"):'')+'<div class="s" style="left:5%;bottom:9%;color:'+tx+';font-size:clamp(10px,1.5vw,16px);opacity:.9">'+title+'</div><div class="tip" style="right:5%;bottom:9%;color:'+tx+'">62%</div>'+bar("left:0;right:0;bottom:0;height:2px;border-radius:0");
  box.innerHTML=h}
setInterval(()=>{if(tab==="loading"&&LD&&LD.config.pictures.length>1&&(LD.config.style==="slideshow"||LD.config.style==="cinematic")){ldSlide++;ldPreview()}},3000);
$("#ldForm").oninput=()=>ldPreview();
$("#ldForm").onsubmit=async e=>{e.preventDefault();if(await act("loading",{server:LD.server,config:ldConfig()}))loadingLoad()};
$("#ldReset").onclick=async()=>{if(confirm("Go back to the game's own loading screen? Pictures stay on the server."))await act("loading/reset?server="+encodeURIComponent(LD.server),{});loadingLoad()};
async function ldSave(change){const c=ldConfig();change(c);LD.config=c;if(await act("loading",{server:LD.server,config:c}))loadingLoad()}
document.addEventListener("click",e=>{const d=e.target.dataset;if(!d||!LD)return;
  if(d.ldstyle){LD.config.style=d.ldstyle;ldStyles();ldPreview()}
  if(d.ldshow)ldSave(c=>{const i=c.pictures.findIndex(p=>p.id===d.ldshow);if(i>=0)c.pictures.splice(i,1);else if(c.pictures.length<LD.limits.slides)c.pictures.push({id:d.ldshow,caption:""});else toast("The slideshow can show "+LD.limits.slides+" pictures.",true)});
  if(d.ldup)ldSave(c=>{const i=c.pictures.findIndex(p=>p.id===d.ldup);if(i>0)[c.pictures[i-1],c.pictures[i]]=[c.pictures[i],c.pictures[i-1]]});
  if(d.ldlogo)ldSave(c=>{c.logo=c.logo===d.ldlogo?"":d.ldlogo});
  if(d.lddrop&&confirm("Remove this picture from the server?"))act("loading/drop",{server:LD.server,id:d.lddrop}).then(loadingLoad)});
document.addEventListener("change",e=>{const id=e.target.dataset&&e.target.dataset.ldcap;if(id&&LD)ldSave(c=>{const p=c.pictures.find(x=>x.id===id);if(p)p.caption=e.target.value})});
// Pictures are shrunk in the browser to fit 1920x1080 and the size limit, as JPEG (PNG kept when it already fits, for logos with see-through parts).
async function ldShrink(file){const img=await createImageBitmap(file);let w=img.width,h=img.height;const k=Math.min(1,1920/w,1080/h,LD.limits.side/w,LD.limits.side/h);w=Math.round(w*k);h=Math.round(h*k);
  if(k===1&&file.size<=LD.limits.bytes&&(file.type==="image/png"||file.type==="image/jpeg"))return new Uint8Array(await file.arrayBuffer());
  const cv=document.createElement("canvas");cv.width=w;cv.height=h;const g=cv.getContext("2d");
  if(file.type==="image/png"){g.drawImage(img,0,0,w,h);const b=await new Promise(r=>cv.toBlob(r,"image/png"));if(b.size<=LD.limits.bytes)return new Uint8Array(await b.arrayBuffer())}
  g.fillStyle="#000";g.fillRect(0,0,w,h);g.drawImage(img,0,0,w,h);
  for(let q=.88;q>.3;q-=.08){const b=await new Promise(r=>cv.toBlob(r,"image/jpeg",q));if(b.size<=LD.limits.bytes)return new Uint8Array(await b.arrayBuffer())}
  throw new Error("That picture is too detailed to fit. Try a smaller one.")}
const b64=u=>{let s="";for(let i=0;i<u.length;i+=32768)s+=String.fromCharCode.apply(null,u.subarray(i,i+32768));return btoa(s)};
$("#ldFile").onchange=async e=>{for(const file of e.target.files){try{const bytes=await ldShrink(file);await act("loading/upload",{server:LD.server,name:file.name.replace(/\\.[^.]+$/,"").slice(0,32),data:b64(bytes)})}catch(err){toast(err.message,true)}}e.target.value="";loadingLoad()};
$("#banForm").onsubmit=async e=>{e.preventDefault();const f=e.target;if(!f.user.value.trim())return;await act("kick",{user:f.user.value.trim(),ban:true,minutes:Number(f.minutes.value),reason:f.reason.value});f.reset();bans()};
(async()=>{const h=new URLSearchParams(location.hash.slice(1)).get("key");if(h){history.replaceState(null,"",location.pathname);try{await call("login",{token:h})}catch{}}
try{await call("api/status");show(true);refresh()}catch{show(false)}setInterval(()=>{if(!$("#app").hidden)refresh()},3000)})();
</script></body></html>`;
