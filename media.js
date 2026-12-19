// Player-made sounds and animations (the game's Assets/Studio/Media).
//
// Sound emitters (cat "audio") are speakers placed in Create mode that play a
// game sound or a generated one (a short "s1:" code of numbers; nothing is
// uploaded). Animations (cat "anim") are keyframed channels on placed objects.
//
// The server:
//   - checks every emitter and animation before sharing it: known sounds,
//     channels and modes only, numbers in range, size and count limits;
//   - decides who may build (the same rules and "Everyone can build" switch as
//     scripts.js) and who may edit (the owner, the server owner or staff), and
//     respects Create mode edit locks (placed.js);
//   - keeps both in the shared placed-object store, so they come back after a
//     restart; an animation's state is its play state (start time on the
//     server clock), reported by the keeper's game or set by anim_play;
//   - "Play for everyone" (anim_play): stamps the start with its own clock
//     and sends anim_state to everyone, so all games start on the same frame.
//
// Animation events reach scripts as script_event "anim" (scripts.js).
//
// Messages (game -> server): media_place, media_update, media_remove, anim_play.
// (server -> game): media_item, media_gone, media_error, anim_state; both cats
// also arrive in placed_world and anim state in placed_state.

import { randomBytes } from "node:crypto";
import { allows } from "./perms.js";   // who may build, edit and shape here (server permissions)

export const MEDIA_CATS = ["audio", "anim"];
// Keep in step with MediaSounds.GameEvents and MediaSynth.PresetNames.
export const GAME_SOUNDS = ("amb_bird amb_city amb_courtyard amb_horn amb_wind music_explore music_menu step_concrete step_dirt step_grass step_gravel step_stone " +
  "step_water step_wood step_metal jump land_hard land_soft hit_flesh hit_soft hit_stone hit_wood hit_metal swing_hatchet swing_punch impact_item_hard " +
  "impact_item_soft impact_item_wood box_open box_close drop pickup throw inv_open inv_close inv_grab inv_place inv_wear use_bandage use_compass use_drink " +
  "use_eat use_light veh_engine veh_engine_bike veh_horn veh_start veh_stop veh_door_open veh_door_close veh_skid veh_bump veh_crash veh_road ui_click " +
  "ui_confirm ui_error ui_open ui_close ui_toggle ui_tab").split(" ");
export const PRESETS = ["Coin", "Pickup", "Jump", "Laser", "Zap", "Explosion", "Hurt", "Power up", "Blip", "Bell", "Whoosh", "Click", "Alarm", "Engine", "Wind", "Hum", "Rain", "Siren"];
export const BUSES = ["Effects", "Ambience", "Music"];
export const PLAY_MODES = ["Start", "Trigger", "Enter"];
// Keep in step with MediaClip.Props: id -> [min, max, rest].
export const CHANNELS = {
  "pos.x": [-64, 64, 0], "pos.y": [-64, 64, 0], "pos.z": [-64, 64, 0],
  "rot.x": [-3600, 3600, 0], "rot.y": [-3600, 3600, 0], "rot.z": [-3600, 3600, 0],
  "scl.x": [0, 10, 1], "scl.y": [0, 10, 1], "scl.z": [0, 10, 1],
  "col.r": [0, 1, 1], "col.g": [0, 1, 1], "col.b": [0, 1, 1], "col.a": [0, 1, 1],
  "light.i": [0, 8, 1], "light.range": [0, 10, 1], "light.r": [0, 1, 1], "light.g": [0, 1, 1], "light.b": [0, 1, 1],
  vis: [0, 1, 1],
};
const EASES = 10, MODES = 3;
// [min, max] for each number of a synth code (MediaSynth.Parse).
const SYNTH = [[0, 4], [30, 4000], [-8, 8], [0, 1], [0, 3], [0, 3], [0, 1], [0, 2], [0, 30], [0.5, 2.5], [0, 3], [0.05, 0.95], [0.02, 1], [0, 1], [0, 1]];

