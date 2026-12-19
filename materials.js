// Player materials, textures, paint and images (the game's Assets/Studio/Materials).
//
// Materials and procedural textures are a few dozen bytes of numbers (the
// game draws the pixels), so they sync cheaply. Layouts are documented in
// MaterialDef.cs and MaterialLook.cs; the checks here mirror them byte for byte.
//
// The server:
//   - keeps one "look" per placed object (placed cat "look", id "k" + target id,
//     kind = target id, data = look JSON) and only lets players who may edit
//     the object (its owner, the server owner or staff) change it, never while
//     someone else holds the object's edit lock;
//   - checks every material, texture and paint stroke, and the look's size;
//   - keeps uploaded images once per server (cat "tdef", id "i" + 16 hex of the
//     SHA-256 of the bytes, data = base64): PNG or JPEG only, at most 256 x 256
//     pixels (read from the file's own header) and 48 KB, with per-player and
//     per-server limits. Uploads come in pieces (the socket refuses messages
//     over 16 KB): img_upload {up, i, n, part} then img_done {up, id, name};
//   - drops looks whose object is gone.
//
// Exports for other modules: checkMaterial(buf) and checkTexture(raw) -> { ok, ... } or { error },
// and hasImage(placed, world, id) to require that a named image is on the server.
//
// Messages (game -> server): look_set {target, data}, look_clear {target}, img_upload, img_done.
// (server -> game): look {target, data}, look_gone {target}, img_def {id, data, name, owner}, look_error {msg}.

import { createHash } from "node:crypto";
import { allows } from "./perms.js";   // who may build, edit and shape here (server permissions)

export const MATERIAL_LIMITS = {
  name: 24, params: 6, slots: 16, lookChars: 12000, strokes: 64, points: 1500, paintSlot: 15,
  imageSide: 256, imageBytes: 48 * 1024, pieceChars: 12000,
  imagesPerPlayer: Number(process.env.IMAGES_PER_PLAYER) || 20,
  imagesPerServer: Number(process.env.IMAGES_PER_SERVER) || 100,
  imageBytesPerServer: Number(process.env.IMAGE_BYTES_PER_SERVER) || 2_500_000,
  uploadsPerPlayer: 2, uploadMs: 60_000,
};
const L = MATERIAL_LIMITS;
const LOOK = "look", IMG = "tdef";
const NOT_TARGETS = new Set([LOOK, IMG, "meta", "mdef"]);
const OFFICIAL_BUILD = (process.env.SCRIPTS_OFFICIAL || "staff").toLowerCase();   // same switch as scripts.js

