// Local checks for models.js: the shape check agrees with the game's encoder
// (the fixture below was made by ModelData.Encode in Assets/Studio/Modeler),
// shape ids match the game's, and broken or oversized shapes are refused.
import { checkModel, defIdOf, MODEL_LIMITS } from "./models.js";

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
console.log("models: all checks passed");
