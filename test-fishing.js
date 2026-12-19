// Local checks for fishing.js and fish-table.js: the roll follows time of day,
// weather and bait; casts need a rod in the item ledger, a float within reach
// and bait that passes the ledger; a catch only counts after the bite and the
// fish's minimum reel time, near where the player cast, under the hourly cap;
// cancels and FISHING=off. fishing.js is driven directly with stand-ins.
import { createFishing } from "./fishing.js";
import { FISH, FISH_IDS, ROD, BAIT, roll, biteSeconds, phaseAt, fishOf } from "./fish-table.js";
import { FOOD } from "./food-table.js";
import { isItem } from "./weapon-table.js";
import * as odhash from "./odhash.js";

let failed = 0;
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); failed++; } else console.log("ok  ", msg); };

// ---- Table ----
assert(FISH_IDS.join(",") === "34,35,36,37,38,39", "six fish, ids 34-39");
assert(ROD === 40 && BAIT === 41, "rod 40, bait 41");
assert([...FISH_IDS, ROD, BAIT].every(isItem), "fish, rod and bait are tradeable items (ITEM_MAX 41)");
assert(FISH_IDS.every((id) => FOOD[id] && FOOD[id].hu === FISH[id].hu && FOOD[id].name === FISH[id].name), "every fish is food with the same hunger and name");
assert([...FISH_IDS, ROD, BAIT].every((id) => odhash.wireOf(id)), "registry knows every fishing id");
assert(phaseAt(3) === 0 && phaseAt(6) === 1 && phaseAt(12) === 2 && phaseAt(19) === 3 && phaseAt(23) === 0, "time of day bands");
const count = (hours, weather, bait, n = 4000) => { const c = {}; for (let i = 0; i < n; i++) { const id = roll(hours, weather, bait, (i + 0.5) / n); c[id] = (c[id] || 0) + 1; } return c; };
const noon = count(12, "clear", false), night = count(2, "rain", false), storm = count(12, "storm", true);
assert((night[37] || 0) > (noon[37] || 0) * 5, "catfish bite far more on rainy nights than clear noons");
assert((noon[34] || 0) > (night[34] || 0), "bluegill prefer daytime");
assert((storm[39] || 0) > (noon[39] || 0) * 3, "golden koi turn up in storms with bait");
assert(Object.keys(noon).every((id) => fishOf(+id)), "every roll is a fish");
assert(biteSeconds(12, "clear", true, 0.5) < biteSeconds(12, "clear", false, 0.5), "bait brings bites sooner");

// ---- Server module with stand-ins ----
function harness(env = {}) {
  const old = { ...process.env };
  Object.assign(process.env, env);
  const sent = [];
  const ledger = new Map();
  const flags = [];
  const ac = {
    holds: (c, id, n) => (ledger.get(id) || 0) >= n,
    consume: (c, id, n) => { if ((ledger.get(id) || 0) < n) return false; ledger.set(id, ledger.get(id) - n); return true; },
    gained: (c, id, n) => ledger.set(id, (ledger.get(id) || 0) + n),
    reach: (c, what, metres, max) => metres <= max,
    flag: (c, kind, detail) => flags.push(detail),
  };
  const world = { id: "w", sky: { base: 2 * 3600, anchorAt: Date.now(), speed: 0, weather: "rain" } };
  const client = { ws: {}, hp: 100, room: "w", state: { x: 0, y: 0, z: 0 } };
  const fishing = createFishing({ send: (ws, m) => sent.push(m), ac, here: (c) => (c.room ? [world, {}] : [null, null]), skyOf: (w) => w.sky });
  process.env = old;
  const last = () => sent[sent.length - 1];
  return { fishing, client, ledger, sent, last, flags, world };
}

let h = harness();
h.fishing.handle(h.client, { t: "fish_cast", n: 1, x: 5, y: 0.5, z: 0, bait: false });
assert(h.last()?.t === "fish_lost" && /rod/.test(h.last().why), "no rod in the ledger: cast refused");
h.ledger.set(ROD, 1);
h.client.fishCastAt = 0;
h.fishing.handle(h.client, { t: "fish_cast", n: 2, x: 40, y: 0.5, z: 0, bait: false });
assert(h.last()?.t === "fish_lost", "float 40 m away: refused");
h.client.fishCastAt = 0;
h.fishing.handle(h.client, { t: "fish_cast", n: 3, x: 8, y: 0.5, z: 2, bait: true });
assert(h.last()?.t === "fish_bite" && h.last().n === 3 && h.last().s > 0 && h.last().f > 0, "cast with a rod: fish_bite with a delay and pull");
assert(h.client.fishing && h.client.fishing.n === 3, "bait without any in the ledger just isn't used");
const fid = h.client.fishing.id;
assert(fishOf(fid), "the server rolled a fish");
h.fishing.handle(h.client, { t: "fish_reel", n: 3, ok: true, s: 0.5 });
assert(h.last()?.t === "fish_lost" && h.flags.length === 1, "landed before the bite: lost and flagged");
assert(!h.ledger.get(fid), "no fish in the ledger");