const textOk = (s, max) => s.length <= max && /^[\x20-\x7e]*$/.test(s) && !/[<>"\\]/.test(s);
const label = (raw, max) => String(raw ?? "").replace(/[^\x20-\x7e]|[<>"\\]/g, "").trim().slice(0, max);
export const isImageId = (s) => typeof s === "string" && /^i[0-9a-f]{16}$/.test(s);
// True when this server has the uploaded image (other modules: call before accepting a texture or material that names one).
export function hasImage(placed, world, id) {
  if (!isImageId(id)) return false;
  const r = placed.get(world, id);
  return !!r && r.cat === IMG;
}
export const imageIdOf = (buf) => "i" + createHash("sha256").update(buf).digest("hex").slice(0, 16);

// A cursor over a buffer that throws when it runs out.
function reader(buf) {
  let at = 0;
  const need = (n) => { if (at + n > buf.length) throw new Error("short"); };
  return {
    get at() { return at; },
    u8() { need(1); return buf[at++]; },
    u16() { need(2); const v = buf.readUInt16LE(at); at += 2; return v; },
    i16() { need(2); const v = buf.readInt16LE(at); at += 2; return v; },
    skip(n) { need(n); at += n; },
    text(max) { const n = this.u8(); if (n > max) throw new Error("text"); need(n); const s = buf.toString("latin1", at, at + n); at += n; if (!textOk(s, max)) throw new Error("text"); return s; },
    done() { return at === buf.length; },
  };
}

// Texture kinds (TexKind in MaterialDef.cs): 1-7 patterns, 8 uploaded image,
// 9 hexagons, 10 weave, 11 metal plates, 12 cobbles.
export const TEX_KIND_MAX = 12;
// Material flags: 1 world mapping, 2 glow only after dark, 4 keep exact colours (no art-style harmony).
export const MAT_FLAGS = 7;

// Texture block (shared by materials and texture text). Returns { kind, image }.
function readTexture(r) {
  const kind = r.u8();
  if (kind === 0) return { kind, image: null };
  if (kind > TEX_KIND_MAX) throw new Error("kind");
  r.skip(2 + 6);                      // seed, colour A, colour B
  if (r.u8() > 2) throw new Error("res");
  r.skip(1);                          // bump
  const n = r.u8();
  if (n > L.params) throw new Error("params");
  r.skip(n);
  let image = null;
  if (kind === 8) { image = r.text(17); if (!isImageId(image)) throw new Error("image"); }
  return { kind, image };
}

function readMaterial(r) {
  if (r.u8() !== 1) throw new Error("version");
  const name = r.text(L.name);
  r.skip(6 + 4);                      // colour + opacity, metallic, smoothness, emission rgb + strength
  if (r.u8() & ~MAT_FLAGS) throw new Error("flags");
  const tx = r.u16(), ty = r.u16();
  if (tx < 1 || tx > 6400 || ty < 1 || ty > 6400) throw new Error("tiling");
  const ox = r.i16(), oy = r.i16();
  if (Math.abs(ox) > 32000 || Math.abs(oy) > 32000) throw new Error("offset");
  r.skip(3);                          // normal strength, porosity, puddles
  const tex = readTexture(r);
  return { name, image: tex.image };
}

// One material's bytes (Buffer). { ok: true, name, image } or { error }.
export function checkMaterial(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 1 || buf.length > 256) return { error: "That material is broken." };
  try {
    const r = reader(buf);
    const m = readMaterial(r);
    if (!r.done()) return { error: "That material is broken." };
    return { ok: true, name: m.name, image: m.image };
  } catch {
    return { error: "That material is broken." };
  }
}

// Texture text ("T" + base64 of the texture bytes) or a bare image id, as UI
// images and stamps use. { ok: true, tex, image } (tex = the cleaned text) or { error }.
export function checkTexture(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 64) return { error: "That texture is broken." };
  if (isImageId(raw)) return { ok: true, tex: raw, image: raw };
  if (raw[0] !== "T") return { error: "That texture is broken." };
  const b64 = raw.slice(1);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) return { error: "That texture is broken." };
  try {
    const r = reader(Buffer.from(b64, "base64"));
    if (r.u8() !== 1) return { error: "That texture is broken." };
    const t = readTexture(r);
    if (!r.done()) return { error: "That texture is broken." };
    return { ok: true, tex: raw, image: t.image };
  } catch {
    return { error: "That texture is broken." };
  }
}

const fromText = (s, prefix, max) => {
  if (typeof s !== "string" || s[0] !== prefix || s.length > max) return null;
  const b64 = s.slice(1);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) return null;
  return Buffer.from(b64, "base64");
};

// Paint bytes. { ok: true, images } or { error }.
export function checkPaint(buf) {
  try {
    const r = reader(buf);
    if (r.u8() !== 1) throw new Error("version");
    const count = r.u8();
    if (count > L.strokes) return { error: "Too many paint strokes." };
    let total = 0;
    const images = [];
    for (let i = 0; i < count; i++) {
      const kind = r.u8();
      if (kind > 2) throw new Error("kind");
      if (r.u8() > L.paintSlot) throw new Error("slot");
      r.skip(4 + 3);                  // colour + opacity, size, hardness, turn
      const shape = r.u8();
      if (shape > 6) throw new Error("shape");
      if (shape === 6) { const id = r.text(17); if (!isImageId(id)) throw new Error("image"); images.push(id); }
      const n = r.u16();
      total += n;
      if (n < 1 || total > L.points || (kind === 2 && n !== 1)) return { error: "Too much paint on one object." };
      r.skip(n * 4);
    }
    if (!r.done()) throw new Error("tail");
    return { ok: true, images };
  } catch {
    return { error: "That paint is broken." };
  }
}

// A whole look (JSON text). { data, images } with a cleaned copy, or { error }.
export function checkLook(raw) {
  if (typeof raw !== "string" || !raw || raw.length > L.lookChars) return { error: "That look is too big. Remove some paint." };
  let d;
  try { d = JSON.parse(raw); } catch { return { error: "That look is broken." }; }
  if (!d || typeof d !== "object" || d.v !== 1 || !Array.isArray(d.s) || d.s.length > L.slots + 1) return { error: "That look is broken." };
  const slots = [], seen = new Set(), images = [];
  for (const s of d.s) {
    if (!s || typeof s !== "object" || !Number.isInteger(s.i) || s.i < -1 || s.i >= L.slots || seen.has(s.i)) return { error: "That look is broken." };
    seen.add(s.i);
    const buf = fromText(s.m, "M", 400);
    const m = buf && checkMaterial(buf);
    if (!m || m.error) return { error: m?.error || "That material is broken." };
    if (m.image) images.push(m.image);
    slots.push({ i: s.i, m: s.m });
  }
  let p = "";
  if (typeof d.p === "string" && d.p) {
    const buf = fromText(d.p, "P", L.lookChars);
    const paint = buf && checkPaint(buf);
    if (!paint || paint.error) return { error: paint?.error || "That paint is broken." };
    images.push(...paint.images);
    p = d.p;
  }
  if (!slots.length && !p) return { error: "That look is empty." };
  return { data: JSON.stringify({ v: 1, s: slots, p }), images };
}

