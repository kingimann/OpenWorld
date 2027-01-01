// NPCs (people walking about the world), wired in through play.js.
//
// Every game walks its NPCs along the same routes from the world seed and a
// shared clock ({t:"npc_clock"}), so the server only keeps the NPCs something
// happened to: hit, knocked down, or driven by one player's game because they
// reacted (aggro, flee). That player is the owner: its game simulates the NPC
// and reports where it is (npc_state); everyone else shows those reports. A
// released NPC goes back to its route at phase `ph` (seconds).
//
// Weapons from the weapon slots hit NPCs with k 10 (melee) or 11 (shot) and
// w (weapon-table.js). With weapons.js wired in (ctx.weaponHit) the drawn
// weapon, swing time, the shot and its pellets and the range are checked
// there, the same as for players; without it only melee weapons count.
//
// The server keeps health (npc_hit, npc_down, and npc_up after
// NPC_RESPAWN_SECONDS) and checks the owner's reports: speed, and range and
// timing of the NPC's blows on players (npc_strike, applied like PvP hits but
// whether or not the server has PvP on).

const NPC_LIMIT = Number(process.env.NPC_LIMIT) || 400;                 // records per world
const RESPAWN_MS = (Number(process.env.NPC_RESPAWN_SECONDS) || 180) * 1000;
const NPC_DAMAGE = [6, 9, 18];      // an NPC's punch, kick, hatchet
const NPC_SPEED = 14;               // m/s an owner may move its NPC
const OWNER_SILENT_MS = 3000;       // an owner this quiet can be replaced
const SEEN_MS = 5000;               // a position this recent is used for reach checks
const IDLE_MS = 10 * 60_000;        // untouched, healthy, free records are forgotten
const STRIKE_MS = 600;
const STATES_PER_SECOND = 12;       // npc_state reports per client, all NPCs together

import { K_MELEE, K_SHOT, weaponById, plainMelee } from "./weapon-table.js";

