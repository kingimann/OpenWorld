// Sounds players import into Create mode's Project window (the game's
// Assets/Studio/Project/ImportedSounds.cs). 3D models and pictures already go
// through models.js and materials.js; this module adds sounds.
//
// A sound is mono IMA ADPCM, at most 6 seconds:
//   [1 version][u16 rate][u32 samples][s16 first sample][byte step index][nibbles]
// It is stored once per server as a placed-store record, cat "sdef", id "s" +
// 16 hex of SHA-256 of the bytes (the same on the game), data = base64.
// Emitters and script nodes name it as "snd:<id>" (checked in media.js).
//
// The socket refuses messages over 16 KB, so a sound goes up in pieces:
// snd_upload {up, i, n, part}, then snd_done {up, id, name}.
// The server answers snd_def {id, name, data} (to everyone, or just to the
// sender when the server already had it) or snd_error {msg, id}. Sounds also
// come in placed_world (placed.js). A sound nothing in the world names any
// more ("snd:<id>" in any record) is dropped after `unusedMs` (snd_gone {id}),
// so the per-server caps don't fill up for good.

import { createHash } from "node:crypto";
import { allows } from "./perms.js";   // who may build, edit and shape here (server permissions)

export const SOUND_LIMITS = {
  rateMin: 4000, rateMax: 48000,
  seconds: 6,
  maxSamples: 16000 * 6,
  name: 32,
  pieceChars: 12000,
  uploadsPerPlayer: 2, uploadMs: 60_000,
  perPlayer: Number(process.env.SOUNDS_PER_PLAYER) || 20,
  perServer: Number(process.env.SOUNDS_PER_SERVER) || 60,
  bytesPerServer: Number(process.env.SOUND_BYTES_PER_SERVER) || 2_500_000,
  unusedMs: Number(process.env.SOUND_UNUSED_MS) || 10 * 60_000,   // grace for an upload whose emitter hasn't arrived yet
};
const OFFICIAL_BUILD = (process.env.SCRIPTS_OFFICIAL || "staff").toLowerCase();   // same switch as scripts.js
const CAT = "sdef";