// PNG or JPEG bytes: real width and height from the header. { w, h, type } or { error }.
export function checkImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return { error: "That isn't a picture." };
  if (buf.length > L.imageBytes) return { error: "That picture is too big (48 KB at most)." };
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
      // Start-of-frame markers carry the size (not DHT c4, JPG c8, DAC cc).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        h = buf.readUInt16BE(at + 5); w = buf.readUInt16BE(at + 7); type = "jpeg";
        break;
      }
      at += 2 + len;
    }
    if (!type) return { error: "That picture is broken." };
  } else return { error: "Only PNG and JPEG pictures can be used." };
  if (w < 1 || h < 1) return { error: "That picture is broken." };
  if (w > L.imageSide || h > L.imageSide) return { error: `Pictures can be at most ${L.imageSide} x ${L.imageSide} pixels.` };
  return { w, h, type };
}

export function createMaterials({ servers, send, broadcast, rank, placed, mayImport = null, importRefusal = null }) {
  const worldOf = (c) => (c.room ? servers.get(c.room) : null);
  const error = (c, msg) => send(c.ws, { t: "look_error", msg });
  const lookId = (target) => "k" + target;
  const looks = (world) => placed.list(world, LOOK);
  const images = (world) => placed.list(world, IMG);

  function allowed(c, kind, perSecond, burst) {
    const now = Date.now();
    const b = (c.lookRate ||= {})[kind] ||= { tokens: burst, at: now };
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSecond);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  const canEdit = (c, world, r) => !c.guest && (r.owner === c.user || rank(c) >= 1 || allows(world, c, "edit", placed));
  function canBuild(c, world) {
    if (c.guest) return false;
    if (rank(c) >= 1) return true;
    if (world.official) return OFFICIAL_BUILD === "all";
    return allows(world, c, "build", placed);
  }

  // The object a look belongs to (any placed cat but looks, images, shapes and settings).
  function targetOf(world, id) {
    if (typeof id !== "string" || !/^[A-Za-z0-9_:-]{1,38}$/.test(id)) return null;
    const r = placed.get(world, id);
    return r && !NOT_TARGETS.has(r.cat) ? r : null;
  }

  // Sends the requester the look as the server has it (after a refusal, so their game shows the truth).
  function resync(c, world, target) {
    const have = placed.get(world, lookId(target));
    if (have && have.cat === LOOK) send(c.ws, { t: "look", target, data: have.data });
    else send(c.ws, { t: "look_gone", target });
  }

  function guard(c, world, target) {
    const t = targetOf(world, target);
    if (!t) return { error: "That object is gone." };
    if (!canEdit(c, world, t)) return { error: "Only the owner, the server owner or staff can change this." };
    const l = placed.lockedFor?.(world, t.id, c);
    if (l) return { error: `${l.name || "Someone"} is editing this right now.` };
    return { t };
  }

  function set(c, world, m) {
    const target = String(m.target || "");
    const g = guard(c, world, target);
    if (g.error) { error(c, g.error); return resync(c, world, target); }
    if (!allowed(c, "set", 4, 12)) { error(c, "Slow down a little."); return resync(c, world, target); }
    const checked = checkLook(m.data);
    if (checked.error) { error(c, checked.error); return resync(c, world, target); }
    const missing = checked.images.find((id) => !hasImage(placed, world, id));
    if (missing) { error(c, "An image in that look didn't finish uploading. Try again."); return resync(c, world, target); }
    const r = placed.put(world, { id: lookId(target), cat: LOOK, kind: target, owner: g.t.owner, ownerName: g.t.ownerName, label: "Look",
                                  x: g.t.x, y: g.t.y, z: g.t.z, data: checked.data });
    if (r) broadcast(world, { t: "look", target, data: r.data });
  }

  function clear(c, world, m) {
    const target = String(m.target || "");
    const have = placed.get(world, lookId(target));
    if (!have || have.cat !== LOOK) return;
    const g = guard(c, world, target);
    if (g.error) { error(c, g.error); return resync(c, world, target); }
    placed.drop(world, have.id);
    broadcast(world, { t: "look_gone", target });
  }

  // Pieces of an image too big for one message.
  function upload(c, m) {
    if (typeof m.up !== "string" || !/^u[0-9a-f]{10}$/.test(m.up)) return;
    const n = Number.isInteger(m.n) ? m.n : 0, i = Number.isInteger(m.i) ? m.i : -1;
    const maxPieces = Math.ceil(Math.ceil(L.imageBytes / 3) * 4 / L.pieceChars);
    if (n < 1 || n > maxPieces || i < 0 || i >= n || typeof m.part !== "string" || m.part.length > L.pieceChars) return error(c, "That image upload is broken.");
    if (!allowed(c, "upload", 10, 12)) return error(c, "Slow down a little.");
    const now = Date.now();
    const ups = (c.imageUploads ||= new Map());
    for (const [k, u] of ups) if (now - u.at > L.uploadMs) ups.delete(k);
    let u = ups.get(m.up);
    if (!u) {
      if (ups.size >= L.uploadsPerPlayer) return error(c, "Too many images uploading at once.");
      u = { n, parts: new Array(n), at: now };
      ups.set(m.up, u);
    }
    if (u.n !== n) return error(c, "That image upload is broken.");
    u.parts[i] = m.part;
    u.at = now;
  }

  function done(c, world, m) {
    const u = typeof m.up === "string" ? c.imageUploads?.get(m.up) : null;
    if (!u || u.parts.some((p) => typeof p !== "string")) return error(c, "The image didn't finish uploading. Try again.");
    c.imageUploads.delete(m.up);
    if (!canBuild(c, world)) return error(c, world.official ? "Only staff can add images on official servers." : c.guest ? "Guests can't add images." : "Only the server owner can add images here.");
    if (!allowed(c, "image", .2, 4)) return error(c, "Slow down a little.");
    const b64 = u.parts.join("");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) return error(c, "That image upload is broken.");
    const buf = Buffer.from(b64, "base64");
    const img = checkImage(buf);
    if (img.error) return error(c, img.error);
    const id = imageIdOf(buf);
    if (m.id && m.id !== id) return error(c, "That image upload is broken.");
    const have = placed.get(world, id);
    if (have && have.cat === IMG) return send(c.ws, { t: "img_def", id, data: have.data, name: have.label, owner: have.owner || "" });
    // A new picture is new server content: the admin decides who may add it (content.js).
    if (mayImport && !mayImport(c, world, "texture")) return error(c, importRefusal ? importRefusal(world, "texture") : "You may not add pictures here.");
    const all = images(world);
    if (all.length >= L.imagesPerServer) return error(c, `This server has the most images allowed (${L.imagesPerServer}).`);
    if (rank(c) < 1 && all.filter((r) => r.owner === c.user).length >= L.imagesPerPlayer) return error(c, `You have added the most images allowed (${L.imagesPerPlayer}).`);
    if (all.reduce((sum, r) => sum + r.data.length, 0) + b64.length > L.imageBytesPerServer) return error(c, "This server has no room left for new images.");
    const name = label(m.name, L.name) || "Image";
    const r = placed.put(world, { id, cat: IMG, kind: img.type, owner: c.user, ownerName: c.name || "", label: name, data: buf.toString("base64") });
    if (r) broadcast(world, { t: "img_def", id, data: r.data, name: r.label, owner: r.owner || "" });
  }

  // Looks whose object was removed go too (checked on every look message; cheap).
  function tidy(world) {
    for (const r of looks(world)) {
      if (targetOf(world, r.kind)) continue;
      placed.drop(world, r.id);
      broadcast(world, { t: "look_gone", target: r.kind });
    }
  }

  function handle(c, m) {
    if (typeof m.t !== "string" || !(m.t.startsWith("look_") || m.t.startsWith("img_"))) return false;
    const world = worldOf(c);
    if (!world) return true;
    if (!world.placedLoaded) { placed.ready(world).then(() => { if (c.room === world.id) run(c, world, m); }); return true; }
    return run(c, world, m);
  }

  function run(c, world, m) {
    switch (m.t) {
      case "look_set": tidy(world); set(c, world, m); return true;
      case "look_clear": clear(c, world, m); return true;
      case "img_upload": upload(c, m); return true;
      case "img_done": done(c, world, m); return true;
    }
    return false;
  }

  return { handle, tidy, checkLook, checkMaterial, checkTexture, LIMITS: L };
}
