// Unity-style components on placed objects (the game's Assets/Studio/Components),
// plus each world's tags and layers.
//
// A component set is data only: type ids from components-schema.json (a copy
// of the game's Resources/CompSchema.json) with text values for their fields.
// The server:
//   - checks every set against the schema: known types only, per-object and
//     per-family counts, numbers clamped, choices and colours checked, text
//     cleaned, tags and layers that exist in this world;
//   - enforces world budgets (physics bodies, lights, emitters, sounds, health,
//     pickups) and the usual edit rights and edit locks of the object;
//   - keeps sets in the shared placed store (cat "comp", id "c:" + object id),
//     and drops them with their object (placed.onDrop);
//   - decides which game simulates each physics body (the keeper by default,
//     a nearby player who claims it for a while), and checks every state that
//     game reports: only the authority, finite numbers, speed, jumps and
//     distance from where the object was placed. Jointed bodies stay with the keeper;
//   - owns health, pickups (items go through the anti-cheat ledger) and
//     interact presses, and relays component script events (trigger, collide,
//     use, broken) as script_fire.
//
// Messages (game -> server): comp_hello {preview?}, comp_preview {preview}, comp_set {id, cat, data}, comp_tags {data},
// comp_claim {id}, comp_phys {ids, p}, comp_hit {id, amount}, comp_pickup {id},
// comp_use {id}, comp_event {id, ev, node, amount}.
// (server -> game): comp_live, comp_set, comp_gone, comp_tags, comp_auth, comp_phys,
// comp_hp, comp_taken, comp_given, comp_used, comp_door, comp_error, script_fire.

import { readFileSync } from "node:fs";
import { createDoorSensors, HOLD } from "./door-sensors.js";
import { NODE_TYPES } from "./scripts.js";
import { allows } from "./perms.js";   // who may build, edit and shape here (server permissions)

export const SCHEMA = JSON.parse(readFileSync(new URL("./components-schema.json", import.meta.url), "utf8"));
export const LIMITS = { ...SCHEMA.limits };
const TYPES = new Map(SCHEMA.types.map((t) => [t.type, t]));
const DEFAULT_TAGS = SCHEMA.tags;
export const TARGET_CATS = new Set(["script", "model", "ui", "fx"]);
const PICKUP_ITEMS = TYPES.get("Pickup").fields.find((f) => f.key === "item").options;

// Script nodes the game adds (CompNodes.cs): type -> [inputs, outputs].
export const COMP_NODES = {
  OnTriggerTag: [1, 2], OnCollideTag: [1, 2], OnUse: [0, 2], OnBroken: [0, 2],
  PushObject: [3, 1], SetComponentOn: [4, 1], BurstParticles: [3, 1], ResetObject: [2, 1],
  HasTag: [2, 1], FindByTag: [1, 1], GetHealth: [1, 1], VelocityOf: [1, 1],
};
Object.assign(NODE_TYPES, COMP_NODES);   // scripts.js checks graphs against NODE_TYPES

const PHYS = { maxSpeed: 50, travel: 66, claimRange: 10, claimHoldMs: 3000, claimGapMs: 1000, perPacket: 24 };

const text = (raw, max) => String(raw ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, max);
const round = (v) => Math.round(v * 1000) / 1000;
const fmt = (v) => String(round(Math.abs(v) < 0.0005 ? 0 : v));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

function numOf(raw, f) {
  let x = Number(String(raw ?? "").trim().replace(",", "."));
  if (!Number.isFinite(x)) x = Number(f.def) || 0;
  if (f.max > f.min) x = Math.min(f.max, Math.max(f.min, x));
  if (f.step >= 1) x = Math.round(x);
  return x;
}

function cleanValue(f, raw) {
  switch (f.kind) {
    case "num": return fmt(numOf(raw, f));
    case "bool": return raw === "true" || (raw !== "false" && f.def === "true") ? "true" : "false";
    case "choice": return f.options.includes(raw) ? raw : f.def;
    case "vec": {
      const parts = String(raw ?? "").split(",");
      const d = String(f.def).split(",");
      return [0, 1, 2].map((i) => fmt(numOf(parts[i] ?? d[i], { ...f, def: d[i] }))).join(",");
    }
    case "color": return typeof raw === "string" && /^#[0-9a-fA-F]{6}$/.test(raw) ? raw.toUpperCase() : f.def;
    default: return text(raw, f.len > 0 ? f.len : 32);
  }
}

