// Player-shaped ground (the game's Assets/Studio/Create/Terrain): hills,
// painted ground and foliage made with Create mode's Terrain tab.
//
// The ground is a grid of 16 m tiles. Each tile is one placed-store record
// (cat "terrain", id "tr<x>_<z>", y = the tile's base height, data = the tile
// text), so tiles persist with everything else (placed.js) and arrive in
// placed_world. A tile is 33 x 33 points 0.5 m apart, each with a raise above
// the base (cm, 0..3000) and a paint material (0..8), plus up to 64 foliage
// pieces. TerrainTile.cs documents the text form; decode() below reads the same.
//
// Who may change a point: staff and the server owner anywhere; other players
// (never guests) only inside a claim post's radius where they are authorized
// (build.js). The server compares the new tile with the stored one and checks
// every changed point and foliage piece, so a client can't sneak edits outside.
//
// Messages (game -> server): terrain_set {id, y, data}, terrain_clear {id}.
// (server -> game): terrain_tile {tile}, terrain_gone {id}, terrain_error {msg}.
// A refused edit is answered with the stored tile so the game puts it back.
import { allows } from "./perms.js";   // who may build, edit and shape here (server permissions)

const CLAIM_RADIUS = 25;   // same as build.js (claim posts)

export const TERRAIN = {
  size: 16, cells: 32, side: 33, points: 33 * 33, maxCm: 3000, materials: 9, kinds: 6, foliage: 64, chars: 12000,
  perPlayer: Number(process.env.TERRAIN_PER_PLAYER) || 120,
  perServer: Number(process.env.TERRAIN_PER_SERVER) || 1500,
  bytesPerServer: Number(process.env.TERRAIN_BYTES_PER_SERVER) || 4_000_000,
  reach: Number(process.env.TERRAIN_REACH) || 60,
};
const CAT = "terrain";
const T = TERRAIN;

export function parseId(id) {
  const m = typeof id === "string" && /^tr(-?\d{1,4})_(-?\d{1,4})$/.exec(id);
  return m ? { tx: Number(m[1]), tz: Number(m[2]) } : null;
}

// Tile text -> { height: Int16Array, paint: Uint8Array, plants: [{kind,x,z,turn,size}] } or { error }.
export function decode(text) {
  if (typeof text !== "string" || !text.startsWith("t1") || text.length > T.chars) return { error: "That isn't ground." };
  const b64 = text.slice(2);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) return { error: "That ground is broken." };
  const packed = Buffer.from(b64, "base64");
  const max = 1 + T.points * 3 + 1 + T.foliage * 5;
  const raw = Buffer.alloc(max);
  let n = 0;
  for (let k = 0; k < packed.length;) {
    const b = packed[k++];
    if (b !== 0) { if (n >= max) return { error: "That ground is broken." }; raw[n++] = b; continue; }
    if (k >= packed.length) return { error: "That ground is broken." };
    const run = packed[k++];
    if (run === 0 || n + run > max) return { error: "That ground is broken." };
    n += run;   // the buffer starts zeroed
  }
  const need = 1 + T.points * 3 + 1;
  if (n < need || raw[0] !== 1) return { error: "That ground was made by a different game version." };
  const count = raw[need - 1];
  if (count > T.foliage || n !== need + count * 5) return { error: "That ground is broken." };
  const height = new Int16Array(T.points), paint = new Uint8Array(T.points);
  for (let k = 0; k < T.points; k++) {
    const v = raw.readInt16LE(1 + k * 2);
    if (v < 0 || v > T.maxCm) return { error: "That ground is broken." };
    height[k] = v;
    const p = raw[1 + T.points * 2 + k];
    if (p >= T.materials) return { error: "That ground is broken." };
    paint[k] = p;
  }
  const plants = [];
  for (let k = 0; k < count; k++) {
    const o = need + k * 5;
    if (raw[o] >= T.kinds) return { error: "That ground is broken." };
    plants.push({ kind: raw[o], x: raw[o + 1], z: raw[o + 2], turn: raw[o + 3], size: raw[o + 4] });
  }
  return { height, paint, plants };
}

const isEmpty = (t) => t.plants.length === 0 && t.height.every((h) => h === 0) && t.paint.every((p) => p === 0);
const plantKey = (p) => `${p.kind},${p.x},${p.z},${p.turn},${p.size}`;

// World positions (x, z) of everything that differs between two decoded tiles.
export function changes(tx, tz, before, after) {
  const out = [];
  const ox = tx * T.size, oz = tz * T.size, step = T.size / T.cells;
  for (let k = 0; k < T.points; k++) {
    const bh = before ? before.height[k] : 0, bp = before ? before.paint[k] : 0;
    if (bh !== after.height[k] || bp !== after.paint[k]) out.push({ x: ox + (k % T.side) * step, z: oz + Math.floor(k / T.side) * step });
  }
  const count = new Map();
  for (const p of before ? before.plants : []) count.set(plantKey(p), (count.get(plantKey(p)) || 0) + 1);
  const at = (p) => ({ x: ox + (p.x / 255) * T.size, z: oz + (p.z / 255) * T.size });
  for (const p of after.plants) {
    const k = plantKey(p), c = count.get(k) || 0;
    if (c > 0) count.set(k, c - 1); else out.push(at(p));
  }
  for (const [k, c] of count) if (c > 0) { const [, x, z] = k.split(",").map(Number); for (let i = 0; i < c; i++) out.push(at({ x, z })); }
  return out;
}

