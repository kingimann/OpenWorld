// Wildlife (pigeons, sparrows, stray dogs, cats, deer), wired in through play.js.
//
// Every game places the same animals from the world seed and wanders them on
// the shared NPC clock (npc_clock in npc.js), so the server only keeps the
// animals something happened to: scared off and driven by one player's game
// (the owner), hurt, or killed. The owner's game simulates the animal and
// reports where it is (wild_state); everyone else shows those reports. A
// released animal walks back onto its path in every game.
//
// The server keeps health (wild_hit, wild_down, and wild_up after
// WILD_RESPAWN_SECONDS), checks the owner's reports (speed by species, report
// rate) and dog bites on players (wild_bite: a dog, in reach, not too often),
// applied whether or not the server has PvP on.
//
// Species (the game's WildKind): 0 pigeons, 1 sparrows, 2 dog, 3 cat, 4 deer.
// A flock of birds is one record whose health is its number of birds: any
// blow takes one bird.
//
// Loot: when an animal goes down the server drops its LOOT as ordinary ground
// items (play.js spawnItem: {t:"item", item, by}) where it was last seen, or
// where the killer stands when the server never saw it. Games don't make loot
// themselves while online.

const WILD_LIMIT = Number(process.env.WILD_LIMIT) || 300;              // records per world
const RESPAWN_MS = (Number(process.env.WILD_RESPAWN_SECONDS) || 240) * 1000;
const SPECIES = [
  { name: "pigeons", flock: true, hp: 12, speed: 16 },
  { name: "sparrows", flock: true, hp: 8, speed: 16 },
  { name: "dog", hp: 40, speed: 10, bite: 6 },
  { name: "cat", hp: 20, speed: 9 },
  { name: "deer", hp: 60, speed: 13 },
];
// What each species leaves when it goes down: [InventoryModel id, amount] stacks.
// 34 raw meat, 36 animal hide (odregistry.json: food/raw_meat, item/animal_hide).
export const LOOT = Object.freeze({
  pigeons: [[42, 1]],
  sparrows: [],
  dog: [],
  cat: [],
  deer: [[42, 3], [44, 1]],
});
const BLOW_DAMAGE = [8, 12, 25, 25, 15];      // punch, kick, hatchet, melee weapon, shot (game: StudioCombat.Damage)
const BLOW_RANGE = [2.4, 2.6, 3.0, 3.5, 150];
const BITE_RANGE = 2.6;
const BITE_MS = 1000;
const OWNER_SILENT_MS = 3000;      // an owner this quiet can be replaced
const SEEN_MS = 5000;              // a position this recent is used for reach checks
const IDLE_MS = 10 * 60_000;       // untouched, healthy, free records are forgotten
const STATES_PER_SECOND = 14;      // wild_state reports per client, all animals together

const ID = /^[\w\-/.:]+$/;
const int = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
const num = (v, limit) => (Number.isFinite(v) ? Math.max(-limit, Math.min(limit, v)) : 0);
const round = (v) => Math.round(v * 1000) / 1000;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const wildId = (raw) => (typeof raw === "string" && raw.length <= 48 && ID.test(raw) ? raw : null);
const pos = (m) => ({ x: round(num(m.x, 5000)), y: round(num(m.y, 5000)), z: round(num(m.z, 5000)), h: round(num(m.h, 100000)) });

