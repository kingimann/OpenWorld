// Server content: download before joining (like Garry's Mod), and who may import.
//
// Custom content a server holds (player-imported 3D models "mdef", pictures /
// textures "tdef" and sounds "sdef", all in the placed store) is downloaded by
// a joining game BEFORE it enters the world:
//
//   1. The game says in its hello that it can preload (cv: 1).
//   2. When it joins a server (join, create, match, party follow, or a
//      player-hosted server's hello) and passes every check, the server does
//      not put it in the world yet. It sends content_manifest {server, name,
//      items: [{id, cat, kind, label, bytes}], bytes, path, token}.
//   3. The game downloads what it doesn't have yet over plain HTTP:
//      GET <path><id>?t=<token> (Range supported, so a cut download resumes),
//      checks that the SHA-256 of the bytes matches the id (ids ARE content
//      hashes), keeps it in its disk cache across sessions and servers, and
//      shows progress on the loading screen. Then it sends content_ready.
//   4. The server enters it into the world (welcome, spawn). The placed_world
//      snapshot then leaves out the bytes of everything in that manifest, and
//      the game fills them from its cache.
//   Content added while playing still arrives live (model_def, img_def, snd_def).
//   Games that don't send cv join exactly as before.
//
// Import permissions live in perms.js (flags import.model, import.texture,
// import.sound, set by the server's owner per player, role or "everyone"; off
// by default). models.js, materials.js and imports.js ask mayImport() before
// they accept new content. Only those three data formats exist, each checked
// byte by byte by its module (and by the game when it loads them): there is no
// way to send code, DLLs or scripts. Player scripts are node graphs made from
// the whitelisted node list (scripts.js), never imported files.
//
// Subscriptions: players follow servers and the game downloads their content at
// launch, before ever joining (see subscriptions() below).
//
// Custom loading screens (loading.js): the manifest carries the server's screen
// settings (loading) when it has its own, and its pictures ("ldef", served from
// their pieces) and music come first in items. A server with a custom screen
// sends the manifest even when there's nothing else to download.
//
// Messages (game -> server): content_ready {server}, content_cancel, content_subs {keys}.
// (server -> game): content_manifest, content_subs {items: [{key, server, name, online, allowed, items, bytes, path, token}], again?}.

import crypto from "node:crypto";
import { allows } from "./perms.js";   // who may do what on each server (server permissions)
import { pictureBytes, isCustom } from "./loading.js";   // custom loading screens: their pictures download first

export const CONTENT_CATS = { ldef: "loading", mdef: "model", tdef: "texture", sdef: "sound" };   // ldef first: the loading screen shows its pictures while the rest downloads
export const KINDS = ["model", "texture", "sound"];
const KIND_WORD = { model: "3D models", texture: "pictures and textures", sound: "sounds" };
const TOKEN_MS = 30 * 60_000;
const SUBS_MAX = 30;                                                   // most servers one player can follow
const SUBS_GAP_MS = Number(process.env.CONTENT_SUBS_GAP_MS) || 20_000;   // one subscriptions ask per player this often
const PENDING_MS = Number(process.env.CONTENT_PENDING_MS) || 15 * 60_000;   // how long a join waits for the download
const OFFICIAL_IMPORT = (process.env.SCRIPTS_OFFICIAL || "staff").toLowerCase();   // same switch as scripts.js

