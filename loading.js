// Custom loading screens: each server's owner picks how its loading screen looks.
//
// The screen a player sees while joining a server (and while the world streams
// in, respawning or teleporting there) is the server's own: one of several
// layouts, with the owner's title, subtitle, welcome message, tips, colours,
// pictures (one, or a slideshow), a logo and a short music loop. Owners edit it
// in game (server menu N > Loading screen) or in the dashboard (admin.js).
//
// Layouts (the game's StudioLoading draws them):
//   classic    the game's own centred screen, in the server's colours
//   picture    one full-screen picture, title and bar along the bottom
//   slideshow  pictures that cross-fade with a slow zoom, a caption for each
//   split      picture on the left, title, message and tips on a panel at the right
//   cinematic  letterbox bars over the pictures, big centred title, tips as subtitles
//   minimal    a plain colour, a small title and a thin bar
//
// Stored per world in the placed store:
//   meta "loading"  the settings (cleanConfig below)
//   cat  "ldef"     a loading picture: id "l" + 16 hex of the SHA-256 of its bytes,
//                   data = the first piece of its base64, state = {n, w, h, bytes, at}
//   cat  "lpart"    the other pieces, id "<picture id>.<k>" (a placed record holds
//                   at most 64 K characters, these pictures are up to 360 KB)
// Both cats are hidden from placed_world: the game downloads the pictures
// before it joins, with the server's other content (content.js puts them
// first, so the screen has its pictures while the rest downloads).
//
// Music is one of the server's imported sounds (imports.js, at most 6 s, so it
// loops), named "snd:<id>" so imports.js keeps it.
//
// Who may change it: the server's owner, players with the "manage" permission,
// and staff (perms.js).
//
// Messages (game -> server): load_get; load_set {config}; load_reset; load_upload {up, i, n, part};
//   load_done {up, name}; load_drop {id}
// (server -> game): load_config {server, config, edit, pictures?, sounds?, path?, token?} (the
//   rest only for editors), load_added {id, name}, load_error {msg}.

import { createHash } from "node:crypto";
import { allows } from "./perms.js";

export const STYLES = ["classic", "picture", "slideshow", "split", "cinematic", "minimal"];
export const LOADING_LIMITS = {
  title: 40, subtitle: 80, message: 600, tips: 12, tip: 140, caption: 80, name: 32,
  pictures: 10,                          // kept on the server (slideshow + logo pick from these)
  slides: 8,                             // shown in one slideshow
  pictureBytes: Number(process.env.LOADING_PICTURE_BYTES) || 360 * 1024,
  pictureSide: 2048,
  bytesPerServer: Number(process.env.LOADING_BYTES_PER_SERVER) || 2_600_000,
  pieceChars: 12000,                     // socket messages stay under 16 KB
  storeChars: 60000,                     // one placed record's data
  uploadsPerPlayer: 2, uploadMs: 120_000,
};
const L = LOADING_LIMITS;
const META = "loading", CAT = "ldef", PART = "lpart";
export const LOADING_CATS = [CAT, PART];

const DEFAULT = Object.freeze({
  v: 1, style: "classic", title: "", subtitle: "", message: "", tips: [], showTips: true, showName: true,
  accent: "", background: "", text: "", pictures: [], logo: "", slideSeconds: 7, dim: 0.35,
  music: "", volume: 0.6, minSeconds: 0,
});

