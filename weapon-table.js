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
  { legacy: 151, name: "weapon/katana", id: "ca07d3098426f2f7", kind: "melee", damage: 31, range: 1.42, interval: 910, pieces: 0.45 },
  { legacy: 152, name: "weapon/sledgehammer", id: "2530c830955669af", kind: "melee", damage: 42, range: 1.35, interval: 1370, pieces: 2.0 },
  { legacy: 153, name: "weapon/combat_axe", id: "6be50d2d05fbda94", kind: "melee", damage: 35, range: 1.14, interval: 940, pieces: 0.9 },
  { legacy: 154, name: "weapon/spear", id: "c1e9c77348f05cb5", kind: "melee", damage: 29, range: 1.75, interval: 1070, pieces: 0.35 },
  { legacy: 160, name: "weapon/kukri", id: "bb289e89e68bfbfa", kind: "melee", damage: 27, range: 1.0, interval: 680, pieces: 0.35 },
  { legacy: 161, name: "weapon/gladius", id: "368ac2f01c49ceb8", kind: "melee", damage: 31, range: 1.29, interval: 830, pieces: 0.45 },
  { legacy: 162, name: "weapon/flanged_mace", id: "db1964474d1f33f4", kind: "melee", damage: 38, range: 1.22, interval: 1110, pieces: 1.2 },
  { legacy: 163, name: "weapon/fire_axe", id: "9e2392259056d404", kind: "melee", damage: 40, range: 1.39, interval: 1230, pieces: 1.9 },
  { legacy: 164, name: "weapon/pipe_wrench", id: "c7173394a94d46de", kind: "melee", damage: 25, range: 1.04, interval: 990, pieces: 1.5 },
  { legacy: 165, name: "weapon/police_baton", id: "eb56bf563db0d545", kind: "melee", damage: 16, range: 1.08, interval: 630, pieces: 0.22 },
  { legacy: 166, name: "weapon/harvest_sickle", id: "c051a6182784e4bc", kind: "melee", damage: 24, range: 1.04, interval: 770, pieces: 0.48 },
  { legacy: 167, name: "weapon/war_hammer", id: "67d3fda83202f977", kind: "melee", damage: 39, range: 1.24, interval: 1150, pieces: 1.45 },
  { legacy: 168, name: "weapon/trident", id: "b5116b7e069d783d", kind: "melee", damage: 32, range: 1.69, interval: 1120, pieces: 0.4 },
  { legacy: 169, name: "weapon/aluminum_bat", id: "56deeab3db3ddcf4", kind: "melee", damage: 22, range: 1.32, interval: 810, pieces: 0.77 },
  { legacy: 170, name: "weapon/cavalry_saber", id: "d38247094c364046", kind: "melee", damage: 33, range: 1.47, interval: 920, pieces: 0.48 },
  { legacy: 171, name: "weapon/cast_iron_skillet", id: "63fcc0848faf5f32", kind: "melee", damage: 26, range: 0.97, interval: 1020, pieces: 0.73 },
  { legacy: 172, name: "weapon/claw_hammer", id: "4297ee00a5318964", kind: "melee", damage: 23, range: 1.02, interval: 780, pieces: 0.86 },
  { legacy: 173, name: "weapon/butcher_s_cleaver", id: "9a71ecf91736751a", kind: "melee", damage: 24, range: 0.96, interval: 650, pieces: 0.31 },
  { legacy: 174, name: "weapon/ice_axe", id: "8a706c22750fb6bb", kind: "melee", damage: 29, range: 1.16, interval: 850, pieces: 0.81 },
  { legacy: 175, name: "weapon/tire_iron", id: "0e8b6274cc82857a", kind: "melee", damage: 19, range: 1.08, interval: 740, pieces: 0.69 },
  { legacy: 176, name: "weapon/halligan_bar", id: "4d1c021f1a2215ca", kind: "melee", damage: 33, range: 1.4, interval: 1150, pieces: 1.64 },
  { legacy: 177, name: "weapon/hockey_stick", id: "27ab7a4bf1e46425", kind: "melee", damage: 20, range: 1.56, interval: 950, pieces: 0.53 },
  { legacy: 178, name: "weapon/falchion", id: "3d2f3a18c5dcdb39", kind: "melee", damage: 35, range: 1.35, interval: 940, pieces: 0.45 },
  { legacy: 179, name: "weapon/longsword", id: "2358e61776b393a5", kind: "melee", damage: 36, range: 1.62, interval: 1050, pieces: 0.52 },
  { legacy: 180, name: "weapon/halberd", id: "07cdee69531fd449", kind: "melee", damage: 43, range: 1.85, interval: 1320, pieces: 1.3 },
  { legacy: 181, name: "weapon/morning_star", id: "ced5220adc63b141", kind: "melee", damage: 38, range: 1.25, interval: 1160, pieces: 0.91 },
  { legacy: 182, name: "weapon/jian", id: "f0998c26efc4d3ea", kind: "melee", damage: 28, range: 1.41, interval: 810, pieces: 0.37 },
  { legacy: 183, name: "weapon/khopesh", id: "9e91699ccc8d3b20", kind: "melee", damage: 32, range: 1.23, interval: 880, pieces: 0.4 },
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
export const WALKIE = 651;
export const SPARES = Object.freeze(Array.from({length:11},(_,i)=>652+i)); // 25,26 and 53–61
export const FIREWORKS = [645,646,647];
export const FIELD_KIT = Object.freeze([706,707,708,709]);
export const isPocketItem = id => FIELD_KIT.includes(id) || SPARES.includes(id) || id === WALKIE || FIREWORKS.includes(id) || IMPACT_TOOLS.includes(id) || GUN_PARTS.includes(id) || isPhone(id) || id === LOCKPICK;
export const TRACKED_ITEMS = [48, 49, 577, 51, 52, 66, 67, 68, 69, LOCKPICK, ...GUN_PARTS, ...IMPACT_TOOLS, ...FIREWORKS, WALKIE, ...FIELD_KIT, ...SPARES, ...Array.from({length:63},(_,i)=>580+i)];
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