export function createWildlife(ctx) {
  const { servers, send, broadcast, ac, here, downed, touch, spawnItem } = ctx;

  // Per-world records: id -> {id, s, hp, max, down, downAt, upAt, owner, x, y, z, h, seenAt, ownedAt, touchAt, biteAt}
  function wildOf(world) {
    if (!world.wild) world.wild = new Map();
    return world.wild;
  }

  function find(client, m) {
    const [world] = here(client);
    const id = wildId(m.id);
    return world && id ? [world, wildOf(world), id] : [null, null, null];
  }

  // A new record at full health. Flocks: max is the game's bird count (1-12
  // pigeons, 1-8 sparrows); everyone else's health comes from the species.
  // Past WILD_LIMIT the longest-untouched free record makes room.
  function create(wild, id, s, max) {
    const kind = SPECIES[s];
    if (!kind) return null;
    if (wild.size >= WILD_LIMIT) {
      let oldest = null;
      for (const r of wild.values()) if (!r.owner && !r.down && (!oldest || r.touchAt < oldest.touchAt)) oldest = r;
      if (!oldest) return null;
      wild.delete(oldest.id);
    }
    const top = kind.flock ? Math.max(1, Math.min(kind.hp, Math.round(Number(max)) || 1)) : kind.hp;
    const now = Date.now();
    const rec = { id, s, hp: top, max: top, down: false, downAt: 0, upAt: 0, owner: null, x: 0, y: 0, z: 0, h: 0,
                  seenAt: 0, ownedAt: 0, touchAt: now, biteAt: 0 };
    wild.set(id, rec);
    return rec;
  }

  function setOwner(world, rec, client) {
    rec.owner = client.id;
    rec.ownedAt = Date.now();
    broadcast(world, { t: "wild_own", id: rec.id, owner: client.id });
  }

  // ---------------- Joining and leaving ----------------

  function entered(client, world) {
    const list = [...wildOf(world).values()].map((r) => ({ id: r.id, hp: r.hp, max: r.max, down: r.down, owner: r.owner, x: r.x, y: r.y, z: r.z, h: r.h }));
    send(client.ws, { t: "wilds", list });
  }

  function left(client, world) {
    if (!world.wild) return;
    for (const r of world.wild.values()) if (r.owner === client.id) {
      r.owner = null;
      broadcast(world, { t: "wild_release", id: r.id }, client);
    }
  }

  function closed(world) {
    world.wild = null;
  }

  // ---------------- Owning ----------------

  function claim(client, m) {
    const [world, wild, id] = find(client, m);
    if (!world) return;
    const s = int(m.s, 0, SPECIES.length - 1, -1);
    const now = Date.now();
    let rec = wild.get(id);
    const owner = rec?.owner ? world.players.get(rec.owner) : null;
    const free = !rec || !rec.owner || !owner || rec.owner === client.id || now - Math.max(rec.seenAt, rec.ownedAt) > OWNER_SILENT_MS;
    if (rec?.down || !free) return send(client.ws, { t: "wild_own", id, owner: rec?.owner ?? null });
    if (!rec && s < 0) return send(client.ws, { t: "wild_own", id, owner: null });
    rec = rec || create(wild, id, s, m.max);
    if (!rec) return send(client.ws, { t: "wild_own", id, owner: null });
    rec.touchAt = now;
    if (Number.isFinite(m.x) && Number.isFinite(m.y) && Number.isFinite(m.z)) { Object.assign(rec, pos(m)); rec.seenAt = now; }
    setOwner(world, rec, client);
  }

  function state(client, m) {
    const [world, wild, id] = find(client, m);
    const rec = world && wild.get(id);
    if (!rec || rec.owner !== client.id || rec.down) return;
    const now = Date.now();
    client.wildTokens = Math.min(STATES_PER_SECOND, (client.wildTokens ?? STATES_PER_SECOND) + (now - (client.wildAt || now)) / 1000 * STATES_PER_SECOND);
    client.wildAt = now;
    if (client.wildTokens < 1) return;
    client.wildTokens -= 1;
    const next = pos(m);
    if (rec.seenAt && dist(rec, next) > SPECIES[rec.s].speed * (now - rec.seenAt) / 1000 + 1.5) return;
    Object.assign(rec, next);
    rec.seenAt = now;
    rec.touchAt = now;
    broadcast(world, { t: "wild_state", id, ...next, m: int(m.m, 0, 15, 0) }, client);
  }

  function release(client, m) {
    const [world, wild, id] = find(client, m);
    const rec = world && wild.get(id);
    if (!rec || rec.owner !== client.id) return;
    rec.owner = null;
    rec.touchAt = Date.now();
    broadcast(world, { t: "wild_release", id });
  }

  // ---------------- Hurting ----------------

  // A player's blow or shot reached an animal. Range is checked when the server
  // knows where the animal is; the hitter drives a free animal after.
  function hit(client, m) {
    const [world, wild, id] = find(client, m);
    if (!world || (client.hp ?? 100) <= 0) return;
    const k = int(m.k, 0, BLOW_DAMAGE.length - 1, 0);
    let rec = wild.get(id);
    if (rec?.down) return;
    const now = Date.now();
    if (now - (client.wildHitAt || 0) < (k === 4 ? 90 : 400)) return ac.rate(client, "hitting animals faster than a swing");
    if (rec && client.state && now - rec.seenAt < SEEN_MS && !ac.reach(client, "hitting an animal", dist(client.state, rec), BLOW_RANGE[k] + 1.5)) return;
    if (!rec) {
      const s = int(m.s, 0, SPECIES.length - 1, -1);
      if (s < 0) return;
      rec = create(wild, id, s, m.max);
      if (!rec) return;
    }
    client.wildHitAt = now;
    touch(client);
    rec.touchAt = now;
    rec.hp = Math.max(0, rec.hp - (SPECIES[rec.s].flock ? 1 : BLOW_DAMAGE[k]));
    broadcast(world, { t: "wild_hp", id, hp: rec.hp, max: rec.max, by: client.id });
    if (rec.hp <= 0) {
      rec.down = true;
      rec.owner = null;
      rec.downAt = now;
      rec.upAt = now + RESPAWN_MS;
      broadcast(world, { t: "wild_down", id, by: client.id, byName: client.name });
      dropLoot(world, rec, client, now);
    } else if (!rec.owner) setOwner(world, rec, client);
  }

  // Ground items where the animal fell: its last seen position (any age: a
  // dead animal stops where it was), else where the killer stands.
  function dropLoot(world, rec, killer, now) {
    const loot = LOOT[SPECIES[rec.s].name] || [];
    if (!loot.length || !spawnItem) return;
    const at = rec.seenAt ? rec : killer.state;
    if (!at) return;
    loot.forEach(([item, amount], i) => {
      const a = (i * 2.4) + (now % 628) / 100;   // a little apart so the stacks don't overlap
      spawnItem(world, item, amount, { x: at.x + Math.sin(a) * 0.4, y: at.y + 0.1, z: at.z + Math.cos(a) * 0.4 }, killer.id);
    });
  }

  // The owner's dog bit a player: a dog, close enough by its last report, not too often.
  function bite(client, m) {
    const [world, wild, id] = find(client, m);
    const rec = world && wild.get(id);
    if (!rec || rec.owner !== client.id || rec.down || !rec.seenAt || !SPECIES[rec.s].bite) return;
    const target = world.players.get(String(m.target || ""));
    if (!target?.state || (target.hp ?? 100) <= 0) return;
    if (dist(rec, target.state) > BITE_RANGE + 1) return;
    const now = Date.now();
    if (now - rec.biteAt < BITE_MS) return;
    if ((target.shieldUntil || 0) > now) return;
    rec.biteAt = now;
    rec.touchAt = now;
    const dmg = SPECIES[rec.s].bite;
    const name = "A stray dog";
    target.hp = Math.max(0, (target.hp ?? 100) - dmg);
    target.lastHitBy = null;
    send(target.ws, { t: "wild_hurt", id, name, dmg, hp: target.hp });
    broadcast(world, { t: "hp", id: target.id, hp: target.hp }, target);
    if (target.hp <= 0) downed(world, target, null, name);
  }

  // ---------------- Timers ----------------

  setInterval(() => {
    const now = Date.now();
    for (const world of servers.values()) {
      if (!world.wild || world.players.size === 0) continue;
      for (const r of [...world.wild.values()]) {
        if (r.down && now >= r.upAt) {
          world.wild.delete(r.id);
          broadcast(world, { t: "wild_up", id: r.id });
        } else if (!r.down && !r.owner && r.hp >= r.max && now - r.touchAt > IDLE_MS) world.wild.delete(r.id);
      }
    }
  }, 2000).unref?.();

  function handle(client, m) {
    switch (m.t) {
      case "wild_claim": claim(client, m); return true;
      case "wild_state": state(client, m); return true;
      case "wild_hit": hit(client, m); return true;
      case "wild_bite": bite(client, m); return true;
      case "wild_release": release(client, m); return true;
    }
    return false;
  }

  return { handle, entered, left, closed };
}