const label = (raw, max) => String(raw ?? "").replace(/[^\x20-\x7e]|[<>"\\]/g, "").trim().slice(0, max);
export const soundIdOf = (buf) => "s" + createHash("sha256").update(buf).digest("hex").slice(0, 16);

// Checks sound bytes. Returns { seconds } or { error }.
export function checkSound(buf) {
  const L = SOUND_LIMITS;
  if (!Buffer.isBuffer(buf) || buf.length < 11) return { error: "That sound is broken." };
  if (buf[0] !== 1) return { error: "That sound was made by a different game version." };
  const rate = buf.readUInt16LE(1), samples = buf.readUInt32LE(3);
  if (rate < L.rateMin || rate > L.rateMax) return { error: "That sound is broken." };
  if (samples < 1 || samples > L.maxSamples || samples > rate * L.seconds) return { error: `Sounds can be at most ${L.seconds} seconds long.` };
  if (buf.length !== 10 + Math.ceil(samples / 2)) return { error: "That sound is broken." };
  if (buf[9] > 88) return { error: "That sound is broken." };
  return { seconds: samples / rate };
}

export function createImports({ servers, send, broadcast, rank, placed, mayImport = null, importRefusal = null }) {
  const L = SOUND_LIMITS;
  const worldOf = (c) => (c.room ? servers.get(c.room) : null);
  const error = (c, msg, id) => send(c.ws, { t: "snd_error", msg, id: id || "" });
  const sounds = (world) => placed.list(world, CAT);

  function allowed(c, kind, perSecond, burst) {
    const now = Date.now();
    const b = (c.soundRate ||= {})[kind] ||= { tokens: burst, at: now };
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSecond);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  // Same rules as scripted objects: the "Everyone can build" switch.
  function canBuild(c, world) {
    if (c.guest) return false;
    if (rank(c) >= 1) return true;
    if (world.official) return OFFICIAL_BUILD === "all";
    return allows(world, c, "build", placed);
  }

  // Drops sounds nothing names any more (and old enough to not be on their way into an emitter).
  function tidy(world, now = Date.now()) {
    const all = sounds(world);
    if (!all.length) return;
    const others = placed.list(world).filter((r) => r.cat !== CAT && typeof r.data === "string" && r.data.includes("snd:"));
    for (const r of all) {
      const at = Number(String(r.state || "").replace(/^t:/, "")) || 0;
      if (now - at < L.unusedMs) continue;
      if (others.some((o) => o.data.includes("snd:" + r.id))) continue;
      placed.drop(world, r.id);
      broadcast(world, { t: "snd_gone", id: r.id });
    }
  }

  function upload(c, m) {
    if (typeof m.up !== "string" || !/^u[0-9a-f]{10}$/.test(m.up)) return;
    const n = Number.isInteger(m.n) ? m.n : 0, i = Number.isInteger(m.i) ? m.i : -1;
    const maxPieces = Math.ceil(Math.ceil((10 + L.maxSamples / 2) / 3) * 4 / L.pieceChars);
    if (n < 1 || n > maxPieces || i < 0 || i >= n || typeof m.part !== "string" || m.part.length > L.pieceChars) return error(c, "That sound upload is broken.");
    if (!allowed(c, "upload", 10, 12)) return error(c, "Slow down a little.");
    const now = Date.now();
    const ups = (c.soundUploads ||= new Map());
    for (const [k, u] of ups) if (now - u.at > L.uploadMs) ups.delete(k);
    let u = ups.get(m.up);
    if (!u) {
      if (ups.size >= L.uploadsPerPlayer) return error(c, "Too many sounds uploading at once.");
      u = { n, parts: new Array(n), at: now };
      ups.set(m.up, u);
    }
    if (u.n !== n) return error(c, "That sound upload is broken.");
    u.parts[i] = m.part;
    u.at = now;
  }

  function done(c, world, m) {
    const id = typeof m.id === "string" ? m.id : "";
    const u = typeof m.up === "string" ? c.soundUploads?.get(m.up) : null;
    if (!u || u.parts.some((p) => typeof p !== "string")) return error(c, "The sound didn't finish uploading. Try again.", id);
    c.soundUploads.delete(m.up);
    if (!canBuild(c, world)) return error(c, world.official ? "Only staff can add sounds on official servers." : c.guest ? "Guests can't add sounds." : "Only the server owner can add sounds here.", id);
    if (!allowed(c, "sound", .2, 4)) return error(c, "Slow down a little.", id);
    const b64 = u.parts.join("");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) return error(c, "That sound upload is broken.", id);
    const buf = Buffer.from(b64, "base64");
    const checked = checkSound(buf);
    if (checked.error) return error(c, checked.error, id);
    const real = soundIdOf(buf);
    if (id && id !== real) return error(c, "That sound upload is broken.", id);
    const have = placed.get(world, real);
    if (have && have.cat === CAT) return send(c.ws, { t: "snd_def", id: real, name: have.label, data: have.data });
    if (have) return error(c, "That sound upload is broken.", id);
    // A new sound is new server content: the admin decides who may add it (content.js).
    if (mayImport && !mayImport(c, world, "sound")) return error(c, importRefusal ? importRefusal(world, "sound") : "You may not add sounds here.", id);
    tidy(world);
    const all = sounds(world);
    if (all.length >= L.perServer) return error(c, `This server has the most imported sounds allowed (${L.perServer}).`, id);
    if (rank(c) < 1 && all.filter((r) => r.owner === c.user).length >= L.perPlayer) return error(c, `You have added the most sounds allowed (${L.perPlayer}).`, id);
    if (all.reduce((sum, r) => sum + r.data.length, 0) + b64.length > L.bytesPerServer) return error(c, "This server has no room left for new sounds.", id);
    const name = label(m.name, L.name) || "Sound";
    const r = placed.put(world, { id: real, cat: CAT, kind: "adpcm", owner: c.user, ownerName: c.name || "", label: name, data: buf.toString("base64"), state: "t:" + Date.now() });
    if (r) broadcast(world, { t: "snd_def", id: real, name: r.label, data: r.data });
  }

  // Every message waits for the world's saved objects to be loaded first.
  function handle(c, m) {
    if (typeof m.t !== "string" || !m.t.startsWith("snd_")) return false;
    const world = worldOf(c);
    if (!world) return true;
    if (!world.placedLoaded) { placed.ready(world).then(() => { if (c.room === world.id) run(c, world, m); }); return true; }
    return run(c, world, m);
  }
  function run(c, world, m) {
    switch (m.t) {
      case "snd_upload": upload(c, m); return true;
      case "snd_done": done(c, world, m); return true;
    }
    return false;
  }

  return { handle, tidy, LIMITS: L };
}