export const MEDIA_LIMITS = {
  emitterJson: 2048, clipJson: 14000, name: 32, tracks: 24, keys: 48, totalKeys: 400, events: 24, length: 120,
  emittersPerPlayer: Number(process.env.SOUNDS_PER_PLAYER) || 40,
  emittersPerServer: Number(process.env.SOUNDS_PER_SERVER) || 200,
  clipsPerPlayer: Number(process.env.ANIMS_PER_PLAYER) || 30,
  clipsPerServer: Number(process.env.ANIMS_PER_SERVER) || 150,
  reach: Number(process.env.SCRIPT_REACH) || 30,
};
const OFFICIAL_BUILD = (process.env.SCRIPTS_OFFICIAL || "staff").toLowerCase();

const num = (v, lo, hi, fallback) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback);
const round = (v) => Math.round(v * 1000) / 1000;
const text = (raw, max) => String(raw ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, max);
const pick = (v, list, fallback) => (list.includes(v) ? v : fallback);
const angle = (v) => round((((Number.isFinite(v) ? v : 0) % 360) + 360) % 360);
const objectId = (v) => (typeof v === "string" && /^[A-Za-z0-9_:-]{1,40}$/.test(v) ? v : "");
const parse = (raw, max) => {
  if (typeof raw !== "string" || !raw || raw.length > max) return null;
  try { const d = JSON.parse(raw); return d && typeof d === "object" && !Array.isArray(d) ? d : null; } catch { return null; }
};

// A sound reference: a game sound, a preset, a synth code, or a sound imported
// into the Project ("snd:" + its "sdef" record id). Returns the cleaned reference or "".
export const IMPORTED = /^snd:s[0-9a-f]{16}$/;
export function checkSound(s) {
  if (typeof s !== "string") return "";
  if (GAME_SOUNDS.includes(s) || PRESETS.includes(s) || IMPORTED.test(s)) return s;
  if (!s.startsWith("s1:") || s.length > 160) return "";
  const parts = s.slice(3).split(",");
  if (parts.length !== SYNTH.length) return "";
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    if (!/^-?\d+(\.\d+)?$/.test(parts[i])) return "";
    const v = Number(parts[i]);
    if (!Number.isFinite(v)) return "";
    out.push(String(Math.round(Math.max(SYNTH[i][0], Math.min(SYNTH[i][1], v)) * 1000) / 1000));
  }
  return "s1:" + out.join(",");
}

// Checks an emitter and returns { data, parsed }, or { error }.
export function checkEmitter(raw) {
  const d = parse(raw, MEDIA_LIMITS.emitterJson);
  if (!d) return { error: "That sound isn't valid." };
  const sound = checkSound(d.sound);
  if (!sound) return { error: "Unknown sound." };
  const name = text(d.name, MEDIA_LIMITS.name) || "Sound";
  const min = round(num(d.min, 0.1, 100, 2));
  const e = {
    v: 1, name, sound, bus: pick(d.bus, BUSES, "Effects"), play: pick(d.play, PLAY_MODES, "Start"),
    vol: round(num(d.vol, 0, 1, 1)), pitch: round(num(d.pitch, 0.25, 3, 1)), jitter: round(num(d.jitter, 0, 0.5, 0)),
    loop: d.loop !== false, spatial: d.spatial !== false, min, max: round(num(d.max, min + 0.1, 200, Math.max(25, min + 0.1))),
    radius: round(num(d.radius, 0.5, 60, 4)), attach: objectId(d.attach),
    ox: round(num(d.ox, -64, 64, 0)), oy: round(num(d.oy, -64, 64, 0)), oz: round(num(d.oz, -64, 64, 0)),
  };
  return { data: JSON.stringify(e), parsed: e };
}

