// Prefab instances (the game's Create mode Project window, Assets/Studio/Project).
//
// A prefab is an asset in the player's account (Supabase/assets.sql, read by
// the game directly). When it is placed, its objects become ordinary placed
// objects (scripts.js, models.js, ui.js and other modules, each with its own
// checks), and the instance itself is one record in the placed store with
// cat "prefab": kind = the prefab asset's id, label = its name, x..sz = the
// instance's pivot, data = which placed objects belong to it and what the
// prefab last gave each of them:
//
//   "v1|<prefab version>|k,cat,id,px,py,pz,qx,qy,qz,qw,sx,sy,sz,hl,hp;..."
//
// The game works out per-instance overrides from that, and pushes prefab
// changes to instances with the modules' own messages. This module only keeps
// the grouping, checks it, and shares it, so it stays the same in every game in
// the server and after a restart.
//
// Messages (game -> server): prefab_put {id, def, label, data, x, y, z, rx, ry, rz, sx, sy, sz},
// prefab_remove {id}. (server -> game): prefab_inst {inst}, prefab_gone {id},
// prefab_error {msg, id}. Instances also come in placed_world (placed.js).
import { allows } from "./perms.js";   // who may build, edit and shape here (server permissions)

export const PREFAB_LIMITS = {
  members: 40,
  data: 7000,
  name: 48,
  perPlayer: Number(process.env.PREFABS_PER_PLAYER) || 60,
  perServer: Number(process.env.PREFABS_PER_SERVER) || 250,
  reach: Number(process.env.PREFAB_REACH) || 30,
  spread: 200,       // members within this many metres of the pivot
};
const OFFICIAL_BUILD = (process.env.SCRIPTS_OFFICIAL || "staff").toLowerCase();   // same switch as scripts.js
const CAT = "prefab";
const NOT_MEMBERS = new Set([CAT, "meta", "mdef"]);