// A proper catch: pretend the bite came long enough ago.
h.client.fishCastAt = 0;
h.ledger.set(BAIT, 2);
h.fishing.handle(h.client, { t: "fish_cast", n: 4, x: 8, y: 0.5, z: 2, bait: true });
assert(h.ledger.get(BAIT) === 1, "bait used up from the ledger");
h.client.fishing.biteAt = Date.now() - 6000;
const caught = h.client.fishing.id;
h.fishing.handle(h.client, { t: "fish_reel", n: 4, ok: true, s: 6 });
const c = h.last();
assert(c?.t === "fish_caught" && c.n === 4 && c.id === caught && c.h === odhash.wireOf(caught) && c.kg >= FISH[caught].kg[0] && c.kg <= FISH[caught].kg[1], "fish_caught with id, hash and weight");
assert(h.ledger.get(caught) >= 1, "the catch joins the item ledger");

// Walked away.
h.client.fishCastAt = 0;
h.fishing.handle(h.client, { t: "fish_cast", n: 5, x: 8, y: 0.5, z: 2 });
h.client.fishing.biteAt = Date.now() - 6000;
h.client.state = { x: 20, y: 0, z: 0 };
h.fishing.handle(h.client, { t: "fish_reel", n: 5, ok: true, s: 6 });
assert(h.last()?.t === "fish_lost", "walked away from the cast: lost");
h.client.state = { x: 0, y: 0, z: 0 };

// Wrong number and cancel.
h.client.fishCastAt = 0;
h.fishing.handle(h.client, { t: "fish_cast", n: 6, x: 8, y: 0.5, z: 2 });
h.fishing.handle(h.client, { t: "fish_reel", n: 7, ok: true });
assert(h.last()?.t === "fish_lost", "reel for another cast: lost");
h.client.fishCastAt = 0;
h.fishing.handle(h.client, { t: "fish_cast", n: 8, x: 8, y: 0.5, z: 2 });
h.fishing.handle(h.client, { t: "fish_cancel", n: 8 });
assert(h.client.fishing === null, "cancel clears the cast");

// Cast spam.
h.client.fishCastAt = Date.now();
h.fishing.handle(h.client, { t: "fish_cast", n: 9, x: 8, y: 0.5, z: 2 });
assert(h.last()?.t === "fish_lost" && h.last().why === "Slow down", "casts too close together refused");

// Cap per ten minutes.
h = harness({ FISH_PER_10_MIN: "2" });
h.ledger.set(ROD, 1);
let got = 0;
for (let n = 1; n <= 3; n++) {
  h.client.fishCastAt = 0;
  h.fishing.handle(h.client, { t: "fish_cast", n, x: 3, y: 0, z: 3 });
  h.client.fishing.biteAt = Date.now() - 8000;
  h.fishing.handle(h.client, { t: "fish_reel", n, ok: true });
  if (h.last().t === "fish_caught") got++;
}
assert(got === 2, "FISH_PER_10_MIN caps catches");

// Not in a server / knocked out.
h.client.room = null; h.client.fishCastAt = 0; const before = h.sent.length;
h.fishing.handle(h.client, { t: "fish_cast", n: 10, x: 3, y: 0, z: 3 });
assert(h.sent.length === before, "outside a server: ignored");

// Off.
h = harness({ FISHING: "off" });
h.ledger.set(ROD, 1);
assert(h.fishing.handle(h.client, { t: "fish_cast", n: 1, x: 3, y: 0, z: 3 }) === true && h.sent.length === 0, "FISHING=off: messages swallowed, no answer");
assert(h.fishing.handle(h.client, { t: "chat" }) === false, "other messages pass through");

if (failed) { console.error(`${failed} fishing check(s) failed`); process.exit(1); }
console.log("fishing: all checks passed");
