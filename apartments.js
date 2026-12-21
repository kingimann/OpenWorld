// Rentable apartments (the game's Assets/Studio/Apartments, Network/StudioAptNet.cs).
//
// Apartment buildings in the generated city have one flat per walkable upper
// floor, walled off from the stairwell by a door. Unit ids come from the city
// generator ("c3_-2/b1/a2"), so every game agrees on them; the flat's door is
// the unit id + "/door". The server keeps who rents what:
//   - renting: never guests; one flat per player per server (APT_PER_PLAYER);
//     APT_PRICE coins from the shop purse (shop.js charge) for APT_DAYS real
//     days; renting again extends, never more than APT_MAX_DAYS ahead. The
//     player stands within 6 m of the door point, the respawn spot lies inside
//     (16 m across, 5 m up or down from the door);
//   - expiry: after `until` the flat is free for anyone. The owner gets the
//     locker and furniture back if they rent it again within APT_KEEP_DAYS,
//     another tenant gets it empty; records past the keep period are removed;
//   - access: the owner, and their party when the owner shares the flat.
//     Access opens the door (play.js door asks mayOpenDoor), the locker and
//     furnishing; moving out and sharing are for the owner;
//   - the locker (8 x 6, 48 stacks) works like a build.js storage box: rev,
//     the anti-cheat item ledger, a refused change gets the contents back;
//   - furniture: priced kinds (FURNITURE), at most 40 pieces, inside the flat,
//     removing gives half the price back;
//   - respawn at:"home" puts the owner on their bed, else the spot sent at rent
//     (play.js respawnSpot asks homeSpot).
// Flats live in the placed store (placed.js) as cat "apt", id "apt:" + FNV-1a
// of the unit id. They are private: placed_world leaves them out (hidden).
//
// Messages (game -> server): apt_hello, apt_rent, apt_leave, apt_share,
// apt_open, apt_box, apt_furn, apt_furn_del, plus respawn {at:"home"}.
// (server -> game): apts, apt, apt_result, apt_box, wallet.
// The protocol is shared with the game: Apartments/PROTOCOL.md.

import * as odhash from "./odhash.js";
import { CASH, CASH_STACK, isPocketItem } from "./weapon-table.js";   // cash (item 45) stacks up to $10,000

const days = (name, fallback) => { const v = Number(process.env[name]); return (Number.isFinite(v) && v > 0 ? v : fallback) * 86_400_000; };
export const RULES = {
  price: (() => { const v = Number(process.env.APT_PRICE ?? 120); return Number.isFinite(v) && v >= 0 ? Math.round(v) : 120; })(),
  termMs: days("APT_DAYS", 7),
  maxMs: days("APT_MAX_DAYS", 28),
  keepMs: days("APT_KEEP_DAYS", 7),
  perPlayer: Math.max(1, Math.round(Number(process.env.APT_PER_PLAYER) || 1)),
  reach: 6,            // metres from the door point when renting
  across: 16,          // spawn, furniture and the player inside: metres across from the door point
  up: 5,               // ... and up or down
  furniture: 40,
  stacks: 48,          // locker grid 8 x 6
  sweepMs: Number(process.env.APT_SWEEP_MS) || 30_000,
};
// Keep in step with the game's furniture kinds (Assets/Studio/Apartments).
export const FURNITURE = { Bed: 60, Sofa: 45, Armchair: 25, Table: 20, Chair: 8, Desk: 30, Bookshelf: 35, Wardrobe: 40, Rug: 15, Lamp: 12, Plant: 10, TV: 70 };
export const UNIT = /^[A-Za-z0-9_\-\/.:]{1,60}\/a\d{1,2}$/;
const DATA_MAX = 60_000;   // placed.js keeps 64 KB of data per record

const int = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
const round = (v) => Math.round(v * 1000) / 1000;
const finite = (...v) => v.every((x) => typeof x === "number" && Number.isFinite(x) && Math.abs(x) < 1e6);
const parse = (s) => { try { const v = JSON.parse(s || ""); return v && typeof v === "object" ? v : null; } catch { return null; } };

// FNV-1a over UTF-16 code units, as hex (record ids).
export function fnv8(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return (h >>> 0).toString(16).padStart(8, "0");
}
export const recordId = (unit) => "apt:" + fnv8(unit);

