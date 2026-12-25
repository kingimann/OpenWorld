// Base building (the game's Assets/Studio/Base).
//
// Players place pieces on a 3 m grid: foundations, walls, doorways, windows,
// doors, floors, stairs, roofs, storage boxes and claim posts. The game does
// the snapping and the support checks; the server checks what matters for
// fairness and keeps the pieces:
//   - who may build: never guests; staff always; official servers allow
//     everyone unless BUILD_OFFICIAL=staff; player servers follow the owner
//     and the same "Everyone can build" switch as scripts;
//   - claims: within CLAIM_RADIUS of a claim post only players authorized at
//     that post may build, remove, repair, open doors and use boxes; claim
//     posts keep 1.26 radii apart; anyone at a post can authorize themselves;
//   - reach, rate, per-player and per-server piece limits, overlapping pieces,
//     fitted doors only in empty doorways, garage doors on a free edge;
//   - costs: unless the server is set to free building, each piece costs
//     materials, taken through the anti-cheat item ledger (the game takes
//     them from the pack when the piece appears). A finish charges its own
//     step plus skipped tiers. Removing returns half the base materials only;
//   - damage: blows (punch/kick/hatchet, the same HIT_DAMAGE as players) on
//     your own pieces, or anyone's when the server has PvP on. Melee weapons
//     (k 10 with w, weapon-table.js) deal their damage times the weapon's
//     `pieces` factor (the crowbar pries, a blade glances off); the drawn
//     weapon and swing time are checked by weapons.js when the server has it
//     (ctx.weaponHit). Arrows and bullets (k 11) never break pieces. A destroyed
//     storage box leaves its contents in a bag (play.js spawnBag);
//   - storage boxes work like death bags: rev, ledger, refused changes get
//     the server's contents back.
// Pieces live in the shared placed-object store (placed.js, cat "build"), so
// they are saved to Supabase and sent with every placed_world snapshot.
//
// Messages (game -> server): build_hello, build_place, build_remove,
// build_repair, build_grade, build_door, build_door_style, build_auth, build_hit, build_box, build_free, build_craft, build_house.
// (server -> game): build_rules, build_piece, build_gone, build_state,
// build_refund, build_repaired, build_graded, build_error, build_crafted, build_house_result.

const FIREWOOD = 4, STONE = 5, TWINE = 9;
// Keep in step with StudioBase.Kinds in Assets/Studio/Base/StudioBase.cs.
export const KINDS = {
  "Triangle foundation": { slot: "cell", hp: 420, cost: [FIREWOOD, 2, STONE, 1] },
  "Triangle floor": { slot: "cell", hp: 260, cost: [FIREWOOD, 2] },
  "Foundation": { slot: "cell", hp: 500, cost: [FIREWOOD, 4, STONE, 2] },
  "Wall": { slot: "edge", hp: 400, cost: [FIREWOOD, 3] },
  "Doorway": { slot: "edge", hp: 350, cost: [FIREWOOD, 3] },
  "Window": { slot: "edge", hp: 300, cost: [FIREWOOD, 3] },
  "Half wall": { slot: "edge", hp: 225, cost: [FIREWOOD, 2] },
  "Low wall": { slot: "edge", hp: 150, cost: [FIREWOOD, 1] },
  "Wide window": { slot: "edge", hp: 275, cost: [FIREWOOD, 3] },
  "Archway": { slot: "edge", hp: 325, cost: [FIREWOOD, 3] },
  "Railing": { slot: "edge", hp: 175, cost: [FIREWOOD, 2] },
  "Post and beam": { slot: "edge", hp: 260, cost: [FIREWOOD, 2] },
  "Shopfront": { slot: "edge", hp: 300, cost: [FIREWOOD, 4, TWINE, 1] },
  "Slit wall": { slot: "edge", hp: 375, cost: [FIREWOOD, 3, STONE, 1] },
  "Cross brace": { slot: "edge", hp: 310, cost: [FIREWOOD, 3, TWINE, 1] },
  "Balustrade": { slot: "edge", hp: 200, cost: [FIREWOOD, 2, TWINE, 1] },
  "Ramp": { slot: "stairs", hp: 300, cost: [FIREWOOD, 4] },
  "Wide stairs": { slot: "stairs", hp: 350, cost: [FIREWOOD, 5, STONE, 1] },
  "Grate floor": { slot: "cell", hp: 330, cost: [FIREWOOD, 2, STONE, 2] },
  "Hip roof": { slot: "cell", hp: 335, cost: [FIREWOOD, 4, TWINE, 1] },
  "Skylight roof": { slot: "cell", hp: 285, cost: [FIREWOOD, 3, STONE, 1, TWINE, 1] },
  "Door": { slot: "door", hp: 250, cost: [FIREWOOD, 2, TWINE, 1] },
  "Garage door": { slot: "edge", hp: 500, cost: [FIREWOOD, 6, STONE, 2, TWINE, 2] },
  "Floor": { slot: "cell", hp: 300, cost: [FIREWOOD, 3] },
  "Stairs": { slot: "stairs", hp: 300, cost: [FIREWOOD, 4] },
  "Roof": { slot: "cell", hp: 300, cost: [FIREWOOD, 3] },
  "Gable roof": { slot: "cell", hp: 320, cost: [FIREWOOD, 3] },
  "Storage box": { slot: "free", hp: 150, cost: [FIREWOOD, 4], box: 6 * 4 },
  "Large box": { slot: "free", hp: 220, cost: [FIREWOOD, 6, TWINE, 1], box: 8 * 6 },
  "Claim post": { slot: "free", hp: 300, cost: [FIREWOOD, 2, STONE, 2] },
  "Cardboard box": { slot: "free", hp: 65, cost: [FIREWOOD, 1], box: 4 * 3 },
  "Toolbox": { slot: "free", hp: 120, cost: [FIREWOOD, 2, STONE, 1], box: 4 * 2 },
  "Shipping crate": { slot: "free", hp: 210, cost: [FIREWOOD, 6, TWINE, 1], box: 8 * 5 },
  "Footlocker": { slot: "free", hp: 180, cost: [FIREWOOD, 4, TWINE, 1], box: 6 * 4 },
  "Treasure chest": { slot: "free", hp: 200, cost: [FIREWOOD, 4, STONE, 2, TWINE, 1], box: 7 * 4 },
  "Ice chest": { slot: "free", hp: 125, cost: [FIREWOOD, 3, TWINE, 1], box: 5 * 3 },
  "Dumpster": { slot: "free", hp: 260, cost: [FIREWOOD, 6, STONE, 2, TWINE, 1], box: 8 * 6 },
  "Wheeled garbage bin": { slot: "free", hp: 135, cost: [FIREWOOD, 3, TWINE, 1], box: 5 * 5 },
  "Metal trash can": { slot: "free", hp: 125, cost: [FIREWOOD, 2, STONE, 1], box: 4 * 4 },
  "Recycling bin": { slot: "free", hp: 130, cost: [FIREWOOD, 3], box: 5 * 4 },
  "Equipment case": { slot: "free", hp: 165, cost: [FIREWOOD, 3, STONE, 1, TWINE, 1], box: 6 * 3 },
  "Workbench": { slot: "free", hp: 300, cost: [FIREWOOD, 5, STONE, 2, TWINE, 1] },
  "Furnace": { slot: "free", hp: 400, cost: [STONE, 8, FIREWOOD, 3] },
};