const oneLine = (v, max) => String(v ?? "").replace(/[\u0000-\u001f\u007f<>\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const manyLines = (v, max) => String(v ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f<>\\]/g, " ")
  .split("\n").map((l) => l.replace(/\s+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, max);
const colour = (v) => (typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v.trim()) ? v.trim().toLowerCase() : "");
const num = (v, lo, hi, d) => (Number.isFinite(Number(v)) && v !== "" && v !== null ? Math.min(hi, Math.max(lo, Number(v))) : d);
const isPicture = (id) => typeof id === "string" && /^l[0-9a-f]{16}$/.test(id);
const isSound = (id) => typeof id === "string" && /^s[0-9a-f]{16}$/.test(id);
export const pictureIdOf = (buf) => "l" + createHash("sha256").update(buf).digest("hex").slice(0, 16);

// Settings as stored and sent: every field present, every value checked.
// `has(id)` says whether a picture is on the server; `hasSound(id)` the same for sounds.
export function cleanConfig(raw, { has = () => true, hasSound = () => true } = {}) {
  const r = raw && typeof raw === "object" ? raw : {};
  const out = { ...DEFAULT, tips: [], pictures: [] };
  out.style = STYLES.includes(r.style) ? r.style : DEFAULT.style;
  out.title = oneLine(r.title, L.title);
  out.subtitle = oneLine(r.subtitle, L.subtitle);
  out.message = manyLines(r.message, L.message);
  const tips = Array.isArray(r.tips) ? r.tips : typeof r.tips === "string" ? r.tips.split("\n") : [];
  for (const t of tips) { const s = oneLine(t, L.tip); if (s && out.tips.length < L.tips) out.tips.push(s); }
  out.showTips = r.showTips !== false;
  out.showName = r.showName !== false;
  out.accent = colour(r.accent);
  out.background = colour(r.background);
  out.text = colour(r.text);
  const seen = new Set();
  for (const p of Array.isArray(r.pictures) ? r.pictures : []) {
    const id = typeof p === "string" ? p : p?.id;
    if (!isPicture(id) || seen.has(id) || !has(id) || out.pictures.length >= L.slides) continue;
    seen.add(id);
    out.pictures.push({ id, caption: oneLine(typeof p === "object" ? p.caption : "", L.caption) });
  }
  out.logo = isPicture(r.logo) && has(r.logo) ? r.logo : "";
  out.slideSeconds = Math.round(num(r.slideSeconds, 3, 30, DEFAULT.slideSeconds));
  out.dim = Math.round(num(r.dim, 0, 0.9, DEFAULT.dim) * 100) / 100;
  const music = typeof r.music === "string" ? r.music.replace(/^snd:/, "") : "";
  out.music = isSound(music) && hasSound(music) ? "snd:" + music : "";
  out.volume = Math.round(num(r.volume, 0, 1, DEFAULT.volume) * 100) / 100;
  out.minSeconds = Math.round(num(r.minSeconds, 0, 10, 0) * 10) / 10;
  return out;
}

// True when the settings differ from the game's own screen.
export const isCustom = (cfg) => !!cfg && JSON.stringify(cleanConfig(cfg)) !== JSON.stringify(cleanConfig(null));

// PNG or JPEG: width and height from the header. { w, h, type } or { error }.
export function checkPicture(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return { error: "That isn't a picture." };
  if (buf.length > L.pictureBytes) return { error: `That picture is too big (${Math.floor(L.pictureBytes / 1024)} KB at most).` };
  let w = 0, h = 0, type = "";
  if (buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) {
    if (buf.toString("latin1", 12, 16) !== "IHDR") return { error: "That picture is broken." };
    w = buf.readUInt32BE(16); h = buf.readUInt32BE(20); type = "png";
  } else if (buf[0] === 0xff && buf[1] === 0xd8) {
    let at = 2;
    while (at + 9 < buf.length) {
      if (buf[at] !== 0xff) return { error: "That picture is broken." };
      const marker = buf[at + 1];
      if (marker === 0xd9 || marker === 0xda) break;
      const len = buf.readUInt16BE(at + 2);
      if (len < 2) return { error: "That picture is broken." };
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        h = buf.readUInt16BE(at + 5); w = buf.readUInt16BE(at + 7); type = "jpeg";
        break;
      }
      at += 2 + len;
    }
    if (!type) return { error: "That picture is broken." };
  } else return { error: "Only PNG and JPEG pictures can be used." };
  if (w < 1 || h < 1) return { error: "That picture is broken." };
  if (w > L.pictureSide || h > L.pictureSide) return { error: `Pictures can be at most ${L.pictureSide} x ${L.pictureSide} pixels.` };
  return { w, h, type };
}