const text = (v, max) => String(v ?? "").replace(/[^\x20-\x7e]|[<>"\\]/g, "").trim().slice(0, max);
const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Bytes as the game stores them: model text as ASCII, pictures and sounds decoded.
export function payloadOf(rec) {
  if (!rec || typeof rec.data !== "string") return null;
  if (rec.cat === "mdef") return Buffer.from(rec.data, "ascii");
  if (rec.cat === "tdef" || rec.cat === "sdef") return Buffer.from(rec.data, "base64");
  return null;
}
// The id every content kind uses: a letter and 16 hex of the SHA-256 of its bytes.
export const idMatches = (rec, buf) => !!buf && rec.id.slice(1) === crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);

export function createContent({ servers, send, rank, placed, finish, mayView = null, loadingOf = null, secret = crypto.randomBytes(32), loadTimeout = 12000 }) {
  const worldOf = (id) => (typeof id === "string" ? servers.get(id) : null) || null;
  // Loading pictures are kept in pieces (loading.js); everything else is one record.
  const bytesOf = (world, rec) => (rec?.cat === "ldef" ? pictureBytes(placed, world, rec) : payloadOf(rec));

  // ---- Import rights: perms.js (flags import.model / import.texture / import.sound) ----
  function mayImport(c, world, kind) {
    if (!c || !world || c.guest || !KINDS.includes(kind)) return false;
    if (world.official && OFFICIAL_IMPORT === "all" && c.user) return true;
    return allows(world, c, "import." + kind, placed);
  }
  const refusal = (world, kind) => world.official
    ? `Only staff can add ${KIND_WORD[kind]} on official servers.`
    : `The server's owner hasn't allowed you to add ${KIND_WORD[kind]} here. Ask them to allow it in the server menu (N).`;

  // ---- Manifest and download tokens ----
  // The loading screen's own pictures and music come first, so the game can
  // show the server's screen while the rest downloads; loading pictures the
  // screen doesn't use aren't sent at all.
  function manifest(world) {
    const items = [];
    let bytes = 0;
    const screen = loadingOf ? loadingOf(world) : null;
    const used = new Set(screen ? [...screen.pictures.map((p) => p.id), screen.logo, screen.music.replace(/^snd:/, "")].filter(Boolean) : []);
    for (const cat of Object.keys(CONTENT_CATS))
      for (const r of placed.list(world, cat)) {
        if (cat === "ldef" && !used.has(r.id)) continue;
        const buf = bytesOf(world, r);
        if (!buf || !buf.length) continue;
        const item = { id: r.id, cat: r.cat, kind: CONTENT_CATS[r.cat], label: r.label || "", bytes: buf.length };
        if (cat !== "ldef" && used.has(r.id)) items.unshift(item); else items.push(item);   // the loading music
        bytes += buf.length;
      }
    items.sort((a, b) => (b.cat === "ldef") - (a.cat === "ldef"));   // pictures, then music, then the rest (stable)
    return { items, bytes, loading: screen };
  }
  const sign = (user, world, exp) => b64url(crypto.createHmac("sha256", secret).update(`${user}|${world}|${exp}`).digest()).slice(0, 32);
  function tokenFor(c, world) {
    const exp = Date.now() + TOKEN_MS;
    return `${b64url(Buffer.from(String(c.user)))}.${exp}.${sign(c.user, world.id, exp)}`;
  }
  function checkToken(token, worldId) {
    if (typeof token !== "string" || token.length > 300) return false;
    const [u, exp, sig] = token.split(".");
    if (!u || !exp || !sig) return false;
    const user = Buffer.from(u.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString();
    const want = sign(user, worldId, exp);
    if (Number(exp) < Date.now() || sig.length !== want.length) return false;
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want));
  }

  // Unity gives the initial join 15 seconds. An outage must neither leave a
  // late join queued forever nor let a partial world appear ready. The store
  // continues retrying after this particular player stops waiting.
  async function waitForWorld(world, client) {
    if (world.placedLoaded) return true;
    if (world.placedRetrying) return false;
    let timer;
    try {
      return await Promise.race([
        placed.ready(world, client).then(() => true),
        new Promise(resolve => { timer = setTimeout(resolve, loadTimeout, false); timer.unref?.(); })
      ]);
    } catch (e) {
      console.error(`content: ${e?.message || e}`);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
  const active = (c, p) => c.ws === p.ws && c.ws.readyState === c.ws.OPEN &&
    c.user === p.user && c.authed !== false && !c.replaced;

  // ---- The join gate ----
  // Called by enter() once every check has passed. True = the join waits for
  // the download (the caller returns as if it went fine).
  function hold(c, world, m) {
    if (!c.cv || !world) return false;
    const pending = { world: world.id, target: world, ws: c.ws, user: c.user, room: c.room, m: { ...(m || {}) }, at: Date.now() };
    c.contentPending = pending;
    waitForWorld(world, c).then(loaded => {
      if (c.contentPending !== pending) return;
      if (!active(c, pending) || c.room !== pending.room) { c.contentPending = null; return; }
      if (!loaded || worldOf(world.id) !== world) {
        c.contentPending = null;
        return send(c.ws, { t: "join_failed", server: world.id,
          msg: loaded ? "That server is no longer running." : "Saved objects are still loading. Try joining again shortly." });
      }
      const { items, bytes, loading } = manifest(world);
      const custom = loading && isCustom(loading);   // a custom loading screen shows even with nothing to download
      if (!items.length && !custom) { c.contentPending = null; c.contentHave = null; return finish(c, world, pending.m); }
      pending.ids = new Set(items.map((i) => i.id));
      send(c.ws, { t: "content_manifest", server: world.id, name: world.name, items, bytes,
                   path: `/content/${encodeURIComponent(world.id)}/`, token: tokenFor(c, world), ...(custom ? { loading } : {}) });
    }, (e) => console.error(`content: ${e?.message || e}`));
    return true;
  }
  function ready(c, m) {
    const p = c.contentPending;
    if (!p?.ids || (m.server && m.server !== p.world)) return;   // no ready before the manifest
    c.contentPending = null;
    if (!active(c, p) || c.room !== p.room) return;
    const world = worldOf(p.world);
    if (world !== p.target) return send(c.ws, { t: "join_failed", server: p.world, msg: "That server is no longer running." });
    if (Date.now() - p.at > PENDING_MS) return send(c.ws, { t: "join_failed", server: p.world, msg: "The download took too long. Try joining again." });
    c.contentHave = p.ids || null;   // placed_world leaves these bytes out (placed.js)
    finish(c, world, p.m);
  }

  // ---- HTTP: GET /content/<server>/<id>?t=<token> ----
  function route(req, res) {
    if (!req.url || !req.url.startsWith("/content/")) return false;
    const url = new URL(req.url, "http://x");
    const parts = url.pathname.split("/").filter(Boolean);   // content, server, id
    const deny = (code, msg) => { res.writeHead(code, { "content-type": "text/plain" }); res.end(msg + "\n"); return true; };
    if (req.method !== "GET" && req.method !== "HEAD") return deny(405, "GET only");
    if (parts.length !== 3) return deny(404, "Not found");
    const worldId = decodeURIComponent(parts[1]), id = parts[2];
    if (!/^[dils][0-9a-f]{16}$/.test(id)) return deny(404, "Not found");
    if (!checkToken(url.searchParams.get("t"), worldId)) return deny(403, "Join the server first");
    const world = worldOf(worldId);
    if (!world) return deny(404, "No such server");
    const rec = placed.get(world, id);
    if (!rec || !CONTENT_CATS[rec.cat]) return deny(404, "Not found");
    const buf = bytesOf(world, rec);
    if (!buf) return deny(404, "Not found");
    const head = { "content-type": "application/octet-stream", "accept-ranges": "bytes", etag: `"${rec.id}"`,
                   "cache-control": "private, max-age=31536000, immutable", "x-content-kind": CONTENT_CATS[rec.cat] };
    let start = 0, end = buf.length - 1;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
    if (range && (range[1] || range[2])) {
      if (range[1]) { start = Number(range[1]); if (range[2]) end = Math.min(end, Number(range[2])); }
      else start = Math.max(0, buf.length - Number(range[2]));
      if (start > end || start >= buf.length) { res.writeHead(416, { "content-range": `bytes */${buf.length}` }); res.end(); return true; }
      res.writeHead(206, { ...head, "content-range": `bytes ${start}-${end}/${buf.length}`, "content-length": end - start + 1 });
    } else res.writeHead(200, { ...head, "content-length": buf.length });
    res.end(req.method === "HEAD" ? undefined : buf.subarray(start, end + 1));
    return true;
  }

  function left(c) { c.contentPending = null; c.contentHave = null; }

  // ---- Subscriptions: content of servers a player follows, without joining ----
  // The game keeps the list (server keys: "o:<id>" official, "p:<owner>:<name>"
  // player servers, the same key the placed store uses, so it survives the server
  // closing and being made again). At launch, and when the server list
  // refreshes, it sends content_subs {keys}; each running server it may see
  // answers with its manifest and a download token, and the game downloads what
  // it hasn't got in the background. A server that isn't running says so
  // (online false) and is tried again next time.
  const subAsked = new WeakMap();   // client -> last ask time
  function subscriptions(c, m) {
    if (!Array.isArray(m.keys)) return;
    const now = Date.now();
    if (now - (subAsked.get(c) || 0) < SUBS_GAP_MS) return send(c.ws, { t: "content_subs", items: [], again: SUBS_GAP_MS });
    subAsked.set(c, now);
    const keys = [...new Set(m.keys.filter((k) => typeof k === "string" && k.length > 2 && k.length <= 120))].slice(0, SUBS_MAX);
    const byKey = new Map();
    for (const w of servers.values()) byKey.set(placed.keyOf(w), w);
    const session = { ws: c.ws, user: c.user };
    const waits = keys.map(async (key) => {
      const world = byKey.get(key);
      if (!world) return { key, online: false };
      if (mayView && !mayView(c, world)) return { key, server: world.id, name: world.name, online: true, allowed: false };
      if (!await waitForWorld(world) || worldOf(world.id) !== world || !active(c, session)) return { key, online: false };
      if (mayView && !mayView(c, world)) return { key, server: world.id, name: world.name, online: true, allowed: false };
      const { items, bytes } = manifest(world);
      return { key, server: world.id, name: world.name, online: true, allowed: true, items, bytes,
               path: `/content/${encodeURIComponent(world.id)}/`, token: items.length ? tokenFor(c, world) : "" };
    });
    Promise.all(waits).then((items) => { if (active(c, session)) send(c.ws, { t: "content_subs", items }); },
                           (e) => console.error(`content subs: ${e?.message || e}`));
  }

  function handle(c, m) {
    if (typeof m.t !== "string" || !m.t.startsWith("content_")) return false;
    switch (m.t) {
      case "content_ready": ready(c, m); return true;
      case "content_cancel": c.contentPending = null; return true;
      case "content_subs": subscriptions(c, m); return true;
    }
    return true;
  }

  return { hold, handle, route, left, mayImport, refusal, manifest, checkToken, tokenFor };
}