// Station kind, product id, quantity, then ingredient id/count pairs.
// Never accept quantities, costs, timing or products from the caller.
const RECIPES = new Map([
  ["twine",   ["Workbench",  9, 2, 3, 3]],
  ["bandage", ["Workbench",  6, 1, 3, 2, 9, 1]],
  ["torch",   ["Workbench", 10, 1, 4, 1, 9, 1]],
  ["arrows",  ["Workbench", 17, 6, 4, 1, 5, 1, 9, 1]],
  ["bat",     ["Workbench", 23, 1, 4, 3, 9, 1]],
  ["satchel", ["Workbench", 14, 1, 44, 2, 9, 2]],
  ["aid",     ["Workbench", 51, 1, 6, 2, 3, 3, 9, 1]],
  ["roast",   ["Furnace",   43, 1, 42, 1, 4, 1]],
  ["crowbar", ["Furnace",   22, 1, 5, 4, 4, 2]],
  ["lantern", ["Furnace",    7, 1, 5, 3, 4, 2, 9, 1]],
]);

// Indices are persistent material IDs. The first four double as the default
// step for each strength tier. Parallel finishes only cost their own step.
const GRADES = [
  { tier: 0, cost: [] },                           // Timber
  { tier: 1, cost: [STONE, 3] },                   // Stone
  { tier: 2, cost: [FIREWOOD, 2, TWINE, 1] },      // Sheet metal
  { tier: 3, cost: [STONE, 4, TWINE, 2] },         // Reinforced
  { tier: 1, cost: [FIREWOOD, 3, TWINE, 1] },      // Cedar siding
  { tier: 1, cost: [STONE, 4] },                   // Red brick
  { tier: 2, cost: [FIREWOOD, 1, STONE, 2, TWINE, 1] }, // Galvanized
  { tier: 3, cost: [STONE, 6, TWINE, 1] },         // Cast concrete
  { tier: 1, cost: [FIREWOOD, 4] }, // Board and batten
  { tier: 1, cost: [STONE, 3, TWINE, 1] }, // Limestone
  { tier: 2, cost: [STONE, 3, TWINE, 1] }, // Slate tiles
  { tier: 3, cost: [STONE, 5, TWINE, 2] }, // Weathering steel
];
export const BUILD_FEATURES = { buildingGrades: GRADES.length, constructionKit: 1 };
// Garage doors occupy an edge but use door finishes instead of structural grades.
export const structural = kind => kind !== "Garage door" && ["cell", "edge", "stairs"].includes(KINDS[kind]?.slot);
export const validGrade = (grade) => Number.isInteger(grade) && grade >= 0 && grade < GRADES.length;
const maxHp = (def, grade) => (def?.hp ?? 100) * (1 + GRADES[grade].tier);

// Merge all charges, including placement if applicable, for one rollback-safe pay().
function gradeCost(fromGrade, grade, base = []) {
  const totals = new Map();
  function add(cost) {
    for (let i = 0; i < cost.length; i += 2) totals.set(cost[i], (totals.get(cost[i]) || 0) + cost[i + 1]);
  }
  add(base);
  for (let tier = GRADES[fromGrade].tier + 1; tier < GRADES[grade].tier; tier++) add(GRADES[tier].cost);
  if (fromGrade !== grade) add(GRADES[grade].cost);
  return [...totals].flat();
}

const HIT_DAMAGE = [8, 12, 25];   // punch, kick, hatchet (play.js)
export const CLAIM_RADIUS = 25;
const LIMITS = {
  perPlayer: Number(process.env.BUILD_PIECES_PER_PLAYER) || 400,
  perServer: Number(process.env.BUILD_PIECES_PER_SERVER) || 4000,
  reach: 32, useReach: 5.5, garageReach: 6, hitReach: 5, auth: 16, stateMax: 4000, repairWaitMs: 30_000,
};
const OFFICIAL_BUILD = (process.env.BUILD_OFFICIAL || "all").toLowerCase();   // "all" or "staff"
const FREE_DEFAULT = process.env.BUILD_FREE === "1";

const int = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
const num = (v, limit) => (Number.isFinite(v) ? Math.max(-limit, Math.min(limit, v)) : 0);
const round = (v) => Math.round(v * 1000) / 1000;
const parse = (s, fallback) => { try { const v = JSON.parse(s || ""); return v && typeof v === "object" ? v : fallback; } catch { return fallback; } };

// Same shape as play.js cleanItem: what a box may hold.
function cleanItem(raw, depth = 0) {
  if (!raw || typeof raw !== "object") return null;
  const id = odhash.itemId(raw);   // same rule as play.js: every item the game knows (food, ammo, weapons), not just 1-15
  if (!id) return null;
  const h = odhash.wireOf(id);
  const item = { id, ...(h ? { h } : {}), a: int(raw.a, 1, id === CASH ? CASH_STACK : 99, 1), x: int(raw.x, 0, 15, 0), y: int(raw.y, 0, 15, 0), r: raw.r === true };
  if (isPocketItem(id)) { item.a = 1; return item; }
  // Optional on legacy clients. Non-stackable tools and weapons retain condition
  // through the same item format as nested bag contents and chests.
  if (id === 51 || id === 52) item.a = 1;
  if (id === 7 || id === 8 || id === 10 || id === 40 || (id >= 21 && id <= 27) || (id >= 53 && id <= 64) || (id >= 83 && id <= 85)) {
    item.a = 1;
    if (Number.isInteger(raw.wear) && raw.wear > 0) item.wear = Math.min(raw.wear, 10_000);
  }
  if (depth === 0 && Array.isArray(raw.inner) && raw.inner.length) item.inner = raw.inner.slice(0, 40).map((i) => cleanItem(i, 1)).filter(Boolean);
  return item;
}