const num = (v, limit) => (Number.isFinite(v) ? Math.max(-limit, Math.min(limit, v)) : 0);
const round = (v) => Math.round(v * 1000) / 1000;
const angle = (v) => round((((Number.isFinite(v) ? v : 0) % 360) + 360) % 360);
const size = (v) => (Number.isFinite(v) && v > 0 ? round(Math.min(1000, Math.max(0.1, v))) : 1);
const label = (raw, max) => String(raw ?? "").replace(/[^\x20-\x7e]|[<>"\\]/g, "").trim().slice(0, max);

const NUM = /^-?\d{1,6}(\.\d{1,6})?(e-?\d{1,2})?$/i;
const HASH = /^([0-9a-f]{8}|-)$/;

// Checks instance data. Returns { data, members: [{k, cat, id}] } or { error }.
export function checkInstance(text) {
  const L = PREFAB_LIMITS;
  if (typeof text !== "string" || text.length > L.data) return { error: "That prefab instance is too big." };
  const top = text.split("|");
  if (top.length !== 3 || top[0] !== "v1" || !/^\d{1,16}$/.test(top[1])) return { error: "That prefab instance is broken." };
  const members = [];
  if (top[2].length) {
    const parts = top[2].split(";");
    if (parts.length > L.members) return { error: `A prefab can hold up to ${L.members} objects.` };
    const keys = new Set(), ids = new Set();
    for (const p of parts) {
      const f = p.split(",");
      if (f.length !== 15) return { error: "That prefab instance is broken." };
      const [k, cat, id] = f;
      if (!/^\d{1,9}$/.test(k) || keys.has(k)) return { error: "That prefab instance is broken." };
      if (!/^[a-z0-9_]{1,16}$/.test(cat) || NOT_MEMBERS.has(cat)) return { error: "That prefab instance is broken." };
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || ids.has(cat + ":" + id)) return { error: "That prefab instance is broken." };
      const n = f.slice(3, 13);
      if (!n.every((x) => NUM.test(x))) return { error: "That prefab instance is broken." };
      const v = n.map(Number);
      if (v.slice(0, 3).some((x) => Math.abs(x) > L.spread)) return { error: "A prefab's objects must stay close together." };
      if (v.slice(3, 7).some((x) => Math.abs(x) > 1.001)) return { error: "That prefab instance is broken." };
      // Local scales are ratios of member and root world scales, each 0.1 to 1000.
      if (v.slice(7, 10).some((x) => !(x >= 0.0001 && x <= 10000))) return { error: "That prefab instance is broken." };
      if (!HASH.test(f[13]) || !HASH.test(f[14])) return { error: "That prefab instance is broken." };
      keys.add(k); ids.add(cat + ":" + id);
      members.push({ k: Number(k), cat, id });
    }
  }
  return { data: text, members };
}

export function createPrefabs({ servers, send, broadcast, rank, placed }) {
  const L = PREFAB_LIMITS;
  const worldOf = (c) => (c.room ? servers.get(c.room) : null);
  const error = (c, msg, id) => send(c.ws, { t: "prefab_error", msg, id: id || "" });
  const instances = (world) => placed.list(world, CAT);
  const wire = (r) => ({ id: r.id, def: r.kind, label: r.label, owner: r.owner, ownerName: r.ownerName, data: r.data,
                         x: r.x, y: r.y, z: r.z, rx: r.rx, ry: r.ry, rz: r.rz, sx: r.sx, sy: r.sy, sz: r.sz });

  function allowed(c, kind, perSecond, burst) {
    const now = Date.now();
    const b = (c.prefabRate ||= {})[kind] ||= { tokens: burst, at: now };
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSecond);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  // Same rules as scripted objects and models: the "Everyone can build" switch.
  function canBuild(c, world) {
    if (c.guest) return false;
    if (rank(c) >= 1) return true;
    if (world.official) return OFFICIAL_BUILD === "all";
    return allows(world, c, "build", placed);
  }
  const canEdit = (c, world, r) => !c.guest && (r.owner === c.user || rank(c) >= 1 || allows(world, c, "edit", placed));

  function near(c, x, y, z) {
    const s = c.state;
    if (!s) return true;
    return Math.hypot(s.x - x, s.y - y, s.z - z) <= L.reach;
  }

  function put(c, m) {
    const world = worldOf(c);
    if (!world) return;
    const id = typeof m.id === "string" && /^p[0-9a-f]{8}$/.test(m.id) ? m.id : null;
    if (!id) return error(c, "That prefab instance is broken.");
    if (typeof m.def !== "string" || !/^a[0-9a-f]{12}$/.test(m.def)) return error(c, "That prefab instance is broken.", id);
    if (!allowed(c, "put", 4, 12)) return error(c, "Slow down a little.", id);
    const checked = checkInstance(m.data);
    if (checked.error) return error(c, checked.error, id);
    // Members that already exist must be the kind the instance says.
    for (const mem of checked.members) {
      const r = placed.get(world, mem.id);
      if (r && r.cat !== mem.cat) return error(c, "That prefab instance is broken.", id);
    }
    const x = num(m.x, 5000), y = num(m.y, 5000), z = num(m.z, 5000);
    const old = placed.get(world, id);
    if (old && old.cat !== CAT) return error(c, "That prefab instance is broken.", id);
    if (old) {
      if (!canEdit(c, world, old)) return error(c, "Only the owner, the server owner or staff can change this.", id);
      const moved = Math.hypot(x - old.x, y - old.y, z - old.z) > 0.001;
      if (moved && !near(c, x, y, z)) return error(c, "Move it close to you.", id);
    } else {
      if (!canBuild(c, world)) return error(c, world.official ? "Only staff can build on official servers." : c.guest ? "Guests can't build. Create an account to build." : "Only the server owner can build here.", id);
      const all = instances(world);
      if (all.length >= L.perServer) return error(c, `This server has the most prefabs allowed (${L.perServer}).`, id);
      if (rank(c) < 1 && all.filter((r) => r.owner === c.user).length >= L.perPlayer) return error(c, `You have placed the most prefabs allowed (${L.perPlayer}).`, id);
      if (!near(c, x, y, z)) return error(c, "Place it close to you.", id);
    }
    const r = placed.put(world, {
      id, cat: CAT, kind: m.def, owner: old ? old.owner : c.user, ownerName: old ? old.ownerName : c.name || "",
      label: label(m.label, L.name) || (old ? old.label : "Prefab"), x: round(x), y: round(y), z: round(z),
      rx: angle(m.rx), ry: angle(m.ry), rz: angle(m.rz), sx: size(m.sx), sy: size(m.sy), sz: size(m.sz), data: checked.data, state: "",
    });
    if (r) broadcast(world, { t: "prefab_inst", inst: wire(r) });
  }

  function remove(c, m) {
    const world = worldOf(c);
    const r = world && placed.get(world, String(m.id || ""));
    if (!r || r.cat !== CAT) return;
    if (!canEdit(c, world, r)) return error(c, "Only the owner, the server owner or staff can remove this.", r.id);
    placed.drop(world, r.id);
    broadcast(world, { t: "prefab_gone", id: r.id });
  }

  // Every message waits for the world's saved objects to be loaded first.
  function handle(c, m) {
    if (typeof m.t !== "string" || !m.t.startsWith("prefab_")) return false;
    const world = worldOf(c);
    if (!world) return true;
    if (!world.placedLoaded) { placed.ready(world).then(() => { if (c.room === world.id) run(c, m); }); return true; }
    return run(c, m);
  }
  function run(c, m) {
    switch (m.t) {
      case "prefab_put": put(c, m); return true;
      case "prefab_remove": remove(c, m); return true;
    }
    return false;
  }

  return { handle, LIMITS: L };
}
