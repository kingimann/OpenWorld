// The food table, used by needs.js. It has no imports on purpose (like
// weapon-table.js), so every branch that needs it carries the same file. Keep
// the numbers in step with the game's Assets/Studio/Survival/StudioFood.cs.
//
// Key: the InventoryModel id (legacy). name: the permanent ODHash name.
// hu, th: hunger and thirst points one eaten item restores (0-100 scale; can
// be negative, e.g. bread makes you a little thirsty).

export const FOOD = {
  1:  { name: "item/water_flask",      hu: 0,  th: 40 },
  2:  { name: "item/apple",            hu: 30, th: 5 },
  28: { name: "food/canned_beans",     hu: 40, th: 0 },
  29: { name: "food/bread_loaf",       hu: 30, th: -5 },
  30: { name: "food/energy_bar",       hu: 12, th: 0 },
  31: { name: "drink/soda_can",        hu: 5,  th: 25 },
  32: { name: "drink/water_bottle",    hu: 0,  th: 45 },
  33: { name: "drink/coffee_thermos",  hu: 0,  th: 15 },
  // Raw fish (fish-table.js has the rest of their numbers).
  34: { name: "fish/bluegill",         hu: 15, th: 0 },
  35: { name: "fish/carp",             hu: 30, th: 0 },
  36: { name: "fish/perch",            hu: 20, th: 0 },
  37: { name: "fish/catfish",          hu: 38, th: 0 },
  38: { name: "fish/trout",            hu: 25, th: 0 },
  39: { name: "fish/golden_koi",       hu: 12, th: 0 },
  42: { name: "food/raw_meat",         hu: 15, th: 0 },    // from animals (wildlife.js loot)
  43: { name: "food/cooked_meat",      hu: 45, th: -5 },   // raw meat cooked on a campfire (camp.js)
};

/** The food entry for an InventoryModel id, or null. */
export const foodOf = (id) => (Number.isInteger(id) && Object.prototype.hasOwnProperty.call(FOOD, id) ? FOOD[id] : null);
