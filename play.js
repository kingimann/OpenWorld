// In-game systems that sit on top of the server list (server.js):
//
// - Chat: server, lobby, party and whispers, with a spam limit, an optional
//   word filter, staff mutes and player reports.
// - Ping: the game measures its round trip; everyone in a server sees each
//   player's ping every few seconds.
// - Anti-cheat hooks (anticheat.js): movement, reach, hit timing and the item
//   ledger. Idle players are moved to the list after AFK_MINUTES.
// - World: items on the ground, chests, building doors, the dropped hatchet and
//   health are shared by everyone in the same server. Optional PvP (set by the owner).
// - NPCs (npc.js): records of the NPCs players fought or that one player's
//   game drives, their health, and NPC blows on players.
// - Shops (shop.js): the coin purse kept with the account, and trades with
//   shopkeeper NPCs checked against prices, stock, reach and the item ledger.
// - Wildlife (wildlife.js): the same for animals (birds, strays, deer):
//   who drives a scared animal, health, kills, respawns and dog bites.
// - Death and respawn: death bags (the dead player's pack, lootable by anyone,
//   gone when empty or after BAG_MINUTES), one sleeping bag per player per
//   server, respawn at a spawn point, the sleeping bag or a party member, and
//   a few seconds of respawn protection.
// - Party waypoint: one map waypoint per party, shared with the members in
//   the same server.
// - Saved progress: the game sends its inventory, vitals and position; the
//   server keeps the latest and writes it to Supabase (save_player_state) when
//   the player leaves, every few minutes, and before a restart.
// - Survival needs (needs.js): a hunger and thirst ceiling per player, food
//   checked against the item ledger, and starvation and thirst damage.
// - Fishing (fishing.js): the server rolls each fish and checks every catch.
// - Campfires and cooking (camp.js): fires built from firewood, raw meat
//   cooked into cooked meat. Animals drop meat and hide (wildlife.js LOOT)
//   as ground items through spawnItem.
// - Rented flats (apartments.js, through ctx hooks): a rented flat's door stays
//   shut for players without a key (ctx.mayOpenDoor), respawn at:"home"
//   (ctx.homeSpot), and the coin purse for rent and furniture (charge).
// - Dropped items (drops.js): the owner picks whether ground items are saved
//   (placed store, cat "drop", restored by restoreDrops after placed.ready),
//   disappear after some minutes, or are destroyed when dropped (setDrops).
//
// The game still runs its own inventory: the server checks shapes, ranges and
// distances, and decides who gets an item when two players grab it at once.

import { createNpcs } from "./npc.js";
import { createBlueprintStore } from "./blueprint-store.js";
import { createShop } from "./shop.js";
import { createGrenades } from "./grenades.js";
import { CASH, CASH_STACK, WEAPONS, needsGearSupport, isKit, isSupply, isPocketItem, isItem, isTracked, isApparel, FIRST_SHOE, FIRST_HAT, APPAREL_END, TRACKED_ITEMS, GUN_PARTS, FIREWORKS } from "./weapon-table.js";
import { fireDamage, fireSnapshot, resetFire } from "./fire.js";
import { sendFirePatches } from "./fx.js";
import { createNeeds } from "./needs.js";
import { createFishing } from "./fishing.js";
import * as odhash from "./odhash.js";
import { createWeapons, K_MELEE, K_SHOT } from "./weapons.js";
import { createWildlife } from "./wildlife.js";
import { createCamp } from "./camp.js";
import { DROP_CAT, defaultDrops, dropsText } from "./drops.js";

// Magazine limits in StudioWeapons. Saved pack ammo totals already include
// loaded rounds. A compartment only stores them on the individual weapon.
const MAGAZINES = new Map([
  [24,1],[25,12],[26,30],[27,6],[53,10],[54,15],[55,14],[56,20],
  [57,32],[58,10],[59,30],[60,8],[61,24],[62,5],[63,7],[64,8]
]);
const AMMO_ID = new Map(WEAPONS.map(w => [w.legacy,w.ammo]));
const conditionedItem = id => [7,8,10,40,65,92].includes(id) || AMMO_ID.has(id);
const AFK_MS = (Number(process.env.AFK_MINUTES) || 20) * 60_000;
const SAVE_MS = 3 * 60_000;
const MAX_ITEMS = 300;            // items lying around in one server
const SAVED_MAX = Number(process.env.DROP_SAVE_MAX) || 600;   // the same when the owner saves dropped items (drops.js)
const DROP_MINUTE_MS = Number(process.env.DROP_MINUTE_MS) || 60_000;   // one minute of a drop timer (tests make it short)
const MAX_DOORS = 2000;           // open doors remembered in one server (closed ones are forgotten)
const DOOR_ID = /^[A-Za-z0-9_\-\/.:]{1,72}$/;   // the game's door ids, e.g. "c3_-2/b1/d0" (flat doors: unit id + "/door", apartments.js)
const CHAT_KEEP = 20;             // messages shown to someone who joins
const FILTER = (process.env.CHAT_FILTER || "").split(",").map((w) => w.trim().toLowerCase()).filter(Boolean);
const HIT_DAMAGE = [8, 12, 25];   // punch, kick, hatchet
const HIT_RANGE = [2.4, 2.6, 3.0];
// Health the game may add on its own (regeneration, a bandage heals 40): a
// budget that refills over time, so a hacked game can't undo PvP damage.
const HEAL_PER_SECOND = 1;
const HEAL_BUDGET = 50;
const KILL_CREDIT_MS = 10_000;   // a fall or starvation soon after a hit still counts for the hitter
const BAG_MS = (Number(process.env.BAG_MINUTES) || 10) * 60_000;   // death bags last this long
const MAX_BAGS = 60;              // death bags lying around in one server
const BAG_ITEMS = 80;             // stacks in one bag (8 x 10 grid)
const SHIELD_MS = 8_000;          // respawn protection
const DEAD_MS = 4_000;            // shortest time between a knockout and the respawn

