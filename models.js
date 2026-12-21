// Player-made 3D models (the game's Assets/Studio/Modeler).
//
// A model's shape is stored once per server as a placed-store record with
// cat "mdef" (id = "d" + 16 hex of SHA-256 of the shape text, data = the
// text), and every copy placed in the world as cat "model" (kind = shape id).
// Duplicates therefore cost almost nothing. Shapes no copy uses are dropped.
//
// Shape text is "m1" + base64 of a small binary file (ModelData.cs documents
// the layout). The server decodes and checks every shape: counts, indices,
// names, and size, so a broken or oversized model never reaches other players.
//
// Messages over 16 KB are refused by the socket, so a new shape goes up in
// pieces first: model_upload {up, i, n, part}, then model_place / model_update
// name the upload with `up` (or name a shape the server already has with `def`).
//
// Messages (game -> server): model_upload, model_place, model_update, model_remove.
// (server -> game): model_def {id, data}, model_thing {thing}, model_gone {id},
// model_error {msg}. Shapes and copies also come in placed_world (placed.js).
// While another player holds a copy's edit lock (placed.js), changes are refused.

import { createHash } from "node:crypto";
import { allows } from "./perms.js";   // who may build, edit and shape here (server permissions)

export const MODEL_LIMITS = {
  chars: 60_000, bytes: 45_000, verts: 4000, faces: 4000, parts: 16, mats: 16, sides: 16, name: 32, partName: 24,
  perPlayer: Number(process.env.MODELS_PER_PLAYER) || 60,
  perServer: Number(process.env.MODELS_PER_SERVER) || 400,
  shapesPerServer: Number(process.env.MODEL_SHAPES_PER_SERVER) || 120,
  shapeBytesPerServer: Number(process.env.MODEL_SHAPE_BYTES_PER_SERVER) || 3_000_000,
  uploadsPerPlayer: 3, uploadMs: 60_000,
  reach: Number(process.env.MODEL_REACH) || 30,
  extent: 16,
};
const OFFICIAL_BUILD = (process.env.SCRIPTS_OFFICIAL || "staff").toLowerCase();   // same switch as scripts.js
const CAT = "model", DEF = "mdef";

