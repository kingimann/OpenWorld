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
// Import permissions: the server's admin (its owner, the player who made it,
// the host of a player-hosted server, or staff) decides who may add new
// models, textures and sounds: per player and/or "everyone". Nobody else can,
// by default. models.js, materials.js and imports.js ask mayImport() before
// they accept new content. Only those three data formats exist, each checked
// byte by byte by its module (and by the game when it loads them): there is no
// way to send code, DLLs or scripts. Player scripts are node graphs made from
// the whitelisted node list (scripts.js), never imported files.
//
// Messages (game -> server): content_ready {server}, content_cancel,
//   content_perm {user, name, kind, on}, content_everyone {kind, on}, content_perms_get.
// (server -> game): content_manifest, content_perms {admin, mine, everyone, users}.

import crypto from "node:crypto";

export const CONTENT_CATS = { mdef: "model", tdef: "texture", sdef: "sound" };
export const KINDS = ["model", "texture", "sound"];
const KIND_WORD = { model: "3D models", texture: "pictures and textures", sound: "sounds" };
const PERMS = "content.perms";
const TOKEN_MS = 30 * 60_000;
const PENDING_MS = Number(process.env.CONTENT_PENDING_MS) || 15 * 60_000;   // how long a join waits for the download
const USERS_MAX = 200;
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

