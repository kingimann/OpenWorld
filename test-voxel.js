// Local checks for voxel.js: digging steps made by the game (VoxelOp.Write)
// decode the same here, broken ones are refused, the server numbers and
// echoes steps to everyone, refuses far, fast, oversized and claimed digging
// and soil made from nothing, and keeps the list across a reload.
import { decodeOp, createVoxel, digCredit, VOXEL } from "./voxel.js";

const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); process.exit(1); } console.log("ok  ", msg); };

const enc = (kind, mat, size, x, y, z) => {
  const b = Buffer.alloc(16);
  b[0] = kind; b[1] = mat; b.writeUInt16LE(size, 2); b.writeFloatLE(x, 4); b.writeFloatLE(y, 8); b.writeFloatLE(z, 12);
  return b.toString("base64");
};

// Made by the game: VoxelOp.Dig(1.25, 4.5, -2, .32) and VoxelOp.Deposit(3, 4.75, -1.5, .081, 5).
const fromGame = { dig: "AQBAAQAAoD8AAJBAAAAAwA==", deposit: "AgVRAAAAQEAAAJhAAADAvw==" };
const d = decodeOp(fromGame.dig);
assert(!d.error && d.kind === 1 && d.size === 320 && d.x === 1.25 && d.y === 4.5 && d.z === -2, "a dig made in the game decodes");
const p = decodeOp(fromGame.deposit);
assert(!p.error && p.kind === 2 && p.mat === 5 && p.size === 81 && p.x === 3 && p.y === 4.75 && p.z === -1.5, "a deposit made in the game decodes");
assert(decodeOp("hello").error, "text that isn't a step is refused");
assert(decodeOp(enc(3, 0, 100, 0, 0, 0)).error, "an unknown kind is refused");
assert(decodeOp(enc(1, 0, 900, 0, 0, 0)).error, "an oversized scoop is refused");
assert(decodeOp(enc(2, 3, 50, 0, 0, 0)).error, "depositing rock is refused");
assert(decodeOp(enc(1, 0, 300, NaN, 0, 0)).error, "a NaN spot is refused");
assert(decodeOp(enc(1, 0, 300, 3e7, 0, 0)).error, "a spot far out of the world is refused");

// ---- through the handler ----
const records = new Map();
const placed = {
  get: (w, id) => records.get(id) || null,
  list: (w, cat) => [...records.values()].filter((r) => r.cat === cat),
  put: (w, r) => { records.set(r.id, { ...r }); return r; },
  ready: async () => {},
};
const world = { id: "w1", placedLoaded: true, players: new Map(), map: "voxel" };
const servers = new Map([["w1", world]]);
const sent = [], all = [];
const send = (ws, m) => sent.push({ to: ws.id, m });
const broadcast = (w, m) => all.push(m);
const mk = (id, user, x = 0, y = 4.5, z = 0) => ({ id, user, room: "w1", ws: { id }, state: { x, y, z } });
let vox = createVoxel({ servers, send, broadcast, placed });
const a = mk("a", "u1", 1, 4.5, -2), b = mk("b", "u2", 50, 4.5, 50);

vox.handle(a, { t: "vox_op", n: 1, o: fromGame.dig });
assert(all.length === 1 && all[0].q === 1 && all[0].by === "a" && all[0].n === 1 && all[0].o === fromGame.dig, "a dig is numbered and sent to everyone, the sender too");
vox.handle(b, { t: "vox_op", n: 7, o: fromGame.dig });
assert(all.length === 1 && sent.at(-1).m.t === "vox_refused" && sent.at(-1).m.n === 7, "digging far from where the player stands is refused");
vox.handle(a, { t: "vox_op", n: 2, o: fromGame.deposit });
assert(all.length === 2 && all[1].q === 2, "dropping soil that was dug is accepted");
const big = enc(2, 5, 600, 2, 4.5, -2);
vox.handle(a, { t: "vox_op", n: 3, o: big });
assert(all.length === 2 && /no soil/.test(sent.at(-1).m.msg), "dropping more soil than was dug is refused (" + digCredit(.32).toFixed(3) + " m3 per scoop)");

// Rate limit: a burst, then refusals.
const c = mk("c", "u3", 10, 4.5, 10);
let ok = 0;
for (let i = 0; i < 30; i++) { const before = all.length; vox.handle(c, { t: "vox_op", n: 100 + i, o: enc(1, 0, 300, 10, 4.5, 10) }); if (all.length > before) ok++; }
assert(ok === VOXEL.burst, "digging too fast is throttled (" + ok + " of 30 went through)");

// Claims: someone else's claim post protects the ground; your own doesn't stop you.
records.set("claim1", { id: "claim1", cat: "build", kind: "Claim post", owner: "u9", x: -40, y: 4, z: -40, data: "{}" });
const e = mk("e", "u5", -40, 4.5, -40);
vox.handle(e, { t: "vox_op", n: 1, o: enc(1, 0, 300, -40, 4.5, -40) });
assert(/claim/.test(sent.at(-1).m.msg), "digging inside someone else's claim is refused");
const owner = mk("f", "u9", -40, 4.5, -40);
const before = all.length;
vox.handle(owner, { t: "vox_op", n: 1, o: enc(1, 0, 300, -40, 4.5, -40) });
assert(all.length === before + 1, "the claim's owner may dig there");