const int = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
const num = (v, limit) => (Number.isFinite(v) ? Math.max(-limit, Math.min(limit, v)) : 0);
const round = (v) => Math.round(v * 1000) / 1000;
const text = (raw, max) => String(raw ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const blocks = (a, b) => !!(a?.blocked?.has(b?.user) || b?.blocked?.has(a?.user));   // blocking (server.js, social.sql)

function filtered(msg) {
  if (!FILTER.length) return msg;
  return msg.replace(/[A-Za-z']+/g, (word) => (FILTER.includes(word.toLowerCase()) ? "*".repeat(word.length) : word));
}

// Shared inventory IDs from weapon-table.js. The hatchet and field tools stay local.
// amounts 1-99 (cash, id 45, up to CASH_STACK dollars a stack), bags may carry one level of contents. Games with ODHash name
// items by hash ("h"); odhash.js refuses unknown or client-forbidden ids, and
// every item sent back out carries both the hash and the old id.
const hardware = GUN_PARTS.filter(id => id < 80 || id > 82);
const paintable = id => hardware.includes(id) || id >= 25 && id <= 27 || id >= 53 && id <= 64;
function cleanItem(raw, depth = 0) {
  if (!raw || typeof raw !== "object") return null;
  const id = odhash.itemId(raw);
  if (!id) return null;
  const h = odhash.wireOf(id);
  const item = { id, ...(h ? { h } : {}), a: int(raw.a, 1, id === CASH ? CASH_STACK : 99, 1), x: int(raw.x, 0, 15, 0), y: int(raw.y, 0, 15, 0), r: raw.r === true };
  if (paintable(id) && Number.isInteger(raw.camo) && raw.camo > 0 && raw.camo <= 3) item.camo = raw.camo;
  if (isPocketItem(id) || isApparel(id)) { item.a = 1; return item; }
  if (isKit(id)) item.a = 1;
  if (id === 577) item.a = Math.min(12,item.a);
  // Match InventoryModel.HasCondition for online items, including bag contents.
  // Older games omit wear. Conditioned tools and weapons never stack.
  if (conditionedItem(id)) {
    item.a = 1;
    if (Number.isInteger(raw.wear) && raw.wear > 0) item.wear = Math.min(raw.wear, 10000);
  }
  if (depth === 0 && Array.isArray(raw.inner) && raw.inner.length) {
    item.inner = raw.inner.slice(0, 40).map((i) => cleanItem(i, 1)).filter(Boolean);
  }
  return item;
}

// The starting set the game lays down (StudioInventory.PlaceStarters), item id ->
// amount: the only items seed drops may put out without the ledger, each once.
// Never cash. The spare pack (15) may hold only its usual contents. Before, a seed
// could be any item (cash too), so the first player in a new server could make
// items and money from nothing (two-client test).
// Empty by default. Only a deliberately configured host supplies demo loot.
const parseStarters = (v) => new Map(String(v).split(",").map((p) => p.split("=").map(Number)).filter(([id, a]) => id > 0 && id !== 45 && a > 0));
export const STARTER_SET = parseStarters(process.env.STARTER_ITEMS || "");
const STARTER_BAG = new Map([[2, 4], [1, 1], [6, 2]]);
const starterLeft = (w, item) => (w.seedItems?.get(item.id) ?? 0) >= item.a &&
  (item.inner || []).every((i) => (STARTER_BAG.get(i.id) ?? 0) >= i.a);

import { randomUUID } from "node:crypto";
import { validNumber } from "./mobile.js";
import { campFixture } from "./camp-trailers.js";
import { createPhoneChat, validPhoneArt } from "./phone-chat.js";
export function createPlay(ctx) {
  const { servers, byUser, parties, partyOf, send, broadcast, notice, rank, outranks, leaveServer, rest, ROLE_NAME, ac, skyOf } = ctx;
  const mutes = new Map();      // user -> until
  const reports = [];           // the latest reports, newest last (staff see them as they come in)
  // Ground item ids ("i" + base 36). Saved items keep theirs across restarts, so
  // a new run starts from the clock instead of 1.
  let nextItem = Date.now() % 1e12;
  const store = () => ctx.placed?.() || null;   // placed.js, made after play in server.js
  const policy = (world) => world.drops || (world.drops = defaultDrops());
  const shop = createShop({ send, ac, here, touch });   // shops and the cash purse (shop.js)
  // Cash (item 45): its ledger is the purse, so drops, pickups and chests move the balance (anticheat.js).
  ac.useCash?.({ get: (c) => (Number.isInteger(c.coins) ? c.coins : null), add: (c, n) => shop.addCash(c, n) });
  const npcs = createNpcs({ servers, send, broadcast, ac, here, downed, touch, HIT_DAMAGE, HIT_RANGE, spawnItem,
                            weaponHit: (c, m, metres, what, target) => weapons.check(c, m, metres, what, target) });   // weapon hits on NPCs (weapons.js)
  const weapons = createWeapons({ send, broadcast, ac, here, touch, walls:w=>store()?.list?.(w,"build")??[] });   // drawn weapons, shots and weapon hits (weapons.js)
  const wildlife = createWildlife({ servers, send, broadcast, ac, here, downed, touch, spawnItem });   // animals, their loot (wildlife.js)
  const camp = createCamp({ servers, send, broadcast, ac, here, touch, rank });   // campfires and cooking (camp.js)
  const needs = createNeeds({ send, ac, here, serverDamage, fire: c => fireDamage(servers.get(c.room), c, store()) });   // hunger, thirst and food (needs.js)
  const fishing = createFishing({ send, ac, here, skyOf });   // casts, bites and catches (fishing.js)
  const grenades = createGrenades({ servers, send, broadcast, ac, here, damage, touch, unshield,
                                    npcBlast: npcs.blast, vehicleBlast: ctx.vehicleBlast });
  let nextBag = 1;

  // Per-world state is kept on the world object itself.
  // One message already stringified, to one client.
  function sendText(c, wire) {
    if (c?.ws && c.ws.readyState === c.ws.OPEN) c.ws.send(wire);
  }

  function stateOf(world) {
    if (!world.play) world.play = { items: new Map(), at: new Map(), chests: new Map(), bags: new Map(), beds: new Map(), doors: new Map(), chat: [], seeded: false, seedBy: null, seedUntil: 0, seedLeft: 0 };
    return world.play;
  }

  // ---------------- Joining and leaving ----------------

  function entered(client, world) {
    if (world.creative) {
      const { save, saveDirty, hp, coins, initialKitPending } = client;
      client.survival = { save, saveDirty, hp, coins, needs: client.needs, initialKitPending, stock: ac.swapLedger(client) };
      Object.assign(client, { save: {}, saveDirty: false, hp: 100, initialKitPending: false });
      shop.signedIn(client, null);
      needs.signedIn(client, null);
    }
    const w = stateOf(world);
    client.fireWire = null;
    ac.teleported(client);   // arrive anywhere
    client.activeAt = Date.now();
    client.afkWarned = false;
    client.hp = client.hp ?? 100;
    const others = [...world.players.values()].filter((c) => c !== client);
    // Saved ground items may still be loading: they include the starting items, so don't seed twice.
    const canSeed = STARTER_SET.size > 0 && !w.seeded && !(policy(world).mode === "save" && !world.placedLoaded);
    send(client.ws, {
      t: "world", bedFixtures: true, apparel: true, kits: true, grenades: true, supplyOps: true, pvp: !!world.pvp, seed: canSeed, drops: policy(world).mode, dropMinutes: policy(world).minutes,
      items: [...w.items.values()],
      chests: [...w.chests.entries()].map(([c, v]) => ({ c, rev: v.rev, items: v.items })),
      bags: [...w.bags.values()].map(bagNote),
      bed: currentBed(world, client.user),
      shields: others.filter((c) => (c.shieldUntil || 0) > Date.now()).map((c) => ({ id: c.id, s: Math.ceil((c.shieldUntil - Date.now()) / 1000) })),
      doors: [...w.doors.keys()], doorStates: [...w.doors.values()].map((d) => d.s),   // parallel arrays (Unity JsonUtility)
      gear: others.filter((c) => c.gear).map((c) => ({ id: c.id, ...c.gear })),
      health: others.map((c) => ({ id: c.id, hp: c.hp ?? 100 })),
      pings: others.map((c) => ({ id: c.id, ms: c.ms || 0 })),
    });
    if (canSeed) { w.seedBy = client.user; w.seedUntil = Date.now() + 15_000; w.seedLeft = STARTER_SET.size; w.seedItems = new Map(STARTER_SET); w.seeded = true; }   // the first player in uploads the starting items (seed: true), once
    // Seed by the first compatible player's server-selected arrival, once per room.
    if (process.env.DEMO_GUN_PARTS === "1" && client.gunParts && !world.creative && !w.partsSeeded && client.state &&
        (policy(world).mode !== "save" || world.placedLoaded)) {
      w.partsSeeded = true;
      if (![...w.items.values()].some(item => GUN_PARTS.includes(item.id))) {
        const { x, y, z } = client.state;
        hardware.forEach((id, i) => {
          const a = i * 2 * Math.PI / hardware.length;
          spawnItem(world, id, 1, { x: x + 2 * Math.sin(a), y: y + .1, z: z + 2 * Math.cos(a) }, "");
        });
      }
    }
    if (w.chat.length) send(client.ws, { t: "chat_history", messages: w.chat });
    if (client.hp !== 100) broadcast(world, { t: "hp", id: client.id, hp: client.hp }, client);
    npcs.entered(client, world);
    grenades.entered(client, world);
    sendWaypoint(client, world);   // the party's waypoint in this server, if one is set
    weapons.entered(client, world);   // what everyone has drawn (weapons.js)
    wildlife.entered(client, world);
    camp.entered(client, world);   // burning campfires (camp.js)
    needs.entered(client);   // tells the game this server runs hunger and thirst (needs.js)
  }

  function left(client, world) {
    resetFire(client);
    client.fireWire = null;
    weapons.left(client);
    client.vectorTool = false;
    cancelWear(client);
    client.vectorBy = null;
    client.vectorUntil = client.vectorImmune = client.vectorNext = 0;
    needs.left(client);
    fishing.left(client);
    client.gear = null;
    client.suspect = null;
    npcs.left(client, world);
    wildlife.left(client, world);
    camp.left(client, world);
    if (client.survival) {
      const { stock, ...original } = client.survival;
      ac.swapLedger(client, stock);
      Object.assign(client, original);
      delete client.survival;
      send(client.ws, { t: "wallet", coins: client.coins });
    }
  }

  function closed(world) {
    world.play = null;
    npcs.closed(world);
    grenades.closed(world);
    wildlife.closed(world);
    camp.closed(world);
  }

  // ---------------- Movement checks ----------------

  // Returns false when a move is impossible (anticheat.js decides).
  function moved(client, next) {
    const prev = client.state;
    if (!ac.moved(client, prev, next)) return false;
    if (next.mx || next.my || (prev && next.f !== prev.f)) touch(client);
    return true;
  }

  // The server moved the player (spawn, respawn): the next reports may jump.
  function teleported(client) {
    ac.teleported(client);
    if ((client.hp ?? 100) <= 0) {   // a respawn after a knockout starts at full health
      client.hp = 100;
      client.healAt = Date.now();
      client.heal = HEAL_BUDGET;
      const [world] = here(client);
      if (world) broadcast(world, { t: "hp", id: client.id, hp: 100 }, client);
      needs.reset(client);   // fed and watered again (needs.js)
    }
  }

  // ---------------- Death and respawn ----------------

  const bagNote = (b) => ({ b: b.b, rev: b.rev, x: b.x, y: b.y, z: b.z, name: b.name, items: b.items });

  // The game empties its pack into a bag where the player died. Every stack
  // must be something the server saw them get; anything else is left out.
  function bagDrop(client, m) {
    const [world, w] = here(client);
    if (!world || !Array.isArray(m.items)) return;
    if (client.blueprintBusy)
      return send(client.ws, { t: "bag", b: "", ref: int(m.ref, 0, 1e9, 0), refused: true });
    const pos = { x: round(num(m.x, 5000)), y: round(num(m.y, 5000)), z: round(num(m.z, 5000)) };
    if (client.state && !ac.reach(client, "dropping a death bag", dist(pos, client.state), 6)) return;
    const now = Date.now();
    if (now - (client.bagAt || 0) < 3000) return ac.rate(client, "dropping death bags too fast");
    client.bagAt = now;
    const items = m.items.slice(0, BAG_ITEMS).map((i) => cleanItem(i)).filter(Boolean)
      .filter((i) => ac.spendAll(client, [i,...(i.inner || [])].map(j => [j.id,j.a]), "death bag"));
    const ref = int(m.ref, 0, 1e9, 0);
    if (!items.length) return send(client.ws, { t: "bag", b: "", ref, refused: true });
    const bag = { b: "b" + (nextBag++).toString(36), rev: 1, ...pos, name: `${client.name}'s bag`, owner: client.user, items, until: now + BAG_MS };
    w.bags.set(bag.b, bag);
    if (w.bags.size > MAX_BAGS) removeBag(world, w, w.bags.keys().next().value);
    broadcast(world, { t: "bag", ...bagNote(bag), by: client.id, ref });
  }

  // Taking from or putting into a bag works like a chest (rev, item ledger).
  // InventoryLoot.Fill, System.Random(1931), in spawn order. A smaller grid
  // can omit rolls. Only the first change to a built-in chest can claim them.
  const seedCaps = [
    {9:6,30:1,1:1,2:4,6:4}, {5:1,20:36,19:90}, {11:1,1:2,14:1,12:1,13:1},
    {30:3,32:2,28:2}, {14:1,3:10,23:1}
  ];
  function initialContents(c, raw) {
    const items = readGrid(raw ?? [], 6);
    if (!items) return null;
    const left = {...seedCaps[c]};
    for (const item of items) {
      if (item.inner?.length || !(left[item.id] >= item.a)) return null;
      left[item.id] -= item.a;
    }
    return items;
  }

  // Never interpret a partially decoded snapshot as a withdrawal.
  function readGrid(raw, limit, nested = false) {
    if (!Array.isArray(raw) || raw.length > limit) return null;
    const items = [];
    for (const entry of raw) {
      const item = cleanItem(entry, 1);
      if (!item || (entry.a !== undefined && entry.a !== item.a)) return null;
      if (entry.inner != null) {
        if (!Array.isArray(entry.inner)) return null;
        if (entry.inner.length) {
          if (nested || isPocketItem(item.id) || isApparel(item.id) || item.a !== 1) return null;
          const inner = readGrid(entry.inner, 40, true);
          if (!inner) return null;
          item.inner = inner;
        }
      }
      items.push(item);
    }
    return items;
  }

  const hasGear = item => needsGearSupport(item.id) || item.inner?.some(child=>needsGearSupport(child.id));
  function exchangeGrid(client, before, after, action) {
    if(client.fieldGear===false && (before.some(hasGear) || after.some(hasGear)))return false;
    const delta = new Map();
    function count(list, sign) {
      for (const item of list) {
        delta.set(item.id, (delta.get(item.id) || 0) + sign * item.a);
        if (item.inner) count(item.inner, sign);
      }
    }
    count(after, 1);
    count(before, -1);
    if (!ac.spendAll(client, [...delta].filter(([,n]) => n > 0), action)) return false;
    for (const [id,n] of delta) if (n < 0) ac.gained(client, id, -n);
    return true;
  }

  function bagSet(client, m) {
    const [world, w] = here(client);
    if (!world || !Array.isArray(m.items)) return;
    const bag = w.bags.get(String(m.b || ""));
    if (!bag) return send(client.ws, { t: "bag_gone", b: String(m.b || "") });
    const refuse = () => send(client.ws, { t: "bag", ...bagNote(bag), refused: true });
    if (client.blueprintBusy) return refuse();
    if (int(m.rev, 0, 1e9, -1) !== bag.rev) return refuse();
    if (client.state && !ac.reach(client, "using a bag", dist(bag, client.state), 4)) return refuse();
    const items = readGrid(m.items, BAG_ITEMS);
    if (!items || !exchangeGrid(client, bag.items, items, "store in a bag")) return refuse();
    touch(client);
    if (!items.length) return removeBag(world, w, bag.b);
    bag.items = items;
    bag.rev++;
    broadcast(world, { t: "bag", ...bagNote(bag), by: client.id });
  }

  function removeBag(world, w, b) {
    if (!w.bags.delete(b)) return;
    broadcast(world, { t: "bag_gone", b });
  }

  // Personal checkpoints belong to one player in one room. A furniture
  // checkpoint also depends on the placed object still occupying this spot.
  function doubleBed(world, id) {
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(id)) return null;
    const f = store()?.get(world,id);
    if (f?.cat !== "fx" || (f.kind !== "Workshop" && f.kind !== "Camp") ||
        ![f.sx,f.sy,f.sz].every(n => Math.abs(n-1)<.02) ||
        !(Math.cos(f.rx*Math.PI/180)*Math.cos(f.rz*Math.PI/180) > .94)) return null;
    if(f.kind==="Camp")return world.campLinks?.has(id) ? null : campFixture(f,true);
    try { return JSON.parse(f.data).variant === 13 ? f : null; } catch { return null; }
  }

  function currentBed(world, user) {
    const beds = stateOf(world).beds;
    const b = beds.get(user);
    if (!b?.fixture) return b || null;
    const f = doubleBed(world,b.fixture);
    if (f && dist(f,b.anchor)<.05 && f.ry === b.anchor.ry) return b;
    beds.delete(user);
    return null;
  }

  function bed(client, m) {
    const [world, w] = here(client);
    if (!world) return;
    const reply = () => send(client.ws, {t:"bed",bed:currentBed(world,client.user)});
    if (!client.state || client.vehicle || client.draft || client.draftJoining || (client.hp ?? 100) <= 0) return reply();
    if (m.remove === true) {
      const old = currentBed(world,client.user);
      if (old && dist(old.anchor || old,client.state) < 3) w.beds.delete(client.user);
      return reply();
    }
    if (![m.x,m.y,m.z,m.h].every(Number.isFinite) || [m.x,m.y,m.z].some(v=>Math.abs(v)>5000)) return reply();
    const pos = {set:true,x:round(m.x),y:round(m.y),z:round(m.z),h:round(num(m.h,360))};
    if (!ac.reach(client,"setting a respawn point",dist(pos,client.state),4)) return reply();
    if (m.fixture != null && m.fixture !== "") {
      const f = doubleBed(world,m.fixture);
      if (!f || dist(f,client.state)>2.8 || dist(pos,client.state)>1 || dist(pos,f)>2.5 ||
          Math.abs(pos.y-f.y)>.95 || store().lockedFor?.(world,m.fixture,null)) return reply();
      pos.fixture = m.fixture;
      pos.anchor = {x:f.x,y:f.y,z:f.z,ry:f.ry};
    }
    w.beds.set(client.user,pos);
    reply();
  }

  // Where a respawn should put the player when they picked a place (server.js
  // falls back to a spawn point when this returns null).
  function respawnSpot(client, world, m) {
    const w = stateOf(world);
    if (m?.at === "home") {   // the player's rented flat (apartments.js; it says why when there is none)
      const home = ctx.homeSpot?.(client, world);
      if (home) return home;
    }
    if (m?.at === "bed") {
      const b = currentBed(world,client.user);
      if (b) return { x: b.x, y: b.y + 0.05, z: b.z, h: b.h, near: "bed" };
      send(client.ws,{t:"bed",bed:null});
      notice(client.user, "Your bed or sleeping bag is gone. You woke at a spawn point.");
    }
    if (m?.at === "party") {
      const party = parties.get(partyOf.get(client.user));
      const mates = party ? [...party.members.keys()].map((u) => byUser.get(u))
        .filter((c) => c && c !== client && c.room === world.id && c.state && (c.hp ?? 100) > 0) : [];
      const mate = mates.find((c) => c.user === party.leader) || mates[0];
      if (mate) {
        const a = Math.random() * Math.PI * 2;
        return { x: round(mate.state.x + Math.sin(a) * 1.5), y: mate.state.y, z: round(mate.state.z + Math.cos(a) * 1.5), h: mate.state.h, near: "party" };
      }
      notice(client.user, "No one from your party is up in this server. You woke at a spawn point.");
    }
    return null;
  }

  // Milliseconds until a knocked-out player may respawn (0: now).
  function respawnWait(client) {
    if ((client.hp ?? 100) > 0 || !client.downAt) return 0;
    return Math.max(0, DEAD_MS - (Date.now() - client.downAt));
  }

  // After the respawn: a few seconds when no one can hurt them (ends early if they attack).
  function respawned(client) {
    resetFire(client);
    const [world] = here(client);
    client.downAt = 0;
    client.shieldUntil = Date.now() + SHIELD_MS;
    if (world) broadcast(world, { t: "shield", id: client.id, s: SHIELD_MS / 1000 });
  }

  function unshield(client, world) {
    if (!client.shieldUntil) return;
    client.shieldUntil = 0;
    broadcast(world, { t: "shield", id: client.id, s: 0 });
  }

  function touch(client) {
    client.activeAt = Date.now();
    client.afkWarned = false;
  }

  // ---------------- Chat ----------------

  const phoneChat=createPhoneChat({byUser,send,blocks,mutes,clean:(s,n)=>filtered(text(s,n))});
  let chatSerial=0;
  function chat(client, m) {
    const msg = filtered(text(m.text, 200));
    if (!msg) return;
    const now = Date.now();
    const until = mutes.get(client.user);
    if (until && until > now) return notice(client.user, `You are muted for ${Math.ceil((until - now) / 60_000)} more minute(s).`);
    client.chatTokens = Math.min(5, (client.chatTokens ?? 5) + (now - (client.chatAt || now)) / 1500);
    client.chatAt = now;
    if (client.chatTokens < 1) return notice(client.user, "You are sending messages too fast.");
    client.chatTokens -= 1;
    touch(client);
    if (m.mobile === true && m.ch !== "whisper") return;
    const ch = ["server", "lobby", "party", "whisper"].includes(m.ch) ? m.ch : client.room ? "server" : "lobby";
    const out = { t: "chat", ch, from: client.user, id: client.id, name: client.name, role: client.role,
        text: msg, at: now, clan: client.clan || "", mid: now.toString(36)+"-"+(++chatSerial).toString(36) };
    // References only resolve against lines already delivered to this recipient.
    // They carry neither quoted text nor an address that can redirect a message.
    if(typeof m.reply==="string" && /^[a-z0-9]{1,12}-[a-z0-9]{1,10}$/.test(m.reply)){
      out.reply=m.reply;
      if(Number.isInteger(m.reaction)&&m.reaction>=1&&m.reaction<=4)
        out.text=["","Like","Thanks","On my way","Nice!"][out.reaction=m.reaction];
    }
    if (ch === "server") {
      const world = servers.get(client.room);
      if (!world) return notice(client.user, "Join a server to chat there.");
      const w = stateOf(world);
      w.chat.push(out);
      if (w.chat.length > CHAT_KEEP) w.chat.shift();
      const wire = JSON.stringify(out);
      for (const c of world.players.values()) if (!blocks(client, c)) sendText(c, wire);
    } else if (ch === "lobby") {
      if (client.room) return;
      const wire = JSON.stringify(out);
      for (const c of byUser.values()) if (c.authed && !c.room && !blocks(client, c)) sendText(c, wire);
    } else if (ch === "party") {
      const party = parties.get(partyOf.get(client.user));
      if (!party) return notice(client.user, "You are not in a party.");
      const wire = JSON.stringify(out);
      for (const user of party.members.keys()) { const c = byUser.get(user); if (c?.authed && !blocks(client,c)) sendText(c, wire); }
    } else {
      const target = typeof m.to === "string" ? byUser.get(m.to) : null;
      if (!target?.authed) return notice(client.user, "That player is not online.");
      if (target === client) return;
      if (blocks(client, target)) return notice(client.user, "You can't message that player.");
      if (m.mobile === true && (!client.phoneNumber || !target.phoneNumber || target.guest || client.guest))
        return notice(client.user, "That player is not online.");
      const whisper = { ...out, to: target.user, toName: target.name };
      if (m.art) {
        if(m.mobile!==true || !validPhoneArt(m.art)) return notice(client.user,"Invalid phone attachment.");
        whisper.art=m.art;
      }
      phoneChat.whisper(whisper,client,target);
      send(target.ws, whisper);
      send(client.ws, whisper);
    }
  }

  // Moderators and up mute players they outrank, from 1 minute to a day (0 unmutes).
  function mute(client, m) {
    if (rank(client) < 1) return;
    const target = typeof m.to === "string" ? byUser.get(m.to) : null;
    if (!target?.authed) return notice(client.user, "That player is not online.");
    if (!outranks(client, target)) return notice(client.user, `${target.name} has the same or a higher role than you.`);
    const minutes = int(m.minutes, 0, 1440, 10);
    if (minutes === 0) { mutes.delete(target.user); notice(target.user, "You can chat again."); return notice(client.user, `Unmuted ${target.name}.`); }
    mutes.set(target.user, Date.now() + minutes * 60_000);
    notice(target.user, `${ROLE_NAME[client.role]} ${client.name} muted you for ${minutes} minute(s).`);
    notice(client.user, `Muted ${target.name} for ${minutes} minute(s).`);
  }

  // Anyone can report a player; online staff get it straight away.
  function report(client, m) {
    const target = typeof m.to === "string" ? byUser.get(m.to) : null;
    if (!target || target === client) return;
    const now = Date.now();
    if (now - (client.reportedAt || 0) < 30_000) return notice(client.user, "Wait a little before sending another report.");
    client.reportedAt = now;
    const entry = { t: "report", from: client.name, fromUser: client.user, about: target.name, aboutUser: target.user,
                    reason: text(m.reason, 200), server: servers.get(target.room)?.name || "", at: now };
    reports.push(entry);
    if (reports.length > 100) reports.shift();
    console.log(`Report from ${client.name} about ${target.name}: ${entry.reason}`);
    const wire = JSON.stringify(entry);
    for (const c of byUser.values()) if (c.authed && rank(c) >= 1) sendText(c, wire);
    notice(client.user, `Thanks. Staff have been told about ${target.name}.`);
  }

  // ---------------- Staff commands (chat /give, /heal) ----------------

  // A player in the same server as the staff member, by user id; no id means
  // the staff member themselves.
  function sameServer(client, to) {
    const target = typeof to === "string" && to ? byUser.get(to) : client;
    return target?.authed && target.room && target.room === client.room ? target : null;
  }

  // Admins hand items to someone in their server (or themselves). The items go
  // on that player's ledger, so dropping or storing them later is allowed.
  // Creative-only tool. No permanent inventory entry, damage or teleport.
  // Only send a short-lived target to the affected player's collision motor.
  function vector(client, m) {
    const world = servers.get(client.room);
    if (!world?.creative || world.id !== m.room || !client.state) return;
    const now = Date.now();
    if (m.escape === true) {
      if (client.vectorUntil > now) client.vectorImmune = now + 3500;
      client.vectorUntil = 0;
      return;
    }
    const other = world.players.get(m.id);
    if (!other || other === client || !other.state || other.room !== world.id) return;
    if (m.stop === true) {
      if (other.vectorBy === client.id && other.vectorUntil > now) {
        other.vectorUntil = 0;
        send(other.ws, {t:"vector",room:world.id,stop:true});
      }
      return;
    }
    if (!client.vectorTool || client.arm?.id !== "vector" || client.vehicle || other.vehicle ||
        client.hp <= 0 || other.hp <= 0 || blocks(client,other) || now < client.vectorNext ||
        now < other.vectorImmune || now < client.vectorUntil || other.vectorUntil > now && other.vectorBy !== client.id) return;
    const {x,y,z} = m;
    const distance = p => Math.hypot(p.x-client.state.x,p.y-client.state.y,p.z-client.state.z);
    if (![x,y,z].every(Number.isFinite) || distance(m)>10 || distance(other.state)>12) return;
    client.vectorNext = now + 55;
    other.vectorBy = client.id;
    other.vectorAnchor = {x,y,z};
    other.vectorUntil = now + 300;
    send(other.ws,{t:"vector",room:world.id,x,y,z});
  }

  function creativeItem(client, m) {
    if (m.id === 89) {
      const world = servers.get(client.room);
      if (!world?.creative || !client.survival || !client.state || m.room !== world.id ||
          client.hp <= 0 || client.blueprintBusy || m.h || Date.now() < client.nextCreative) return;
      client.nextCreative = Date.now() + 125;
      client.vectorTool = true;
      return send(client.ws,{t:"given",id:89,a:1,from:"Creative",creativeRoom:world.id});
    }
    const [world] = here(client);
    const id = odhash.itemId(m);
    if (!world?.creative || !client.survival || !client.state || m.room !== world.id ||
        !isItem(id) || (client.fieldGear===false && needsGearSupport(id)) || (id >= 80 && id <= 82) || id === CASH || client.hp <= 0 || client.blueprintBusy) return;
    const now = Date.now();
    if (now < (client.nextCreative || 0)) return notice(client.user, "Please wait before requesting another item.");
    client.nextCreative = now + 100;
    const a = cleanItem({ id, a: m.a }).a;
    if (m.spawn === true) {
      const { x, y, z, h } = client.state;
      const rad = (h || 0) * Math.PI / 180;
      return spawnItem(world, id, a, { x: x + 1.5 * Math.sin(rad), y: y + .1, z: z + 1.5 * Math.cos(rad) }, "");
    }
    ac.gained(client, id, a);
    send(client.ws, { t: "given", id, h: odhash.wireOf(id), a, from: "Creative", creativeRoom: world.id });
  }

  function give(client, m) {
    if (rank(client) < 2) return notice(client.user, "Only admins can give items.");
    if (!client.room) return notice(client.user, "Join a server first.");
    const target = sameServer(client, m.to);
    if (!target) return notice(client.user, "That player is not in this server.");
    if (target.blueprintBusy) return notice(client.user, "That player is saving a house purchase. Please retry.");
    const now = Date.now();
    client.giveTokens = Math.min(5, (client.giveTokens ?? 5) + (now - (client.giveAt || now)) / 1000);
    client.giveAt = now;
    if (client.giveTokens < 1) return notice(client.user, "Slow down a little.");
    client.giveTokens -= 1;
    const id = odhash.itemId({ id: m.id, h: m.h });
    if (!id || (target.fieldGear===false && needsGearSupport(id))) return notice(client.user, "That item can't be given.");
    const a = int(m.a, 1, id === CASH ? CASH_STACK : 99, 1);   // cash: dollars, straight into the purse (the game skips "given" cash and follows the wallet)
    const h = odhash.wireOf(id);
    ac.gained(target, id, a);
    send(target.ws, { t: "given", id, ...(h ? { h } : {}), a, from: client.name });
    if (target !== client) notice(client.user, `Gave ${target.name} ${a} of item ${id}.`);
    console.log(`${client.name} gave ${target.name} ${a} of item ${id}`);
  }

  // Moderators and up bring a player (or themselves) back to full health.
  // A knocked-out player has to respawn instead.
  function staffHeal(client, m) {
    if (rank(client) < 1) return notice(client.user, "Only staff can heal players.");
    if (!client.room) return notice(client.user, "Join a server first.");
    const target = sameServer(client, m.to);
    if (!target) return notice(client.user, "That player is not in this server.");
    if ((target.hp ?? 100) <= 0) return notice(client.user, `${target.name} is knocked out and has to respawn.`);
    const now = Date.now();
    if (now - (client.healCmdAt || 0) < 1000) return;
    client.healCmdAt = now;
    target.hp = 100;
    target.heal = HEAL_BUDGET;
    target.healAt = now;
    send(target.ws, { t: "healed", hp: 100, from: client.name });
    needs.reset(target);   // full hunger and thirst too (needs.js)
    const [world] = here(target);
    if (world) broadcast(world, { t: "hp", id: target.id, hp: 100 }, target);
    notice(client.user, target === client ? "Healed." : `Healed ${target.name}.`);
  }

  // ---------------- World items ----------------

  function here(client) {
    const world = servers.get(client.room);
    return world ? [world, stateOf(world)] : [null, null];
  }

  const containsTracked = (i) => isTracked(i.id) || i.inner?.some((child) => isTracked(child.id));

  // Modern clients send a socket id and a fresh Guid for each use. Keep a
  // bounded receipt cache per server so a query can recover a lost reply, even
  // across reconnects. A new socket can query old actions but never run them.
  const receipts = new Map();
  function supplyAction(client, m) {
    const id = odhash.itemId(m);
    const r = int(m.r, 1, 2147483647, 0);
    const status = m.t === "supply_status";
    const kit = m.t === "kit_use" || (status && isKit(id));
    const t = kit ? "kit_result" : "grenade_result";
    const op = m.op;
    let key;
    if (status || op != null && op !== "") {
      if (typeof op !== "string" || !/^[a-zA-Z0-9_-]{1,40}:[0-9a-f]{32}$/.test(op) || !client.user) return;
      const now = Date.now();
      key = client.user + ":" + op;
      while (receipts.size) {
        const oldest = receipts.keys().next().value;
        if (receipts.get(oldest).expires > now) break;
        receipts.delete(oldest);
      }
      const known = receipts.get(key)?.result;
      if (known && known.t === t && known.id === id && known.r === r)
        return send(client.ws, known);
      // Missing receipts can mean a restart or an expired entry. Never treat
      // that as proof the original request was declined or repeat its effects.
      if (known || status || !op.startsWith(client.id + ":") || !r || !isSupply(id))
        return send(client.ws, { t: "supply_unknown", op });
    }
    const reply = (ok, why) => {
      const result = { t, r, id, ok, why };
      if (kit) result.hp = client.hp ?? 100;
      if (key) {
        result.op = op;
        if (receipts.size >= 8192) receipts.delete(receipts.keys().next().value);
        receipts.set(key, { result, expires: Date.now() + 300000 });
      }
      send(client.ws, result);
    };
    if (client.blueprintBusy) return reply(false, "Wait for your house purchase to finish.");
    if (kit) return useKit(client, m, r, id, reply);
    return grenades.release(client, m, r, id, reply);
  }

  function useKit(client, m, r, id, reply) {
    const [world] = here(client);
    if (!world || !client.state || !r || !isKit(id)) return reply(false, "Invalid kit request");
    if (r <= (client.kitSerial || 0)) return reply(false, "Already processed");
    client.kitSerial = r;
    if (client.draft || client.draftJoining) return reply(false, "Use kits in the live world");
    if (client.vehicle || (client.hp ?? 100) <= 0) return reply(false, "Use kits while on foot");
    const now = Date.now();
    if (now - (client.kitAt || 0) < 600) return reply(false, "Wait a moment before using another kit");
    if (!ac.ownsKit(client, id)) return reply(false, "No kit in your online pack");
    if (id === 51) {
      if ((client.hp ?? 100) >= 100) return reply(false, "Already at full health");
      client.hp = Math.min(100, client.hp + 60);
      broadcast(world, { t: "hp", id: client.id, hp: client.hp }, client);
    } else if (m.changer) {
      if (!ctx.changeTire?.(client,m.garageVehicle,m.changer,m.corner))
        return reply(false,"Select a wheel and stand at an available tire changer near your lift.");
    } else if (typeof m.vehicle !== "string" || !ctx.repairFromKit?.(client, m.vehicle)) {
      return reply(false, "Stand beside an empty damaged vehicle with the engine off");
    }
    // No await between the ownership check and the debit.
    ac.gained(client, id, -1);
    client.kitAt = now;
    if (client.save) {
      stampSupplies(client, client.save);
      if (id === 51) client.save.hp = client.hp;
    }
    touch(client);
    reply(true, id === 51 ? "Applied first aid" : m.changer ? "New tire fitted" : "Vehicle fully repaired");
  }

  function drop(client, m) {
    const [world, w] = here(client);
    if (!world) return;
    const item = cleanItem(m);
    if (!item) return;
    const pos = { x: round(num(m.x, 5000)), y: round(num(m.y, 5000)), z: round(num(m.z, 5000)) };
    // Thrown items can land a little way off; starting items are spread around the arrival point.
    const seeding = m.seed === true && w.seedBy === client.user && Date.now() < w.seedUntil && w.seedLeft > 0 && starterLeft(w, item);
    if (!seeding && client.blueprintBusy) {
      // Drop was already applied locally by older clients. They have no
      // drop-refused packet. Require a fresh authoritative pack rather than
      // spawning a duplicate or accepting a later save that erases the item.
      send(client.ws, { t:"notice", msg:"Your pack is being saved. Restoring your items." });
      client.ws.close?.(1012, "Restoring your pack after a house purchase");
      return;
    }
    if (client.state && !ac.reach(client, "dropping an item", dist(pos, client.state), seeding ? 14 : 12)) return;
    // The starter pile never includes kits, grenades or phones. A player cannot supply them as
    // initial contents, either loose or inside another item.
    if (seeding && containsTracked(item)) return;
    if (seeding) { w.seedLeft--; w.seedItems.set(item.id, w.seedItems.get(item.id) - item.a); }
    else if (!ac.spendAll(client, [item,...(item.inner || [])].map(i => [i.id,i.a]), "drop")) return;
    // The owner chose to destroy dropped items: it left the pack (ledger charged above) and is gone.
    if (!seeding && policy(world).mode === "destroy") return send(client.ws, { t: "item_destroyed", ref: int(m.ref, 0, 1e9, 0) });
    const n = "i" + (nextItem++).toString(36);
    const placed = { n, id: item.id, ...(item.h ? { h: item.h } : {}), a: item.a, ...(item.camo ? { camo: item.camo } : {}), ...(item.wear ? { wear: item.wear } : {}), ...(item.inner ? { inner: item.inner } : {}), ...pos, ry: round(num(m.ry, 360)) };
    addGround(world, w, placed);
    broadcast(world, { t: "item", item: placed, by: client.id, ref: int(m.ref, 0, 1e9, 0) });
  }

  // ---- The ground store: every ground item goes in and out through these ----

  const recId = (n) => "d:" + n;
  // Saved mode: the item's record in the placed store (written within a few seconds).
  function remember(world, item) {
    const p = store();
    if (!p || policy(world).mode !== "save") return;
    p.put(world, { id: recId(item.n), cat: DROP_CAT, kind: String(item.id), x: item.x, y: item.y, z: item.z, ry: item.ry,
                   data: JSON.stringify({ n: item.n, id: item.id, h: item.h, a: item.a, wear: item.wear, camo:item.camo, inner: item.inner }) });
  }
  function forget(world, n) {
    const p = store();
    if (p?.get(world, recId(n))) p.drop(world, recId(n));
  }
  function addGround(world, w, item) {
    w.items.set(item.n, item);
    w.at.set(item.n, Date.now());
    remember(world, item);
    const cap = policy(world).mode === "save" ? SAVED_MAX : MAX_ITEMS;
    while (w.items.size > cap) removeGround(world, w, w.items.keys().next().value);   // the oldest goes
  }
  function removeGround(world, w, n, by, except) {
    if (!w.items.delete(n)) return false;
    w.at.delete(n);
    forget(world, n);
    broadcast(world, { t: "item_gone", n, ...(by ? { by } : {}) }, except);
    return true;
  }

  // After placed.ready(world) (server.js): saved ground items come back. When the
  // server no longer saves them (changed while it was down), they come back once
  // and go after the timer.
  function restoreDrops(world) {
    const p = store();
    if (!p || !servers.has(world.id) || servers.get(world.id) !== world) return 0;
    const w = stateOf(world);
    const saving = policy(world).mode === "save";
    let restored = 0;
    for (const r of p.list(world, DROP_CAT)) {
      let d = null;
      try { d = JSON.parse(r.data); } catch {}
      const item = d && cleanItem(d);
      const n = typeof d?.n === "string" && /^i[0-9a-z]{1,16}$/.test(d.n) ? d.n : null;
      if (!item || !n || w.items.has(n)) { if (!item || !n) p.drop(world, r.id); continue; }
      const back = { n, id: item.id, ...(item.h ? { h: item.h } : {}), a: item.a, ...(item.camo ? { camo: item.camo } : {}), ...(item.wear ? { wear: item.wear } : {}), ...(item.inner ? { inner: item.inner } : {}),
                     x: round(num(r.x, 5000)), y: round(num(r.y, 5000)), z: round(num(r.z, 5000)), ry: round(num(r.ry, 360)) };
      w.items.set(n, back);
      w.at.set(n, Date.now());
      if (!saving) p.drop(world, r.id);
      if (world.players.size) broadcast(world, { t: "item", item: back });
      restored++;
    }
    if (restored && saving) w.seeded = true;   // the starting items are among them
    if (restored) console.log(`Restored ${restored} dropped item(s) in ${world.name}`);
    return restored;
  }

  // The owner (server.js server_settings) or the dashboard (admin.js) changed the policy.
  function setDrops(world, next) {
    const was = policy(world);
    world.drops = { mode: next.mode, minutes: next.minutes };
    const w = world.play;
    const p = store();
    if (w && next.mode === "save" && was.mode !== "save") for (const it of w.items.values()) remember(world, it);
    if (next.mode !== "save") {
      if (w && was.mode === "save") for (const n of w.at.keys()) w.at.set(n, Date.now());   // the timer starts now
      if (p) for (const r of p.list(world, DROP_CAT)) p.drop(world, r.id);
    }
    if (was.mode === next.mode && was.minutes === next.minutes) return false;
    broadcast(world, { t: "drops", drops: next.mode, dropMinutes: next.minutes, text: dropsText(next) });
    return true;
  }

  // An item the server itself puts on the ground (animal loot: wildlife.js).
  // Same store, ids and eviction as drop(); `by` is the client id credited
  // (the killer), and no ref. Returns the item's n, or null.
  function spawnItem(world, id, amount, at, by) {
    const w = stateOf(world);
    const item = cleanItem({ id, a: amount });
    if (!item) return null;
    const n = "i" + (nextItem++).toString(36);
    const placed = { n, id: item.id, ...(item.h ? { h: item.h } : {}), a: item.a,
                     ...(paintable(id) ? { camo: 1 + Math.floor(Math.random()*3) } : {}),
                     x: round(num(at.x, 5000)), y: round(num(at.y, 5000)), z: round(num(at.z, 5000)), ry: round(Math.random() * 360) };
    addGround(world, w, placed);
    broadcast(world, { t: "item", item: placed, by: by || "" });
    return n;
  }

  // First grab wins. The loser is told so the game can hand the item back.
  // A fuse spends a single world pickup. Never credit it as a take, and
  // derive both the burst pattern and position from the room's ground store.
  function ignite(client, m) {
    const [world, w] = here(client);
    if (!world || world.players.get(client.id)!==client || !client.state || client.hp<=0 ||
        client.blueprintBusy || typeof m.n!=="string") return;
    const item=w.items.get(m.n);
    const kind=item ? FIREWORKS.indexOf(item.id) : -1;
    if (kind<0 || item.a!==1 || !ac.reach(client,"lighting fireworks",dist(item,client.state),3)) return;
    const now=Date.now();
    if (now<client.nextFireworks || now<world.nextFireworks)
      return notice(client.user,"Wait a moment before the next display.");
    if (!removeGround(world,w,item.n)) return;
    client.nextFireworks=now+9800;
    world.nextFireworks=now+1250;
    const packet={t:"fireworks",kind,x:item.x,y:item.y,z:item.z,ry:item.ry||0};
    for (const p of world.players.values())
      if (p.state && !blocks(client,p) && dist(p.state,item)<=90) send(p.ws,packet);
  }

  function take(client, m) {
    const [world, w] = here(client);
    if (!world) return;
    if (client.blueprintBusy) return send(client.ws, { t: "take_denied", n: String(m.n || "") });
    const item = w.items.get(String(m.n || ""));
    if (!item || (client.fieldGear===false && hasGear(item)) || (client.state && !ac.reach(client, "grabbing an item", dist(item, client.state), 5))) return send(client.ws, { t: "take_denied", n: String(m.n || "") });
    const left = int(m.left, 0, item.id === CASH ? CASH_STACK - 1 : 98, 0);   // part of a stack can stay on the ground
    if (left > 0 && left < item.a) {
      ac.gained(client, item.id, item.a - left);
      item.a = left;
      remember(world, item);
      broadcast(world, { t: "item", item });
      return;
    }
    ac.gained(client, item.id, item.a);
    for (const i of item.inner || []) ac.gained(client, i.id, i.a);
    send(client.ws, { t: "took", n: item.n });
    removeGround(world, w, item.n, client.id, client);
  }

  // Chests are built the same way in every game (same places, same starting loot).
  // Once someone changes one, the server keeps its contents. `rev` stops two
  // players overwriting each other: a stale change gets the current contents back.
  function chest(client, m) {
    const [world, w] = here(client);
    if (!world) return;
    const c = int(m.c, 0, 31, -1);
    if (c < 0 || !Array.isArray(m.items)) return;
    const current = w.chests.get(c) || { rev: 0, items: null, at: null };
    if (client.blueprintBusy || int(m.rev, 0, 1e9, -1) !== current.rev) {
      return send(client.ws, { t: "chest", c, rev: current.rev, items: current.items, refused: true });
    }
    // The first change also says where the chest stands and what it held (every
    // game builds the same chests); after that the server knows both.
    const at = current.at || (Number.isFinite(m.px) ? { x: num(m.px, 5000), y: num(m.py, 5000), z: num(m.pz, 5000) } : null);
    if (at && client.state && !ac.reach(client, "using a chest", dist(at, client.state), 4)) {
      return send(client.ws, { t: "chest", c, rev: current.rev, items: current.items, refused: true });
    }
    const before = current.items || initialContents(c, m.before);
    const items = readGrid(m.items, 40);
    if (!before || !items || !exchangeGrid(client, before, items, "store in a chest"))
      return send(client.ws, { t: "chest", c, rev: current.rev, items: current.items || [], refused: true });
    const next = { rev: current.rev + 1, items, at };
    w.chests.set(c, next);
    broadcast(world, { t: "chest", c, rev: next.rev, items, by: client.id });
  }

  // A building door (World/StudioDoor.cs in the game): s = 0 shut, 1 or -1 open
  // to either side. Ids come from the city generator, so every game agrees on
  // them. Open doors are kept and sent to players who join later.
  function door(client, m) {
    const [world, w] = here(client);
    if (!world || typeof m.id !== "string" || !DOOR_ID.test(m.id)) return;
    const s = int(m.s, -1, 1, null);
    if (s === null) return;
    const now = Date.now();
    client.doorTimes = (client.doorTimes || []).filter((t) => now - t < 2000);
    if (client.doorTimes.length >= 8) return;   // no door spam
    client.doorTimes.push(now);
    const known = w.doors.get(m.id);
    // A rented flat's door opens only for players with a key (apartments.js).
    if (ctx.mayOpenDoor && !ctx.mayOpenDoor(client, world, m.id)) return send(client.ws, { t: "door", id: m.id, s: known ? known.s : 0, by: "" });
    const at = known?.at || (Number.isFinite(m.px) ? { x: num(m.px, 1e6), y: num(m.py, 1e6), z: num(m.pz, 1e6) } : null);
    if (at && client.state && !ac.reach(client, "opening a door", dist(at, client.state), 5)) {
      return send(client.ws, { t: "door", id: m.id, s: known ? known.s : 0, by: "" });   // put it back for them
    }
    if (s === 0) w.doors.delete(m.id);
    else if (known || w.doors.size < MAX_DOORS) w.doors.set(m.id, { s, at });
    broadcast(world, { t: "door", id: m.id, s, by: client.id });
  }

  // The hatchet lying on the ground (g: 1) or back with its owner (g: 0).
  function gear(client, m) {
    const [world] = here(client);
    if (!world) return;
    client.gear = m.g ? { g: 1, x: round(num(m.x, 5000)), y: round(num(m.y, 5000)), z: round(num(m.z, 5000)),
                          rx: round(num(m.rx, 360)), ry: round(num(m.ry, 360)), rz: round(num(m.rz, 360)) } : null;
    broadcast(world, { t: "gear", id: client.id, ...(client.gear || { g: 0 }) }, client);
  }

  // Health reports from the game (hunger, thirst, falls, food, bandages).
  // The server keeps the real number: drops are taken as they come, rises
  // only out of the heal budget. A report the server corrects is sent back.
  function health(client, m) {
    const hp = int(Math.round(Number(m.hp)), 0, 100, null);
    const [world] = here(client);
    if (hp === null || hp === client.hp) return;
    const now = Date.now();
    const before = client.hp ?? 100;
    if (before <= 0) return;   // down until the respawn resets it
    let next = hp;
    if (hp > before) {
      client.heal = Math.min(HEAL_BUDGET, (client.heal ?? HEAL_BUDGET) + (now - (client.healAt || now)) / 1000 * HEAL_PER_SECOND);
      client.healAt = now;
      next = Math.min(hp, before + Math.floor(client.heal));
      client.heal -= next - before;
      if (next < hp) send(client.ws, { t: "hp_fix", hp: next });
    }
    if (next === before) return;
    client.hp = next;
    if (world) broadcast(world, { t: "hp", id: client.id, hp: next }, client);
    if (next <= 0 && world) downed(world, client, killCredit(world, client));
  }

  // Who gets the knockout when no blow did it (a fall, starvation): the last
  // player to hit them, if that was recent.
  function killCredit(world, client) {
    return client.lastHitBy && Date.now() - (client.lastHitAt || 0) < KILL_CREDIT_MS ? world.players.get(client.lastHitBy) : null;
  }

  // Damage the server itself decides (starvation and thirst: needs.js). The
  // player hears it with their needs; everyone else gets the new health.
  function serverDamage(client, points, why) {
    const [world] = here(client);
    const before = client.hp ?? 100;
    if (!world || before <= 0 || !(points > 0)) return;
    client.hp = Math.max(0, before - Math.floor(points));
    broadcast(world, { t: "hp", id: client.id, hp: client.hp }, client);
    send(client.ws, { t: "needs", ...needs.values(client), hp: client.hp, why });
    if (client.hp <= 0) downed(world, client, killCredit(world, client));
  }

  // `byName` without `by`: knocked out by an NPC (npc.js).
  function downed(world, victim, by, byName = by?.name || "") {
    victim.lastHitBy = null;
    victim.shot = null;
    victim.downAt = Date.now();
    victim.shieldUntil = 0;
    broadcast(world, { t: "downed", id: victim.id, name: victim.name, by: by?.id || "", byName });
    console.log(`${victim.name} was knocked out${byName ? ` by ${byName}` : ""} in ${world.name}`);
  }

  // PvP hits, only on servers whose owner turned PvP on. The game says what
  // its blow reached; the server checks range and timing, applies the damage
  // to the health it keeps, and tells the victim (hurt, with the new health),
  // everyone else (hp) and, at zero, the whole server (downed).
  function hit(client, m) {
    const [world] = here(client);
    if (!world?.pvp) return;
    const target = world.players.get(String(m.id || ""));
    const armed = m.k === K_MELEE || m.k === K_SHOT;   // a weapon from the weapon slots (weapons.js)
    const k = int(m.k, 0, 2, 0);
    if (!target || target === client || !client.state || !target.state) return;
    if ((client.hp ?? 100) <= 0 || (target.hp ?? 100) <= 0) return;   // the downed can't hit or be hit
    const now = Date.now();
    if ((target.shieldUntil || 0) > now) return send(client.ws, { t: "shield", id: target.id, s: Math.ceil((target.shieldUntil - now) / 1000) });
    unshield(client, world);   // attacking ends your own protection
    if (armed) {
      const b = weapons.blow(client, target, m, dist(client.state, target.state));
      if (!b) return;
      touch(client);
      return damage(world, client, target, b.dmg, b.k, b.w);
    }
    if (now - (client.hitAt || 0) < 450) return ac.rate(client, "hitting faster than a swing");
    if (!ac.reach(client, "hitting a player", dist(client.state, target.state), HIT_RANGE[k] + 1)) return;
    client.hitAt = now;
    touch(client);
    damage(world, client, target, HIT_DAMAGE[k], k);
  }

  // Applies a checked blow (hit() above, run-overs from vehicles.js with k 3).
  // w: the weapon's ODHash id for k 10 and 11 (weapons.js), so the victim's game can name it.
  function damage(world, attacker, target, dmg, k, w) {
    if ((target.shieldUntil || 0) > Date.now()) return;   // just respawned: protected
    target.hp = Math.max(0, (target.hp ?? 100) - dmg);
    target.lastHitBy = attacker.id;
    target.lastHitAt = Date.now();
    send(target.ws, { t: "hurt", by: attacker.id, name: attacker.name, dmg, k, hp: target.hp, ...(w ? { w } : {}) });
    broadcast(world, { t: "hp", id: target.id, hp: target.hp }, target);
    if (target.hp <= 0) downed(world, target, attacker);
  }

  // ---------------- Ping ----------------

  function ping(client, m) {
    send(client.ws, { t: "pong", c: Number.isFinite(m.c) ? m.c : 0, now: Date.now() });
    if (Number.isInteger(m.ms) && m.ms >= 0 && m.ms < 10_000) client.ms = m.ms;
  }

  // ---------------- Saved progress ----------------

  // Serialize writes for each account, including the old socket's final flush.
  // A rapid reconnect must not read a stale pack while that flush is pending.
  const playerWrites = new Map();
  let failedDisconnects = 0;

  async function playerRpc(token, fn, body) {
    try {
      // A successful load can return JSON null (new player), and a successful
      // save returns void. Only a status-aware response can distinguish errors.
      if (ctx.playerRpc) return await ctx.playerRpc(token, fn, body);
      const data = await rest(token, "rpc/" + fn, body);
      return data == null ? { error: true } : { data }; // legacy adapters fail closed
    } catch {
      return { error: true };
    }
  }

  function loadFailed(client) {
    client.playerLoad = "failed";
    const msg = "Could not load your saved player. Please sign in again. Your existing save is protected.";
    send(client.ws, { t: "saved", user: client.user, failed: true, msg });
    send(client.ws, { t: "error", msg }); // older games only understand the login error
    client.ws.close?.(4003, "Player load failed");
    return false;
  }

  async function signedIn(client) {
    if (client.playerLoad === "ready") return client.playerOwner === client.user;
    if (client.playerLoad === "pending") return false;
    const user = client.user;
    client.playerOwner = user;
    client.playerLoad = "pending";
    const current = () => client.user === user && client.ws.readyState === client.ws.OPEN &&
      !client.replaced && (!byUser.has(user) || byUser.get(user) === client);
    const guest = client.guest || String(client.token).startsWith("guest:");
    let saved = null;
    if (!guest) {
      if (!client.token) return loadFailed(client);
      const prior = playerWrites.get(user);
      if (prior && !await prior) return current() ? loadFailed(client) : false;
      if (!current()) return false;
      if (blueprint?.pending(user)) return loadFailed(client);
      const reply = await playerRpc(client.token, "load_player_state", {});
      if (!current()) return false;
      saved = reply?.data;
      if (reply?.error || (saved !== null && !validPlayerSave(saved))) return loadFailed(client);
      if(client.fieldGear===false && Object.keys(packCounts(saved)).some(id=>needsGearSupport(+id))){
        client.playerLoad="failed";
        send(client.ws,{t:"error",update:true,msg:"Update OpenWorld to load your saved equipment. Your pack is safe."});
        client.ws.close?.(4002,"Update required");
        return false;
      }
      if (saved) {
        // The ledger accepts chunks below 1000. A stackable ammo type can
        // legitimately fill several thousand rounds across carried grids.
        for (const [id, total] of Object.entries(packCounts(saved))) {
          for (let left = total; left > 0; left -= 999) ac.loadedPack(client, { [id]: Math.min(999, left) });
        }
        ctx.loaded?.(client, saved);
      }
      client.initialKitPending = saved?.ids == null && saved?.hi == null;
    }
    if (!current()) return false;
    if ((ctx.blueprintRpc || ctx.tradeRpc) && !guest) client.blueprintBase = structuredClone(saved ?? {});
    client.phoneNumber = validNumber(saved?.phoneNumber) ? saved.phoneNumber : null;
    client.save = saved ? { ...saved } : {}; // purse and supply changes may precede the first pack update
    client.saveDirty = false;
    shop.signedIn(client, saved);
    needs.signedIn(client, saved);
    client.playerLoad = "ready";
    send(client.ws, { t: "saved", user, data: saved, fresh: saved?.ids == null && saved?.hi == null });
    return true;
  }

  function canSave(client) {
    if (client.survival) return false;
    return !client.guest && client.token && !String(client.token).startsWith("guest:") &&
      ((!ctx.playerRpc && client.playerLoad === undefined) || (client.playerLoad === "ready" && client.playerOwner === client.user));
  }

  // A disconnect can race the client acknowledgement. Keep server-owned
  // quantities in both save formats, even if an older game omits these supplies.
  // These tracked items have no wear. Preserve all other itemWear positions.
  function stampSupplies(client, data, give=0, receive=0) {
    const count=id=>ac.supplyCount(client,id)+(id===receive?1:0)-(id===give?1:0);
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const hashed = !!odhash.current() && Array.isArray(data.hi) && data.hi.length > 0;
    const ids = hashed ? data.hi.map(odhash.savedItem) : Array.isArray(data.ids) ? data.ids : [];
    // The same tracked style may be in a grid and on the body. Reserve one
    // for each worn slot before writing loose counts. Never reissue sold gear.
    const hasHW = !!odhash.current() && !!data.hw?.length;
    const worn = hasHW ? data.hw.map(odhash.savedItem) : data.worn || [];
    const supplies = [...TRACKED_ITEMS];
    if(client.save?.apparel === true) data.apparel = true;
    for(let id=FIRST_SHOE;id<APPAREL_END;id++)
      if(count(id)>0) supplies.push(id);
    if(worn.some(isApparel)){
      data.worn = worn.filter(id => !isApparel(id) || count(id)>0);
      if(hasHW) data.hw=data.worn.map(id => odhash.wireOf(id));
    }
    const counts = supplies.map(id => count(id) - (isApparel(id) && data.worn?.includes(id) ? 1 : 0));
    if (!counts.some(Boolean) && !ids.some(isTracked)) return;
    const next = [], amounts = [], hashes = [];
    ids.forEach((id, i) => {
      if (isTracked(id)) return;
      next.push(id);
      amounts.push(data.amounts?.[i] ?? 0);
      if (hashed) hashes.push(data.hi[i]);
    });
    counts.forEach((n, i) => {
      if (n <= 0) return;
      next.push(supplies[i]);
      amounts.push(n);
      if (hashed) hashes.push(odhash.wireOf(supplies[i]));
    });
    data.ids = next;
    data.amounts = amounts;
    if (hashed) data.hi = hashes;
  }

  // Mirror the exchange in the cached pack before replying. A disconnect
  // after the ledger charge must not save the old ingredients with a new kit.
  // Ingredients are loose stacks only. Append products in order so existing
  // tool wear and loaded-round entries still refer to the same instances.
  function craft(client, cost, product, quantity) {
    const data = client.save;
    let next;
    const guest = client.guest || String(client.token).startsWith("guest:");
    if (!guest) {
      if (!canSave(client) || !validPlayerSave(data) || !(data.ids || data.hi)) return false;
      const hashed = odhash.current() && data.hi?.length;
      const ids = hashed ? data.hi.map(odhash.savedItem) : data.ids || [];
      const left = new Map();
      for (let i = 0; i < cost.length; i += 2) left.set(cost[i], (left.get(cost[i]) || 0) + cost[i + 1]);
      next = { ...data, ids: [], amounts: [] };
      if (hashed) next.hi = [];
      ids.forEach((id, i) => {
        const available = data.amounts[i], need = left.get(id) || 0;
        const taken = Math.min(available, need);
        if (taken) left.set(id, need - taken);
        if (taken === available) return;
        next.ids.push(id);
        next.amounts.push(available - taken);
        if (hashed) next.hi.push(data.hi[i]);
      });
      // A pickup may have reached the ledger before the player's latest pack.
      // Require both to fund the entire exchange before changing either.
      for (const remaining of left.values()) if (remaining !== 0) return false;
      if (product !== null) {   // houses place pieces directly in the world
        next.ids.push(product);
        next.amounts.push(quantity);
        if (hashed) next.hi.push(odhash.wireOf(product));
      }
      if (!validPlayerSave(next)) return false;
    }
    if (!ac.craft(client, cost, product, quantity)) return false;
    if (next) {
      client.save = next;
      client.saveDirty = true;
    }
    return true;
  }

  // Compare each copy's condition and rounds, independent of where it sits
  // or the order in which duplicate tools appear in the two inventories.
  function cargoInventory(data, grid) {
    if (!validPlayerSave(data) || (!Array.isArray(data.ids) && !Array.isArray(data.hi)) ||
        !Array.isArray(data.amounts) || !Array.isArray(grid)) return null;
    function decode(ids, hashes) {
      if (!odhash.current() || !hashes?.length) return ids || [];
      const values = hashes.map(odhash.savedItem);
      if (ids?.length && (ids.length !== values.length || ids.some((id,i) => id !== values[i]))) return null;
      return values;
    }
    const ids = decode(data.ids,data.hi), worn = decode(data.worn,data.hw);
    if (!ids || !worn || ids.includes(CASH)) return null;
    const counts = packCounts(data), stored = {}, tools = [];
    const ammo = {};
    const add = (totals,id,n) => { totals[id] = (totals[id] || 0) + n; };
    function detail(id,wear,loaded) {
      if (!Number.isInteger(wear) || wear < 0 || wear > 10000 ||
          !Number.isInteger(loaded) || loaded < 0 || loaded > (MAGAZINES.get(id) || 0)) return false;
      tools.push(id + "/" + wear + "/" + loaded);
      return true;
    }
    // Index zero is the permanent hatchet. It cannot move into a vehicle.
    if (!detail(16,data.itemWear?.[0] ?? 0,data.itemLoaded?.[0] ?? 0)) return null;
    for (const [i,id] of ids.entries()) {
      if (!conditionedItem(id)) continue;
      for (let n=0; n<data.amounts[i]; n++) {
        const index=tools.length, loaded=data.itemLoaded?.[index] ?? 0;
        if (!detail(id,data.itemWear?.[index] ?? 0,loaded)) return null;
        if (loaded) add(ammo,AMMO_ID.get(id),loaded);
      }
    }
    for (const list of [data.itemWear,data.itemLoaded]) {
      if (list?.length && (list.length !== tools.length || list.some(n => !Number.isInteger(n)))) return null;
    }
    for (const [id,n] of Object.entries(ammo)) if ((counts[id] || 0) < n) return null;
    for (const item of grid) {
      if (!item || !isItem(item.id) || item.inner?.length || odhash.itemId(item) !== item.id ||
          !Number.isInteger(item.a) || item.a < 1 || item.a > CASH_STACK) return null;
      const {id,a,wear=0,loaded=0} = item;
      if (conditionedItem(id)) {
        if (a !== 1 || !detail(id,wear,loaded)) return null;
        if (loaded) add(stored,AMMO_ID.get(id),loaded);
      } else if (wear || loaded) return null;
      add(stored,id,a);
    }
    return {counts,stored,tools:tools.sort()};
  }

  // A storage update carries the pack *after* the proposed move. Validate
  // against the last synchronized pack, then commit the complete change once.
  function transferCargo(client,before,after,data) {
    if (!canSave(client) || client.replaced || client.blueprintBusy || client.draft || client.draftJoining ||
        !client.user || (byUser.has(client.user) && byUser.get(client.user) !== client)) return false;
    const old = cargoInventory(client.save,before), next = cargoInventory(data,after);
    if(client.fieldGear===false && old && next && [65,92,577].some(id=>old.stored[id] || next.stored[id] || next.counts[id]))return false;
    if (!old || !next || old.tools.length !== next.tools.length ||
        old.tools.some((tool,i) => tool !== next.tools[i])) return false;
    const delta = new Map();
    for (const key of Object.keys({...old.counts,...next.counts,...old.stored,...next.stored})) {
      const id=Number(key), change=(old.stored[id] || 0)-(next.stored[id] || 0);
      if (id !== CASH && (old.counts[id] || 0)+change !== (next.counts[id] || 0)) return false;
      if (change) delta.set(id,change);
    }
    // Never accept position, health, balances or a purchase fence from a
    // compartment message. Replace only pack fields, including legacy saves.
    const save = {...client.save};
    for (const key of ["ids","hi","amounts","worn","hw","itemWear","itemLoaded","itemParts","itemCoats"]) {
      if (data[key] == null) delete save[key];
      else save[key] = [...data[key]];
    }
    if (JSON.stringify(save).length > 12000 || !ac.transferCargo(client,delta,next.counts)) return false;
    stampSupplies(client,save);
    shop.stamp(client,save);
    needs.stamp(client,save);
    client.save = save;
    client.saveDirty = true;
    return true;
  }

  function keep(client, m) {
    if (client.blueprintBusy) return; // ignore intermediate pack snapshots during a paid placement
    if (!canSave(client) || (m.user != null && m.user !== client.user)) return;
    if (!validPlayerSave(m.data)) return ac.malformed(client, "invalid pack in a save");
    const raw = JSON.stringify(m.data);
    if (raw.length > 12_000) return;
    // Apply the same capacity, ammo conservation, tool detail and hashed
    // identity rules as cargo transfers. Keep recovery of old rows separate.
    if (m.data.ids != null || m.data.hi != null) {
      const inventory = cargoInventory(m.data, []);
      if (!inventory || (m.data.itemParts?.length && m.data.itemParts.length !== inventory.tools.length))
        return;
    }
    // Old clients can send a vitals-only update. Never let that erase an existing inventory.
    if (m.data.ids == null && m.data.hi == null && client.save) {
      for (const key of ["ids", "hi", "amounts", "worn", "hw", "itemWear", "itemLoaded", "itemParts", "itemCoats", "v"]) delete m.data[key];
      m.data = { ...client.save, ...m.data };
    }
    // Only the server's initial issue can advance this marker.
    if(client.save?.apparel===true)m.data.apparel=true;
    else delete m.data.apparel;
    const totals = packCounts(m.data);
    if (!ac.allowsPack(client, totals)) return;
    // Only credit a fresh kit once Unity has actually initialized and saved
    // the pack. Login alone must never grant spendable building materials.
    if (client.initialKitPending && (Array.isArray(m.data.ids) || Array.isArray(m.data.hi))) {
      client.initialKitPending = false;
      const kit = {1:2,2:3,3:4,4:4,5:2,7:1,8:1,9:3,11:1,12:1,14:1,28:1,31:1};
      for (const key of Object.keys(kit)) kit[key] = Math.min(kit[key],totals[key] || 0);
      ac.loadedPack?.(client,kit);
    }
    stampSupplies(client, m.data);
    shop.stamp(client, m.data);   // the server's purse, whatever the game sent (shop.js)
    needs.stamp(client, m.data);   // hunger and thirst no higher than the server allows (needs.js)
    // Only the database can advance this fence. Also preserve it on servers
    // that have the migration but haven't enabled new purchases yet.
    delete m.data._tradeCommit;
    if(client.save?._tradeCommit)m.data._tradeCommit=client.save._tradeCommit;
    delete m.data._houseCommit;
    if (client.save?._houseCommit) m.data._houseCommit = client.save._houseCommit;
    client.save = m.data;
    client.saveDirty = true;
  }

  // Item totals in a saved pack: { id: count }. Worn clothes count once each.
  function packCounts(data) {
    const counts = {};
    const add = (id, n) => { if (isItem(id) && Number.isInteger(n) && n > 0) counts[id] = (counts[id] || 0) + n; };
    const hashed = (list, max) => (odhash.current() && Array.isArray(list) && list.length ? list.slice(0, max).map(odhash.savedItem) : null);
    const ids = hashed(data?.hi, 200) ?? (Array.isArray(data?.ids) ? data.ids.slice(0, 200) : []);
    const amounts = Array.isArray(data?.amounts) ? data.amounts : [];
    ids.forEach((id, i) => add(id, amounts[i]));
    for (const id of hashed(data?.hw, 8) ?? (Array.isArray(data?.worn) ? data.worn.slice(0, 8) : [])) add(id, 1);
    return counts;
  }

  // Refuse partial packs instead of treating a malformed response as an empty
  // account. Legacy integer IDs, hash-only packs and wallet-only saves are valid.
  function validPlayerSave(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return false;
    for (const key of ["ids", "hi", "amounts", "worn", "hw", "itemWear", "itemLoaded", "itemParts","itemCoats"]) {
      const a = data[key];
      if (a == null) continue;
      if (!Array.isArray(a) || a.length > (key === "hw" || key === "worn" ? 8 : 200)) return false;
    }
    if (odhash.current() && [data.hi, data.hw].some(list => list?.some(h => !odhash.savedItem(h)))) return false;
    const ids = odhash.current() && data.hi?.length ? data.hi.map(odhash.savedItem) : data.ids ?? [];
    const worn = odhash.current() && data.hw?.length ? data.hw.map(odhash.savedItem) : data.worn ?? [];
    if ((data.amounts?.length ?? 0) !== ids.length || ids.some(id => !odhash.itemId({ id })) ||
        worn.some(id => !isApparel(id) && (!Number.isInteger(id) || id < 11 || id > 15))) return false;
    const slots = worn.map(id => isApparel(id) ? (id < FIRST_HAT ? "shoes" : "hat") : Math.min(14,id));
    if (new Set(slots).size !== slots.length) return false;
    if (data.amounts?.some(n => !Number.isInteger(n) || n <= 0)) return false;
    if (data.itemLoaded?.some(n => !Number.isInteger(n) || n < 0 || n > 999)) return false;
    if (data.itemParts?.some(n => !Number.isInteger(n) || n < 0 || n > 262143)) return false;
    if (data.itemCoats?.some(n => !Number.isInteger(n) || !hardware.includes(Math.floor(n/4)))) return false;
    let conditioned = 0;
    for (const [key, n] of Object.entries(packCounts(data))) {
      const id = +key;
      if (n > 16384) return false;
      if (conditionedItem(id)) conditioned += n;
    }
    if (conditioned > 199) return false;
    return true;
  }

  async function flushPlayer(client) {
    if (!canSave(client) || !client.saveDirty || !client.save) return true;
    stampSupplies(client, client.save);
    needs.stamp(client, client.save);
    client.saveDirty = false;
    const state = structuredClone(client.save);
    const result = await playerRpc(client.token, "save_player_state", { state });
    // A newer pack may have arrived during the request. Never clear its dirty flag.
    if (!result || result.error || !("data" in result)) {
      client.saveDirty = true;
      return false;
    }
    if (ctx.blueprintRpc || ctx.tradeRpc) client.blueprintBase = state;
    return true;
  }

  function save(client, final = false) {
    const user = client.user;
    const prior = playerWrites.get(user);
    if (!canSave(client) || (!client.saveDirty && !prior)) return Promise.resolve(true);
    const write = (async () => {
      if (prior) await prior;
      if (await flushPlayer(client)) return true;
      return final && await flushPlayer(client); // one bounded retry on disconnect
    })().catch(() => { client.saveDirty = true; return false; });
    playerWrites.set(user, write);
    write.then(ok => {
      if (!ok && final) {
        failedDisconnects++;
        console.warn("[players] Final save failed after retry on disconnect.");
      }
      if (playerWrites.get(user) === write) playerWrites.delete(user);
    });
    return write;
  }

  function offline(client) {
    return save(client, true);
  }

  async function saveAll() {
    // goOffline removes the socket from byUser as soon as it queues the final
    // save. Drain the per-account tails, including any added during this wait.
    for (const c of byUser.values()) if (c.saveDirty) save(c);
    let ok = true;
    while (playerWrites.size) {
      const results = await Promise.all([...playerWrites.values()]);
      if (results.includes(false)) ok = false;
    }
    if (!ok) console.warn("[players] One or more player saves failed during flush.");
    // A failed final write can finish between removal from byUser and shutdown.
    // Surface it once even if there are no more pending writes to await.
    const complete = ok && failedDisconnects === 0 && !blueprint?.unsettled();
    failedDisconnects = 0;
    return complete;
  }

  // ---------------- Timers ----------------

  // Share the same world simulation used for damage. A single update per
  // occupied world also keeps the visuals alive when survival is disabled.
  setInterval(() => {
    const placed = store(), now = Date.now();
    if (!placed?.list) return;
    for (const world of servers.values()) {
      if (world.draft || !world.players.size) continue;
      sendFirePatches(world, fireSnapshot(world, placed, now), sendText);
    }
  }, 1000);

  setInterval(() => {
    const now = Date.now();
    for (const world of servers.values()) {
      const list = [];
      for (const c of world.players.values()) {
        list.push({ id: c.id, ms: c.ms || 0 });
        if (world.play?.beds.get(c.user)?.fixture && !currentBed(world,c.user))
          send(c.ws,{t:"bed",bed:null});
        // Close both menus even if neither player sends another trade request.
        const deal=c.wearDeal;
        if(deal && (now>=deal.until || blocks(deal.a,deal.b)))
          cancelWear(c,now>=deal.until?"Trade expired.":"Trade ended.");
        if (!AFK_MS || !c.activeAt) continue;
        const idle = now - c.activeAt;
        if (idle > AFK_MS) leaveServer(c, "You were moved to the server list for being idle.");
        else if (idle > AFK_MS - 60_000 && !c.afkWarned) { c.afkWarned = true; notice(c.user, "You seem to be away. Move within a minute to stay in this server."); }
      }
      if (list.length > 1) broadcast(world, { t: "pings", list });
      const w = world.play;
      if (w) for (const bag of [...w.bags.values()]) if (bag.until < now) removeBag(world, w, bag.b);
      // Ground items go after the owner's time, unless they are saved (drops.js).
      if (w?.at.size && policy(world).mode !== "save") {
        const limit = policy(world).minutes * DROP_MINUTE_MS;
        for (const [n, t] of [...w.at]) if (now - t > limit) removeGround(world, w, n);
      }
    }
  }, 5000);

  setInterval(() => { saveAll().catch(() => {}); }, SAVE_MS);

  // ---------------- Party waypoint (map) ----------------
  // One waypoint per party: when a member sets or clears it, the members in the
  // same server get the same mark (Network/StudioMapNet.cs). It is kept on the
  // party, so a member who joins the server later gets it too.
  function waypoint(client, m) {
    const party = parties.get(partyOf.get(client.user));
    if (!party || !client.room) return;
    const now = Date.now();
    client.wpTokens = Math.min(4, (client.wpTokens ?? 4) + (now - (client.wpAt || now)) / 1000);
    client.wpAt = now;
    if (client.wpTokens < 1) return;
    client.wpTokens -= 1;
    const clear = m.clear === true;
    const x = round(num(m.x, 100000)), z = round(num(m.z, 100000));
    party.waypoint = clear ? null : { x, z, from: client.user, name: client.name, room: client.room };
    const out = { t: "waypoint", from: client.user, name: client.name, x, z, clear };
    for (const user of party.members.keys()) {
      const c = byUser.get(user);
      if (c?.authed && c !== client && c.room === client.room && !blocks(client, c)) send(c.ws, out);
    }
  }

  function sendWaypoint(client, world) {
    const party = parties.get(partyOf.get(client.user));
    const w = party?.waypoint;
    if (!w || w.room !== world.id || w.from === client.user) return;
    send(client.ws, { t: "waypoint", from: w.from, name: w.name, x: w.x, z: w.z, clear: false });
  }

  // Only the buyer's inventory is frozen while the paid blueprint owns the
  // saved pack. Keep movement, health, UI refreshes and receipt queries live.
  // External handlers (quests, apartments) use this before dispatch as well.
  function purchaseConflict(client, m) {
    if (!client.blueprintBusy) return false;
    const why = "Wait for your house purchase to finish.";
    const r = int(m.r, 0, 1e9, 0);
    const reject = note => { send(client.ws, note); return true; };
    switch (m.t) {
      case "quest_claim":
        return reject({ t:"quest_reward", q:String(m.q || "").slice(0,64), ok:false, why });
      case "apt_box":
        // Re-read the real locker through the normal permission checks.
        send(client.ws,{ t:"notice", msg:why });
        m.t = "apt_open";
        return false;
      case "apt_rent":
        return reject({ t:"apt_result", r, ok:false, why, coins:client.coins ?? -1 });
      case "shop_trade":
        return reject({ t:"shop_result", r, ok:false, why, coins:client.coins ?? 0 });
      case "fish_cast": case "fish_reel":
        return reject({ t:"fish_lost", n:Number.isInteger(m.n) ? m.n : 0, why });
      case "fire_build":
        return reject({ t:"fire_denied", ref:int(m.ref,0,1e9,0), why });
      case "cook": case "cooked":
        return reject({ t:"cook_denied", fire:String(m.fire || "").slice(0,32), why });
      case "eat":
        return reject({ t:"needs_fix", ...needs.values(client) });
      case "shot":
        client.shot = null;
        return reject({ t:"notice", msg:why });
      default: return false;
    }
  }

  // A new or legacy pack claims its selected outfit only once. The marker
  // survives empty slots, sales, transfers, death and subsequent sign-ins.
  function outfit(client,m) {
    if (!client.room || !client.save || client.save.apparel === true || client.blueprintBusy ||
        (m.shoes!==0 && !(isApparel(m.shoes) && m.shoes<FIRST_HAT)) ||
        (m.hat!==0 && !(isApparel(m.hat) && m.hat>=FIRST_HAT))) return;
    const saved = packCounts(client.save);
    client.save.apparel = true;
    client.saveDirty = true;
    if (!Object.keys(saved).some(id=>isApparel(+id)))
      for (const id of [m.shoes,m.hat]) if (id) ac.gained(client,id,1);
  }

  // One short-lived exchange per participant. No escrow or ownership change
  // until both have approved the exact pair in the same room and within reach.
  let serial = 0;
  function cancelWear(c,reason) {
    const o=c.wearDeal;
    if (!o) return;
    for(const peer of [o.a,o.b]) if(peer.wearDeal===o){
      peer.wearDeal=null;
      if(peer!==c || reason)send(peer.ws,{t:"wear_closed",seq:o.seq,msg:reason});
    }
  }
  // Both save queues share this operation, including disconnect saves.
  // Project the agreed transfer without granting either item before commit.
  function commitWear(o){
    const {a,b,first,second,seq}=o;
    const pairs=[[a,first,second],[b,second,first]];
    const reject=msg=>{ for(const [p] of pairs)send(p.ws,{t:"wear_closed",seq,msg}); };
    function finish(op,states){
      for(const [p,give,receive] of pairs){
        ac.gained(p,give,-1);ac.gained(p,receive,1);
        if(p.save){
          if(op){p.save._tradeCommit=op;p.blueprintBase=states.get(p);}
          stampSupplies(p,p.save);
          p.saveDirty=true;
        }
      }
      for(const [p,id,want] of pairs)send(p.ws,{t:"wear_done",seq,id,want});
    }
    if(a.survival && b.survival || !ctx.tradeRpc)return finish();
    if(pairs.some(([p])=>!canSave(p)||!p.save||!p.blueprintBase||playerWrites.has(p.user)||p.draft||p.draftJoining))
      return reject("Wait for your inventory to finish saving and try again.");
    const op=randomUUID(), states=new Map();
    for(const [p,give,receive] of pairs){
      const next=structuredClone(p.save);
      stampSupplies(p,next,give,receive);
      needs.stamp(p,next);
      shop.stamp(p,next);
      next._tradeCommit=op;
      if(!validPlayerSave(next)||JSON.stringify(next).length>12000)return reject("Make room in both packs first.");
      states.set(p,next);
    }
    const args={p_op:op,p_a:a.user,p_b:b.user};
    const full={...args,p_before_a:a.blueprintBase,p_before_b:b.blueprintBase,p_after_a:states.get(a),p_after_b:states.get(b)};
    for(const [p] of pairs)p.blueprintBusy=p.tradeBusy=true;
    const task=Promise.resolve().then(async()=>{
      let result;
      try{result=await ctx.tradeRpc("commit_apparel",full,a.token);}catch{}
      if(result!=="committed" && result!=="refused"){
        // A durable refusal also prevents a late request from committing.
        try{result=await ctx.tradeRpc("commit_apparel",{...args,p_cancel:true},a.token);}catch{}
      }
      if(result==="committed"){finish(op,states);return true;}
      // A conflict or ambiguous commit must reload before any further writer.
      for(const [p] of pairs)p.playerLoad="failed";
      reject("Trade needs a fresh inventory. Reconnect to check your items.");
      for(const [p] of pairs)p.ws.close?.(4003,"Reload inventory");
      return false;
    }).finally(()=>{
      for(const [p] of pairs){
        p.blueprintBusy=p.tradeBusy=false;
        if(playerWrites.get(p.user)===task)playerWrites.delete(p.user);
      }
    });
    for(const [p] of pairs)playerWrites.set(p.user,task);
  }

  function apparelTrade(c,m){
    const now=Date.now();
    const fail=msg=>send(c.ws,{t:"wear_closed",seq:m.seq||0,msg});
    if (!c.room || !c.state || !c.authed || c.hp<=0 || c.blueprintBusy) return fail("Cannot trade right now.");
    let o=c.wearDeal;
    if(o && now>=o.until){
      cancelWear(c,"Trade expired.");
      if(m.action!=="offer")return;
      o=null;
    }
    if(m.action==="cancel" && o && m.seq===o.seq){cancelWear(c);return fail("Trade cancelled.");}
    if(m.action==="offer"){
      if (typeof m.to!=="string" || now<(c.wearNext||0))return fail("Wait before sending another offer.");
      c.wearNext=now+2000;
      const b=sameServer(c,m.to);
      if(!b || b===c || blocks(c,b) || !b.state || b.hp<=0 || b.blueprintBusy || dist(c.state,b.state)>4 ||
         !isApparel(m.id) || ac.supplyCount(c,m.id)<1) return fail("Stand closer and check your item.");
      if(b.wearDeal && now>=b.wearDeal.until)cancelWear(b,"Trade expired.");
      if(o || b.wearDeal)return fail("Finish the current trade first.");
      o=c.wearDeal=b.wearDeal={a:c,b,first:m.id,second:0,room:c.room,seq:++serial,until:now+30000};
    }else{
      if(!o || m.seq!==o.seq)return fail("That trade expired.");
      const {a,b,room,first,second}=o;
      if(blocks(a,b) || a.room!==room || b.room!==room || sameServer(a,b.user)!==b || !a.state || !b.state ||
         a.hp<=0 || b.hp<=0 || a.blueprintBusy || b.blueprintBusy || dist(a.state,b.state)>4 ||
         ac.supplyCount(a,first)<1 || (second && ac.supplyCount(b,second)<1)){
        cancelWear(c);return fail("Trade ended. Check both items and stand close.");
      }
      if(m.action==="counter" && c===b && !second && isApparel(m.id) && m.id!==first && ac.supplyCount(b,m.id)>0){
        o.second=m.id;o.until=now+30000;
      }else if(m.action==="accept" && c===a && second && m.id===first && m.want===second){
        a.wearDeal=b.wearDeal=null;
        return commitWear(o);
      }else return cancelWear(c,"Trade ended. Check the item offered.");
    }
    for(const peer of [o.a,o.b]){
      const start=peer===o.a;
      send(peer.ws,{t:"wear_offer",seq:o.seq,from:(start?o.b:o.a).name,id:start?o.first:o.second,want:start?o.second:o.first,
        action:start?(o.second?"accept":"wait"):(o.second?"wait":"counter")});
    }
  }

  function handle(client, m) {
    if (purchaseConflict(client,m)) return;
    if (npcs.handle(client, m)) return;   // npc_* messages (npc.js)
    if (shop.handle(client, m)) return;   // shop_trade (shop.js)
    if (weapons.handle(client, m)) return;   // arm, shot (weapons.js)
    if (wildlife.handle(client, m)) return;   // wild_* messages (wildlife.js)
    if (needs.handle(client, m)) return;   // needs, eat (needs.js)
    if (fishing.handle(client, m)) return;   // fish_cast, fish_reel, fish_cancel (fishing.js)
    if (camp.handle(client, m)) return;   // fire_build, fire_out, cook, cooked (camp.js)
    switch (m.t) {
      case "wear_init": return outfit(client,m);
      case "wear_trade": return apparelTrade(client,m);
      case "waypoint": return waypoint(client, m);
      case "phone_chat": return phoneChat.handle(client,m);
      case "chat": return chat(client, m);
      case "mute": return mute(client, m);
      case "report": return report(client, m);
      case "vector": return vector(client, m);
      case "creative_item": return creativeItem(client, m);
      case "staff_give": return give(client, m);
      case "staff_heal": return staffHeal(client, m);
      case "ping": return ping(client, m);
      case "grenade_throw":
      case "kit_use":
      case "supply_status": return supplyAction(client, m);
      case "fireworks": return ignite(client, m);
      case "drop": return drop(client, m);
      case "take": return take(client, m);
      case "chest": return chest(client, m);
      case "door": return door(client, m);
      case "gear": return gear(client, m);
      case "hp": return health(client, m);
      case "hit": return hit(client, m);
      case "save": return keep(client, m);
      case "bag_drop": return bagDrop(client, m);
      case "bag_set": return bagSet(client, m);
      case "bed": return bed(client, m);
    }
  }

  // Staff mutes cover voice too (voice.js).
  function isMuted(user) {
    const until = mutes.get(user);
    return !!until && until > Date.now();
  }

  // A bag left by the server itself, e.g. the contents of a destroyed storage box (build.js).
  function spawnBag(world, at, name, items) {
    const w = stateOf(world);
    const list = (items || []).slice(0, BAG_ITEMS).map((i) => cleanItem(i)).filter(Boolean);
    if (!list.length) return null;
    const bag = { b: "b" + (nextBag++).toString(36), rev: 1, x: round(num(at.x, 5000)), y: round(num(at.y, 5000)), z: round(num(at.z, 5000)),
                  name: String(name || "Bag").slice(0, 40), owner: null, items: list, until: Date.now() + BAG_MS };
    w.bags.set(bag.b, bag);
    if (w.bags.size > MAX_BAGS) removeBag(world, w, w.bags.keys().next().value);
    broadcast(world, { t: "bag", ...bagNote(bag) });
    return bag.b;
  }

  const blueprint = ctx.blueprintRpc ? createBlueprintStore({
    rpc: ctx.blueprintRpc, canSave, craft, ac, playerWrites,
    stamp(c, pack) { stampSupplies(c, pack); shop.stamp(c, pack); needs.stamp(c, pack); }
  }) : null;
  return { serve: needs.serve, handle, entered, left, closed, craft, transferCargo, blueprint, purchaseConflict, npcImpact: npcs.vehicleImpact, restoreDrops, setDrops, drops: policy, moved, teleported, signedIn, offline, saveAll, touch, respawnSpot, respawnWait, respawned, spawnBag, spawnItem, isMuted, damage,
           weaponHit: (c, m, metres, what) => weapons.check(c, m, metres, what),   // build.js and npc.js weapon hits
           charge: (c, coins) => shop.charge(c, coins) };   // the coin purse for other modules (apartments.js)
}