const num = (v, limit) => (Number.isFinite(v) ? Math.max(-limit, Math.min(limit, v)) : 0);
const round = (v) => Math.round(v * 1000) / 1000;
const angle = (v) => round((((Number.isFinite(v) ? v : 0) % 360) + 360) % 360);
const size = (v) => (Number.isFinite(v) && v > 0 ? round(Math.min(1000, Math.max(0.1, v))) : 1);
const label = (raw, max) => String(raw ?? "").replace(/[^\x20-\x7e]|[<>"\\]/g, "").trim().slice(0, max);
const nameOk = (s, max) => s.length <= max && /^[\x20-\x7e]*$/.test(s) && !/[<>"\\]/.test(s);

const digestOf = (text) => createHash("sha256").update(text, "ascii").digest("hex");
export const defIdOf = (text) => "d" + digestOf(text).slice(0, 16);

// Unity's StudioPrimitives.Make: ModelData.Empty(), name, one ModelMesh.Shape(name, 16, 0),
// then Encode(). Only these exact stock definitions can be added without import.model.
// A label, client-supplied id or altered mesh never qualifies.
const stockShapes = new Set([
  "1d638d50810a25ff6912b46ce1c753346fe08ea613c5041911d66973cd6a2e99", // Capsule
  "5b89a2ddd63711faeae062ccf71800b156214864eef8fa844f8b31cfbddc0c17", // Cone
  "32236589d0d30b2a194104fef43f5aa4fbd89a2fd171a2eec6773a2fa0868ee4", // Cube
  "a74cff93afe2dfac5b3c37a9174ba038ad91051bcbf0fe5404a223b88eef16da", // Cylinder
  "ce0416cf062aa12ef571e375d6dee2431bc09300e1c1c6d97415d3ce54c5d151", // Plane
  "a66218abc7fd5ea6c9a77f3575491d1a831426a99712e2436b48173629ed5553", // Pyramid
  "2420027bae38eee265807ad3ffd5b795eb1d6e259ae84e9197d6e5c7b3a49d4b", // Rounded cube
  "a7f6230cdbb6814b1322c0b1f34c0cee86528de86f6cb9dd917911a38f3cf084", // Sphere
  "088377efce0ad32fbcdd502a4110a39c0d3d756af897aff1ed5294d63671fb44", // Torus
  "7ff148a8e0c3a0a6a3c977120503c02c288f2cdbd7a459e5d7e4d9dcbd7911d1", // Tube
  "ffef1ca707d271f1afa2f2842515e16c074f10717eb5560c372abf606e1fa03b", // Wedge
]);
export const isStockShape = (text) => stockShapes.has(digestOf(text));

// Checks shape text. Returns { name, verts, faces, bytes, images } or { error }.
// Version 2 models carry advanced materials (Assets/Studio/Materials), checked
// with opts.checkMaterial (materials.js); without it they are refused.
// Version 3 adds per-part texture mapping (ModelUV in ModelData.cs): its
// material block may be empty, then count (1..parts) x 12 bytes: part index,
// projection (0-6), scale u/v (int16 x100, non-zero, +-32000), offset u/v
// (int16 x1000, +-32000), rotation (uint16 degrees x100, < 36000).
export function checkModel(text, opts = {}) {
  const L = MODEL_LIMITS;
  if (typeof text !== "string" || !text.startsWith("m1")) return { error: "That isn't a model." };
  if (text.length > L.chars) return { error: "That model is too big to share." };
  const b64 = text.slice(2);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) return { error: "That model is broken." };
  const buf = Buffer.from(b64, "base64");
  if (buf.length > L.bytes) return { error: "That model is too big to share." };
  let at = 0;
  const need = (n) => { if (at + n > buf.length) throw new Error("short"); };
  const u8 = () => { need(1); return buf[at++]; };
  const u16 = () => { need(2); const v = buf.readUInt16LE(at); at += 2; return v; };
  const str = (max) => { const n = u8(); need(n); const s = buf.toString("latin1", at, at + n); at += n; if (!nameOk(s, max)) throw new Error("name"); return s; };
  try {
    const version = u8();
    if (version < 1 || version > 3) return { error: "That model was made by a different game version." };
    const name = str(L.name);
    const mats = u8();
    if (mats < 1 || mats > L.mats) return { error: "That model is broken." };
    need(mats * 6); at += mats * 6;
    const parts = u8();
    if (parts > L.parts) return { error: `Models can have at most ${L.parts} parts.` };
    let verts = 0, faces = 0;
    for (let p = 0; p < parts; p++) {
      str(L.partName);
      if (u8() & ~3) return { error: "That model is broken." };
      const vc = u16(), fc = u16();
      verts += vc; faces += fc;
      if (verts > L.verts) return { error: `Models can have at most ${L.verts} vertices.` };
      if (faces > L.faces) return { error: `Models can have at most ${L.faces} faces.` };
      need(vc * 6); at += vc * 6;   // positions are shorts (metres x 2048): always within +-16 m
      for (let f = 0; f < fc; f++) {
        const sides = u8();
        if (sides < 3 || sides > L.sides) return { error: "That model is broken." };
        for (let k = 0; k < sides; k++) if (u16() >= vc) return { error: "That model is broken." };
        if (u8() >= mats) return { error: "That model is broken." };
      }
    }
    const images = [];
    if (version >= 2) {
      const count = u8();
      if (count > 0 && typeof opts.checkMaterial !== "function") return { error: "This server can't take models with advanced materials yet." };
      if ((version === 2 && count < 1) || count > mats) return { error: "That model is broken." };
      const seen = new Set();
      for (let i = 0; i < count; i++) {
        const index = u8(), length = u16();
        if (index >= mats || seen.has(index) || length > 1024) return { error: "That model is broken." };
        seen.add(index);
        need(length);
        const checked = opts.checkMaterial(buf.subarray(at, at + length));
        at += length;
        if (!checked || checked.error) return { error: `A material in that model is broken${checked?.error ? `: ${checked.error}` : "."}` };
        if (checked.image) images.push(checked.image);
      }
    }
    if (version === 3) {
      const count = u8();
      if (count < 1 || count > parts) return { error: "That model is broken." };
      const seen = new Set();
      const i16 = () => { need(2); const v = buf.readInt16LE(at); at += 2; return v; };
      for (let i = 0; i < count; i++) {
        const index = u8(), projection = u8();
        const su = i16(), sv = i16(), ou = i16(), ov = i16(), rot = u16();
        if (index >= parts || seen.has(index) || projection > 6) return { error: "That model is broken." };
        if (!su || !sv || Math.abs(su) > 32000 || Math.abs(sv) > 32000 || Math.abs(ou) > 32000 || Math.abs(ov) > 32000 || rot >= 36000) return { error: "That model is broken." };
        seen.add(index);
      }
    }
    if (at !== buf.length) return { error: "That model is broken." };
    if (faces === 0) return { error: "That model has no faces." };
    return { name: name.trim() || "Model", verts, faces, bytes: buf.length, images };
  } catch {
    return { error: "That model is broken." };
  }
}

// checkMaterial(buf) and hasImage(world, id) come from materials.js once that's on this server.
export function createModels({ servers, send, broadcast, rank, placed, checkMaterial = null, hasImage = null, mayImport = null, importRefusal = null }) {
  const L = MODEL_LIMITS;
  const worldOf = (c) => (c.room ? servers.get(c.room) : null);
  const error = (c, msg) => send(c.ws, { t: "model_error", msg });
  const newId = () => "m" + createHash("sha256").update(String(Math.random()) + Date.now()).digest("hex").slice(0, 8);
  const idFor = (world, id) => (typeof id === "string" && /^m[0-9a-f]{8}$/.test(id) && !placed.get(world, id) ? id : newId());
  const copies = (world) => placed.list(world, CAT);
  const shapes = (world) => placed.list(world, DEF);
  const wire = (r) => ({ id: r.id, def: r.kind, label: r.label, owner: r.owner, ownerName: r.ownerName, x: r.x, y: r.y, z: r.z,
                         rx: r.rx, ry: r.ry, rz: r.rz, sx: r.sx, sy: r.sy, sz: r.sz });

  function allowed(c, kind, perSecond, burst) {
    const now = Date.now();
    const b = (c.modelRate ||= {})[kind] ||= { tokens: burst, at: now };
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSecond);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  // Same rules as scripted objects (scripts.js): the "Everyone can build" switch.
  function canBuild(c, world) {
    if (c.guest) return false;
    if (rank(c) >= 1) return true;
    if (world.official) return OFFICIAL_BUILD === "all";
    return allows(world, c, "build", placed);
  }
  const canEdit = (c, world, r) => !c.guest && (r.owner === c.user || rank(c) >= 1 || allows(world, c, "edit", placed));
  placed.editable?.(CAT, canEdit);   // who may hold the edit lock (placed.js)
  // Another player has it selected or open in the modeler: refuse, and put this player's copy back.
  function busy(c, world, r) {
    const l = placed.lockedFor?.(world, r.id, c);
    if (!l) return false;
    send(c.ws, { t: "model_thing", thing: wire(r) });
    error(c, `${l.name || "Someone"} is editing this right now.`);
    return true;
  }

  function near(c, x, y, z) {
    const s = c.state;
    if (!s) return true;
    return Math.hypot(s.x - x, s.y - y, s.z - z) <= L.reach;
  }

  // Pieces of a shape too big for one message.
  function upload(c, m) {
    if (typeof m.up !== "string" || !/^u[0-9a-f]{10}$/.test(m.up)) return;
    const n = Number.isInteger(m.n) ? m.n : 0, i = Number.isInteger(m.i) ? m.i : -1;
    if (n < 1 || n > Math.ceil(L.chars / 8000) || i < 0 || i >= n || typeof m.part !== "string" || m.part.length > 16000) return error(c, "That model upload is broken.");
    if (!allowed(c, "upload", 10, 12)) return error(c, "Slow down a little.");
    const now = Date.now();
    const ups = (c.modelUploads ||= new Map());
    for (const [k, u] of ups) if (now - u.at > L.uploadMs) ups.delete(k);
    let u = ups.get(m.up);
    if (!u) {
      if (ups.size >= L.uploadsPerPlayer) return error(c, "Too many models uploading at once.");
      u = { n, parts: new Array(n), at: now };
      ups.set(m.up, u);
    }
    if (u.n !== n) return error(c, "That model upload is broken.");
    u.parts[i] = m.part;
    u.at = now;
  }

  // The shape a place or update names: an existing one, or a finished upload.
  // Returns { def } or { error }.
  function shapeFor(c, world, m) {
    if (typeof m.up === "string" && m.up) {
      const u = c.modelUploads?.get(m.up);
      if (!u || u.parts.some((p) => typeof p !== "string")) return { error: "The model didn't finish uploading. Try again." };
      c.modelUploads.delete(m.up);
      const text = u.parts.join("");
      const checked = checkModel(text, { checkMaterial });
      if (checked.error) return { error: checked.error };
      for (const image of checked.images) if (!hasImage?.(world, image)) return { error: "That model uses a picture this server doesn't have. Upload it first." };
      const digest = digestOf(text);
      const id = "d" + digest.slice(0, 16);
      const have = placed.get(world, id);
      if (have && have.cat === DEF) return { def: have };
      // A new model is new server content: the admin decides who may add it (content.js).
      if (mayImport && !stockShapes.has(digest) && !mayImport(c, world, "model")) return { error: importRefusal ? importRefusal(world, "model") : "You may not add new models here." };
      const all = shapes(world);
      if (all.length >= L.shapesPerServer) return { error: `This server has the most different models allowed (${L.shapesPerServer}).` };
      if (all.reduce((sum, r) => sum + r.data.length, 0) + text.length > L.shapeBytesPerServer) return { error: "This server has no room left for new models." };
      const def = placed.put(world, { id, cat: DEF, kind: label(checked.name, L.name) || "Model", owner: c.user, ownerName: c.name || "", label: label(checked.name, L.name) || "Model", data: text });
      if (!def) return { error: "That model couldn't be saved." };
      broadcast(world, { t: "model_def", id, data: text });
      return { def };
    }
    if (typeof m.def === "string" && /^d[0-9a-f]{16}$/.test(m.def)) {
      const have = placed.get(world, m.def);
      if (have && have.cat === DEF) return { def: have };
    }
    return { error: "That model isn't on this server any more. Try again." };
  }

  // Drops a shape once nothing uses it.
  function tidy(world, defId) {
    if (!defId || copies(world).some((r) => r.kind === defId)) return;
    const r = placed.get(world, defId);
    if (r && r.cat === DEF) placed.drop(world, defId);
  }

  function place(c, m) {
    const world = worldOf(c);
    if (!world) return;
    if (!canBuild(c, world)) return error(c, world.official ? "Only staff can build on official servers." : c.guest ? "Guests can't build. Create an account to build." : "Only the server owner can build here.");
    if (!allowed(c, "place", 2, 6)) return error(c, "Slow down a little.");
    const all = copies(world);
    if (all.length >= L.perServer) return error(c, `This server has the most models allowed (${L.perServer}).`);
    if (rank(c) < 1 && all.filter((r) => r.owner === c.user).length >= L.perPlayer) return error(c, `You have placed the most models allowed (${L.perPlayer}).`);
    const x = num(m.x, 5000), y = num(m.y, 5000), z = num(m.z, 5000);
    if (!near(c, x, y, z)) return error(c, "Place models close to you.");
    const shape = shapeFor(c, world, m);
    if (shape.error) return error(c, shape.error);
    const r = placed.put(world, { id: idFor(world, m.id), cat: CAT, kind: shape.def.id, owner: c.user, ownerName: c.name || "",
                                  label: label(m.label, L.name) || shape.def.label, x: round(x), y: round(y), z: round(z),
                                  rx: angle(m.rx), ry: angle(m.ry), rz: angle(m.rz), sx: size(m.sx), sy: size(m.sy), sz: size(m.sz) });
    if (r) broadcast(world, { t: "model_thing", thing: wire(r) });
  }

  function update(c, m) {
    const world = worldOf(c);
    const r = world && placed.get(world, m.id);
    if (!r || r.cat !== CAT) return error(c, "That model is gone.");
    if (!canEdit(c, world, r)) return error(c, "Only the owner, the server owner or staff can change this.");
    if (busy(c, world, r)) return;
    if (!allowed(c, "update", 4, 10)) return error(c, "Slow down a little.");
    const old = r.kind;
    if ((typeof m.up === "string" && m.up) || (typeof m.def === "string" && m.def !== r.kind)) {
      const shape = shapeFor(c, world, m);
      if (shape.error) return error(c, shape.error);
      r.kind = shape.def.id;
    }
    const x = num(m.x, 5000), y = num(m.y, 5000), z = num(m.z, 5000);
    const moved = Math.hypot(x - r.x, y - r.y, z - r.z) > 0.001;
    if (moved && !near(c, x, y, z)) return error(c, "Move models close to you.");
    if (moved) { r.x = round(x); r.y = round(y); r.z = round(z); }
    for (const k of ["rx", "ry", "rz"]) if (Number.isFinite(m[k])) r[k] = angle(m[k]);
    for (const k of ["sx", "sy", "sz"]) if (Number.isFinite(m[k])) r[k] = size(m[k]);
    if (typeof m.label === "string" && label(m.label, L.name)) r.label = label(m.label, L.name);
    const saved = placed.put(world, r);
    if (saved) broadcast(world, { t: "model_thing", thing: wire(saved) });
    if (old !== r.kind) tidy(world, old);
  }

  function remove(c, m) {
    const world = worldOf(c);
    const r = world && placed.get(world, m.id);
    if (!r || r.cat !== CAT) return;
    if (!canEdit(c, world, r)) return error(c, "Only the owner, the server owner or staff can remove this.");
    if (busy(c, world, r)) return;
    placed.drop(world, r.id);
    broadcast(world, { t: "model_gone", id: r.id });
    tidy(world, r.kind);
  }

  // Every message waits for the world's saved objects to be loaded first.
  function handle(c, m) {
    if (typeof m.t !== "string" || !m.t.startsWith("model_")) return false;
    const world = worldOf(c);
    if (!world) return true;
    if (!world.placedLoaded) { placed.ready(world).then(() => { if (c.room === world.id) run(c, m); }); return true; }
    return run(c, m);
  }
  function run(c, m) {
    switch (m.t) {
      case "model_upload": upload(c, m); return true;
      case "model_place": place(c, m); return true;
      case "model_update": update(c, m); return true;
      case "model_remove": remove(c, m); return true;
    }
    return false;
  }

  return { handle, LIMITS: L };
}