// Other maps: nothing to dig.
const cityWorld = { id: "w2", placedLoaded: true, players: new Map(), map: "city" };
servers.set("w2", cityWorld);
const g = { ...mk("g", "u7"), room: "w2" };
vox.handle(g, { t: "vox_op", n: 4, o: enc(1, 0, 300, 0, 4.5, 0) });
assert(/nothing to dig/.test(sent.at(-1).m.msg), "a city world refuses digging");

// The list persists: a fresh module (restart) reads it back from the placed store and sends it on hello.
const count = all.at(-1).q;
vox = createVoxel({ servers, send, broadcast, placed });
delete world.voxel;
sent.length = 0;
vox.handle(a, { t: "vox_hello" });
const parts = sent.filter((s) => s.m.t === "vox_world");
const data = Buffer.from(parts.map((s) => s.m.data).join(""), "base64");
assert(parts.length === 1 && parts[0].m.q === count && data.length === count * 16, "a returning player gets the whole list (" + count + " steps)");
assert(data.subarray(0, 16).toString("base64") === fromGame.dig && data.subarray(16, 32).toString("base64") === fromGame.deposit, "in the same order, byte for byte");
vox.handle(a, { t: "vox_op", n: 9, o: enc(1, 0, 300, 1, 4.5, -2) });
assert(all.at(-1).q === count + 1, "numbering carries on after a restart");

// Many steps span several records and several vox_world parts.
const w3 = { id: "w3", placedLoaded: true, players: new Map(), map: "voxel" };
servers.set("w3", w3);
for (let i = 0; i < VOXEL.opsPerRecord + 50; i++) {
  const h = { ...mk("h" + i, "u" + i, 0, 4.5, 0), room: "w3" };
  vox.handle(h, { t: "vox_op", n: 1, o: enc(1, 0, 200, 0, 4.5, 0) });
}
sent.length = 0;
vox.handle({ ...mk("z", "uz"), room: "w3" }, { t: "vox_hello" });
const p3 = sent.filter((s) => s.m.t === "vox_world");
assert(p3.length === 2 && p3[0].m.of === 2 && p3.every((s) => s.m.data.length <= 65536), "a long list comes in parts that fit a placed record");
const recs = [...records.values()].filter((r) => r.cat === "voxel" && r.id.startsWith("vx"));
assert(recs.every((r) => r.data.length <= 65536), "every stored record fits the placed store's limit");
// On a matching server each sender must also advertise square replay.
const box = enc(8, 0, 250, .125, 4.375, -.125);
const trim = enc(8, 0, 125, 0, 4.25, 0);
assert(decodeOp(enc(9, 0, 245, 0, 4, 0)).error, "loader passes are local only");
assert(decodeOp(enc(8, 0, 300, 0, 4, 0)).error && decodeOp(enc(8, 5, 125, 0, 4, 0)).error &&
       decodeOp(enc(8, 0, 250, 0, 4, 0)).error, "square cuts require legal size, material and alignment");
records.clear();
const squareWorld = { id: "square", map: "voxel", placedLoaded: true, players: new Map() };
servers.set(squareWorld.id, squareWorld);
const miner = { ...mk("miner", "miner"), room: squareWorld.id };
const visitor = { ...mk("visitor", "visitor"), room: squareWorld.id };
const squareTest = squareCuts => createVoxel({ servers, send, broadcast, placed, squareCuts });
const hello = { t: "vox_hello", squareCuts: true };
const cut = { t: "vox_op", n: 1, o: box };
vox = squareTest(false);
vox.handle(miner, hello);
assert(!sent.at(-1).m.squareCuts, "legacy rooms advertise circles only");
vox.handle(miner, cut);
assert(sent.at(-1).m.t === "vox_refused" && !squareWorld.voxel.count, "mixed-version room stays compatible");
vox = squareTest(true);
vox.handle(miner, { t: "vox_hello" });
vox.handle(miner, cut);
assert(!squareWorld.voxel.count, "square cuts require the new handshake");
vox.handle(miner, hello);
assert(sent.at(-1).m.squareCuts, "compatible builds negotiate square cuts");
vox.handle(miner, { ...cut, o: enc(8, 0, 125, 9, 4, 0) });
assert(!squareWorld.voxel.count && /far/.test(sent.at(-1).m.msg), "square uses shovel reach");
vox.handle(miner, cut);
assert(all.at(-1).o === box && miner.voxCredit === .125, "broadcast square and limit credit to eight cells");
vox.handle(miner, { ...cut, o: trim });
assert(all.at(-1).o === trim && Math.abs(miner.voxCredit - .141) < 1e-7, "precision cell credit in litres");
vox.handle(miner, { ...cut, o: enc(2, 5, 142, 0, 4, 1) });
assert(squareWorld.voxel.count === 2, "reject excess soil");
delete squareWorld.voxel;
vox.handle(visitor, hello);
assert(sent.at(-1).m.data === Buffer.concat([box,trim].map(v=>Buffer.from(v,"base64"))).toString("base64"),
       "second client receives both shapes after world reload");
console.log("voxel: all checks passed");
