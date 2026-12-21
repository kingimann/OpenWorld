// Local checks for prefabs.js: instance data checks (checkInstance) and the
// put / remove rules with a stand-in placed store.
import { checkInstance, createPrefabs, PREFAB_LIMITS } from "./prefabs.js";

const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); process.exit(1); } console.log("ok  ", msg); };

const member = (k, cat, id, more = "") => more || `${k},${cat},${id},0.5,0,-1.25,0,0.7071,0,0.7071,1,1,1,1a2b3c4d,-`;
const data = (...members) => `v1|1734567890123|${members.join(";")}`;

// ---- checkInstance ----
let r = checkInstance(data(member(1, "script", "t0000abcd"), member(2, "model", "m0000abcd"), member(3, "light", "L-1")));
assert(!r.error && r.members.length === 3 && r.members[2].cat === "light", "a plain instance passes, other systems' cats too");
assert(!checkInstance("v1|5|").error, "an instance with no members passes (they may all have been removed)");
assert(checkInstance("v2|5|").error, "unknown versions are refused");
assert(checkInstance(data(member(1, "prefab", "p0000abcd"))).error, "instances can't contain instances");
assert(checkInstance(data(member(1, "script", "t1"), member(1, "script", "t2"))).error, "duplicate keys are refused");
assert(checkInstance(data(member(1, "script", "t1"), member(2, "script", "t1"))).error, "the same object twice is refused");
assert(checkInstance(data("1,script,t1,0,0,0,0,0,0,1,1,1,1,zz,-")).error, "bad hashes are refused");
assert(checkInstance(data("1,script,t1,9999,0,0,0,0,0,1,1,1,1,-,-")).error, "members far from the pivot are refused");
assert(checkInstance(data("1,script,t1,0,0,0,0,0,0,1,0,1,1,-,-")).error, "zero scale is refused");
assert(!checkInstance(data("1,script,t1,0,0,0,0,0,0,1,0.0001,10000,1,-,-")).error, "member to parent scale ratios span both extremes");
assert(checkInstance(data("1,script,t1,0,0,0,0,0,0,1,0.00001,1,1,-,-")).error, "smaller ratios are refused");
assert(checkInstance(data("1,script,t1,0,0,0,0,0,0,1,10001,1,1,-,-")).error, "larger ratios are refused");
assert(checkInstance(data("1,script,t\"1,0,0,0,0,0,0,1,1,1,1,-,-")).error, "odd ids are refused");
const many = Array.from({ length: PREFAB_LIMITS.members + 1 }, (_, i) => member(i + 1, "script", "t" + i));
assert(checkInstance(data(...many)).error, `more than ${PREFAB_LIMITS.members} members are refused`);
assert(checkInstance("v1|1|" + "x".repeat(PREFAB_LIMITS.data)).error, "oversized data is refused");

// ---- put / remove ----
const sent = [], said = [];
const store = new Map();
let everyone;
const placed = {
  list: (w, cat) => [...store.values()].filter((x) => x.cat === cat),
  get: (w, id) => store.get(id) || null,
  put: (w, rec) => { const x = { sx: 1, sy: 1, sz: 1, ...rec }; store.set(x.id, x); return x; },
  drop: (w, id) => store.delete(id),
  meta: (w, key) => (key === "scripts.everyone" ? everyone : undefined),
  ready: async () => {},
};
const world = { id: "w1", owner: "owner-1", official: false, placedLoaded: true };
const servers = new Map([["w1", world]]);
const prefabs = createPrefabs({ servers, placed, rank: (c) => c.rank || 0, send: (ws, m) => said.push(m), broadcast: (w, m) => sent.push(m) });
const sam = { room: "w1", user: "sam", name: "Sam", state: { x: 0, y: 0, z: 0 } };
const ann = { room: "w1", user: "ann", name: "Ann", state: { x: 0, y: 0, z: 0 } };
const guest = { room: "w1", user: "guest-1", guest: true, state: { x: 0, y: 0, z: 0 } };
const put = (c, more = {}) => prefabs.handle(c, { t: "prefab_put", id: "p0000abcd", def: "a0123456789ab", label: "Lamp post", data: data(member(1, "script", "t0000abcd")), x: 1, y: 0, z: 1, ry: 90, ...more });

store.set("t0000abcd", { id: "t0000abcd", cat: "script", owner: "sam" });
put(sam, { sx: 75, sy: 1001 });
assert(store.get("p0000abcd")?.sx === 75 && store.get("p0000abcd").sy === 1000, "prefab roots keep large per-axis scales");
assert(sent.at(-1)?.t === "prefab_inst" && store.get("p0000abcd")?.owner === "sam" && store.get("p0000abcd").kind === "a0123456789ab", "a player places an instance and everyone hears it");
assert(sent.at(-1).inst.data.startsWith("v1|"), "the instance data is shared as is");
put(ann, { label: "Mine now" });
assert(said.at(-1)?.msg.includes("Only the owner") && store.get("p0000abcd").label === "Lamp post", "others can't change it");
put(sam, { x: 400 });
assert(said.at(-1)?.msg.includes("close") && store.get("p0000abcd").x === 1, "moving it far away is refused");
put(sam, { x: 3, label: "Lamp post 2" });
assert(store.get("p0000abcd").x === 3 && store.get("p0000abcd").label === "Lamp post 2" && store.get("p0000abcd").owner === "sam", "the owner moves and renames it, and keeps owning it");
put(sam, { data: data(member(1, "model", "t0000abcd")) });
assert(said.at(-1)?.msg.includes("broken"), "a member must be the kind it really is");
put(guest, { id: "p0000abce" });
assert(said.at(-1)?.msg.includes("Guests") && !store.has("p0000abce"), "guests can't build");
put(sam, { id: "p0000abcf", def: "nope" });
assert(said.at(-1)?.t === "prefab_error" && said.at(-1).id === "p0000abcf" && !store.has("p0000abcf"), "bad prefab ids are refused, naming the instance");
everyone = false;
put(ann, { id: "p0000abd0" });
assert(said.at(-1)?.msg.includes("server owner") && !store.has("p0000abd0"), "the Everyone can build switch applies");
everyone = undefined;
prefabs.handle(ann, { t: "prefab_remove", id: "p0000abcd" });
assert(store.has("p0000abcd") && said.at(-1)?.msg.includes("Only the owner"), "others can't remove it");
prefabs.handle({ ...ann, user: "owner-1" }, { t: "prefab_remove", id: "p0000abcd" });
assert(!store.has("p0000abcd") && sent.at(-1)?.t === "prefab_gone", "the server owner can remove it");
assert(store.has("t0000abcd"), "removing an instance leaves its members to their own modules");
assert(prefabs.handle(sam, { t: "script_place" }) === false, "other messages pass through");
console.log("prefabs.js checks passed");