// Checks an animation and returns { data, parsed }, or { error }.
export function checkClip(raw) {
  const d = parse(raw, MEDIA_LIMITS.clipJson);
  if (!d) return { error: typeof raw === "string" && raw.length > MEDIA_LIMITS.clipJson ? "That animation is too big." : "That animation isn't valid." };
  const name = text(d.name, MEDIA_LIMITS.name) || "Animation";
  const len = round(num(d.len, 0.1, MEDIA_LIMITS.length, 2));
  const tracks = Array.isArray(d.tracks) ? d.tracks : [];
  const events = Array.isArray(d.ev) ? d.ev : [];
  if (tracks.length > MEDIA_LIMITS.tracks) return { error: `An animation can have at most ${MEDIA_LIMITS.tracks} tracks.` };
  if (events.length > MEDIA_LIMITS.events) return { error: `An animation can have at most ${MEDIA_LIMITS.events} events.` };
  const seen = new Set();
  const outTracks = [];
  let total = 0;
  for (const t of tracks) {
    if (!t || typeof t !== "object") return { error: "That animation isn't valid." };
    const tg = objectId(t.tg);
    const p = typeof t.p === "string" ? t.p : "";
    const custom = /^prop:[A-Za-z0-9 _]{1,24}$/.test(p);
    const range = CHANNELS[p] || (custom ? [-1e4, 1e4, 0] : null);
    if (!tg || !range) return { error: "That animation has an unknown channel." };
    if (seen.has(tg + "|" + p)) continue;
    seen.add(tg + "|" + p);
    const keys = Array.isArray(t.k) ? t.k : [];
    if (keys.length > MEDIA_LIMITS.keys) return { error: `A track can have at most ${MEDIA_LIMITS.keys} keys.` };
    total += keys.length;
    if (total > MEDIA_LIMITS.totalKeys) return { error: `An animation can have at most ${MEDIA_LIMITS.totalKeys} keys.` };
    const k = keys.map((x) => ({ t: round(num(x?.t, 0, len, 0)), v: round(num(x?.v, range[0], range[1], range[2])), e: Number.isInteger(x?.e) && x.e >= 0 && x.e < EASES ? x.e : 0 }))
      .sort((a, b) => a.t - b.t);
    outTracks.push({ tg, p, k });
  }
  const ev = events.map((e) => ({ t: round(num(e?.t, 0, len, 0)), n: text(e?.n, MEDIA_LIMITS.name) || "Event" })).sort((a, b) => a.t - b.t);
  const mode = Number.isInteger(d.mode) && d.mode >= 0 && d.mode < MODES ? d.mode : 1;
  const c = { v: 1, name, host: objectId(d.host), len, mode, speed: round(num(d.speed, 0.05, 10, 1)), auto: d.auto === true, tracks: outTracks, ev };
  return { data: JSON.stringify(c), parsed: c };
}

// A clip's play state: { on, t0, sp, n, ht }.
export function checkPlayState(raw) {
  const s = parse(raw, 400);
  if (!s) return null;
  return JSON.stringify({ on: s.on === true, t0: Number.isFinite(s.t0) ? s.t0 : 0, sp: round(num(s.sp, 0.05, 10, 1)),
                          n: Number.isInteger(s.n) && s.n >= 0 ? Math.min(s.n, 1e9) : 0, ht: Number.isFinite(s.ht) ? round(Math.max(-1, Math.min(MEDIA_LIMITS.length, s.ht))) : -1 });
}