const valueOf = (e, key) => { const i = e.k.indexOf(key); return i >= 0 ? e.v[i] : TYPES.get(e.t)?.fields.find((f) => f.key === key)?.def ?? ""; };
const on = (set, type) => set.c.find((e) => e.t === type && e.on) || null;

// Checks a set for an object of `cat` in a world with `tags`. Returns { data, set } or { error }.
export function checkSet(raw, cat, tags) {
  if (raw === "" || raw == null) return { data: "", set: null };
  if (typeof raw !== "string" || raw.length > LIMITS.json) return { error: "Those component settings are too big." };
  let s;
  try { s = JSON.parse(raw); } catch { return { error: "Those components aren't valid." }; }
  if (!s || typeof s !== "object" || Array.isArray(s)) return { error: "Those components aren't valid." };
  const list = Array.isArray(s.c) ? s.c : [];
  if (list.length > LIMITS.perObject) return { error: `An object can have at most ${LIMITS.perObject} components.` };
  const out = [];
  const count = new Map(), family = new Map();
  for (const e of list) {
    if (!e || typeof e !== "object") return { error: "Those components aren't valid." };
    const def = TYPES.get(e.t);
    if (!def || def.virtual) return { error: `Unknown component "${text(e.t, 24)}".` };
    if (def.only && def.only !== cat) return { error: `${def.title} only works on scripted objects.` };
    count.set(e.t, (count.get(e.t) || 0) + 1);
    if (count.get(e.t) > (def.max || 1)) return { error: `Too many ${def.title} components.` };
    if (def.family) {
      family.set(def.family, (family.get(def.family) || 0) + 1);
      if (family.get(def.family) > (LIMITS[def.family + "s"] ?? 99)) return { error: `At most ${LIMITS[def.family + "s"]} ${def.family}s.` };
    }
    if (e.t === "Connection") {
      const fields = Array.isArray(e.k) ? e.k : [], values = Array.isArray(e.v) ? e.v : [];
      const action = values[fields.indexOf("action")];
      const event = values[fields.indexOf("event")];
      if (event !== (action === HOLD ? "Player enters" : "Button pressed"))
        return { error: "Online connections support button presses or Player enters → Hold door open." };
      if (!def.fields.find(f => f.key === "action").options.includes(action)) return { error: "Choose a supported connection action." };
    }
    const keys = Array.isArray(e.k) ? e.k : [], vals = Array.isArray(e.v) ? e.v : [];
    if (e.t === "DoorMotion") {
      const opening = def.fields.find(f => f.key === "opening");
      if (keys.length !== 1 || keys[0] !== "opening" || vals.length !== 1 || !opening.options.includes(vals[0]))
        return { error: "Choose a supported door opening." };
    }
    const k = [], v = [];
    for (const f of def.fields) {
      const i = keys.indexOf(f.key);
      k.push(f.key);
      v.push(cleanValue(f, i >= 0 ? vals[i] : f.def));
    }
    out.push({ t: e.t, on: e.on !== false, k, v });
  }
  for (const e of out) for (const need of TYPES.get(e.t).needs || []) if (!out.some((x) => x.t === need)) return { error: `${TYPES.get(e.t).title} needs a ${need}.` };
  let tag = text(s.tag, LIMITS.tagLength);
  if (tag === "Untagged") tag = "";
  if (tag && (tag === "Player" || !tags.tags.includes(tag))) return { error: `There's no tag "${tag}" here.` };
  const layer = text(s.layer, LIMITS.tagLength);
  if (layer && !tags.layers.some((l) => l.name === layer)) return { error: `There's no layer "${layer}" here.` };
  const set = { v: 1, tag, layer, c: out };
  if (!out.length && !tag && !layer) return { data: "", set: null };
  const data = JSON.stringify(set);
  if (data.length > LIMITS.json) return { error: "Those component settings are too big." };
  return { data, set };
}

