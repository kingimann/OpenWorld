// The fish table, used by fishing.js (and food-table.js for eating them). It
// has no imports on purpose (like weapon-table.js and food-table.js), so every
// branch that needs it carries the same file. Keep it in step with the game's
// Assets/Studio/Fishing/StudioFish.cs.
//
// Key: the InventoryModel id (legacy). name: the permanent ODHash name.
// hu: hunger one raw fish restores. kg: weight range. fight: 0 (easy) .. 1 (hard).
// w: base weight of the roll. bait: multiplier with bait on the hook.
// phase: [night, dawn, day, dusk]. weather: [clear, cloudy, rain, storm, fog].

export const ROD = 40;
export const BAIT = 41;

export const FISH = {
  34: { name: "fish/bluegill",    hu: 15, kg: [0.1, 0.4], fight: 0.25, w: 10,  bait: 1,   phase: [0.3, 1, 1.4, 0.8], weather: [1.1, 1, 0.8, 0.5, 1] },
  35: { name: "fish/carp",        hu: 30, kg: [1, 6],     fight: 0.5,  w: 8,   bait: 1,   phase: [1, 1, 1, 1],       weather: [1, 1, 1.2, 1, 1] },
  36: { name: "fish/perch",       hu: 20, kg: [0.2, 1],   fight: 0.4,  w: 6,   bait: 1,   phase: [0.2, 1.2, 1.2, 1], weather: [1.2, 1.2, 0.7, 0.4, 0.9] },
  37: { name: "fish/catfish",     hu: 38, kg: [2, 9],     fight: 0.7,  w: 4,   bait: 1.3, phase: [2.2, 0.6, 0.2, 1.5], weather: [0.8, 1, 1.8, 2, 1.1] },
  38: { name: "fish/trout",       hu: 25, kg: [0.5, 3],   fight: 0.6,  w: 4,   bait: 1.2, phase: [0.3, 2, 0.7, 1.2], weather: [0.8, 1, 1.6, 1.2, 1.8] },
  39: { name: "fish/golden_koi",  hu: 12, kg: [1, 4],     fight: 0.85, w: 0.6, bait: 2,   phase: [1, 1, 1, 1],       weather: [1, 1, 1.2, 2.5, 1.3] },
};

export const FISH_IDS = Object.keys(FISH).map(Number);
const WEATHERS = ["clear", "cloudy", "rain", "storm", "fog"];

/** The fish entry for an InventoryModel id, or null. */
export const fishOf = (id) => (Number.isInteger(id) && Object.prototype.hasOwnProperty.call(FISH, id) ? FISH[id] : null);

/** 0 night, 1 dawn, 2 day, 3 dusk for an hour 0..24 (StudioFish.PhaseAt). */
export function phaseAt(hours) {
  const h = ((hours % 24) + 24) % 24;
  if (h < 5 || h >= 21) return 0;
  if (h < 8) return 1;
  if (h < 18) return 2;
  return 3;
}

export function weatherIndex(name) {
  const i = WEATHERS.indexOf(String(name || "").toLowerCase());
  return i < 0 ? 0 : i;
}

export const weightOf = (f, phase, weather, bait) => f.w * f.phase[phase] * f.weather[weather] * (bait ? f.bait : 1);

/** Pick a fish id for this hour and weather name. roll in [0,1). */
export function roll(hours, weather, bait, r = Math.random()) {
  const p = phaseAt(hours), w = weatherIndex(weather);
  let total = 0;
  for (const id of FISH_IDS) total += weightOf(FISH[id], p, w, bait);
  let pick = Math.min(Math.max(r, 0), 1) * total;
  for (const id of FISH_IDS) {
    pick -= weightOf(FISH[id], p, w, bait);
    if (pick < 0) return id;
  }
  return FISH_IDS[FISH_IDS.length - 1];
}

/** Seconds until a bite (StudioFish.BiteSeconds). */
export function biteSeconds(hours, weather, bait, r = Math.random()) {
  let s = 5 + (15 - 5) * Math.min(Math.max(r, 0), 1);
  const p = phaseAt(hours);
  if (p === 1 || p === 3) s *= 0.8;
  if (weatherIndex(weather) === 2) s *= 0.85;
  if (bait) s *= 0.6;
  return s;
}
