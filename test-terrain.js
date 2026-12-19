// Local checks for terrain.js: tiles made by the game's encoder
// (TerrainTile.Encode in Assets/Studio/Create/Terrain) decode the same here,
// broken tiles are refused, edits are found point by point, and only players
// authorized on a claim (or staff / the server owner) may shape the ground.
import { decode, changes, parseId, createTerrain, TERRAIN } from "./terrain.js";

const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); process.exit(1); } console.log("ok  ", msg); };

// Heights k%3000 on every 7th point, paint k%9 on every 11th, and two plants.
const big = "t1AQAOBwANDgANFQANHAANIwANKgANMQANOAANPwANRgANTQANVAANWwANYgANaQANcAANdwANfgANhQANjAANkwANmgANoQANqAANrwANtgANvQANxAANywAN0gAN2QAN4AAN5wAN7gAN9QAN/AANAwEADAoBAAwRAQAMGAEADB8BAAwmAQAMLQEADDQBAAw7AQAMQgEADEkBAAxQAQAMVwEADF4BAAxlAQAMbAEADHMBAAx6AQAMgQEADIgBAAyPAQAMlgEADJ0BAAykAQAMqwEADLIBAAy5AQAMwAEADMcBAAzOAQAM1QEADNwBAAzjAQAM6gEADPEBAAz4AQAM/wEADAYCAAwNAgAMFAIADBsCAAwiAgAMKQIADDACAAw3AgAMPgIADEUCAAxMAgAMUwIADFoCAAxhAgAMaAIADG8CAAx2AgAMfQIADIQCAAyLAgAMkgIADJkCAAygAgAMpwIADK4CAAy1AgAMvAIADMMCAAzKAgAM0QIADNgCAAzfAgAM5gIADO0CAAz0AgAM+wIADAIDAAwJAwAMEAMADBcDAAweAwAMJQMADCwDAAwzAwAMOgMADEEDAAxIAwAMTwMADFYDAAxdAwAMZAMADGsDAAxyAwAMeQMADIADAAyHAwAMjgMADJUDAAycAwAMowMADKoDAAyxAwAMuAMADL8DAAzGAwAMzQMADNQDAAzbAwAM4gMADOkDAAzwAwAM9wMADP4DAAwFBAAMDAQADBMEAAwaBAAMIQQADCgEAAwvBAAMNgQADD0EABECAAoEAAoGAAoIAAoBAAoDAAoFAAoHABUCAAoEAAoGAAoIAAoBAAoDAAoFAAoHABUCAAoEAAoGAAoIAAoBAAoDAAoFAAoHABUCAAoEAAoGAAoIAAoBAAoDAAoFAAoHABUCAAoEAAoGAAoIAAoBAAoDAAoFAAoHABUCAAoEAAoGAAoIAAoBAAoDAAoFAAoHABUCAAoEAAoGAAoIAAoBAAoDAAoFAAoHABUCAAoEAAoGAAoIAAoBAAoDAAoFAAoHABUCAAoEAAoGAAoIAAoBAAoDAAoFAAoHABUCAAoEAAoGAAoIAAoBAAoDAAoFAAoHABUCAAoEAAoGAAoIAAoBAAoDAAoFAAoHAAoCAAEKyECABf8AAw==";
// One raised point (row 5, column 4: 1.5 m), sand at the corner, one bush in the middle.
const small = "t1AQD/AFOWAP8A/wD/AP8A/wD/AP8ANgMA/wD/AP8A/wBEAQKAgAEC";

const b = decode(big);
assert(!b.error, "a busy tile made in the game decodes");
let same = true;
for (let k = 0; k < TERRAIN.points; k++) {
  if (b.height[k] !== (k % 7 === 0 ? k % 3000 : 0)) same = false;
  if (b.paint[k] !== (k % 11 === 0 ? k % 9 : 0)) same = false;
}
assert(same, "its heights and paint match the game's");
assert(b.plants.length === 2 && b.plants[0].z === 200 && b.plants[1].kind === 5 && b.plants[1].x === 255, "its foliage matches the game's");
const s = decode(small);
assert(!s.error && s.height[33 * 5 + 4] === 150 && s.paint[0] === 3 && s.plants[0].kind === 2, "a small tile decodes");
assert(small.length < 80, "a lightly shaped tile is a few dozen characters (" + small.length + ")");