export function createMedia({ servers, send, broadcast, rank, placed, now = () => Date.now() }) {
  const worldOf = (c) => (c.room ? servers.get(c.room) : null);
  const error = (c, msg) => send(c.ws, { t: "media_error", msg });
  const everyone = (world) => placed.meta(world, "scripts.everyone") !== false;
  const prefix = (cat) => (cat === "audio" ? "a" : "n");
  const newId = (cat) => prefix(cat) + randomBytes(4).toString("hex");
  const idFor = (world, cat, id) => (typeof id === "string" && new RegExp(`^${prefix(cat)}[0-9a-f]{8}$`).test(id) && !placed.get(world, id) ? id : newId(cat));
  const wire = (r) => ({ id: r.id, cat: r.cat, kind: r.kind, label: r.label, owner: r.owner, ownerName: r.ownerName, data: r.data, state: r.state || "",
                         x: r.x, y: r.y, z: r.z, rx: r.rx, ry: r.ry, rz: r.rz, sx: r.sx, sy: r.sy, sz: r.sz });
  // Imported sounds must exist in this world (the Project's "sdef" records).
  const check = (cat, raw, world) => {
    const r = cat === "audio" ? checkEmitter(raw) : checkClip(raw);
    if (!r.error && cat === "audio" && IMPORTED.test(r.parsed.sound) && placed.get(world, r.parsed.sound.slice(4))?.cat !== "sdef") return { error: "That imported sound isn't on this server." };
    return r;
  };

  function allowed(c, kind, perSecond, burst) {
    const t = now();
    const b = (c.mediaRate ||= {})[kind] ||= { tokens: burst, at: t };
    b.tokens = Math.min(burst, b.tokens + ((t - b.at) / 1000) * perSecond);
    b.at = t;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  function canBuild(c, world) {
    if (c.guest) return false;
    if (rank(c) >= 1) return true;
    if (world.official) return OFFICIAL_BUILD === "all";
    return allows(world, c, "build", placed);
  }
  const canEdit = (c, world, r) => !c.guest && (r.owner === c.user || rank(c) >= 1 || allows(world, c, "edit", placed));
  for (const cat of MEDIA_CATS) placed.editable?.(cat, canEdit);   // who may hold the Create mode edit lock (placed.js)
  const busy = (c, world, r) => {
    const l = placed.lockedFor?.(world, r.id, c);
    if (l) error(c, `${l.name || "Someone"} is editing that right now.`);
    return !!l;
  };

  function near(c, x, y, z) {
    const s = c.state;
    if (!s) return true;
    return Math.hypot(s.x - x, s.y - y, s.z - z) <= MEDIA_LIMITS.reach;
  }

  function place(c, m) {
    const world = worldOf(c);
    if (!world) return;
    const cat = MEDIA_CATS.includes(m.cat) ? m.cat : null;
    if (!cat) return error(c, "Unknown object.");
    if (!canBuild(c, world)) return error(c, world.official ? "Only staff can build on official servers." : c.guest ? "Guests can't build. Create an account to build." : "Only the server owner can build here.");
    if (!allowed(c, "place", 2, 6)) return error(c, "Slow down a little.");
    const all = placed.list(world, cat);
    const audio = cat === "audio";
    const perServer = audio ? MEDIA_LIMITS.emittersPerServer : MEDIA_LIMITS.clipsPerServer;
    const perPlayer = audio ? MEDIA_LIMITS.emittersPerPlayer : MEDIA_LIMITS.clipsPerPlayer;
    if (all.length >= perServer) return error(c, `This server has the most ${audio ? "sounds" : "animations"} allowed (${perServer}).`);
    if (rank(c) < 1 && all.filter((r) => r.owner === c.user).length >= perPlayer) return error(c, `You have made the most ${audio ? "sounds" : "animations"} allowed (${perPlayer}).`);
    const checked = check(cat, m.data, world);
    if (checked.error) return error(c, checked.error);
    const x = num(m.x, -5000, 5000, 0), y = num(m.y, -5000, 5000, 0), z = num(m.z, -5000, 5000, 0);
    if (!near(c, x, y, z)) return error(c, "Place it close to you.");
    const r = placed.put(world, { id: idFor(world, cat, m.id), cat, kind: audio ? "Emitter" : "Clip", owner: c.user, ownerName: c.name || "", label: checked.parsed.name,
                                  x: round(x), y: round(y), z: round(z), rx: angle(m.rx), ry: angle(m.ry), rz: angle(m.rz), sx: 1, sy: 1, sz: 1,
                                  data: checked.data, state: "" });
    broadcast(world, { t: "media_item", item: wire(r) });
  }

  function update(c, m) {
    const world = worldOf(c);
    const r = world && placed.get(world, String(m.id || ""));
    if (!r || !MEDIA_CATS.includes(r.cat)) return error(c, "That object is gone.");
    if (!canEdit(c, world, r)) return error(c, "Only the owner, the server owner or staff can change this.");
    if (busy(c, world, r)) return;
    if (!allowed(c, "update", 5, 12)) return error(c, "Slow down a little.");
    const next = { ...r };
    if (typeof m.data === "string" && m.data !== r.data) {
      const checked = check(r.cat, m.data, world);
      if (checked.error) return error(c, checked.error);
      next.data = checked.data;
      next.label = checked.parsed.name;
    }
    const x = num(m.x, -5000, 5000, r.x), y = num(m.y, -5000, 5000, r.y), z = num(m.z, -5000, 5000, r.z);
    const moved = Math.hypot(x - r.x, y - r.y, z - r.z) > 0.001;
    if (moved && r.cat === "audio" && !near(c, x, y, z)) return error(c, "Move it close to you.");
    if (moved) Object.assign(next, { x: round(x), y: round(y), z: round(z) });   // animations follow their object wherever it is
    for (const k of ["rx", "ry", "rz"]) if (Number.isFinite(m[k])) next[k] = angle(m[k]);
    const saved = placed.put(world, next);
    broadcast(world, { t: "media_item", item: wire(saved) });
  }

  function remove(c, m) {
    const world = worldOf(c);
    const r = world && placed.get(world, String(m.id || ""));
    if (!r || !MEDIA_CATS.includes(r.cat)) return;
    if (!canEdit(c, world, r)) return error(c, "Only the owner, the server owner or staff can remove this.");
    if (busy(c, world, r)) return;
    placed.drop(world, r.id);
    broadcast(world, { t: "media_gone", id: r.id });
  }

  // "Play for everyone" / "Stop for everyone": the server's clock sets the start.
  function play(c, m) {
    const world = worldOf(c);
    const r = world && placed.get(world, String(m.id || ""));
    if (!r || r.cat !== "anim") return;
    if (!canEdit(c, world, r)) return error(c, "Only the owner, the server owner or staff can play this for everyone.");
    if (!allowed(c, "play", 4, 8)) return error(c, "Slow down a little.");
    let prev = {};
    try { prev = JSON.parse(r.state || "{}") || {}; } catch { prev = {}; }
    const sp = round(num(m.sp, 0.05, 10, 1));
    const n = (Number.isInteger(prev.n) ? prev.n : 0) + 1;
    const t = now() / 1000;
    let ht = -1;
    if (m.on !== true && m.hold === true && prev.on === true) {
      let clip = {};
      try { clip = JSON.parse(r.data); } catch { /* keep defaults */ }
      const len = Math.max(0.1, Number(clip.len) || 2), rate = (Number(clip.speed) || 1) * (Number(prev.sp) || 1);
      const e = Math.max(0, (t - prev.t0) * rate);
      ht = round(clip.mode === 0 ? Math.min(e, len) : clip.mode === 2 ? (e % (2 * len) <= len ? e % (2 * len) : 2 * len - (e % (2 * len))) : e % len);
    }
    const state = JSON.stringify({ on: m.on === true, t0: t, sp, n, ht });
    placed.setState(world, r.id, state);
    broadcast(world, { t: "anim_state", id: r.id, state });
  }

  function handle(c, m) {
    if (typeof m.t !== "string" || !(m.t.startsWith("media_") || m.t === "anim_play")) return false;
    const world = worldOf(c);
    if (!world) return true;
    if (!world.placedLoaded) { placed.ready(world).then(() => { if (c.room === world.id) run(c, m); }); return true; }
    return run(c, m);
  }
  function run(c, m) {
    switch (m.t) {
      case "media_place": place(c, m); return true;
      case "media_update": update(c, m); return true;
      case "media_remove": remove(c, m); return true;
      case "anim_play": play(c, m); return true;
    }
    return false;
  }

  return { handle, checkEmitter, checkClip, checkSound, LIMITS: MEDIA_LIMITS };
}