export function createTerrain({ servers, send, broadcast, rank, placed }) {
  const worldOf = (c) => (c.room ? servers.get(c.room) : null);
  const error = (c, msg) => send(c.ws, { t: "terrain_error", msg });
  const wire = (r) => ({ id: r.id, cat: CAT, owner: r.owner, ownerName: r.ownerName, x: r.x, y: r.y, z: r.z, data: r.data });
  const override = (c, world) => !c.guest && (rank(c) >= 1 || allows(world, c, "terrain", placed));

  function allowed(c, perSecond, burst) {
    const now = Date.now();
    const b = (c.terrainRate ||= { tokens: burst, at: now });
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSecond);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  // Inside at least one claim, and authorized on every claim that covers the spot.
  function mayShape(world, user, at) {
    const claims = placed.list(world, "build").filter((r) => r.kind === "Claim post" && Math.hypot(r.x - at.x, r.z - at.z) <= CLAIM_RADIUS);
    if (claims.length === 0) return false;
    return claims.every((cl) => {
      if (cl.owner === user) return true;
      try { const d = JSON.parse(cl.data || "{}"); return Array.isArray(d.auth) && d.auth.includes(user); } catch { return false; }
    });
  }

  // Puts the sender's copy back after a refusal.
  function restore(c, world, id) {
    const r = placed.get(world, id);
    if (r && r.cat === CAT) send(c.ws, { t: "terrain_tile", tile: wire(r) });
    else send(c.ws, { t: "terrain_gone", id });
  }

  function set(c, m, clearing) {
    const world = worldOf(c);
    if (!world) return;
    const where = parseId(m.id);
    if (!where) return;
    const refuse = (msg) => { error(c, msg); restore(c, world, m.id); };
    if (c.guest) return refuse("Guests can't shape the ground. Create an account first.");
    if (!allowed(c, 4, 12)) return refuse("Slow down a little.");
    const old = placed.get(world, m.id);
    const stored = old && old.cat === CAT ? old : null;
    if (old && !stored) return refuse("That spot can't be shaped.");
    const before = stored ? decode(stored.data) : null;
    if (before && before.error) return refuse("That ground is broken.");
    const after = clearing ? decode(emptyText()) : decode(m.data);
    if (after.error) return refuse(after.error);
    const cx = (where.tx + 0.5) * T.size, cz = (where.tz + 0.5) * T.size;
    const s = c.state;
    if (s && Math.hypot(s.x - cx, s.z - cz) > T.reach) return refuse("Shape the ground close to you.");
    let y = stored ? stored.y : Number(m.y);
    if (!Number.isFinite(y) || Math.abs(y) > 5000 || (s && Math.abs(y - s.y) > T.reach)) return refuse("That ground is too far away.");
    y = Math.round(y * 100) / 100;
    if (!override(c, world)) {
      for (const at of changes(where.tx, where.tz, before, after))
        if (!mayShape(world, c.user, at)) return refuse("You can only shape the ground inside a claim you're authorized on.");
    }
    if (isEmpty(after)) {
      if (stored) { placed.drop(world, m.id); broadcast(world, { t: "terrain_gone", id: m.id }, c); }
      return;
    }
    if (!stored) {
      const all = placed.list(world, CAT);
      if (all.length >= T.perServer) return refuse(`This server has the most shaped ground allowed (${T.perServer} squares).`);
      if (!override(c, world) && all.filter((r) => r.owner === c.user).length >= T.perPlayer) return refuse(`You have shaped the most ground allowed (${T.perPlayer} squares).`);
    }
    const bytes = placed.list(world, CAT).reduce((sum, r) => sum + (r.id === m.id ? 0 : r.data.length), 0);
    if (bytes + m.data.length > T.bytesPerServer) return refuse("This server has no room left for shaped ground.");
    const r = placed.put(world, { id: m.id, cat: CAT, kind: "tile", owner: stored ? stored.owner : c.user, ownerName: stored ? stored.ownerName : c.name || "",
                                  label: "Ground", x: cx, y, z: cz, data: m.data });
    if (r) broadcast(world, { t: "terrain_tile", tile: wire(r) }, c);
  }

  let empty = null;
  function emptyText() {
    if (!empty) {
      // Version byte, then 1089*3 + 1 zero bytes, run-length packed.
      const bytes = [1];
      let zeros = T.points * 3 + 1;
      while (zeros > 0) { const run = Math.min(255, zeros); bytes.push(0, run); zeros -= run; }
      empty = "t1" + Buffer.from(bytes).toString("base64");
    }
    return empty;
  }

  function handle(c, m) {
    if (typeof m.t !== "string" || !m.t.startsWith("terrain_")) return false;
    const world = worldOf(c);
    if (!world) return true;
    if (!world.placedLoaded) { placed.ready(world).then(() => { if (c.room === world.id) run(c, m); }); return true; }
    return run(c, m);
  }
  function run(c, m) {
    switch (m.t) {
      case "terrain_set": set(c, m, false); return true;
      case "terrain_clear": set(c, m, true); return true;
    }
    return false;
  }

  return { handle, LIMITS: T, emptyText };
}
