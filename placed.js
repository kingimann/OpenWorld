// Placed objects: one store for everything players put into a server
// (scripted objects from scripts.js with cat "script", base building pieces
// with cat "build"), kept across restarts in Supabase (Supabase/placed.sql)
// when SUPABASE_SECRET is set, otherwise in memory only.
//
//   ready(world)          load the world's objects once (async; safe to call often)
//   list(world, cat?)     records, optionally of one cat
//   get(world, id)        one record
//   put(world, rec)       add or replace a whole record (written within FLUSH_MS)
//   setState(world, id, s) replace only the live state text
//   drop(world, id)       remove a record (onDrop(fn) hears it: fn(world, id))
//   meta(world, key, v?)  small per-world settings (stored as cat "meta")
//   virtual(prefix, cat)  ids with this prefix may be locked before they have a record
//   snapshot(c, world)    send placed_world to one player (never the cats in
//                         `hidden`, private records such as rented flats, cat "apt")
//   flushAll()            write everything now (shutdown)
//
// Record: { id, cat, kind, owner, ownerName, label, x, y, z, rx, ry, rz, sx, sy, sz, data, state }
// data and state are JSON text that each module reads itself.
//
// Messages: game -> server placed_hello, placed_state {id, state}, placed_lock {id, on};
// server -> game placed_world {items, keeper, locks}, placed_state {id, state},
// placed_locked {id, user, name} (empty user = free again).
//
// Edit locks: while a player has an object selected in Create mode (or open in
// an editor) their game holds a lock on it, refreshed every few seconds. Other
// players see who is editing it and modules refuse their changes
// (lockedFor(world, id, c)). Locks end when released, after LOCK_MS without a
// refresh, or when the holder leaves. Who may lock a cat: editable(cat, fn).
// Live state from the game is accepted only from the world's keeper (the
// player who has been in the server longest) and only for cats that allow it
// (scripts: every game runs the same script, one of them reports the result).

import { isShelf, savedShelfState } from "./shelf-storage.js";

const FLUSH_MS = Number(process.env.PLACED_FLUSH_MS) || 5000;
const STATE_MAX = 4096;
const META = "meta";
const LOCK_MS = Number(process.env.PLACED_LOCK_MS) || 20000;
const text = (v, max) => String(v ?? "").slice(0, max);
const num = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : 0);


// Older save_placed functions clamp axis columns to 100. Keep the exact
// extra scale in the same row on disk so a rolling update doesn't shrink
// large models. Keep the public wire format and the runtime state untouched.
// The table allows 16 KiB, enough for 4096 UTF-16 code units + this header.
const SCALE_TAG = "@ow-scale-v1:";
function storedRecord(row) {
  const axes = [row.sx, row.sy, row.sz].map(n => n > 100 && n <= 1000 ? n : 0);
  if (!axes.some(Boolean) && !row.state.startsWith(SCALE_TAG)) return row;
  return { ...row, state: SCALE_TAG + axes.join(",") + ":" + row.state };
}
function loadedRecord(row) {
  if (typeof row.state !== "string" || !row.state.startsWith(SCALE_TAG)) return row;
  const end = row.state.indexOf(":", SCALE_TAG.length);
  if (end < 0 || end > SCALE_TAG.length + 32) return row;
  const axes = row.state.slice(SCALE_TAG.length, end).split(",").map(Number);
  if (axes.length !== 3 || !axes.every(n => n === 0 || (n > 100 && n <= 1000))) return row;
  const saved = { ...row, state: row.state.slice(end + 1) };
  ["sx","sy","sz"].forEach((axis, i) => {
    if (axes[i] && (row[axis] === 100 || Math.abs(row[axis] - axes[i]) < .001)) saved[axis] = axes[i];
  });
  return saved;
}