// What a set costs against the world budgets.
function costOf(set) {
  const cost = { bodies: 0, lights: 0, particles: 0, audio: 0, health: 0, pickups: 0 };
  if (!set) return cost;
  for (const e of set.c) {
    if (!e.on) continue;
    const b = TYPES.get(e.t)?.budget;
    if (!b) continue;
    if (e.t === "Rigidbody" && valueOf(e, "kinematic") === "true") continue;
    cost[b]++;
  }
  return cost;
}

// A world's tags and layers made valid (same rules as CompWorld.CleanTags).
export function cleanTags(t) {
  const o = { v: 1, tags: [...DEFAULT_TAGS], layers: [] };
  for (const s of Array.isArray(t?.tags) ? t.tags : []) {
    const n = text(s, LIMITS.tagLength);
    if (n && !o.tags.includes(n) && o.tags.length < LIMITS.tags) o.tags.push(n);
  }
  for (const l of Array.isArray(t?.layers) ? t.layers : []) {
    if (!l || typeof l !== "object" || o.layers.length >= LIMITS.layers) continue;
    const n = text(l.name, LIMITS.tagLength);
    if (!n || n === "Default" || o.layers.some((x) => x.name === n)) continue;
    o.layers.push({ name: n, players: l.players !== false, world: l.world !== false, mask: (Number.isInteger(l.mask) ? l.mask : 255) & 255 });
  }
  for (let i = 0; i < o.layers.length; i++)
    for (let j = 0; j < o.layers.length; j++) {
      const both = (o.layers[i].mask & (1 << j)) && (o.layers[j].mask & (1 << i));
      if (!both) { o.layers[i].mask &= ~(1 << j); o.layers[j].mask &= ~(1 << i); }
    }
  return o;
}