// Locker items: the same shapes as play.js cleanItem (ODHash aware).
function cleanItem(raw, depth = 0) {
  if (!raw || typeof raw !== "object") return null;
  const id = odhash.itemId(raw);
  if (!id) return null;
  const h = odhash.wireOf(id);
  const item = { id, ...(h ? { h } : {}), a: int(raw.a, 1, id === CASH ? CASH_STACK : 99, 1), x: int(raw.x, 0, 15, 0), y: int(raw.y, 0, 15, 0), r: raw.r === true };
  if (isPocketItem(id)) { item.a = 1; return item; }
  if (depth === 0 && Array.isArray(raw.inner) && raw.inner.length) item.inner = raw.inner.slice(0, 40).map((i) => cleanItem(i, 1)).filter(Boolean);
  return item;
}

// charge(client, coins): takes coins from the purse (negative pays back); false when it can't (shop.js).
export function createApartments({ servers, placed, send, ac, partyOf, notice, charge }) {
  const worldOf = (c) => (c.room ? servers.get(c.room) : null);
  const dataOf = (r) => parse(r?.data) || {};
  const live = (r, now = Date.now()) => !!r && (dataOf(r).until || 0) > now;
  const flats = (world) => placed.list(world, "apt");
  const unitRec = (world, unit) => { const r = placed.get(world, recordId(unit)); return r && dataOf(r).unit === unit ? r : null; };
  const inside = (door, p) => !!p && Math.hypot(p.x - door.x, p.z - door.z) <= RULES.across && Math.abs(p.y - door.y) <= RULES.up;
  const coinsOf = (c) => (Number.isInteger(c.coins) ? c.coins : -1);

  function hasAccess(c, r) {
    if (!c?.user || !r) return false;
    if (r.owner === c.user) return true;
    if (!dataOf(r).party) return false;
    const p = partyOf?.get(r.owner);
    return !!p && partyOf.get(c.user) === p;
  }

  // What one viewer sees of a flat (Unity JsonUtility: no nulls, arrays always there).
  function view(r, c) {
    const d = dataOf(r);
    if (!live(r)) return { id: d.unit || "", owner: "", ownerName: "", until: 0, party: false, access: false, mine: false, furn: [] };
    return { id: d.unit, owner: r.owner || "", ownerName: r.ownerName || "", until: d.until, party: !!d.party, access: hasAccess(c, r), mine: r.owner === c.user,
             furn: (d.furn || []).map((f) => ({ n: f.n, k: f.k, x: f.x, y: f.y, z: f.z, ry: f.ry })) };
  }
  const freeView = (unit) => ({ id: unit, owner: "", ownerName: "", until: 0, party: false, access: false, mine: false, furn: [] });

  function list(c, world) {
    const now = Date.now();
    send(c.ws, { t: "apts", list: flats(world).filter((r) => live(r, now)).map((r) => view(r, c)) });
  }
  // One flat changed: every player in the server hears it, each with their own access.
  function changed(world, r, unit) {
    for (const c of world.players.values()) send(c.ws, { t: "apt", a: r ? view(r, c) : freeView(unit) });
  }

  function save(world, r, d) {
    const data = JSON.stringify(d);
    if (data.length > DATA_MAX) return null;
    return placed.put(world, { ...r, data });
  }

  function allowed(c, kind, perSecond, burst) {
    const now = Date.now();
    const b = (c.aptRate ||= {})[kind] ||= { tokens: burst, at: now };
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSecond);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  // ---- Renting ----
  function rent(c, world, m, answer) {
    if (c.guest) return answer(false, "Make an account to rent a flat.");
    const unit = typeof m.id === "string" && UNIT.test(m.id) ? m.id : null;
    if (!unit) { ac?.malformed?.(c, "apartment rent with a bad unit id"); return answer(false, "That isn't a flat."); }
    if (!Number.isInteger(c.coins)) return answer(false, "Your purse hasn't loaded yet.");
    if ((c.hp ?? 100) <= 0) return answer(false, "You can't rent while knocked out.");
    if (!finite(m.x, m.y, m.z, m.sx, m.sy, m.sz)) { ac?.malformed?.(c, "apartment rent without a position"); return answer(false, "That isn't a flat."); }
    const now = Date.now();
    let r = placed.get(world, recordId(unit));
    let d = r ? dataOf(r) : null;
    if (r && d.unit !== unit) {
      if (live(r, now)) return answer(false, "This flat is taken.");   // FNV collision with a rented flat: very rare
      r = null; d = null;
    }
    const mine = r && r.owner === c.user;
    const rented = r && live(r, now);
    if (rented && !mine) return answer(false, "This flat is taken.");
    // The door point: what the record has, else what the game says (the city generator's).
    const door = rented ? d.door : { x: round(m.x), y: round(m.y), z: round(m.z) };
    const me = c.state;
    if (!me || !ac.reach(c, "renting a flat", Math.hypot(me.x - door.x, me.y - door.y, me.z - door.z), RULES.reach)) return answer(false, "Walk up to the flat's door first.");
    const spawn = { x: round(m.sx), y: round(m.sy), z: round(m.sz) };
    if (!inside(door, spawn)) return answer(false, "That spot isn't inside the flat.");
    let next;
    if (rented) {
      const until = d.until + RULES.termMs;
      if (until > now + RULES.maxMs + 1000) return answer(false, `You can't pay more than ${Math.round(RULES.maxMs / 86_400_000)} days ahead.`);
      next = { ...d, until, spawn };
    } else {
      let held = 0;
      for (const o of flats(world)) if (o.owner === c.user && live(o, now)) held++;
      if (held >= RULES.perPlayer) return answer(false, RULES.perPlayer === 1 ? "You already rent a flat in this server." : `You already rent ${held} flats in this server.`);
      const keep = mine && now < d.until + RULES.keepMs;   // the owner comes back in time: their things are still there
      next = keep ? { ...d, until: now + RULES.termMs, spawn, door }
        : { unit, until: now + RULES.termMs, party: false, spawn, door, furn: [], items: [], rev: 0, nextF: 1 };
    }
    if (!charge(c, RULES.price)) return answer(false, "You don't have enough coins.");
    const saved = save(world, { id: recordId(unit), cat: "apt", kind: "flat", owner: c.user, ownerName: c.name || "", label: unit.slice(-60), ...door }, next);
    if (!saved) { charge(c, -RULES.price); return answer(false, "The flat couldn't be saved."); }
    world.aptFreed?.delete(saved.id);
    answer(true);
    changed(world, saved, unit);
  }

  // The owner's flat in this message, or an answer why not.
  function owned(c, world, m, answer, what) {
    const unit = typeof m.id === "string" && UNIT.test(m.id) ? m.id : null;
    const r = unit ? unitRec(world, unit) : null;
    if (!r || !live(r)) { answer(false, "That flat isn't rented."); return null; }
    if (r.owner !== c.user) { answer(false, `Only the tenant can ${what}.`); return null; }
    return r;
  }
  function keyed(c, world, m, answer) {
    const unit = typeof m.id === "string" && UNIT.test(m.id) ? m.id : null;
    const r = unit ? unitRec(world, unit) : null;
    if (!r || !live(r)) { answer(false, "That flat isn't rented."); return null; }
    if (!hasAccess(c, r)) { answer(false, "You don't have a key to this flat."); return null; }
    return r;
  }

  function leave(c, world, m, answer) {
    const r = owned(c, world, m, answer, "move out");
    if (!r) return;
    const d = dataOf(r);
    if ((d.items || []).length) return answer(false, "Empty the locker first.");
    // Furniture is sold back at half price, as if removed piece by piece.
    const back = (d.furn || []).reduce((sum, f) => sum + Math.floor((FURNITURE[f.k] || 0) / 2), 0);
    placed.drop(world, r.id);
    if (back) charge(c, -back);
    answer(true);
    changed(world, null, d.unit);
  }

  function share(c, world, m, answer) {
    const r = owned(c, world, m, answer, "change who gets in");
    if (!r) return;
    const saved = save(world, r, { ...dataOf(r), party: m.party === true });
    answer(true);
    changed(world, saved, null);
  }

  // ---- Furniture ----
  function furnish(c, world, m, answer) {
    if (!allowed(c, "furn", 4, 10)) return answer(false, "Slow down a little.");
    const r = keyed(c, world, m, answer);
    if (!r) return;
    const d = dataOf(r);
    const f = m.f && typeof m.f === "object" ? m.f : null;
    if (!f || !finite(f.x, f.y, f.z)) { ac?.malformed?.(c, "apartment furniture without a position"); return answer(false, "The flat couldn't read that."); }
    const at = { x: round(f.x), y: round(f.y), z: round(f.z) };
    if (!inside(d.door, at)) return answer(false, "That isn't inside the flat.");
    if (!inside(d.door, c.state)) return answer(false, "Go inside the flat first.");
    const ry = round(((Number.isFinite(f.ry) ? f.ry : 0) % 360 + 360) % 360);
    const furn = [...(d.furn || [])];
    if (Number.isInteger(f.n)) {
      const i = furn.findIndex((x) => x.n === f.n);
      if (i < 0) return answer(false, "That piece isn't here any more.");
      furn[i] = { ...furn[i], ...at, ry };
      const saved = save(world, r, { ...d, furn });
      if (!saved) return answer(false, "The flat is full.");
      answer(true);
      return changed(world, saved, null);
    }
    const k = typeof f.k === "string" && Object.hasOwn(FURNITURE, f.k) ? f.k : null;
    if (!k) return answer(false, "Unknown furniture.");
    if (furn.length >= RULES.furniture) return answer(false, `A flat holds at most ${RULES.furniture} pieces.`);
    if (!charge(c, FURNITURE[k])) return answer(false, "You don't have enough coins.");
    const n = int(d.nextF, 1, 1e9, 1);
    furn.push({ n, k, ...at, ry });
    const saved = save(world, r, { ...d, furn, nextF: n + 1 });
    if (!saved) { charge(c, -FURNITURE[k]); return answer(false, "The flat is full."); }
    answer(true);
    changed(world, saved, null);
  }

  function unfurnish(c, world, m, answer) {
    if (!allowed(c, "furn", 4, 10)) return answer(false, "Slow down a little.");
    const r = keyed(c, world, m, answer);
    if (!r) return;
    const d = dataOf(r);
    if (!inside(d.door, c.state)) return answer(false, "Go inside the flat first.");
    const piece = (d.furn || []).find((x) => x.n === m.n);
    if (!piece) return answer(false, "That piece isn't here any more.");
    const saved = save(world, r, { ...d, furn: d.furn.filter((x) => x !== piece) });
    charge(c, -Math.floor((FURNITURE[piece.k] || 0) / 2));
    answer(true);
    changed(world, saved, null);
  }

  // ---- The locker ----
  const boxOf = (unit, d) => ({ t: "apt_box", id: unit, rev: d.rev || 0, items: d.items || [] });

  function open(c, world, m) {
    const unit = typeof m.id === "string" && UNIT.test(m.id) ? m.id : null;
    const r = unit ? unitRec(world, unit) : null;
    if (!r || !live(r) || !hasAccess(c, r)) return send(c.ws, { t: "apt_box", id: unit || "", rev: 0, items: [] });
    send(c.ws, boxOf(unit, dataOf(r)));
  }

  function box(c, world, m) {
    const unit = typeof m.id === "string" && UNIT.test(m.id) ? m.id : null;
    const r = unit ? unitRec(world, unit) : null;
    if (!r || !live(r) || !Array.isArray(m.items)) return send(c.ws, { t: "apt_box", id: unit || "", rev: 0, items: [] });
    const d = dataOf(r);
    const refuse = () => send(c.ws, hasAccess(c, r) ? boxOf(unit, d) : { t: "apt_box", id: unit, rev: 0, items: [] });
    if (!hasAccess(c, r)) return refuse();
    if (int(m.rev, 0, 1e9, -1) !== (d.rev || 0)) return refuse();
    if (!inside(d.door, c.state)) return refuse();
    if (!allowed(c, "box", 8, 16)) return refuse();
    const items = m.items.slice(0, RULES.stacks).map((i) => cleanItem(i)).filter(Boolean);
    const delta = new Map();
    const count = (list, sign) => { for (const i of list) { delta.set(i.id, (delta.get(i.id) || 0) + sign * i.a); for (const j of i.inner || []) delta.set(j.id, (delta.get(j.id) || 0) + sign * j.a); } };
    count(items, 1); count(d.items || [], -1);
    const spent = [];
    if (ac?.spend) {
      for (const [id, n] of delta) if (n > 0) {
        if (!ac.spend(c, id, n, "store in a flat's locker")) { for (const [sid, sn] of spent) ac.gained(c, sid, sn); return refuse(); }
        spent.push([id, n]);
      }
    }
    const next = { ...d, items, rev: (d.rev || 0) + 1 };
    const saved = save(world, r, next);
    if (!saved) { for (const [sid, sn] of spent) ac.gained(c, sid, sn); return refuse(); }
    if (ac?.gained) for (const [id, n] of delta) if (n < 0) ac.gained(c, id, -n);
    // Everyone with a key in this server sees the new contents (the changer gets the new rev).
    for (const p of world.players.values()) if (hasAccess(p, saved)) send(p.ws, boxOf(unit, next));
  }

  // ---- Hooks for play.js ----

  // play.js door(): false when this is a rented flat's door and the player has no key.
  function mayOpenDoor(c, world, doorId) {
    if (typeof doorId !== "string" || !doorId.endsWith("/door")) return true;
    const unit = doorId.slice(0, -5);
    if (!UNIT.test(unit)) return true;
    if (!world.placedLoaded) { placed.ready(world); return false; }   // not known yet: stay shut until the flats are loaded
    const r = unitRec(world, unit);
    return !r || !live(r) || hasAccess(c, r);
  }

  // play.js respawnSpot() for {at:"home"}: the bed in the player's flat, else the spot sent at rent.
  function homeSpot(c, world) {
    const now = Date.now();
    const r = world.placedLoaded ? flats(world).find((o) => o.owner === c.user && live(o, now)) : null;
    if (!r) { notice?.(c.user, "You don't rent a flat in this server. You woke at a spawn point."); return null; }
    const d = dataOf(r);
    const bed = (d.furn || []).find((f) => f.k === "Bed");
    if (bed) return { x: bed.x, y: round(bed.y + 0.6), z: bed.z, h: bed.ry, near: "home" };
    return { x: d.spawn.x, y: round(d.spawn.y + 0.05), z: d.spawn.z, h: 0, near: "home" };
  }

  // Expired flats: everyone hears they are free; past the keep period the record goes.
  function sweep(now = Date.now()) {
    for (const world of servers.values()) {
      if (!world.placedLoaded) continue;
      const freed = (world.aptFreed ||= new Set());
      for (const r of flats(world)) {
        const d = dataOf(r);
        if ((d.until || 0) > now) continue;
        if (now >= (d.until || 0) + RULES.keepMs) { placed.drop(world, r.id); freed.delete(r.id); continue; }
        if (freed.has(r.id)) continue;
        freed.add(r.id);
        if (d.unit) changed(world, null, d.unit);
      }
    }
  }
  const timer = setInterval(() => sweep(), RULES.sweepMs);
  timer.unref?.();

  function run(c, world, m) {
    const r = int(m.r, 0, 1e9, 0);
    const answer = (ok, why) => send(c.ws, { t: "apt_result", r, ok, why: why || "", coins: coinsOf(c) });
    switch (m.t) {
      case "apt_hello": if (allowed(c, "hello", 1, 4)) list(c, world); return;
      case "apt_rent": if (!allowed(c, "rent", 1, 3)) return answer(false, "Slow down a little."); return rent(c, world, m, answer);
      case "apt_leave": return leave(c, world, m, answer);
      case "apt_share": return share(c, world, m, answer);
      case "apt_open": return open(c, world, m);
      case "apt_box": return box(c, world, m);
      case "apt_furn": return furnish(c, world, m, answer);
      case "apt_furn_del": return unfurnish(c, world, m, answer);
    }
  }

  // Returns true when the message was an apartment message.
  function handle(c, m) {
    if (typeof m?.t !== "string" || !m.t.startsWith("apt_")) return false;
    const world = worldOf(c);
    if (!world) {
      if (m.t !== "apt_hello" && m.t !== "apt_open" && m.t !== "apt_box") send(c.ws, { t: "apt_result", r: int(m.r, 0, 1e9, 0), ok: false, why: "Flats are rented inside a server.", coins: coinsOf(c) });
      return true;
    }
    if (!world.placedLoaded) { placed.ready(world).then(() => { if (c.room === world.id) run(c, world, m); }); return true; }
    run(c, world, m);
    return true;
  }

  return { handle, homeSpot, mayOpenDoor, sweep, hasAccess, RULES, FURNITURE };
}