export function createContent({ servers, send, rank, placed, finish, secret = crypto.randomBytes(32) }) {
  const worldOf = (id) => (typeof id === "string" ? servers.get(id) : null) || null;

  // ---- Permissions ----
  function permsOf(world) {
    const p = placed.meta(world, PERMS);
    const everyone = {}, users = {};
    for (const k of KINDS) everyone[k] = !!p?.everyone?.[k];
    if (p && p.users && typeof p.users === "object")
      for (const [u, v] of Object.entries(p.users)) if (v && typeof v === "object") users[u] = { name: text(v.name, 40), model: !!v.model, texture: !!v.texture, sound: !!v.sound };
    return { everyone, users };
  }
  // The server's admin: staff, the current owner, the player who made it
  // (it keeps their name in its store key), or a player-hosted server's host.
  function isAdmin(c, world) {
    if (!c || !world || c.guest) return false;
    if (rank(c) >= 1) return true;
    if (world.official) return false;
    if (world.owner && world.owner === c.user) return true;
    const key = placed.keyOf ? placed.keyOf(world) : "";
    return typeof key === "string" && c.user && key.startsWith(`p:${c.user}:`);
  }
  function mayImport(c, world, kind) {
    if (!c || !world || c.guest || !KINDS.includes(kind)) return false;
    if (isAdmin(c, world)) return true;
    if (world.official && OFFICIAL_IMPORT === "all") return true;
    const p = permsOf(world);
    return !!(p.everyone[kind] || p.users[c.user]?.[kind]);
  }
  const refusal = (world, kind) => world.official
    ? `Only staff can add ${KIND_WORD[kind]} on official servers.`
    : `The server's admin hasn't allowed you to add ${KIND_WORD[kind]} here. Ask them to allow it in the server menu (N).`;

  function permsView(c, world) {
    const admin = isAdmin(c, world);
    const p = permsOf(world);
    const mine = {};
    for (const k of KINDS) mine[k] = mayImport(c, world, k);
    const users = admin ? Object.entries(p.users).map(([user, v]) => ({ user, ...v })) : [];
    return { t: "content_perms", admin, mine, everyone: p.everyone, users };
  }
  function tellPerms(world) {
    for (const c of world.players.values()) send(c.ws, permsView(c, world));
  }

  function setPerm(c, world, m) {
    if (!isAdmin(c, world) || !KINDS.includes(m.kind) || typeof m.user !== "string" || !m.user || m.user.length > 64) return;
    if (m.user === c.user) return;
    const p = permsOf(world);
    const v = p.users[m.user] || { name: "", model: false, texture: false, sound: false };
    v[m.kind] = m.on === true;
    let name = text(m.name, 40);
    for (const o of world.players.values()) if (o.user === m.user) name = o.name || name;
    if (name) v.name = name;
    if (!v.model && !v.texture && !v.sound) delete p.users[m.user];
    else {
      if (!p.users[m.user] && Object.keys(p.users).length >= USERS_MAX) return send(c.ws, { t: "notice", msg: "That's the most players you can give import rights to." });
      p.users[m.user] = v;
    }
    placed.meta(world, PERMS, p);
    tellPerms(world);
  }
  function setEveryone(c, world, m) {
    if (!isAdmin(c, world) || !KINDS.includes(m.kind)) return;
    const p = permsOf(world);
    p.everyone[m.kind] = m.on === true;
    placed.meta(world, PERMS, p);
    tellPerms(world);
  }

  // ---- Manifest and download tokens ----
  function manifest(world) {
    const items = [];
    let bytes = 0;
    for (const cat of Object.keys(CONTENT_CATS))
      for (const r of placed.list(world, cat)) {
        const buf = payloadOf(r);
        if (!buf || !buf.length) continue;
        items.push({ id: r.id, cat: r.cat, kind: CONTENT_CATS[r.cat], label: r.label || "", bytes: buf.length });
        bytes += buf.length;
      }
    return { items, bytes };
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

  // ---- The join gate ----
  // Called by enter() once every check has passed. True = the join waits for
  // the download (the caller returns as if it went fine).
  function hold(c, world, m) {
    if (!c.cv || !world) return false;
    const pending = { world: world.id, m: { ...(m || {}) }, at: Date.now() };
    c.contentPending = pending;
    placed.ready(world).then(() => {
      if (c.contentPending !== pending || c.ws.readyState !== c.ws.OPEN) return;
      if (!servers.has(world.id)) { c.contentPending = null; return send(c.ws, { t: "join_failed", server: world.id, msg: "That server is no longer running." }); }
      const { items, bytes } = manifest(world);
      if (!items.length) { c.contentPending = null; c.contentHave = null; return finish(c, world, pending.m); }
      pending.ids = new Set(items.map((i) => i.id));
      send(c.ws, { t: "content_manifest", server: world.id, name: world.name, items, bytes,
                   path: `/content/${encodeURIComponent(world.id)}/`, token: tokenFor(c, world) });
    }, (e) => console.error(`content: ${e?.message || e}`));
    return true;
  }
  function ready(c, m) {
    const p = c.contentPending;
    if (!p || (m.server && m.server !== p.world)) return;
    c.contentPending = null;
    const world = worldOf(p.world);
    if (!world) return send(c.ws, { t: "join_failed", server: p.world, msg: "That server is no longer running." });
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
    if (!/^[dis][0-9a-f]{16}$/.test(id)) return deny(404, "Not found");
    if (!checkToken(url.searchParams.get("t"), worldId)) return deny(403, "Join the server first");
    const world = worldOf(worldId);
    if (!world) return deny(404, "No such server");
    const rec = placed.get(world, id);
    if (!rec || !CONTENT_CATS[rec.cat]) return deny(404, "Not found");
    const buf = payloadOf(rec);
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

  // Entered a world (welcome sent): tell the player what they may import.
  function entered(c, world) { send(c.ws, permsView(c, world)); }
  function left(c) { c.contentPending = null; c.contentHave = null; }

  function handle(c, m) {
    if (typeof m.t !== "string" || !m.t.startsWith("content_")) return false;
    switch (m.t) {
      case "content_ready": ready(c, m); return true;
      case "content_cancel": c.contentPending = null; return true;
    }
    const world = c.room ? servers.get(c.room) : null;
    if (!world) return true;
    switch (m.t) {
      case "content_perm": setPerm(c, world, m); break;
      case "content_everyone": setEveryone(c, world, m); break;
      case "content_perms_get": send(c.ws, permsView(c, world)); break;
    }
    return true;
  }

  return { hold, handle, route, entered, left, mayImport, refusal, isAdmin, manifest, permsOf, checkToken };
}