export function createComponents({ servers, send, broadcast, rank, ac, placed }) {
  const CAT = "comp";
  const idOf = (target) => "c:" + target;
  const worldOf = (c) => (c.room ? servers.get(c.room) : null);
  const error = (c, msg) => send(c.ws, { t: "comp_error", msg });
  const tagsOf = (world) => cleanTags(placed.meta(world, "comp.tags"));
  const canEdit = (c, world, r) => !c.guest && (r.owner === c.user || rank(c) >= 1 || allows(world, c, "edit", placed));

  // Live state per world (not stored: bodies go home and health refills after a restart).
  function liveOf(world) {
    return (world.comp ||= { hp: new Map(), taken: new Map(), used: new Map(), bodies: new Map(), auth: new Map(), seq: 0 });
  }
  const setOf = (world, target) => {
    const r = placed.get(world, idOf(target));
    if (!r || !r.data) return null;
    try { return JSON.parse(r.data); } catch { return null; }
  };

  const sensors = createDoorSensors({ placed, broadcast, rank, setOf });

  function allowed(c, kind, perSecond, burst) {
    const now = Date.now();
    const b = (c.compRate ||= {})[kind] ||= { tokens: burst, at: now };
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSecond);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  // Where an object is now: its body's last checked state, else where it was placed.
  function whereIs(world, target) {
    const b = liveOf(world).bodies.get(target);
    if (b?.last) return b.last;
    const r = placed.get(world, target);
    return r ? { x: r.x, y: r.y, z: r.z } : null;
  }
  const near = (c, world, target, limit) => {
    const at = whereIs(world, target);
    return !c.state || (at && dist(c.state, at) <= limit);
  };

  // ---------------- Physics authority ----------------

  function dynamicBodies(world) {
    const out = [];
    for (const r of placed.list(world, CAT)) {
      let s;
      try { s = JSON.parse(r.data); } catch { continue; }
      const rb = on(s, "Rigidbody");
      if (rb && valueOf(rb, "kinematic") !== "true") out.push({ target: r.id.slice(2), set: s, rec: r });
    }
    return out;
  }

  function jointed(world, target, set) {
    if (set && set.c.some((e) => e.on && TYPES.get(e.t)?.family === "joint")) return true;
    const label = placed.get(world, target)?.label;
    const owner = placed.get(world, target)?.owner;
    if (!label) return false;
    for (const r of placed.list(world, CAT)) {
      if (r.owner !== owner) continue;
      let s;
      try { s = JSON.parse(r.data); } catch { continue; }
      if (s.c.some((e) => e.on && TYPES.get(e.t)?.family === "joint" && valueOf(e, "connect").toLowerCase() === label.toLowerCase())) return true;
    }
    return false;
  }

  const present = (world, c) => { for (const p of world.players.values()) if (p === c) return true; return false; };
  function authOf(world, target) {
    const b = liveOf(world).bodies.get(target);
    if (b?.claim && present(world, b.claim) && Date.now() - b.seen < PHYS.claimHoldMs) return b.claim;
    if (b) b.claim = null;
    return placed.keeperOf(world);
  }
  function tellAuth(world, target) {
    const live = liveOf(world);
    const a = authOf(world, target);
    const by = a ? String(a.id) : "";
    if (live.auth.get(target) === by) return;
    live.auth.set(target, by);
    broadcast(world, { t: "comp_auth", id: target, by });
  }

  function claim(c, world, m) {
    const target = text(m.id, 40);
    if (!allowed(c, "claim", 4, 8)) return;
    const body = dynamicBodies(world).find((b) => b.target === target);
    if (!body || jointed(world, target, body.set)) return;
    if (!near(c, world, target, PHYS.claimRange)) return;
    const live = liveOf(world);
    const b = live.bodies.get(target) || {};
    const holder = authOf(world, target);
    if (holder === c) return;
    if (b.claim && b.claim !== c && Date.now() - b.seen < PHYS.claimGapMs) return;   // someone is pushing it right now
    b.claim = c;
    b.seen = Date.now();
    live.bodies.set(target, b);
    tellAuth(world, target);
  }

  function phys(c, world, m) {
    if (!allowed(c, "phys", 15, 30)) return;
    const ids = Array.isArray(m.ids) ? m.ids.slice(0, PHYS.perPacket) : [];
    const p = Array.isArray(m.p) ? m.p : [];
    if (!ids.length || p.length < ids.length * 10) return;
    const live = liveOf(world);
    const now = Date.now();
    const okIds = [], okP = [];
    let bad = 0;
    const bodies = new Map(dynamicBodies(world).map((b) => [b.target, b]));
    ids.forEach((raw, i) => {
      const target = typeof raw === "string" ? raw : "";
      const body = bodies.get(target);
      if (!body || authOf(world, target) !== c) return;
      const v = p.slice(i * 10, i * 10 + 10);
      if (!v.every(Number.isFinite)) { bad++; return; }
      const at = { x: v[0], y: v[1], z: v[2] };
      const speed = Math.hypot(v[7], v[8], v[9]);
      const home = body.rec.kind === "fx" ? null : placed.get(world, target);
      const b = live.bodies.get(target) || {};
      if (speed > PHYS.maxSpeed + 1) { bad++; return; }
      if (home && dist(at, home) > PHYS.travel) { bad++; return; }
      if (b.last) {
        const dt = Math.min(2, (now - b.last.t) / 1000);
        if (dist(at, b.last) > PHYS.maxSpeed * dt + 3) { bad++; return; }
      }
      b.last = { ...at, t: now };
      if (b.claim === c) b.seen = now;
      live.bodies.set(target, b);
      okIds.push(target);
      okP.push(...v.map(round));
    });
    if (bad) {
      c.compBad = (c.compBad || 0) + bad;
      if (c.compBad >= 30) { c.compBad = 0; ac?.flag?.(c, "physics", "physics states that break the speed or distance rules"); }
    }
    if (okIds.length) broadcast(world, { t: "comp_phys", ids: okIds, p: okP }, c);
  }

  // ---------------- Sets and tags ----------------

  function hello(c) {
    const world = worldOf(c);
    if (!world) return;
    const live = liveOf(world);
    const now = Date.now();
    const auth = [], by = [];
    for (const b of dynamicBodies(world)) { const a = authOf(world, b.target); auth.push(b.target); by.push(a ? String(a.id) : ""); }
    const hpIds = [], hp = [], hpMax = [], hpWait = [];
    for (const [id, h] of live.hp) { hpIds.push(id); hp.push(h.hp); hpMax.push(h.max); hpWait.push(h.until === Infinity ? -1 : Math.max(0, (h.until - now) / 1000)); }
    const takenIds = [], takenWait = [];
    for (const [id, until] of live.taken) if (until > now) { takenIds.push(id); takenWait.push((until - now) / 1000); }
    send(c.ws, { t: "comp_live", doorMotions: 9, ...sensors.snapshot(world), tags: JSON.stringify(tagsOf(world)), auth, by, hpIds, hp, hpMax, hpWait, takenIds, takenWait });
  }

  function linksError(world, source, set) {
    const seen = new Set();
    for (const link of set?.c || []) {
      if (link.t !== "Connection" || !link.on) continue;
      const target = placed.get(world, valueOf(link, "target"));
      if (!source.owner || !target || !TARGET_CATS.has(target.cat) || target.owner !== source.owner)
        return "Choose a target belonging to the same owner.";
      const action = valueOf(link, "action");
      const components = source.id === target.id ? set : setOf(world, target.id);
      const has = kind => components && on(components, kind);
      const builtIn = (cat, kind) => target.cat === cat && target.kind === kind;
      let ok = false;
      switch (action) {
        case HOLD: case "Toggle door": case "Open door": case "Close door": ok = builtIn("script", "Door"); break;
        case "Toggle light": case "Turn light on": case "Turn light off":
          ok = builtIn("script", "Lamp") || builtIn("fx", "Light") || has("Light"); break;
        case "Toggle mover": case "Start mover": case "Stop mover": ok = has("Mover"); break;
        case "Toggle particles": case "Play particles": case "Stop particles": ok = builtIn("fx", "Emitter") || has("Particles"); break;
        case "Play sound": case "Stop sound": ok = has("AudioSource"); break;
      }
      if (!ok) return "The selected object does not support that action.";
      const key = target.id + "/" + action;
      if (seen.has(key)) return "This connection already exists.";
      seen.add(key);
    }
    return "";
  }

  function set(c, m) {
    const world = worldOf(c);
    if (!world) return;
    const target = text(m.id, 40);
    const r = placed.get(world, target);
    if (!r || !TARGET_CATS.has(r.cat)) return error(c, "That object is gone.");
    if (!canEdit(c, world, r)) return error(c, "Only the owner, the server owner or staff can change this.");
    const lock = placed.lockedFor?.(world, target, c);
    if (lock) return error(c, `${lock.name || "Someone"} is editing this right now.`);
    if (!allowed(c, "set", 4, 10)) return error(c, "Slow down a little.");
    const checked = checkSet(m.data, r.cat, tagsOf(world));
    if (checked.error) return error(c, checked.error);
    if ((r.cat !== "script" || r.kind !== "Door") && checked.set?.c.some(e => e.t === "DoorMotion"))
      return error(c, "Door Motion can only be added to a scripted Door.");
    const invalidLink = linksError(world, r, checked.set) || sensors.validate(c,world,r,checked.set);
    if (invalidLink) return error(c, invalidLink);
    // World budgets, counting every other object's set.
    const total = costOf(checked.set);
    for (const x of placed.list(world, CAT)) {
      if (x.id === idOf(target)) continue;
      let s;
      try { s = JSON.parse(x.data); } catch { continue; }
      const cost = costOf(s);
      for (const k of Object.keys(total)) total[k] += cost[k];
    }
    // Only refuse edits that add to a budget that is already full.
    const before = costOf(setOf(world, target)), after = costOf(checked.set);
    for (const [k, n] of Object.entries(total)) if (n > LIMITS[k] && after[k] > before[k]) return error(c, `This server has the most ${k} allowed (${LIMITS[k]}).`);
    const live = liveOf(world);
    if (!checked.data) {
      if (placed.drop(world, idOf(target))) broadcast(world, { t: "comp_gone", id: target });
      live.hp.delete(target); live.taken.delete(target); live.bodies.delete(target);
      return;
    }
    placed.put(world, { id: idOf(target), cat: CAT, kind: r.cat, owner: r.owner, ownerName: r.ownerName, label: r.label,
                        x: r.x, y: r.y, z: r.z, rx: r.rx, ry: r.ry, rz: r.rz, sx: r.sx, sy: r.sy, sz: r.sz, data: checked.data, state: "" });
    // Edited: health refills, bodies start over from where they were placed.
    const health = on(checked.set, "Health");
    if (health) live.hp.set(target, { hp: numOf(valueOf(health, "max"), { min: 1, max: 10000 }), max: numOf(valueOf(health, "max"), { min: 1, max: 10000 }), until: 0 });
    else live.hp.delete(target);
    live.bodies.delete(target);
    broadcast(world, { t: "comp_set", id: target, data: checked.data });
    if (checked.data.includes(HOLD) || sensors.controlsDoor(world,target) || sensors.hasSource(world,target)) sensors.tickDoors(world,true);
    if (health) broadcast(world, { t: "comp_hp", id: target, hp: live.hp.get(target).hp, max: live.hp.get(target).max, wait: 0 });
  }

  function tags(c, m) {
    const world = worldOf(c);
    if (!world) return;
    if (c.guest || (rank(c) < 1 && (world.official || world.owner !== c.user))) return error(c, "Only the server owner or staff can change tags and layers.");
    if (!allowed(c, "tags", 2, 5)) return error(c, "Slow down a little.");
    let t;
    try { t = JSON.parse(String(m.data ?? "")); } catch { return error(c, "Those tags aren't valid."); }
    if (String(m.data).length > 8192) return error(c, "Those tags aren't valid.");
    const clean = cleanTags(t);
    placed.meta(world, "comp.tags", clean);
    broadcast(world, { t: "comp_tags", data: JSON.stringify(clean) });
  }

  // ---------------- Health, pickups, interact ----------------

  function fire(world, target, ev, node, by, amount) {
    const r = placed.get(world, target);
    if (!r || r.cat !== "script") return;
    const seq = world.scripts ? ++world.scripts.seq : ++liveOf(world).seq;
    broadcast(world, { t: "script_fire", id: target, ev, node, by: by ? by.id : "", seq, amount });
  }

  function hit(c, m) {
    const world = worldOf(c);
    if (!world) return;
    const target = text(m.id, 40);
    const s = setOf(world, target);
    const health = s && on(s, "Health");
    if (!health || !allowed(c, "hit", 5, 8) || !near(c, world, target, 8)) return;
    const live = liveOf(world);
    const max = numOf(valueOf(health, "max"), { min: 1, max: 10000 });
    const h = live.hp.get(target) || { hp: max, max, until: 0 };
    if (h.hp <= 0) return;
    h.hp = Math.max(0, h.hp - Math.max(0, Math.min(50, Number(m.amount) || 0)));
    let wait = 0;
    if (h.hp <= 0) {
      const respawn = numOf(valueOf(health, "respawn"), { min: 0, max: 600 });
      h.until = respawn > 0 ? Date.now() + respawn * 1000 : Infinity;
      wait = respawn > 0 ? respawn : -1;
    }
    live.hp.set(target, h);
    broadcast(world, { t: "comp_hp", id: target, hp: h.hp, max: h.max, wait });
    if (h.hp <= 0) fire(world, target, "broken", 0, c, 0);
  }

  function pickup(c, m) {
    const world = worldOf(c);
    if (!world || c.guest) return;
    const target = text(m.id, 40);
    const s = setOf(world, target);
    const pick = s && on(s, "Pickup");
    if (!pick || !allowed(c, "pickup", 2, 4) || !near(c, world, target, 5)) return;
    const live = liveOf(world);
    if ((live.taken.get(target) || 0) > Date.now()) return;
    if ((live.hp.get(target)?.hp ?? 1) <= 0) return;
    const item = PICKUP_ITEMS.indexOf(valueOf(pick, "item")) + 1;
    const n = numOf(valueOf(pick, "count"), { min: 1, max: 5, step: 1 });
    if (item <= 0) return;
    const respawn = numOf(valueOf(pick, "respawn"), { min: 5, max: 3600 });
    live.taken.set(target, Date.now() + respawn * 1000);
    ac?.gained?.(c, item, n);
    send(c.ws, { t: "comp_given", item, n });
    broadcast(world, { t: "comp_taken", id: target, wait: respawn });
  }

  function use(c, m) {
    const world = worldOf(c);
    if (!world) return;
    const target = text(m.id, 40);
    const s = setOf(world, target);
    const it = s && on(s, "Interactable");
    if (!it || !allowed(c, "use", 6, 10)) return;
    if (!near(c, world, target, numOf(valueOf(it, "range"), { min: 1, max: 6 }) + 2.5)) return;
    const live = liveOf(world);
    const cooldown = numOf(valueOf(it, "cooldown"), { min: 0, max: 60 }) * 1000;
    if (Date.now() - (live.used.get(target) || 0) < cooldown) return;
    live.used.set(target, Date.now());
    const seq = world.scripts ? ++world.scripts.seq : ++live.seq;
    broadcast(world, { t: "comp_used", id: target, by: String(c.id), seq });
  }

  // Trigger and collide nodes: the object's script must have that node.
  function event(c, m) {
    const world = worldOf(c);
    if (!world || (m.ev !== "trigger" && m.ev !== "collide")) return;
    const target = text(m.id, 40);
    const r = placed.get(world, target);
    if (!r || r.cat !== "script" || !r.data || !allowed(c, "event", 10, 20)) return;
    let graph;
    try { graph = JSON.parse(r.data); } catch { return; }
    const node = (graph.nodes || []).find((n) => n.id === m.node && n.type === (m.ev === "trigger" ? "OnTriggerTag" : "OnCollideTag"));
    if (!node) return;
    if (m.ev === "collide" && authOf(world, target) !== c) return;   // the game simulating it reports collisions
    if (!near(c, world, target, 30)) return;
    fire(world, target, m.ev, node.id, c, Math.max(0, Math.min(100, Number(m.amount) || 0)));
  }

  // ---------------- Upkeep ----------------

  // Once a second: hand bodies back, refill health, put pickups back.
  function tick() {
    const now = Date.now();
    for (const world of servers.values()) {
      if (!world.placed || !world.players?.size) continue;
      const live = liveOf(world);
      for (const b of dynamicBodies(world)) tellAuth(world, b.target);
      for (const [id, h] of live.hp) if (h.hp <= 0 && h.until <= now) { h.hp = h.max; h.until = 0; broadcast(world, { t: "comp_hp", id, hp: h.hp, max: h.max, wait: 0 }); }
      for (const [id, until] of live.taken) if (until <= now) { live.taken.delete(id); broadcast(world, { t: "comp_taken", id, wait: 0 }); }
    }
  }
  const timer = setInterval(tick, 1000);
  timer.unref?.();

  const doorTimer = setInterval(() => {
    for (const world of servers.values())
      if (world.placed && (world.players?.size || sensors.active(world))) sensors.tickDoors(world);
  }, 100);
  doorTimer.unref?.();

  // An object went: its components go too.
  placed.onDrop?.((world, id) => {
    if (id.startsWith("c:")) {
      if (sensors.hasSource(world,id.slice(2))) sensors.tickDoors(world,true);
      return;
    }
    if (sensors.controlsDoor(world,id)) sensors.tickDoors(world,true);
    if (placed.drop(world, idOf(id))) broadcast(world, { t: "comp_gone", id });
    const live = world.comp;
    if (live) { live.hp.delete(id); live.taken.delete(id); live.bodies.delete(id); live.auth.delete(id); }
  });

  function handle(c, m) {
    if (typeof m.t !== "string" || !m.t.startsWith("comp_")) return false;
    const world = worldOf(c);
    if (!world) return true;
    if (!world.placedLoaded) { placed.ready(world).then(() => { if (c.room === world.id) run(c, m); }); return true; }
    return run(c, m);
  }
  function run(c, m) {
    switch (m.t) {
      case "comp_hello":
        sensors.preview(c,worldOf(c),m.preview === true);
        hello(c); return true;
      case "comp_preview":
        sensors.preview(c,worldOf(c),m.preview === true);
        return true;
      case "comp_set": set(c, m); return true;
      case "comp_tags": tags(c, m); return true;
      case "comp_claim": claim(c, worldOf(c), m); return true;
      case "comp_phys": phys(c, worldOf(c), m); return true;
      case "comp_hit": hit(c, m); return true;
      case "comp_pickup": pickup(c, m); return true;
      case "comp_use": use(c, m); return true;
      case "comp_event": event(c, m); return true;
    }
    return true;
  }

  return { handle, tick, checkSet, LIMITS, tickDoors:sensors.tickDoors, controlsDoor:sensors.controlsDoor };
}