export function createPlaced({ secretCall, send, broadcast, gameState = ["script"], hidden = [] }) {
  const dirty = new Map();     // world key -> { world, put: Set ids, gone: Set ids }
  const loading = new Map();   // world key -> Promise
  const editors = new Map();   // cat -> (c, world, rec) => may edit
  const lockWorlds = new Set();   // worlds holding locks (swept for expired ones)
  const virtuals = [];            // [prefix, cat]: ids that may be locked before they have a record (worldedit.js "w:")

  function keyOf(world) {
    if (!world.placedKey) {
      const name = String(world.name || "").trim().toLowerCase().slice(0, 40);
      world.placedKey = world.official ? `o:${world.id}` : world.owner ? `p:${world.owner}:${name}` : `s:${world.id}`;
    }
    return world.placedKey;
  }
  // Records by world key. A server that closes and is created again (same
  // owner and name) gets the same map back while this process runs.
  const kept = new Map();
  function mapOf(world) {
    if (!world.placed) {
      const key = keyOf(world);
      if (!kept.has(key)) kept.set(key, new Map());
      world.placed = kept.get(key);
    }
    return world.placed;
  }

  function clean(rec) {
    return { id: text(rec.id, 40), cat: text(rec.cat, 16), kind: text(rec.kind, 40), owner: rec.owner ? text(rec.owner, 64) : null,
             ownerName: text(rec.ownerName, 40), label: text(rec.label, 60), x: num(rec.x), y: num(rec.y), z: num(rec.z),
             rx: num(rec.rx), ry: num(rec.ry), rz: num(rec.rz), sx: num(rec.sx) || 1, sy: num(rec.sy) || 1, sz: num(rec.sz) || 1,
             data: text(rec.data, 65536), state: isShelf(rec) ? savedShelfState(text(rec.state, STATE_MAX)) : text(rec.state, STATE_MAX) };
  }

  async function ready(world) {
    if (world.placedLoaded) return;
    const key = keyOf(world);
    if (!loading.has(key)) {
      loading.set(key, (async () => {
        let rows = null;
        try { rows = await secretCall?.("load_placed", { p_world: key }); }
        catch (e) { console.error(`Placed objects for ${world.name} could not be loaded: ${e.message}`); }
        const map = mapOf(world);
        if (Array.isArray(rows)) {
          for (const r of rows) {
            if (map.has(r.id)) continue;   // placed while loading: the newer one wins
            map.set(r.id, clean({ ...loadedRecord(r), ownerName: r.owner_name }));
          }
          if (rows.length) console.log(`Loaded ${rows.length} placed objects for ${world.name}`);
        }
        world.placedLoaded = true;
        loading.delete(key);
      })());
    }
    await loading.get(key);
  }

  function mark(world, id, gone) {
    if (world.draft) return;   // a private draft (drafts.js) lives in memory only
    const key = keyOf(world);
    const d = dirty.get(key) || { world, put: new Set(), gone: new Set() };
    d.world = world;
    if (gone) { d.put.delete(id); d.gone.add(id); } else { d.gone.delete(id); d.put.add(id); }
    dirty.set(key, d);
  }

  const list = (world, cat) => [...mapOf(world).values()].filter((r) => (cat ? r.cat === cat : r.cat !== META));
  const get = (world, id) => mapOf(world).get(id) || null;

  function put(world, rec) {
    const r = clean(rec);
    if (!r.id || !r.cat) return null;
    mapOf(world).set(r.id, r);
    mark(world, r.id, false);
    return r;
  }
  function setState(world, id, state) {
    const r = get(world, id);
    if (!r) return null;
    r.state = text(state, STATE_MAX);
    mark(world, id, false);
    return r;
  }
  // Modules that keep data about other modules' objects (components.js) hear when one goes.
  const dropHooks = [];
  const onDrop = (fn) => { if (typeof fn === "function") dropHooks.push(fn); };
  function drop(world, id) {
    if (!mapOf(world).delete(id)) return false;
    world.placedLocks?.delete(id);
    mark(world, id, true);
    for (const fn of dropHooks) { try { fn(world, id); } catch (e) { console.error(`onDrop: ${e.message}`); } }
    return true;
  }
  function meta(world, key, value) {
    const id = "m:" + key;
    if (value === undefined) {
      const r = get(world, id);
      if (!r) return undefined;
      try { return JSON.parse(r.data); } catch { return undefined; }
    }
    put(world, { id, cat: META, kind: key, data: JSON.stringify(value) });
    return value;
  }

  // The player who has been in the server longest reports live state.
  // Players editing a private draft (drafts.js) don't run the live world's scripts.
  const keeperOf = (world) => {
    for (const p of world.players.values()) if (world.draft || !p.draft) return p;
    return null;
  };

  function snapshot(c, world) {
    const k = keeperOf(world);
    const locks = [];
    for (const id of [...(world.placedLocks?.keys() || [])]) {
      const l = lockOf(world, id);
      if (l) locks.push({ id, user: l.user, name: l.name });
    }
    // Content the game downloaded before joining (content.js) goes without its bytes; the game fills them from its cache.
    const have = c.contentHave;
    const shown = list(world).filter((r) => !hidden.includes(r.cat));   // never private records such as rented flats
    const items = have && have.size ? shown.map((r) => (have.has(r.id) ? { ...r, data: "" } : r)) : shown;
    send(c.ws, { t: "placed_world", items, keeper: k ? String(k.id) : "", locks });
  }

  // ---- Edit locks ----
  const editable = (cat, fn) => editors.set(cat, fn);
  // Ids starting with prefix can be locked as cat even before a record exists (generated city objects).
  const virtual = (prefix, cat) => { if (prefix && cat && !virtuals.some(([p]) => p === prefix)) virtuals.push([prefix, cat]); };
  const present = (world, c) => { for (const p of world.players.values()) if (p === c) return true; return false; };
  function lockOf(world, id) {
    const l = world.placedLocks?.get(id);
    if (!l) return null;
    if (l.until < Date.now() || !present(world, l.client)) { world.placedLocks.delete(id); return null; }
    return l;
  }
  // The lock another player holds on this object, or null.
  function lockedFor(world, id, c) {
    const l = lockOf(world, id);
    return l && l.client !== c ? l : null;
  }
  function lock(c, world, m) {
    const id = text(m.id, 40);
    let r = get(world, id);
    if (!r) { const v = virtuals.find(([prefix]) => id.startsWith(prefix)); if (v) r = { id, cat: v[1] }; }
    if (!r || !c.user) return;
    const held = lockOf(world, id);
    if (m.on === false) {
      if (held && held.client === c) { world.placedLocks.delete(id); broadcast(world, { t: "placed_locked", id, user: "", name: "" }); }
      return;
    }
    if (held && held.client !== c) { send(c.ws, { t: "placed_locked", id, user: held.user, name: held.name }); return; }
    const may = editors.get(r.cat);
    if (!may || !may(c, world, r)) return;
    const b = (c.lockRate ||= { tokens: 20, at: Date.now() });
    const now = Date.now();
    b.tokens = Math.min(20, b.tokens + ((now - b.at) / 1000) * 4);
    b.at = now;
    if (b.tokens < 1) return;
    b.tokens -= 1;
    (world.placedLocks ||= new Map()).set(id, { client: c, user: String(c.user), name: c.name || "", until: now + LOCK_MS });
    lockWorlds.add(world);
    if (!held) broadcast(world, { t: "placed_locked", id, user: String(c.user), name: c.name || "" });
  }
  // Ends expired locks and those of players who left, and tells everyone.
  function sweep() {
    for (const world of [...lockWorlds]) {
      const locks = world.placedLocks;
      if (!locks || locks.size === 0) { lockWorlds.delete(world); continue; }
      for (const [id, l] of [...locks]) {
        if (l.until >= Date.now() && present(world, l.client)) continue;
        locks.delete(id);
        if (world.players.size) broadcast(world, { t: "placed_locked", id, user: "", name: "" });
      }
    }
  }
  const sweeper = setInterval(sweep, 2000);
  sweeper.unref?.();

  // Live state sent by a game. Only the keeper, only allowed cats, small JSON.
  function report(c, world, m) {
    if (keeperOf(world) !== c) return;
    const r = get(world, m.id);
    if (!r || isShelf(r) || !gameState.includes(r.cat) || typeof m.state !== "string" || m.state.length > STATE_MAX) return;
    try { if (typeof JSON.parse(m.state) !== "object") return; } catch { return; }
    if (r.state === m.state) return;
    const b = (c.placedRate ||= { tokens: 20, at: Date.now() });
    const now = Date.now();
    b.tokens = Math.min(20, b.tokens + ((now - b.at) / 1000) * 10);
    b.at = now;
    if (b.tokens < 1) return;
    b.tokens -= 1;
    setState(world, r.id, m.state);
    broadcast(world, { t: "placed_state", id: r.id, state: r.state }, c);
  }

  async function flush(key) {
    const d = dirty.get(key);
    if (!d) return;
    dirty.delete(key);
    if (!secretCall) return;
    const map = mapOf(d.world);
    const items = [...d.put].map((id) => map.get(id)).filter(Boolean);
    try {
      for (let i = 0; i < items.length; i += 500) await secretCall("save_placed", { p_world: key, p_items: items.slice(i, i + 500).map(storedRecord) });
      if (d.gone.size) await secretCall("remove_placed", { p_world: key, p_ids: [...d.gone] });
    } catch (e) {
      console.error(`Placed objects for ${d.world.name} could not be saved: ${e.message}`);
      for (const id of d.put) mark(d.world, id, false);   // try again next time
      for (const id of d.gone) mark(d.world, id, true);
    }
  }
  async function flushAll() { for (const key of [...dirty.keys()]) await flush(key); }
  const timer = setInterval(() => { flushAll(); }, FLUSH_MS);
  timer.unref?.();

  function handle(c, world, m) {
    switch (m.t) {
      case "placed_hello": ready(world).then(() => { if (c.room === world.id) snapshot(c, world); }); return true;
      case "placed_state": report(c, world, m); return true;
      case "placed_lock": lock(c, world, m); return true;
    }
    return false;
  }

  return { keyOf, ready, list, get, put, setState, drop, meta, snapshot, keeperOf, handle, flushAll, editable, virtual, lockedFor, sweep, onDrop };
}
