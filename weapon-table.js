// The weapon table, shared by weapons.js (players), npc.js (NPCs), build.js
// (base pieces) and shop.js. It has no imports on purpose, so every branch that
// needs it carries the same file. Keep the numbers in step with the game's
// Assets/Studio/Weapons/StudioWeapons.cs.
//
// id: the ODHash id of the name (odhash.generate), legacy: the InventoryModel id.
// interval in ms; range in metres; damage per hit (per pellet for the shotgun).
// pieces: damage multiplier on base pieces (build.js); shots never break pieces.

export const K_MELEE = 10, K_SHOT = 11;   // hit k for weapons (k 0-2 are punch, kick, hatchet; 3 is a run-over)

export const AMMO = [
  { legacy: 17, name: "ammo/arrow",       id: "af45716087898999" },
  { legacy: 18, name: "ammo/light_round", id: "52f45bfb3bfb4621" },
  { legacy: 19, name: "ammo/rifle_round", id: "82354932a7fa27d1" },
  { legacy: 20, name: "ammo/buck_shell",  id: "0bf54003cc19e690" },
];

export const WEAPONS = [
  { legacy: 83, name: "weapon/ridge_knife", id: "0384064517f9d25f", kind: "melee", damage: 26, range: .91, interval: 860, pieces: .25 },
  { legacy: 84, name: "weapon/talon_knife", id: "4707815925304beb", kind: "melee", damage: 28, range: .82, interval: 860, pieces: .2 },
  { legacy: 85, name: "weapon/harbor_knife", id: "1bc096c4db9b6996", kind: "melee", damage: 24, range: .96, interval: 860, pieces: .3 },
  { legacy: 21, name: "weapon/machete",         id: "18d6904e45d13b94", kind: "melee",   damage: 30, range: 1.1,  interval: 860, pieces: 0.6 },
  { legacy: 22, name: "weapon/crowbar",         id: "90b8b1764e0eb970", kind: "melee",   damage: 24, range: 1.05, interval: 860, pieces: 1.5 },
  { legacy: 23, name: "weapon/ash_bat",         id: "9aa840bbaa5d30d8", kind: "melee",   damage: 18, range: 1.15, interval: 860, pieces: 0.8 },
  { legacy: 24, name: "weapon/recurve_bow",     id: "9ebd555cae1ea1dc", kind: "bow",     damage: 34, range: 70,   interval: 900, ammo: 17 },
  { legacy: 25, name: "weapon/wren_pistol",     id: "4013a010fe11cbc5", kind: "pistol",  damage: 16, range: 60,   interval: 200, ammo: 18 },
  { legacy: 26, name: "weapon/harrow_carbine",  id: "0d95de6c4430d561", kind: "rifle",   damage: 14, range: 120,  interval: 110, ammo: 19 },
  { legacy: 27, name: "weapon/breaker_shotgun", id: "089e5750c3742112", kind: "shotgun", damage: 7,  range: 32,   interval: 850, ammo: 20, pellets: 8 },
  { legacy: 53, name: "weapon/finch_compact", id: "26fc0aca21450879", kind: "pistol", damage: 13, range: 43, interval: 155, ammo: 18, pellets: 1 },
  { legacy: 54, name: "weapon/regent_service_pistol", id: "b1a87e586e7c3d46", kind: "pistol", damage: 20, range: 67, interval: 264, ammo: 18, pellets: 1 },
  { legacy: 55, name: "weapon/kite_sport_pistol", id: "9735106bd7431e46", kind: "pistol", damage: 17, range: 81, interval: 204, ammo: 18, pellets: 1 },
  { legacy: 56, name: "weapon/shade_tactical_pistol", id: "742f7b2137ea9e3f", kind: "pistol", damage: 15, range: 58, interval: 118, ammo: 18, pellets: 1 },
  { legacy: 57, name: "weapon/lynx_pdw", id: "d870909ab9880ffe", kind: "rifle", damage: 11, range: 72, interval: 82, ammo: 19, pellets: 1 },
  { legacy: 58, name: "weapon/timber_scout_rifle", id: "a6b7ff832385ae43", kind: "rifle", damage: 31, range: 155, interval: 530, ammo: 19, pellets: 1 },
  { legacy: 59, name: "weapon/kestrel_assault_rifle", id: "d9acc5f7a4155e2c", kind: "rifle", damage: 16, range: 132, interval: 130, ammo: 19, pellets: 1 },
  { legacy: 60, name: "weapon/sentinel_marksman_rifle", id: "30c2426e735fd6cd", kind: "rifle", damage: 41, range: 205, interval: 775, ammo: 19, pellets: 1 },
  { legacy: 61, name: "weapon/drift_patrol_rifle", id: "320a2771d0ea017a", kind: "rifle", damage: 18, range: 112, interval: 172, ammo: 19, pellets: 1 },
  { legacy: 62, name: "weapon/rook_short_shotgun", id: "0562df84943a25bf", kind: "shotgun", damage: 6, range: 23, interval: 690, ammo: 20, pellets: 9 },
  { legacy: 63, name: "weapon/mariner_shotgun", id: "1ce743c96fee7297", kind: "shotgun", damage: 8, range: 45, interval: 950, ammo: 20, pellets: 7 },
  { legacy: 64, name: "weapon/oxide_tactical_shotgun", id: "fc4ebc56b1166b52", kind: "shotgun", damage: 6, range: 34, interval: 495, ammo: 20, pellets: 8 },
].map((w) => ({ pellets: 1, pieces: 0, ammo: 0, ...w }));

