// Local checks for models.js: the shape check agrees with the game's encoder
// (the fixture below was made by ModelData.Encode in Assets/Studio/Modeler),
// shape ids match the game's, and broken or oversized shapes are refused.
import { createModels, checkModel, defIdOf, MODEL_LIMITS } from "./models.js";

const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); process.exit(1); } console.log("ok  ", msg); };
const fixture = {"text":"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","id":"dad43ac64f88260c9","faces":164,"verts":156};

const r = checkModel(fixture.text);
assert(!r.error && r.faces === fixture.faces && r.verts === fixture.verts && r.name === "Test chair", "a model made in the game passes the check");
assert(defIdOf(fixture.text) === fixture.id, "the shape id matches the game's");

const bytes = Buffer.from(fixture.text.slice(2), "base64");
const again = (b) => "m1" + b.toString("base64");
assert(/isn't a model/.test(checkModel("hello").error), "text that isn't a model is refused");
assert(/broken/.test(checkModel(again(bytes.subarray(0, bytes.length - 3))).error), "a cut-off model is refused");
assert(/broken/.test(checkModel(again(Buffer.concat([bytes, Buffer.from([0])]))).error), "extra bytes are refused");
const badName = Buffer.from(bytes); badName[2] = 0x3c;   // "<" in the model's name
assert(/broken/.test(checkModel(again(badName)).error), "rich text in a name is refused");
const v2 = Buffer.from(bytes); v2[0] = 4;
assert(/different game version/.test(checkModel(again(v2)).error), "a newer format is refused politely");
assert(/too big/.test(checkModel("m1" + "A".repeat(MODEL_LIMITS.chars)).error), "oversized text is refused");

// One part whose face points at a vertex that doesn't exist.
const tiny = Buffer.from([1, 1, 0x41, 1, 200, 200, 200, 60, 0, 0, 1, 0, 0, 3, 0, 1, 0,
  0, 0, 0, 0, 0, 0,  0, 8, 0, 0, 0, 0,  0, 0, 0, 0, 0, 8,
  3, 0, 0, 1, 0, 9, 0, 0]);
assert(/broken/.test(checkModel(again(tiny)).error), "a face with a missing corner is refused");
tiny[tiny.length - 3] = 2;
assert(!checkModel(again(tiny)).error, "the same triangle with real corners passes");
// Version 2: the same triangle with one advanced material after the parts.
const v2tri = Buffer.concat([Buffer.from([2]), tiny.subarray(1), Buffer.from([1, 0, 3, 0, 7, 7, 7])]);
assert(/advanced materials/.test(checkModel(again(v2tri)).error), "advanced materials are refused when the server can't check them");
assert(!checkModel(again(v2tri), { checkMaterial: (b) => (b.length === 3 ? { ok: true, image: null } : { error: "bad" }) }).error, "advanced materials pass when they check out");
assert(/material in that model is broken/.test(checkModel(again(v2tri), { checkMaterial: () => ({ error: "bad colour" }) }).error), "a broken advanced material is refused");
const r2 = checkModel(again(v2tri), { checkMaterial: () => ({ ok: true, image: "i0123456789abcdef" }) });
assert(r2.images.length === 1, "pictures a material needs are reported so the server can require them");
// Version 3: texture mapping per part (no advanced materials needed).
const uvEntry = (part, proj, su, sv, ou, ov, rot) => { const b = Buffer.alloc(12); b[0] = part; b[1] = proj; b.writeInt16LE(su, 2); b.writeInt16LE(sv, 4); b.writeInt16LE(ou, 6); b.writeInt16LE(ov, 8); b.writeUInt16LE(rot, 10); return b; };
const v3 = (entries, mats = Buffer.from([0])) => Buffer.concat([Buffer.from([3]), tiny.subarray(1), mats, Buffer.from([entries.length]), ...entries]);
assert(!checkModel(again(v3([uvEntry(0, 4, 150, -100, 250, 0, 9000)]))).error, "texture mapping passes without a material checker");
assert(/broken/.test(checkModel(again(v3([uvEntry(1, 0, 100, 100, 0, 0, 0)]))).error), "mapping for a part that doesn't exist is refused");
assert(/broken/.test(checkModel(again(v3([uvEntry(0, 7, 100, 100, 0, 0, 0)]))).error), "an unknown projection is refused");
assert(/broken/.test(checkModel(again(v3([uvEntry(0, 0, 0, 100, 0, 0, 0)]))).error), "a zero texture scale is refused");
assert(/broken/.test(checkModel(again(v3([uvEntry(0, 0, 100, 100, 0, 0, 36000)]))).error), "a turn of 360 degrees or more is refused");
assert(/broken/.test(checkModel(again(v3([]))).error), "version 3 without any mapping is refused");
assert(/broken/.test(checkModel(again(v3([uvEntry(0, 0, 100, 100, 0, 0, 0), uvEntry(0, 0, 100, 100, 0, 0, 0)]))).error), "the same part mapped twice is refused");
assert(/advanced materials/.test(checkModel(again(v3([uvEntry(0, 0, 100, 100, 0, 0, 0)], Buffer.from([1, 0, 3, 0, 7, 7, 7])))).error), "version 3 materials still need the checker");
assert(!checkModel(again(v3([uvEntry(0, 0, 100, 100, 0, 0, 0)], Buffer.from([1, 0, 3, 0, 7, 7, 7]))), { checkMaterial: () => ({ ok: true, image: null }) }).error, "version 3 with materials and mapping passes");

// A model's instance scale is separate from the vertex limits of its shared shape.
const store = new Map([[fixture.id, { id: fixture.id, cat: "mdef", label: "Test chair", data: fixture.text }]]);
const placed = {
  get: (w, id) => store.get(id),
  list: (w, cat) => [...store.values()].filter((r) => r.cat === cat),
  put: (w, rec) => { store.set(rec.id, rec); return rec; }
};
const sent = [];
const models = createModels({ servers: new Map([["w", { placedLoaded: true }]]), placed, rank: () => 1,
  send: (ws, m) => { throw new Error(m.msg); }, broadcast: (w, m) => sent.push(m) });
const builder = { room: "w", user: "sam", state: { x: 0, y: 0, z: 0 } };
const pose = { id: "m00000001", x: 1, y: 0, z: 1 };
models.handle(builder, { t: "model_place", ...pose, def: fixture.id, sx: 1000, sy: 12.25, sz: 0.01 });
assert(sent.at(-1)?.thing.sx === 1000 && sent.at(-1).thing.sy === 12.25 && sent.at(-1).thing.sz === 0.1, "the placed model shares all three scales");
models.handle(builder, { t: "model_update", ...pose, sx: 32, sz: 1001 });
const resized = store.get(pose.id);
assert(resized.sx === 32 && resized.sy === 12.25 && resized.sz === 1000 && sent.at(-1).thing.sz === 1000, "model edits keep untouched axes and limit new ones");
// A builder may use StudioPrimitives in a fresh room. A custom mesh named
// "Cube" still needs permission, even if the client claims the stock id.
{
  const stock = "m1AQRDdWJlAcfCuEAAAAEEQ3ViZQAIAAYAAPwAAAD8AAQAAAD8APwACAD8AAQACAD8APwAAAAEAAQAAAAEAPwACAAEAAQACAAEBAAAAQAFAAQAAAQCAAYABwADAAAEAAACAAMAAQAABAQABQAHAAYAAAQAAAQABgACAAAEAQADAAcABQAA";
  const modified = Buffer.from(stock.slice(2), "base64");
  modified[modified[1] + 3] ^= 1; // change the first material's red byte
  const altered = again(modified);
  assert(checkModel(altered).name === "Cube", "the altered fixture is a valid Cube model");
  const { createPlaced } = await import("./placed.js");
  const room = { id: "fresh", placedLoaded: true, owner: "owner" };
  const store = createPlaced({});
  const answer = [];
  let allow = false;
  const api = createModels({ servers: new Map([[room.id, room]]), placed: store, rank: () => 0,
    send: (_, m) => answer.push(m), broadcast: (_, m) => answer.push(m), mayImport: () => allow });
  const c = { user: "builder", room: room.id };
  function add(id, part) {
    api.handle(c, { t: "model_upload", up: "u0000000001", i: 0, n: 1, part });
    api.handle(c, { t: "model_place", id, up: "u0000000001", def: defIdOf(stock), label: "Cube", x: 1, y: 0, z: 1 });
  }
  add("m12345678", stock);
  assert(store.get(room, "m12345678")?.kind === defIdOf(stock), "stock cube needs build only on first placement");
  add("m12345679", altered);
  assert(!store.get(room, "m12345679") && !store.get(room, defIdOf(altered)) && answer.at(-1)?.t === "model_error", "a changed stock asset requires import permission");
  allow = true;
  add("m12345680", altered);
  assert(store.get(room, "m12345680")?.kind === defIdOf(altered), "an authorized import still works");
}
console.log("models: all checks passed");

// Simulate both the original SQL 100x clamp and a migrated database.
// Flush and read through a new instance without touching a user's map.
const { createPlaced } = await import("./placed.js");
for (const cap of [100, 1000]) {
  const rows = new Map();
  const secretCall = async (method, body) => {
    if (method === "load_placed") return [...rows.values()];
    if (method !== "save_placed") throw new Error(method);
    for (const r of body.p_items) {
      if (Buffer.byteLength(r.state) > 16384) throw new Error("State too long");
      rows.set(r.id, { ...r, sx: Math.min(cap, r.sx), sy: Math.min(cap, r.sy), sz: Math.min(cap, r.sz) });
    }
  };
  const world = { id: "scale", name: "Test" };
  const first = createPlaced({ secretCall });
  await first.ready(world);
  const state = "雪".repeat(4096);
  const data = "x".repeat(65536);
  const tag = "@ow-scale-v1:900,0,0:ordinary text";
  first.put(world, { id: "large", cat: "model", sx: 1000, sy: 100.001, sz: .1, state, data });
  first.put(world, { id: "small", cat: "script", sx: 100, state: tag });
  first.put(world, { id: "normal", cat: "script", sx: 2, state: "normal" });
  await first.flushAll();
  assert(first.get(world, "large").state === state && rows.get("normal").state === "normal", "storage encoding stays off the wire");
  const reload = createPlaced({ secretCall });
  const fresh = { ...world, placed: null, placedLoaded: false };
  await reload.ready(fresh);
  const restored = reload.get(fresh,"large");
  assert(restored.sx === 1000 && restored.sy === 100.001 && restored.sz === .1 && restored.state === state && restored.data === data, "all axes and full payload after restart with cap "+cap);
  assert(reload.get(fresh, "small").state === tag && reload.get(fresh,"small").sx === 100, "ordinary state cannot be mistaken for a saved scale");
  reload.put(fresh, { ...restored, sx: 2, sy: 1 });
  await reload.flushAll();
  assert(rows.get("large").state === state && rows.get("large").sx === 2, "shrinking clears the extra scale");
}