const stateOf = (rec) => { try { return JSON.parse(rec.state || "{}") || {}; } catch { return {}; } };

// A loading picture's bytes, joined from its pieces (content.js serves them). Null if a piece is missing.
export function pictureBytes(placed, world, rec) {
  if (!rec || rec.cat !== CAT || typeof rec.data !== "string") return null;
  const n = Number(stateOf(rec).n) || 1;
  let b64 = rec.data;
  for (let k = 1; k < n; k++) {
    const part = placed.get(world, `${rec.id}.${k}`);
    if (!part || part.cat !== PART || typeof part.data !== "string") return null;
    b64 += part.data;
  }
  return Buffer.from(b64, "base64");
}

export function createLoading({ servers, send, rank, placed, token = null }) {
  const worldOf = (c) => (c?.room ? servers.get(c.room) : null);
  const error = (c, msg) => send(c.ws, { t: "load_error", msg });
  const pictures = (world) => placed.list(world, CAT);
  const hasPicture = (world, id) => placed.get(world, id)?.cat === CAT;
  const hasSound = (world, id) => placed.get(world, id)?.cat === "sdef";

  function mayEdit(c, world) {
    if (!c || !world || c.guest) return false;
    if (rank(c) >= 1) return true;
    return allows(world, c, "manage", placed);
  }

  function config(world) {
    return cleanConfig(placed.meta(world, META), { has: (id) => hasPicture(world, id), hasSound: (id) => hasSound(world, id) });
  }

  const pictureList = (world) => pictures(world).map((r) => {
    const s = stateOf(r);
    return { id: r.id, name: r.label || "Picture", w: s.w || 0, h: s.h || 0, bytes: s.bytes || 0, at: s.at || 0 };
  }).sort((a, b) => a.at - b.at);
  const soundList = (world) => placed.list(world, "sdef").map((r) => ({ id: r.id, name: r.label || "Sound" }));

  // What one player is told: editors also get the pictures and sounds to pick from.
  function message(c, world) {
    const edit = mayEdit(c, world);
    const m = { t: "load_config", server: world.id, config: config(world), edit };
    if (edit) {
      m.pictures = pictureList(world);
      m.sounds = soundList(world);
      // Editors download pictures the screen doesn't use yet (thumbnails) like any content.
      m.path = `/content/${encodeURIComponent(world.id)}/`;
      if (token && c.user && c.ws) m.token = token(c, world);
    }
    return m;
  }
  const tell = (c, world) => send(c.ws, message(c, world));
  function tellAll(world) {
    for (const p of world.players.values()) tell(p, world);
  }

  // ---- Changes (game and dashboard) ----
  function set(world, raw) {
    const before = placed.meta(world, META) || {};
    const next = cleanConfig({ ...before, ...(raw && typeof raw === "object" ? raw : {}) },
                             { has: (id) => hasPicture(world, id), hasSound: (id) => hasSound(world, id) });
    placed.meta(world, META, next);
    tellAll(world);
    return next;
  }
  function reset(world) {
    placed.meta(world, META, cleanConfig(null));
    tellAll(world);
  }

  // Keeps a checked picture. Returns { id, ... } or { error }.
  function addPicture(world, buf, name, owner = null) {
    const check = checkPicture(buf);
    if (check.error) return check;
    const id = pictureIdOf(buf);
    const have = placed.get(world, id);
    if (have && have.cat === CAT) return { id, existed: true };
    const all = pictures(world);
    if (all.length >= L.pictures) return { error: `A loading screen can keep ${L.pictures} pictures. Remove one first.` };
    const used = all.reduce((sum, r) => sum + (Number(stateOf(r).bytes) || 0), 0);
    if (used + buf.length > L.bytesPerServer) return { error: "There's no room left for loading pictures. Remove one first." };
    const b64 = buf.toString("base64");
    const n = Math.ceil(b64.length / L.storeChars);
    for (let k = 1; k < n; k++)
      placed.put(world, { id: `${id}.${k}`, cat: PART, kind: id, data: b64.slice(k * L.storeChars, (k + 1) * L.storeChars) });
    placed.put(world, { id, cat: CAT, kind: "picture", owner, label: oneLine(name, L.name) || "Picture",
                        data: b64.slice(0, L.storeChars), state: JSON.stringify({ n, w: check.w, h: check.h, bytes: buf.length, at: Date.now() }) });
    return { id, w: check.w, h: check.h };
  }

  function dropPicture(world, id) {
    const rec = placed.get(world, id);
    if (!rec || rec.cat !== CAT) return false;
    const n = Number(stateOf(rec).n) || 1;
    for (let k = 1; k < n; k++) placed.drop(world, `${id}.${k}`);
    placed.drop(world, id);
    const cfg = placed.meta(world, META);
    if (cfg) placed.meta(world, META, cleanConfig(cfg, { has: (p) => hasPicture(world, p), hasSound: (s) => hasSound(world, s) }));
    return true;
  }

  // ---- Uploads in pieces ----
  function upload(c, world, m) {
    if (typeof m.up !== "string" || !/^u[0-9a-f]{6,16}$/.test(m.up)) return error(c, "That picture upload is broken.");
    const n = Number.isInteger(m.n) ? m.n : 0, i = Number.isInteger(m.i) ? m.i : -1;
    const maxPieces = Math.ceil(Math.ceil(L.pictureBytes / 3) * 4 / L.pieceChars);
    if (n < 1 || n > maxPieces || i < 0 || i >= n || typeof m.part !== "string" || m.part.length > L.pieceChars || !/^[A-Za-z0-9+/=]*$/.test(m.part))
      return error(c, "That picture upload is broken.");
    const now = Date.now();
    const ups = (c.loadUploads ||= new Map());
    for (const [k, u] of ups) if (now - u.at > L.uploadMs) ups.delete(k);
    let u = ups.get(m.up);
    if (!u) {
      if (ups.size >= L.uploadsPerPlayer) return error(c, "Wait for your other picture to finish uploading.");
      u = { n, parts: new Array(n), got: 0, at: now, world: world.id };
      ups.set(m.up, u);
    }
    if (u.n !== n || u.world !== world.id) return error(c, "That picture upload is broken.");
    if (u.parts[i] === undefined) { u.parts[i] = m.part; u.got++; }
  }
  function done(c, world, m) {
    const u = c.loadUploads?.get(m.up);
    if (!u) return error(c, "That picture upload is broken.");
    c.loadUploads.delete(m.up);
    if (u.got !== u.n || u.world !== world.id) return error(c, "Part of that picture didn't arrive. Try again.");
    const out = addPicture(world, Buffer.from(u.parts.join(""), "base64"), m.name, c.user);
    if (out.error) return error(c, out.error);
    tellAll(world);
    send(c.ws, { t: "load_added", id: out.id, name: oneLine(m.name, L.name) });
  }

  function handle(c, m) {
    if (typeof m.t !== "string" || !m.t.startsWith("load_")) return false;
    const world = worldOf(c);
    if (!world) return true;
    if (m.t === "load_get") { tell(c, world); return true; }
    if (!mayEdit(c, world)) { error(c, "Only the server's owner and players they let manage the server can change its loading screen."); return true; }
    switch (m.t) {
      case "load_set": set(world, m.config); break;
      case "load_reset": reset(world); break;
      case "load_upload": upload(c, world, m); break;
      case "load_done": done(c, world, m); break;
      case "load_drop":
        if (!dropPicture(world, m.id)) error(c, "That picture is already gone.");
        else tellAll(world);
        break;
    }
    return true;
  }

  // Joining: the settings go with the content list (content.js), and again on entering.
  const forManifest = (world) => config(world);
  function entered(c, world) { tell(c, world); }
  function left(c) { c.loadUploads = null; }

  return { handle, entered, left, config, forManifest, set, reset, addPicture, dropPicture, pictureList, soundList, mayEdit, isCustom };
}