const ID = /^[\w\-/.:]+$/;
const int = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
const num = (v, limit) => (Number.isFinite(v) ? Math.max(-limit, Math.min(limit, v)) : 0);
const round = (v) => Math.round(v * 1000) / 1000;
const text = (raw, max) => String(raw ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const npcId = (raw) => (typeof raw === "string" && raw.length <= 48 && ID.test(raw) ? raw : null);
const validPos = (m) => [m.x, m.y, m.z].every(n => Number.isFinite(n) && Math.abs(n) <= 5000);
const recent = (rec, now) => rec?.seenAt && now - rec.seenAt < SEEN_MS;
const reachable = (rec, p, now) => !rec?.seenAt || dist(rec, p) <= NPC_SPEED * (now - rec.seenAt) / 1000 + 1.5;
const pos = (m) => ({ x: round(num(m.x, 5000)), y: round(num(m.y, 5000)), z: round(num(m.z, 5000)), h: round(num(m.h, 100000)) });

export function createNpcs(ctx) {
  const { servers, send, broadcast, ac, here, downed, touch, HIT_DAMAGE, HIT_RANGE } = ctx;
  const weaponHit = ctx.weaponHit || null;   // weapons.js check(client, m, metres, what), when the server has it

  // Per-world records: id -> {id, hp, max, down, downAt, upAt, owner, ph, x, y, z, h, seenAt, strikeAt}
  // (plus ownedAt and touchAt, kept for ownership and clean-up).
  function npcsOf(world) {
    if (!world.npcs) world.npcs = new Map();
    return world.npcs;
  }

  function find(client, m) {
    const [world] = here(client);
    const id = npcId(m.id);
    return world && id ? [world, npcsOf(world), id] : [null, null, null];
  }

  // A new record at full health. Past NPC_LIMIT the longest-untouched free
  // record makes room; null when every record is busy.
  function create(npcs, id, max) {
    if (npcs.size >= NPC_LIMIT) {
      let oldest = null;
      for (const r of npcs.values()) if (!r.owner && !r.down && (!oldest || r.touchAt < oldest.touchAt)) oldest = r;
      if (!oldest) return null;
      npcs.delete(oldest.id);
    }
    const top = Math.max(20, Math.min(300, Math.round(Number(max)) || 100));
    const now = Date.now();
    const rec = { id, hp: top, max: top, down: false, downAt: 0, upAt: 0, owner: null, ph: 0, x: 0, y: 0, z: 0, h: 0,
                  seenAt: 0, strikeAt: 0, ownedAt: 0, touchAt: now };
    npcs.set(id, rec);
    return rec;
  }

  function setOwner(world, rec, client) {
    rec.owner = client.id;
    rec.ownedAt = Date.now();
    broadcast(world, { t: "npc_own", id: rec.id, owner: client.id });
  }

  // The latest route phase lets all observers resume the same walk if the
  // driver disconnects or stops sending reports without explicitly releasing.
  function giveBack(world, rec, except = null) {
    rec.owner = null;
    rec.touchAt = Date.now();
    broadcast(world, { t: "npc_release", id: rec.id, ph: rec.ph }, except);
  }

  function expireOwner(world, rec, now) {
    if (rec?.owner && (!world.players.has(rec.owner) || now - Math.max(rec.seenAt, rec.ownedAt) > OWNER_SILENT_MS))
      giveBack(world, rec);
  }

  // ---------------- Joining and leaving ----------------

  function entered(client, world) {
    const now = Date.now();
    for (const rec of npcsOf(world).values()) expireOwner(world, rec, now);
    const list = [...world.npcs.values()].map((r) => ({ id: r.id, seen: !!r.seenAt, hp: r.hp, max: r.max, down: r.down, searched: !!r.searched, downAge: r.down ? (now-r.downAt)/1000 : 0, owner: r.owner, ph: r.ph, x: r.x, y: r.y, z: r.z, h: r.h }));
    send(client.ws, { t: "npcs", now: Date.now(), list });
  }

  // The owner's NPCs go back to their routes.
  function left(client, world) {
    if (!world.npcs) return;
    for (const r of world.npcs.values()) if (r.owner === client.id) {
      giveBack(world, r, client);
    }
  }

  function closed(world) {
    world.npcs = null;
  }

  // ---------------- Owning ----------------

  // Asks to drive an NPC. Granted when it's free, its owner is gone or quiet,
  // or the asker already has it; never while it's down.
  function claim(client, m) {
    const [world, npcs, id] = find(client, m);
    if (!world) return;
    const now = Date.now();
    let rec = npcs.get(id);
    expireOwner(world, rec, now);
    if (rec?.owner === client.id) return send(client.ws, { t: "npc_own", id, owner: client.id });
    if (rec?.down || rec?.restraint || rec?.owner || !validPos(m) || !reachable(rec, m, now)) return send(client.ws, { t: "npc_own", id, owner: rec?.owner ?? null });
    rec = rec || create(npcs, id, m.max);
    if (!rec) return send(client.ws, { t: "npc_own", id, owner: null });
    rec.touchAt = now;
    Object.assign(rec, pos(m));
    rec.seenAt = now;
    setOwner(world, rec, client);
  }

  // The owner's report of where its NPC is. Others' reports, floods and
  // impossible speeds are dropped.
  function state(client, m) {
    const [world, npcs, id] = find(client, m);
    const rec = world && npcs.get(id);
    const now = Date.now();
    expireOwner(world, rec, now);
    if (!rec || rec.restraint || rec.owner !== client.id || rec.down || !validPos(m)) return;
    client.npcTokens = Math.min(STATES_PER_SECOND, (client.npcTokens ?? STATES_PER_SECOND) + (now - (client.npcAt || now)) / 1000 * STATES_PER_SECOND);
    client.npcAt = now;
    if (client.npcTokens < 1) return;
    client.npcTokens -= 1;
    const next = pos(m);
    if (!reachable(rec, next, now)) return;
    if (Number.isFinite(m.ph)) rec.ph = round(num(m.ph, 1e6));
    Object.assign(rec, next);
    rec.seenAt = now;
    rec.touchAt = now;
    broadcast(world, { t: "npc_state", id, ...next, mx: round(num(m.mx, 1.5)), my: round(num(m.my, 1.5)), yw: round(num(m.yw, 100000)),
                       f: int(m.f, 0, 0xffff, 0), r: int(m.r, -1, 255, -1), s: int(m.s, 0, 15, 0) }, client);
  }

  // The owner gives the NPC back to its route, at phase ph.
  function release(client, m) {
    const [world, npcs, id] = find(client, m);
    const rec = world && npcs.get(id);
    if (!rec || rec.owner !== client.id) return;
    if (Number.isFinite(m.ph)) rec.ph = round(num(m.ph, 1e6));
    giveBack(world, rec);
  }

  // ---------------- Fighting ----------------

  // A player's blow reached an NPC (PvP setting or not). Range is checked when
  // the server knows where the NPC is; the first hitter of a free NPC drives it.
  function hit(client, m) {
    const [world, npcs, id] = find(client, m);
    if (!world || (client.hp ?? 100) <= 0) return;
    const armed = m.k === K_MELEE || m.k === K_SHOT;
    const k = armed ? m.k : int(m.k, 0, 2, 0);
    let rec = npcs.get(id);
    if (rec?.down) return;
    const now = Date.now();
    expireOwner(world, rec, now);
    if (!client.state) return;
    const known = recent(rec, now);
    // On free routes there is no periodic reporter. Require a bounded contact
    // when refreshing a stale location. Never use a made-up zero weapon range.
    // Old games sent no coordinates for a first unarmed contact.
    const legacy = !rec && !armed && m.x === undefined && m.y === undefined && m.z === undefined;
    const target = known ? rec : legacy ? client.state : m;
    if (!validPos(target) || (!known && !reachable(rec, target, now))) return;
    const metres = dist(client.state, target);
    let dmg;
    if (armed) {
      if (weaponHit) dmg = weaponHit(client, m, metres, "an npc", {state:target})?.dmg || 0;
      else dmg = m.k === K_MELEE ? plainMelee(client, weaponById(String(m.w || "")), metres, ac, "hitting an npc") : 0;
      if (!dmg) return;
    } else {
      if (now - (client.hitAt || 0) < 450) return ac.rate(client, "hitting faster than a swing");
      if (!ac.reach(client, "hitting an npc", metres, HIT_RANGE[k] + 1.5)) return;
      dmg = HIT_DAMAGE[k];
    }
    rec = rec || create(npcs, id, m.max);
    if (!rec) return;
    if (!known) {
      Object.assign(rec, pos(target));
      rec.seenAt = now;
    }
    if (!armed) client.hitAt = now;
    applyDamage(world, rec, client, now, dmg, k);
  }

  // Internal callback from vehicles.js only. An npc_hit with k=12 cannot
  // select this path, supply damage or choose the impulse.
  function vehicleImpact(client, m, touches, dmg, cooldown, velocity) {
    const [world, npcs, id] = find(client, { id: m.npc });
    if (!world || ![m.x, m.y, m.z].every(n => Number.isFinite(n) && Math.abs(n) <= 5000)) return;
    const now = Date.now();
    let rec = npcs.get(id);
    if (rec?.down || now - (rec?.vehicleHitAt || 0) < cooldown) return;
    // Free route NPCs have no periodic reports. Accept their first location
    // only next to the car. Never move a tracked NPC based on a hit message.
    if (!touches(m)) return;
    const fresh = rec?.seenAt && now - rec.seenAt < SEEN_MS;
    if (rec?.owner && (!fresh || now - rec.seenAt > 1000)) return;
    if (fresh && (!touches(rec) || dist(m, rec) > 2.5)) return;

    // Bound unique, previously unknown contacts as well as repeated collisions.
    const tokens = Math.min(10, (client.npcContactTokens ?? 10) + (now - (client.npcContactAt || now)) * .008);
    if (tokens < 1) return;
    client.npcContactAt = now;
    client.npcContactTokens = tokens - 1;
    if (!rec) {
      // Unowned pedestrians have no prior network record. Derive their HP
      // from the generated role, never from a collision report.
      const role = /^-?\d+_-?\d+\/([pkwt])\d+$/.exec(id)?.[1];
      if (!role) return;
      rec = create(npcs, id, { p: 60, k: 80, w: 100, t: 90 }[role]);
    }
    if (!rec) return;
    if (!fresh) {
      Object.assign(rec, pos(m));
      rec.seenAt = now;
    }
    rec.vehicleHitAt = now;
    applyDamage(world, rec, client, now, dmg, 12, velocity);
  }

  function applyDamage(world, rec, client, now, dmg, k, velocity) {
    const id = rec.id;
    touch(client);
    rec.touchAt = now;
    rec.hp = Math.max(0, rec.hp - dmg);
    broadcast(world, { t: "npc_hp", id, hp: rec.hp, max: rec.max, by: client.id, k, ...velocity });
    if (rec.hp <= 0) {
      rec.down = true;
      rec.owner = null;
      rec.downAt = now;
      rec.upAt = now + RESPAWN_MS;
      broadcast(world, { t: "npc_down", id, by: client.id, byName: client.name });
    } else if (!rec.owner && world.players.get(client.id) === client) setOwner(world, rec, client);
  }

  // The owner's NPC hit a player. Range from the NPC's last report and timing
  // are checked; the damage is applied like a PvP hit (play.js).
  function strike(client, m) {
    const [world, npcs, id] = find(client, m);
    const rec = world && npcs.get(id);
    expireOwner(world, rec, Date.now());
    if (!rec || rec.restraint || rec.owner !== client.id || rec.down || !recent(rec, Date.now())) return;
    const target = world.players.get(String(m.target || ""));
    const k = int(m.k, 0, 2, 0);
    if (!target?.state || (target.hp ?? 100) <= 0) return;
    if (dist(rec, target.state) > HIT_RANGE[k] + 1.5) return;
    const now = Date.now();
    if (now - rec.strikeAt < STRIKE_MS) return;
    rec.strikeAt = now;
    rec.touchAt = now;
    const name = text(m.name, 32) || "Someone";
    const dmg = NPC_DAMAGE[k];
    target.hp = Math.max(0, (target.hp ?? 100) - dmg);
    target.lastHitBy = null;
    send(target.ws, { t: "npc_hurt", id, name, dmg, k, hp: target.hp });
    broadcast(world, { t: "hp", id: target.id, hp: target.hp }, target);
    if (target.hp <= 0) downed(world, target, null, name);
  }

  // Only one search can mint a pickup. Transfers then use the ordinary
  // first-grab-wins ground ledger, including a full pack or a disconnect.
  function search(c,m) {
    const [world,npcs,id]=find(c,m);
    const r=npcs?.get(id), now=Date.now();
    const refuse=()=>send(c.ws,{t:"npc_searched",id,ok:false,by:c.id});
    if(!r?.down || r.searched || !r.seenAt || now>=r.upAt || now-r.downAt>30000 ||
       c.vehicle || (c.hp??100)<=0 || c.draft || c.draftJoining || c.replaced || !c.state ||
       dist(c.state,r)>3 || now-(c.npcSearchAt||0)<1000) return refuse();
    const match=/^(-?\d+)_(-?\d+)\/([pkwt])(\d)$/.exec(id);
    if(!match) return refuse();
    const [,x,z,role,index]=match;
    const [count,max,item,amount]={p:[7,60,2,1],k:[3,80,6,1],w:[2,100,9,2],t:[2,90,17,4]}[role];
    if(+index>=count || r.max!==max || Math.hypot(r.x-64*x,r.z-64*z)>108) return refuse();
    const n=ctx.spawnItem?.(world,item,amount,r,c.id);
    if(!n) return refuse();
    c.npcSearchAt=now;
    r.searched=true;
    broadcast(world,{t:"npc_searched",id,ok:true,n,by:c.id});
  }

  function clock(client, m) {
    send(client.ws, { t: "npc_clock", c: Number.isFinite(m.c) ? m.c : 0, now: Date.now() });
  }

  // ---------------- Timers ----------------

  // Knocked-down NPCs get up (and go back to their routes); idle records are forgotten.
  setInterval(() => {
    const now = Date.now();
    for (const world of servers.values()) {
      if (!world.npcs || world.players.size === 0) continue;
      for (const r of [...world.npcs.values()]) {
        expireOwner(world, r, now);
        if (r.down && now >= r.upAt) {
          world.npcs.delete(r.id);
          broadcast(world, { t: "npc_up", id: r.id });
        } else if (!r.down && !r.owner && r.hp >= r.max && now - r.touchAt > IDLE_MS) world.npcs.delete(r.id);
      }
    }
  }, 2000);

  function handle(client, m) {
    switch (m.t) {
      case "npc_search": search(client,m); return true;
      case "npc_claim": claim(client, m); return true;
      case "npc_state": state(client, m); return true;
      case "npc_hit": hit(client, m); return true;
      case "npc_strike": strike(client, m); return true;
      case "npc_release": release(client, m); return true;
      case "npc_clock": clock(client, m); return true;
    }
    return false;
  }

  // Only recent positions from the NPC system are eligible for splash damage.
  function blast(world, client, falloff) {
    const now = Date.now();
    for (const rec of world.npcs?.values() || []) {
      if (rec.down || !rec.seenAt || now - rec.seenAt > SEEN_MS) continue;
      const amount = falloff(rec, .90);
      if (amount > 0) applyDamage(world, rec, client, now, amount, 13);
    }
  }

  return { handle, entered, left, closed, vehicleImpact, blast };
}