const bytes = Buffer.from(small.slice(2), "base64");
const again = (x) => "t1" + Buffer.from(x).toString("base64");
assert(decode("hello").error, "text that isn't ground is refused");
assert(decode(again(bytes.subarray(0, bytes.length - 2))).error, "a cut-off tile is refused");
assert(decode(again(Buffer.concat([bytes, Buffer.from([7])]))).error, "extra bytes are refused");
const v2 = Buffer.from(bytes); v2[0] = 2;
assert(/different game version/.test(decode(again(v2)).error), "a newer format is refused politely");
const badKind = Buffer.from(bytes); badKind[badKind.length - 5] = 9;
assert(decode(again(badKind)).error, "an unknown foliage kind is refused");
assert(decode("t1" + "A".repeat(TERRAIN.chars)).error, "oversized text is refused");

assert(parseId("tr-3_12")?.tx === -3 && parseId("tr-3_12")?.tz === 12 && !parseId("tr1_2x") && !parseId("t1_2"), "tile ids parse strictly");

const ch = changes(0, 0, null, s);
assert(ch.length === 3 && ch.some((p) => p.x === 2 && p.z === 2.5) && ch.some((p) => p.x === 0 && p.z === 0), "changes are found point by point (" + ch.length + ")");
assert(changes(0, 0, s, decode(small)).length === 0, "an unchanged tile has no changes");

// ---- permissions, through the message handler ----
const records = new Map();
const placed = {
  get: (w, id) => records.get(id) || null,
  list: (w, cat) => [...records.values()].filter((r) => r.cat === cat),
  put: (w, r) => { const c = { sx: 1, sy: 1, sz: 1, ...r }; records.set(r.id, c); return c; },
  drop: (w, id) => records.delete(id),
  ready: async () => {},
};
const sent = [], cast = [];
const world = { id: "w", owner: "boss", placedLoaded: true, players: new Map() };
const terrain = createTerrain({ servers: new Map([["w", world]]), send: (ws, m) => sent.push({ who: ws, m }), broadcast: (w, m) => cast.push(m),
                                rank: (c) => (c.role === "moderator" ? 1 : 0), placed });
const player = (user, extra = {}) => ({ user, name: user, room: "w", ws: user, state: { x: 8, y: 0, z: 8 }, ...extra });
const last = (who) => sent.filter((e) => e.who === who).at(-1)?.m;

terrain.handle(player("amy"), { t: "terrain_set", id: "tr0_0", y: 0, data: small });
assert(last("amy")?.t === "terrain_tile" || last("amy")?.t === "terrain_gone", "outside any claim a player is refused and told the stored tile");
assert(!records.has("tr0_0"), "nothing is stored for the refused edit");

terrain.handle(player("guest1", { guest: true }), { t: "terrain_set", id: "tr0_0", y: 0, data: small });
assert(/Guests/.test(sent.filter((e) => e.who === "guest1")[0].m.msg), "guests are refused");

records.set("c1", { id: "c1", cat: "build", kind: "Claim post", owner: "amy", x: 4, y: 0, z: 4, data: JSON.stringify({ auth: ["amy", "ben"] }) });
terrain.handle(player("amy"), { t: "terrain_set", id: "tr0_0", y: 0, data: small });
assert(records.get("tr0_0")?.cat === "terrain" && records.get("tr0_0").owner === "amy", "inside her claim the owner may shape the ground");
assert(cast.at(-1)?.t === "terrain_tile", "others hear about it");

terrain.handle(player("cat"), { t: "terrain_set", id: "tr0_0", y: 0, data: big });
assert(records.get("tr0_0").data === small, "a player not authorized on the claim is refused");
terrain.handle(player("ben"), { t: "terrain_set", id: "tr0_0", y: 0, data: terrain.emptyText() });
assert(!records.has("tr0_0") && cast.at(-1)?.t === "terrain_gone", "an authorized friend may clear it, and an empty tile is dropped");

// Far from the claim (tile 5,5 is 80+ m away): only staff or the server owner.
terrain.handle(player("amy", { state: { x: 88, y: 0, z: 88 } }), { t: "terrain_set", id: "tr5_5", y: 0, data: small });
assert(!records.has("tr5_5"), "outside the claim she is refused");
terrain.handle(player("boss", { state: { x: 88, y: 0, z: 88 } }), { t: "terrain_set", id: "tr5_5", y: 0, data: small });
assert(records.has("tr5_5"), "the server owner may shape anywhere");
terrain.handle(player("mod", { role: "moderator", state: { x: 88, y: 0, z: 88 } }), { t: "terrain_set", id: "tr5_6", y: 0, data: small });
assert(records.has("tr5_6"), "staff may shape anywhere");
terrain.handle(player("boss", { state: { x: 400, y: 0, z: 400 } }), { t: "terrain_set", id: "tr5_7", y: 0, data: small });
assert(!records.has("tr5_7"), "but only close to where they stand");
console.log("terrain: all checks passed");