const BY_ID = new Map(WEAPONS.map((w) => [w.id, w]));

/** The weapon for an ODHash id (16 hex characters), or null. */
export const weaponById = (hex) => (typeof hex === "string" ? BY_ID.get(hex) || null : null);

/** InventoryModel ids that are ordinary items (ground, chests, shops, saves): 1-45 except the hatchet (28-33 food and drink, 34-41 fishing; 42-43 raw and cooked meat: food-table.js; 44 animal hide; 45 cash). */
export const ITEM_MAX = 45;   // 34-39 fish, 40 fishing rod, 41 bait worms (fish-table.js); 42-44 meat and hide; 45 cash
/** Cash (bank notes). One unit is $1. Its ledger is the purse (shop.js / anticheat.js), stacks hold up to CASH_STACK. */
export const CASH = 45, CASH_STACK = 10_000;
// Frag and smoke share the strict inventory ledger with the two kits.
export const isGrenade = (id) => id === 48 || id === 49 || id === 577;
export const isKit = (id) => id === 51 || id === 52;
export const isSupply = (id) => isKit(id) || isGrenade(id);
// Phones occupy one cell each. Shovels and flashlights carry condition.
export const isPhone = (id) => Number.isInteger(id) && id >= 66 && id <= 69;
// No free starter allowance for items the server counts across disconnects.
export const LOCKPICK = 70;
export const GUN_PARTS = Array.from({ length: 15 }, (_, i) => (i < 12 ? 71 : 74) + i);
export const IMPACT_TOOLS = [578, 579];
export const isPocketItem = id => IMPACT_TOOLS.includes(id) || GUN_PARTS.includes(id) || isPhone(id) || id === LOCKPICK;
export const TRACKED_ITEMS = [48, 49, 577, 51, 52, 66, 67, 68, 69, LOCKPICK, ...GUN_PARTS, ...IMPACT_TOOLS];
// Variant numbers are the same immutable values as InventoryModel and ODStudioContent.
export const FIRST_SHOE = 184, FIRST_HAT = 571, APPAREL_END = 575;
export const isApparel = id => Number.isInteger(id) && id >= FIRST_SHOE && id < APPAREL_END;
export const isTracked = (id) => isApparel(id) || TRACKED_ITEMS.includes(id);
export const isFieldGear = id => id === 65 || id === 92;
export const needsGearSupport = id => isFieldGear(id) || id === 577;
export const isItem = (id) => isFieldGear(id) || isTracked(id) || WEAPONS.some(w => w.legacy === id) || (Number.isInteger(id) && id >= 1 && id <= ITEM_MAX && id !== 16);

/** Shotgun pellets lose force with distance: full to 8 m, 40% at full range (StudioWeapons.Falloff). */
export function falloff(w, metres) {
  if (w.kind !== "shotgun") return 1;
  const t = Math.min(1, Math.max(0, (metres - 8) / Math.max(1, w.range - 8)));
  return 1 - 0.6 * t;
}

/**
 * Melee weapon hit without weapons.js (a server built without it): table
 * damage, swing time and reach only. Returns the damage, or 0 when refused.
 */
export function plainMelee(client, w, metres, ac, what) {
  if (!w || w.kind !== "melee") return 0;
  const now = Date.now();
  if (now - (client.hitAt || 0) < w.interval * 0.7) { ac.rate(client, `swinging a ${w.name} faster than it can`); return 0; }
  if (!ac.reach(client, what, metres, w.range + 1.5)) return 0;
  client.hitAt = now;
  return w.damage;
}