import { K_MELEE, K_SHOT, weaponById, plainMelee, CASH, CASH_STACK, isPocketItem } from "./weapon-table.js";
import * as odhash from "./odhash.js";
import { HOUSES } from "./house-plans.js";
import { isShelf, validShelfGrid } from "./shelf-storage.js";
import { allows } from "./perms.js";   // who may build, edit and shape here (server permissions)

export function createBuild({ servers, placed, send, broadcast, rank, ac, spawnBag, weaponHit, exchange = ac?.craft, blueprint = null }) {
  let seq = 0;
  const worldOf = (c) => (c.room ? servers.get(c.room) : null);
  const error = (c, msg) => send(c.ws, { t: "build_error", msg });
  const pieces = (world) => placed.list(world, "build");
  const free = (world) => { const v = placed.meta(world, "build.free"); return v === undefined ? FREE_DEFAULT : v === true; };
  const everyone = (world) => placed.meta(world, "scripts.everyone") !== false;   // the scripts switch (scripts.js)
  const dataOf = (r) => parse(r.data, {});
  const gradeOf = (r) => structural(r.kind) ? int(dataOf(r).grade, 0, GRADES.length - 1, 0) : 0;
  const stateOf = (r) => {
    const s = parse(r.state, {});
    if (!Number.isInteger(s.hp)) s.hp = maxHp(KINDS[r.kind], gradeOf(r));
    return s;
  };
  const flat = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  const centre = (r) => ({ x: r.x, y: r.y + (KINDS[r.kind]?.slot === "free" ? 0.5 : 1.4), z: r.z });
  const override = (c, world) => !c.guest && (rank(c) >= 1 || allows(world, c, "edit", placed));

  function allowed(c, kind, perSecond, burst) {
    const now = Date.now();
    const b = (c.buildRate ||= {})[kind] ||= { tokens: burst, at: now };
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSecond);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  // Requests from old clients inherit the legacy world switch. New clients
  // explicitly choose paid play or an authorized world edit, per operation.
  const creative = (c, world) => canBuild(c, world) &&
    (rank(c) >= 1 || world.owner === c.user || (!world.official && allows(world, c, "build", placed)));
  const noCost = (world, m) => world.creative === true || m.mode === "create" || (m.mode === undefined && free(world));

  function canBuild(c, world) {
    if (c.guest) return false;
    if (rank(c) >= 1 || world.owner === c.user) return true;
    if (world.official) return OFFICIAL_BUILD === "all";
    return allows(world, c, "build", placed);
  }

  function claimsAt(world, at) {
    return pieces(world).filter((r) => r.kind === "Claim post" && flat(r, at) <= CLAIM_RADIUS);
  }
  const authorizedOn = (claim, user) => claim.owner === user || (dataOf(claim).auth || []).includes(user);
  const authorized = (world, at, user) => claimsAt(world, at).every((cl) => authorizedOn(cl, user));
  // Remove or repair: staff and the server owner; otherwise authorized here and
  // either the piece's owner or inside a claim (shared bases).
  const mayEdit = (c, world, r) => override(c, world) || (authorized(world, r, c.user) && (r.owner === c.user || claimsAt(world, r).length > 0));
  const mayUse = (c, world, r) => override(c, world) || authorized(world, r, c.user);
  // Create mode edit locks (placed.js): whoever may edit a piece may hold its lock,
  // and nobody else removes, repairs or clears it while someone holds it.
  placed.editable?.("build", mayEdit);
  function busy(c, world, r) {
    const l = placed.lockedFor?.(world, r.id, c);
    if (!l) return false;
    error(c, `${l.name || "Someone"} is editing this right now.`);
    return true;
  }

  function wire(r) {
    return { id: r.id, kind: r.kind, owner: r.owner || "", ownerName: r.ownerName || "", x: r.x, y: r.y, z: r.z, ry: r.ry, data: r.data || "", state: r.state || "" };
  }
  function setState(world, r, s) {
    const text = JSON.stringify(s);
    if (text.length > LIMITS.stateMax) return false;
    placed.setState(world, r.id, text);
    broadcast(world, { t: "build_state", id: r.id, state: text });
    return true;
  }

  // Pays for a piece from the player's item ledger (false when they don't have it).
  function pay(c, world, cost, share = 1) {
    const take = [];
    for (let i = 0; i + 1 < cost.length; i += 2) take.push([cost[i], Math.ceil(cost[i + 1] * share)]);
    if (!ac?.spend) return true;
    const done = [];
    for (const [id, n] of take) {
      if (n <= 0) continue;
      if (!ac.spend(c, id, n, "building")) { for (const [did, dn] of done) ac.gained(c, did, dn); return false; }
      done.push([id, n]);
    }
    return true;
  }
  function refund(c, world, r, m) {
    if (noCost(world, m) || dataOf(r).freePlacement) return;
    const cost = KINDS[r.kind].cost;
    for (let i = 0; i + 1 < cost.length; i += 2) { const n = Math.floor(cost[i + 1] * 0.5); if (n > 0) ac?.gained?.(c, cost[i], n); }
    send(c.ws, { t: "build_refund", kind: r.kind, share: 0.5 });
  }

  function hello(c, world) {
    send(c.ws, { t: "build_rules", ...BUILD_FEATURES, doorMotions: 9, garageDoors: 1, houses: true, stations: true, shelfStorage: true, buildModes: true, canCreate: creative(c, world), free: free(world), officialAll: OFFICIAL_BUILD === "all" });
  }

  function place(c, world, m) {
    const kind = typeof m.kind === "string" && Object.hasOwn(KINDS, m.kind) ? m.kind : null;
    if (!kind) return error(c, "Unknown piece.");
    // Unity serializes default ints even on other pieces. Validate before charging.
    const motion = kind === "Garage door" && m.doorMotion === undefined ? 8 : m.doorMotion;
    if (motion !== undefined && !validDoorMotion(kind, motion))
      return error(c, "Unknown door motion.");
    const def = KINDS[kind];
    if (!canBuild(c, world)) return error(c, c.guest ? "Guests can't build. Create an account to build." : world.official ? "Only staff can build on this server." : "Only the server owner can build here.");
    if (!allowed(c, "place", 4, 8)) return error(c, "Slow down a little.");
    const grade = m.grade === undefined ? 0 : m.grade;
    if (!validGrade(grade)) return error(c, "Unknown building grade.");
    if (grade && !structural(kind)) return error(c, "Only structural pieces have grades.");
    const at = { x: round(num(m.x, 5000)), y: round(num(m.y, 5000)), z: round(num(m.z, 5000)) };
    if (c.state && dist(at, c.state) > LIMITS.reach) return error(c, "Too far away.");
    const all = pieces(world);
    if (all.length >= LIMITS.perServer) return error(c, `This server has the most pieces allowed (${LIMITS.perServer}).`);
    if (rank(c) < 1 && all.filter((r) => r.owner === c.user).length >= LIMITS.perPlayer) return error(c, `You have placed the most pieces allowed (${LIMITS.perPlayer}).`);
    if (!authorized(world, at, c.user)) return error(c, "That's inside someone else's claim.");
    if (kind === "Claim post" && all.some((r) => r.kind === "Claim post" && flat(r, at) < CLAIM_RADIUS * 1.26)) return error(c, "Too close to another claim.");
    // One piece per spot of each kind of slot.
    // A garage door includes its frame, so it also excludes a fitted leaf.
    const sameSpot = (r) => (KINDS[r.kind]?.slot === def.slot ||
      (kind === "Garage door" && r.kind === "Door") ||
      (kind === "Door" && r.kind === "Garage door")) && dist(r, at) < 0.3;
    if (def.slot !== "free" && all.some(sameSpot)) return error(c, "Something is already there.");
    if (def.slot === "door" && !all.some((r) => r.kind === "Doorway" && dist(r, at) < 0.3)) return error(c, "Doors go in a doorway.");
    const freePlacement = noCost(world, m);
    if (!freePlacement && !pay(c, world, grade ? gradeCost(0, grade, def.cost) : def.cost)) return error(c, "You don't have the materials for that.");
    const id = "b" + Date.now().toString(36) + (seq++ % 1296).toString(36).padStart(2, "0");
    const data = kind === "Claim post" ? { auth: [c.user], names: [c.name || ""] } : {};
    if (grade) data.grade = grade;
    if (isDoor(kind)) {
      if (validDoorStyle(m.doorStyle)) data.doorStyle = m.doorStyle;
      if (motion !== undefined) data.doorMotion = motion;
    }
    if (freePlacement) data.freePlacement = true;
    const r = placed.put(world, { id, cat: "build", kind, owner: c.user, ownerName: c.name || "", label: kind, ...at,
                                  ry: round(((num(m.ry, 1e6) % 360) + 360) % 360), data: Object.keys(data).length ? JSON.stringify(data) : "",
                                  state: JSON.stringify({ hp: maxHp(def, grade) }) });
    broadcast(world, { t: "build_piece", piece: wire(r), by: c.id, ref: int(m.r, 0, 1e9, 0), freePlacement });
    if (grade && !freePlacement) send(c.ws, { t: "build_graded", fromGrade: 0, grade });
  }

  function remove(c, world, m) {
    const r = placed.get(world, String(m.id || ""));
    if (!r || r.cat !== "build") return;
    if (!mayEdit(c, world, r)) return error(c, "Only players authorized here can remove this.");
    if (busy(c, world, r)) return;
    if (c.state && dist(centre(r), c.state) > LIMITS.reach + 2) return error(c, "Too far away.");
    if (KINDS[r.kind].box && (stateOf(r).items || []).length) return error(c, `Empty the ${r.kind.toLowerCase()} first.`);
    // A door comes out with its doorway.
    if (r.kind === "Doorway") for (const d of pieces(world)) if (d.kind === "Door" && dist(d, r) < 0.3) { placed.drop(world, d.id); broadcast(world, { t: "build_gone", id: d.id }); refund(c, world, d, m); }
    placed.drop(world, r.id);
    broadcast(world, { t: "build_gone", id: r.id });
    refund(c, world, r, m);
  }

  function repair(c, world, m) {
    const r = placed.get(world, String(m.id || ""));
    if (!r || r.cat !== "build") return;
    if (!mayEdit(c, world, r)) return error(c, "Only players authorized here can repair this.");
    if (busy(c, world, r)) return;
    if (c.state && dist(centre(r), c.state) > LIMITS.reach + 2) return error(c, "Too far away.");
    const s = stateOf(r), max = maxHp(KINDS[r.kind], gradeOf(r));
    if (s.hp >= max) return;
    if (Date.now() - (s.hurtAt || 0) < LIMITS.repairWaitMs) return error(c, "It was damaged moments ago. Repair it in a little while.");
    const wood = noCost(world, m) ? 0 : Math.ceil(4 * (1 - s.hp / max));
    if (wood && !pay(c, world, [FIREWOOD, wood])) return error(c, `Repairing needs ${wood} firewood.`);
    s.hp = max;
    setState(world, r, s);
    if (wood) send(c.ws, { t: "build_repaired", wood });
  }

  function changeGrade(c, world, m) {
    if (!allowed(c, "grade", 4, 8)) return error(c, "Slow down a little.");
    if (!canBuild(c, world)) return error(c, "You can't build here.");
    const r = placed.get(world, String(m.id || ""));
    if (!r || r.cat !== "build" || !structural(r.kind)) return error(c, "Only structural pieces have grades.");
    const grade = m.grade;
    if (!validGrade(grade)) return error(c, "Unknown building grade.");
    if (!mayEdit(c, world, r)) return error(c, "Only authorized builders can change this piece.");
    if (busy(c, world, r)) return;
    if (c.state && dist(centre(r), c.state) > LIMITS.reach + 2) return error(c, "Too far away.");
    const fromGrade = gradeOf(r), paid = !noCost(world, m);
    if (grade === fromGrade) return;
    if (paid && GRADES[grade].tier < GRADES[fromGrade].tier) return error(c, "Lower grades require free building.");
    const s = stateOf(r), def = KINDS[r.kind];
    if (Date.now() - (s.hurtAt || 0) < LIMITS.repairWaitMs) return error(c, "It was damaged moments ago. Try again in a little while.");
    const oldMax = maxHp(def, fromGrade), newMax = maxHp(def, grade);
    s.hp = Math.max(1, Math.floor(Math.min(s.hp, oldMax) * newMax / oldMax));
    const data = { ...dataOf(r) };
    if (grade) data.grade = grade;
    else delete data.grade;
    if (paid && !pay(c, world, gradeCost(fromGrade, grade))) return error(c, "You don't have the materials for that.");
    const next = placed.put(world, { ...r, data: JSON.stringify(data), state: JSON.stringify(s) });
    broadcast(world, { t: "build_piece", piece: wire(next), by: c.id, ref: 0 });
    if (paid) send(c.ws, { t: "build_graded", fromGrade, grade });
  }

  // Zero or absent on legacy records keeps the original barn style.
  const validDoorStyle = (style) => Number.isInteger(style) && style >= 1 && style <= 8;
  const isDoor = kind => kind === "Door" || kind === "Garage door";
  function validDoorMotion(kind, motion) {
    if (kind === "Garage door") return motion === 8 || motion === 3 || motion === 6; // overhead, double swing, split slide
    if (kind === "Door") return Number.isInteger(motion) && motion >= 0 && motion <= 8;
    return motion === 0;
  }
  function doorStyle(c, world, m) {
    const r = placed.get(world, String(m.id || ""));
    if (!r || r.cat !== "build" || !isDoor(r.kind)) return error(c, "Select a fitted door or garage door.");
    if (!validDoorStyle(m.style)) return error(c, "Unknown door style.");
    if (m.doorMotion !== undefined && !validDoorMotion(r.kind, m.doorMotion)) return error(c, "Unknown door motion.");
    if (!mayEdit(c, world, r)) return error(c, "Only authorized builders can change this door.");
    if (busy(c, world, r)) return;
    if (c.state && dist(centre(r), c.state) > LIMITS.reach + 2) return error(c, "Too far away.");
    if (!allowed(c, "doorStyle", 4, 8)) return error(c, "Slow down a little.");
    const data = { ...dataOf(r), doorStyle: m.style };
    if (m.doorMotion !== undefined) data.doorMotion = m.doorMotion;
    const next = placed.put(world, { ...r, data: JSON.stringify(data) });
    broadcast(world, { t: "build_piece", piece: wire(next), by: c.id, ref: 0 });
  }

  function door(c, world, m) {
    const r = placed.get(world, String(m.id || ""));
    if (!r || r.cat !== "build" || !isDoor(r.kind)) return;
    const reach = r.kind === "Garage door" ? LIMITS.garageReach : LIMITS.useReach;
    if (!c.state || !(dist(centre(r), c.state) <= reach)) return;
    if (!allowed(c, "door", 4, 6)) return;
    if (!mayUse(c, world, r)) return error(c, "Locked.");
    toggleDoor(c, world, r);
  }

  function toggleDoor(c, world, r) {
    const s = stateOf(r);
    s.open = !s.open;
    if (s.open) {
      const yaw = (r.ry || 0) * Math.PI / 180;
      const p = c.state;
      s.swing = (p.x - r.x) * Math.sin(yaw) + (p.z - r.z) * Math.cos(yaw) > 0 ? -1 : 1;
    }
    return setState(world, r, s);
  }

  // A pick operates one closed fitted door. It never changes claim access.
  function pickDoor(c, world, m) {
    if (!world.pvp) return { error: "Picking a claimed door requires a PvP world." };
    const r = placed.get(world, m.id);
    if (!r || r.cat !== "build" || !isDoor(r.kind) || !r.owner || placed.lockedFor?.(world, r.id, null))
      return { error: "This door cannot be picked." };
    if (!(dist(centre(r), c.state) <= 5)) return { error: "Move closer to the door." };
    if (stateOf(r).open || mayUse(c, world, r)) return { error: "This door is already unlocked." };
    return { target: r, resolve(success) {
      if (success) return toggleDoor(c, world, r);
      for (const p of world.players.values()) if (p.state && dist(centre(r), p.state) <= 30)
        send(p.ws, { t: "notice", msg: "A nearby door alarm went off!" });
      return true;
    }};
  }

  function auth(c, world, m) {
    const r = placed.get(world, String(m.id || ""));
    if (!r || r.kind !== "Claim post" || c.guest) return;
    if (c.state && dist(centre(r), c.state) > LIMITS.useReach) return error(c, "Get closer to the post.");
    const d = dataOf(r);
    let ids = Array.isArray(d.auth) ? d.auth.filter((x) => typeof x === "string") : [];
    let names = Array.isArray(d.names) ? d.names.map((x) => String(x ?? "").slice(0, 40)) : [];
    while (names.length < ids.length) names.push("");
    if (m.clear === true) {
      if (!authorizedOn(r, c.user) && !override(c, world)) return error(c, "Only authorized players can clear the list.");
      if (busy(c, world, r)) return;
      ids = []; names = [];
    } else {
      const at = ids.indexOf(c.user);
      if (m.on === true && at < 0) {
        if (ids.length >= LIMITS.auth) return error(c, `A claim post holds at most ${LIMITS.auth} players.`);
        ids.push(c.user); names.push(c.name || "");
      } else if (m.on !== true && at >= 0) { ids.splice(at, 1); names.splice(at, 1); }
    }
    const next = placed.put(world, { ...r, data: JSON.stringify({ ...dataOf(r), auth: ids, names }) });
    broadcast(world, { t: "build_piece", piece: wire(next), by: c.id, ref: 0 });
  }

  function hit(c, world, m) {
    const r = placed.get(world, String(m.id || ""));
    if (!r || r.cat !== "build") return;
    if (m.k === K_SHOT) return;   // arrows and bullets don't break pieces
    const k = m.k === K_MELEE ? K_MELEE : int(m.k, 0, 2, -1);
    if (k < 0) return;
    const now = Date.now();
    if (now - (c.buildHitAt || 0) < 450) return ac?.rate?.(c, "hitting buildings faster than a swing");
    c.buildHitAt = now;
    if (c.state && dist(centre(r), c.state) > LIMITS.hitReach) return;
    if (!world.pvp && !mayEdit(c, world, r)) return;   // others' pieces only with PvP on
    let dmg = k === K_MELEE ? 0 : HIT_DAMAGE[k];
    if (k === K_MELEE) {
      // Reach was checked against the piece above (pieces are big), so the weapon check gets 0 m.
      const w = weaponById(String(m.w || ""));
      if (!w || w.kind !== "melee") return ac?.malformed?.(c, "a building hit with something that isn't a melee weapon");
      const ok = weaponHit ? !!weaponHit(c, m, 0, "a building") : plainMelee(c, w, 0, ac, "hitting a building") > 0;
      if (!ok) return;
      dmg = Math.round(w.damage * w.pieces);
    }
    const s = stateOf(r);
    s.hp = Math.max(0, s.hp - dmg);
    s.hurtAt = now;
    if (s.hp > 0) { setState(world, r, s); return; }
    // Destroyed: a door goes with its doorway, a box leaves its contents behind.
    if (r.kind === "Doorway") for (const d of pieces(world)) if (d.kind === "Door" && dist(d, r) < 0.3) { placed.drop(world, d.id); broadcast(world, { t: "build_gone", id: d.id }); }
    const items = KINDS[r.kind].box ? s.items || [] : [];
    placed.drop(world, r.id);
    broadcast(world, { t: "build_gone", id: r.id });
    if (items.length) spawnBag?.(world, { x: r.x, y: r.y, z: r.z }, `${r.kind} contents`, items);
  }

  // Taking from or putting into a box works like a death bag (rev, item ledger).
  function box(c, world, m) {
    const r = placed.get(world, String(m.id || ""));
    const shelf = isShelf(r);
    if (!r || (!shelf && (r.cat !== "build" || !KINDS[r.kind]?.box))) return;
    const s = shelf ? parse(r.state, { shelfStorage: true, rev: 0, items: [] }) : stateOf(r);
    const refuse = () => send(c.ws, { t: "build_state", id: r.id, state: JSON.stringify(s), refused: true });
    if (c.blueprintBusy) return refuse();
    if (int(m.rev, 0, 1e9, -1) !== (s.rev || 0)) return refuse();
    if (!mayUse(c, world, r)) return refuse();
    if (c.state && dist(centre(r), c.state) > LIMITS.useReach) return refuse();
    if (!Array.isArray(m.items)) return refuse();
    if (shelf && (!c.state || m.items.length > 32 || placed.lockedFor?.(world, r.id, c))) return refuse();
    const items = m.items.slice(0, shelf ? 32 : KINDS[r.kind].box).map((i) => cleanItem(i)).filter(Boolean);
    if (shelf && !validShelfGrid(m.items, items)) return refuse();
    const next = { ...s, items, rev: (s.rev || 0) + 1 };
    // Validate the wire budget before spending from or crediting the ledger.
    if (JSON.stringify(next).length > LIMITS.stateMax) return refuse();
    const delta = new Map();
    const count = (list, sign) => { for (const i of list) { delta.set(i.id, (delta.get(i.id) || 0) + sign * i.a); for (const j of i.inner || []) delta.set(j.id, (delta.get(j.id) || 0) + sign * j.a); } };
    count(items, 1); count(s.items || [], -1);
    if (ac?.spend) {
      const spent = [];
      for (const [id, n] of delta) if (n > 0) {
        if (!ac.spend(c, id, n, "store in a box")) { for (const [sid, sn] of spent) ac.gained(c, sid, sn); return refuse(); }
        spent.push([id, n]);
      }
      for (const [id, n] of delta) if (n < 0) ac.gained(c, id, -n);
    }
    if (!setState(world, r, next)) return refuse();
  }

  function setFree(c, world, m) {
    if (world.official ? rank(c) < 2 : world.owner !== c.user && rank(c) < 2) return error(c, "Only the server owner can change building costs.");
    placed.meta(world, "build.free", m.free === true);
    broadcast(world, { t: "build_rules", ...BUILD_FEATURES, doorMotions: 9, garageDoors: 1, houses: true, stations: true, shelfStorage: true, free: m.free === true, officialAll: OFFICIAL_BUILD === "all" });
  }

  // A lost reply may be retried. Bind each operation to the account and
  // its exact request, remember failures too, and never multicast a receipt.
  const craftReceipts = new Map();
  function craft(c, world, m) {
    const op = typeof m.op === "string" && m.op.length <= 64 ? m.op : "";
    const deny = why => send(c.ws, { t: "build_crafted", op, ok: false, why });
    if (!c.user || !/^[0-9a-f]{32}$/.test(op)) return deny("Invalid crafting request.");
    const now = Date.now();
    while (craftReceipts.size) {
      const key = craftReceipts.keys().next().value;
      if (craftReceipts.get(key).expires > now) break;
      craftReceipts.delete(key);
    }
    const key = c.user + ":" + op;
    const known = craftReceipts.get(key);
    if (known) {
      if (known.station !== m.id || known.recipe !== m.recipe) return deny("Crafting request changed.");
      return send(c.ws, known.result);
    }
    if (!world || world.players?.get(c.id) !== c || c.replaced) return deny("Join a server to craft.");
    if (c.draft || c.draftJoining) return deny("Switch to the live world to craft.");
    if (!world.placedLoaded) return deny("Wait for the stations to load.");
    if (!allowed(c, "craft", 2, 3)) return deny("Wait a moment before crafting again.");
    const recipe = RECIPES.get(m.recipe);
    if (!recipe || typeof m.id !== "string" || !m.id || m.id.length > 128) return deny("Unknown station or recipe.");
    const reply = (ok, why) => {
      const result = { t: "build_crafted", op, ok, why };
      if (craftReceipts.size >= 16384) craftReceipts.delete(craftReceipts.keys().next().value);
      craftReceipts.set(key, { station: m.id, recipe: m.recipe, result, expires: now + 300000 });
      send(c.ws, result);
    };
    const [kind, product, amount, ...cost] = recipe;
    const piece = placed.get(world, m.id);
    if (!piece || piece.cat !== "build" || piece.kind !== kind || stateOf(piece).hp <= 0)
      return reply(false, "Use a working " + kind.toLowerCase() + " for this recipe.");
    if (!Number.isFinite(c.hp) || c.hp <= 0 || !c.state) return reply(false, "You must be alive to craft.");
    if (![c.state.x, c.state.y, c.state.z, piece.x, piece.y, piece.z].every(Number.isFinite) || dist(c.state, piece) > 4.5) return reply(false, "Move closer to the station.");
    if (!mayUse(c, world, piece)) return reply(false, "This station is locked.");
    // Neither the editor nor legacy free-building rules waive recipe costs.
    if (!exchange?.(c, cost, product, amount)) return reply(false, "Not enough verified supplies for this recipe.");
    reply(true, "");
  }

  // Only server blueprints define parts, styles and quantities. The player
  // chooses a plan, its centre on the floor, and one of four quarter turns.
  const houseReceipts = new Map();
  // Player worlds can be reopened with a different room id during an RPC.
  const reservations = new Map();
  const reserved = world => !!(blueprint && world && !world.draft && reservations.has(placed.keyOf(world)));
  function house(c, world, m, tx = null) {
    const op = typeof m.op === "string" && m.op.length <= 64 ? m.op : "";
    const deny = why => send(c.ws, { t: "build_house_result", op, ok: false, why });
    if (!c.user || !/^[0-9a-f]{32}$/.test(op)) return deny("Invalid house request.");
    // A repeated click or room transition must not cause a refund while
    // the authoritative receipt for this operation is still outstanding.
    if (!tx && c.blueprintBusy?.key === c.user + ":" + op) return;
    if (!world || world.players?.get(c.id) !== c || c.replaced) return deny("Join a server to build.");
    if (c.draft || c.draftJoining || world.draft) return deny("Return to the live world to build a house.");
    if (!world.placedLoaded) return deny("Wait for placed buildings to load.");
    if (m.mode !== "survival" && m.mode !== "create") return deny("Unknown building mode.");
    const plan = HOUSES.find(p => p.key === m.plan);
    if (!plan) return deny("Unknown house plan.");
    const validPoint = p => p && [p.x,p.y,p.z].every(n => Number.isFinite(n) && Math.abs(n) <= 5000);
    if (!validPoint(m) || !Number.isSafeInteger(m.ry) || m.ry % 90 !== 0) return deny("Use a valid position and quarter turn.");
    const now = Date.now();
    while (houseReceipts.size) {
      const first = houseReceipts.keys().next().value;
      if (houseReceipts.get(first).expires > now) break;
      houseReceipts.delete(first);
    }
    const key = c.user + ":" + op;
    const durable = blueprint && !world.creative && m.mode === "survival";
    const request = JSON.stringify([durable ? placed.keyOf(world) : c.room, m.plan, m.mode, m.x, m.y, m.z, m.ry]);
    const known = houseReceipts.get(key);
    if (known) return known.request === request ? send(c.ws, known.result) : deny("House request changed.");
    if (!tx && (c.blueprintBusy || reserved(world))) {
      return deny("A house placement is in progress. Please retry.");
    }
    if (!tx && !allowed(c, "house", .5, 2)) return deny("Wait a moment before placing another house.");
    const reply = (ok, why) => {
      const result = { t: "build_house_result", op, ok, why };
      if (houseReceipts.size >= 16384) houseReceipts.delete(houseReceipts.keys().next().value);
      houseReceipts.set(key, { request, result, expires: now + 300000 });
      send(c.ws, result);
    };
    const freePlacement = world.creative === true || m.mode === "create";
    if (String(c.token).startsWith("guest:") || !canBuild(c, world) || (freePlacement && !creative(c, world)))
      return reply(false, "You don't have permission to build here.");
    if (!tx && durable) {
      // A committed retry must succeed before geometry tests see its own house.
      const args = { p_user: c.user, p_world: placed.keyOf(world), p_op: op, p_request: request };
      const lock = c.blueprintBusy = world.blueprintBusy = { key, request, args };
      reservations.set(args.p_world, lock);
      lock.unlock = () => {
        if (reservations.get(args.p_world) === lock) reservations.delete(args.p_world);
        if (c.blueprintBusy === lock) delete c.blueprintBusy;
        if (world.blueprintBusy === lock) delete world.blueprintBusy;
      };
      blueprint.lookup(c, args).then(status => {
        if (c.ws.readyState !== c.ws.OPEN || c.user !== args.p_user) return;
        if (status === "replay") return reply(true, "");
        if (status !== "new") return deny("Could not verify this house request. Please retry.");
        if (worldOf(c) !== world) return deny("Return to the original world.");
        house(c, world, m, lock); // revalidate position, membership and rights after I/O
      }).catch(() => deny("Could not verify this house request.")).finally(() => {
        if (!lock.committing) lock.unlock();
      });
      return;
    }
    if (!Number.isFinite(c.hp) || c.hp <= 0 || !validPoint(c.state)) return reply(false, "You must be alive to build.");
    const all = placed.list(world);
    const existing = all.filter(r => r.cat === "build");
    if (existing.length + plan.parts.length > LIMITS.perServer ||
        (rank(c) < 1 && existing.filter(r => r.owner === c.user).length + plan.parts.length > LIMITS.perPlayer))
      return reply(false, "Not enough building slots for this whole house.");

    const yaw = ((m.ry % 360) + 360) % 360, turn = yaw / 90;
    const cos = [1,0,-1,0][turn], sin = [0,1,0,-1][turn];
    const x = round(m.x), y = round(m.y), z = round(m.z);
    const w = (sin ? plan.depth : plan.width) / 2, d = (sin ? plan.width : plan.depth) / 2;
    const rows = [], bill = new Map();
    for (const p of plan.parts) {
      const def = KINDS[p.kind], grade = p.grade === undefined ? 0 : p.grade;
      if (!Object.hasOwn(KINDS, p.kind) || !validGrade(grade) || (grade && !structural(p.kind)))
        return reply(false, "Invalid house plan.");
      const cost = gradeCost(0, grade, def.cost);
      const pos = { x: round(x+p.x*cos+p.z*sin), y: round(y+p.y), z: round(z-p.x*sin+p.z*cos) };
      if (!validPoint(pos) || dist(c.state, pos) > 28) return reply(false, "Move closer to the whole house.");
      for (let i = 0; i < cost.length; i += 2) bill.set(cost[i], (bill.get(cost[i]) || 0) + cost[i+1]);
      const data = {};
      if (grade) data.grade = grade;
      if (p.kind === "Door" && validDoorStyle(p.style)) data.doorStyle = p.style;
      if (freePlacement) data.freePlacement = true;
      const id = "b" + now.toString(36) + (seq++ % 1296).toString(36).padStart(2, "0");
      rows.push({ id, cat: "build", kind: p.kind, label: p.kind, owner: c.user, ownerName: c.name || "",
        ...pos, ry: (yaw+p.yaw+360)%360, data: Object.keys(data).length ? JSON.stringify(data) : "",
        state: JSON.stringify({ hp: maxHp(def, grade) }) });
    }

    // Claims cover the nearest point on the footprint, including the corners
    // between wall centres. Allow a separate storey overhead or below.
    const intersects = (r, rx, rz, h) => r && r.y+h > y-.35 && r.y < y+4.12 &&
      Math.abs(r.x-x) < w+rx && Math.abs(r.z-z) < d+rz;
    for (const r of existing) {
      if (r.kind === "Claim post" && !authorizedOn(r,c.user) &&
          Math.hypot(Math.max(0,Math.abs(r.x-x)-w), Math.max(0,Math.abs(r.z-z)-d)) <= CLAIM_RADIUS)
        return reply(false, "This house crosses another player's claim.");
      const slot = KINDS[r.kind]?.slot;
      let rx = 1.5, rz = 1.5, h = 3;
      if (slot === "edge" || slot === "door") {
        const a = (r.ry || 0)*Math.PI/180;
        rx = 1.5*Math.abs(Math.cos(a)) + .1;
        rz = 1.5*Math.abs(Math.sin(a)) + .1;
      } else if (slot === "free") {
        rx = rz = .65;
      } else if (slot === "cell") {
        h = ["Gable roof", "Hip roof", "Skylight roof"].includes(r.kind) ? 1.12 : .3;
      }
      if (intersects(r,rx,rz,h)) return reply(false, "A building piece is in the way.");
    }
    for (const p of world.players.values())
      if (intersects(p.state,.45,.45,1.9)) return reply(false, "A player is inside this footprint.");
    for (const vehicle of world.vehicles?.values() || [])
      if (intersects(vehicle,1,1,2)) return reply(false, "A vehicle is in the way.");
    // Check physical placed objects, not document or asset records stored at (0,0,0).
    for (const r of all) {
      if (r.cat === "vehicle" && !world.vehicles?.has(r.id) && intersects(r,1,1,2))
        return reply(false, "A vehicle is in the way.");
      if (r.cat === "script" || r.cat === "model" || (r.cat === "wedit" && r.kind !== "del") ||
          (r.cat === "fx" && ["Workshop","Shelving","Range","Roadside","Nature"].includes(r.kind))) {
        if (intersects(r,.4,.4,2)) return reply(false, "A placed object is in the way.");
      }
    }

    if (tx) {
      blueprint.commit(c, tx.args, [...bill].flat(), rows, () => {
        const added = placed.installPurchase(world, rows);
        for (const live of servers.values()) {
          if (!live.placedLoaded || live.draft || placed.keyOf(live) !== tx.args.p_world) continue;
          for (const r of added) broadcast(live, { t: "build_piece", piece: wire(r), by: c.id, ref: 0, freePlacement: false });
        }
      }, status => {
        tx.unlock();
        if (status === "committed") reply(true, "");
        else if (["refused","short","busy"].includes(status))
          reply(false, "Could not place this house. Check your saved materials and try again.");
      });
      tx.committing = true;
      return;
    }
    const saved = placed.insertBatch(world, rows, () => freePlacement || exchange?.(c, [...bill].flat(), null, 0));
    if (!saved) return reply(false, "Could not place this house. Check your saved materials and try again.");
    for (const r of saved) broadcast(world, { t: "build_piece", piece: wire(r), by: c.id, ref: 0, freePlacement });
    reply(true, "");
  }

  function run(c, world, m) {
    // The pack is reserved even if the buyer changed rooms. Other players
    // can still use storage, doors and their own inventory normally.
    if (c.blueprintBusy && ["build_place","build_remove","build_repair","build_grade"].includes(m.t)) {
      error(c, "Please wait for your house purchase to finish.");
      return true;
    }
    if (m.mode !== undefined && m.mode !== "survival" && m.mode !== "create") {
      error(c, "Unknown building mode."); return true;
    }
    if (m.mode === "create" && !creative(c, world)) {
      error(c, "Create mode requires world building permission."); return true;
    }
    switch (m.t) {
      case "build_hello": hello(c, world); return true;
      case "build_place":
        if (reserved(world)) error(c, "A house placement is in progress. Please retry.");
        else place(c, world, m);
        return true;
      case "build_remove": remove(c, world, m); return true;
      case "build_repair": repair(c, world, m); return true;
      case "build_grade": changeGrade(c, world, m); return true;
      case "build_door_style": doorStyle(c, world, m); return true;
      case "build_door": door(c, world, m); return true;
      case "build_auth": auth(c, world, m); return true;
      case "build_hit": hit(c, world, m); return true;
      case "build_box": box(c, world, m); return true;
      case "build_free": setFree(c, world, m); return true;
    }
    return true;
  }

  function handle(c, m) {
    if (typeof m.t !== "string" || !m.t.startsWith("build_")) return false;
    const world = worldOf(c);
    if (m.t === "build_craft") {
      if (c.blueprintBusy) send(c.ws, { t: "build_crafted", op: m.op, ok: false, why: "House placement in progress." });
      else craft(c, world, m);
      return true;
    }
    if (m.t === "build_house") { house(c, world, m); return true; }
    if (!world) return true;
    if (!world.placedLoaded) { placed.ready(world).then(() => { if (c.room === world.id) run(c, world, m); }); return true; }
    return run(c, world, m);
  }

  return { handle, pickDoor, isReserved: reserved, KINDS, LIMITS };
}
