// Local checks for materials.js: the byte checks agree with the game
// (fixtures below were written by the game's MaterialDef / PaintDef code),
// image header checks, and the look / image rules with a stand-in placed store.
import { checkMaterial, checkTexture, checkPaint, checkLook, checkImage, imageIdOf, createMaterials, MATERIAL_LIMITS } from "./materials.js";

const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); process.exit(1); } console.log("ok  ", msg); };

// From the game (MaterialDef.ToBytes / ToText, TextureDef.ToText, PaintDef.ToText).
const MAT = "AQpPYWsgcGxhbmtzyLSW/xpm/2QAQAMyAMgABv9kAJnMTAIqAJY8KMjIvgGABkAzM4BmZg==";
const IMG_MAT = "MAQNQaWPIxLz/AEwAAAAAAGQAZAAAAAAAgP8ACAAA5ubmWlpaAYAAEWkwMTIzNDU2Nzg5YWJjZGVm";
const GLASS = "MAQVHbGFzc9Lm8EYATAAAAAAAZABkAAAAAACA/wAA";
const TEX = "TAQEHAAECAwQFBgGABTOZgDMA";
const PAINT = "PAQIAAgoUHsgzsgAAAgCaGTMzAICZmQIAFBQU/zOyQAYRaTAxMjM0NTY3ODlhYmNkZWYBAACAAIA=";
const IMAGE_ID = "i0123456789abcdef";

// ---- materials ----
let r = checkMaterial(Buffer.from(MAT, "base64"));
assert(r.ok && r.name === "Oak planks" && r.image === null, "a game material with a brick texture passes");
r = checkMaterial(Buffer.from(IMG_MAT.slice(1), "base64"));
assert(r.ok && r.image === IMAGE_ID, "a material using an uploaded image names the image");
assert(checkMaterial(Buffer.from(GLASS.slice(1), "base64")).ok, "a see-through material passes");
const bad = Buffer.from(MAT, "base64");
assert(checkMaterial(bad.subarray(0, bad.length - 1)).error, "a cut-short material is refused");
assert(checkMaterial(Buffer.concat([bad, Buffer.from([0])])).error, "extra bytes are refused");
const v2 = Buffer.from(bad); v2[0] = 2;
assert(checkMaterial(v2).error, "an unknown version is refused");
const badName = Buffer.from(bad); badName[2] = 0x3c;   // "<"
assert(checkMaterial(badName).error, "names with < > \" \\ are refused");

// ---- textures ----
assert(checkTexture(TEX).ok, "texture text from the game passes");
assert(checkTexture(IMAGE_ID).ok && checkTexture(IMAGE_ID).image === IMAGE_ID, "a bare image id is a texture");
assert(checkTexture("T" + "A".repeat(80)).error, "texture text over 64 characters is refused");
assert(checkTexture("Tnot base64!").error && checkTexture("Xabc").error, "broken texture text is refused");

// ---- newer texture kinds and the exact-colours flag ----
const texBytes = Buffer.from(TEX.slice(1), "base64");
for (const k of [9, 10, 11, 12]) {
  const t = Buffer.from(texBytes); t[1] = k;
  assert(checkTexture("T" + t.toString("base64")).ok, `texture kind ${k} (hexagons, weave, plates, cobbles) passes`);
}
const t13 = Buffer.from(texBytes); t13[1] = 13;
assert(checkTexture("T" + t13.toString("base64")).error, "an unknown texture kind is refused");
// Flags byte sits after version, name, 6 colour/surface bytes and 4 emission bytes.
const flagAt = 1 + 1 + bad[1] + 10;
const exact = Buffer.from(bad); exact[flagAt] |= 4;
assert(checkMaterial(exact).ok, "the keep-exact-colours flag passes");
const badFlag = Buffer.from(bad); badFlag[flagAt] |= 8;
assert(checkMaterial(badFlag).error, "unknown material flags are refused");

// ---- paint ----
r = checkPaint(Buffer.from(PAINT.slice(1), "base64"));
assert(r.ok && r.images.length === 1 && r.images[0] === IMAGE_ID, "game paint with a brush stroke and an image stamp passes");
const tooMuch = Buffer.alloc(2 + 12 + 2 + 4 * (MATERIAL_LIMITS.points + 1));
tooMuch[0] = 1; tooMuch[1] = 1; tooMuch.writeUInt16LE(MATERIAL_LIMITS.points + 1, 14);
assert(checkPaint(tooMuch).error, `more than ${MATERIAL_LIMITS.points} paint points are refused`);

// ---- looks ----
const look = (s, p = "") => JSON.stringify({ v: 1, s, p });
r = checkLook(look([{ i: -1, m: "M" + MAT }]));
assert(r.data && r.images.length === 0, "a look with one material for every slot passes");
r = checkLook(look([{ i: 0, m: IMG_MAT }, { i: 1, m: GLASS }], PAINT));
assert(r.data && r.images.length === 2, "a look lists the images its materials and stamps use");
assert(checkLook(look([{ i: 0, m: GLASS }, { i: 0, m: GLASS }])).error, "a slot can't be given twice");
assert(checkLook(look([{ i: 16, m: GLASS }])).error, "slots stop at 15");
assert(checkLook(look([])).error, "an empty look is refused");
assert(checkLook("x".repeat(MATERIAL_LIMITS.lookChars + 1)).error, "an oversized look is refused");
r = checkLook(JSON.stringify({ v: 1, s: [{ i: 0, m: GLASS, extra: "<script>" }], p: "", junk: 1 }));
assert(r.data && !r.data.includes("script") && !r.data.includes("junk"), "unknown fields are dropped");

// ---- images ----
function png(w, h) {
  const b = Buffer.alloc(40);
  b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(0x0d0a1a0a, 4); b.writeUInt32BE(13, 8); b.write("IHDR", 12, "latin1");
  b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
}
function jpeg(w, h) {
  // SOI, APP0 (16 bytes), SOF0 with height/width, EOI
  const app = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app, sof, Buffer.from([0xff, 0xd9])]);
}
assert(checkImage(png(256, 128)).type === "png", "a 256 x 128 PNG passes");
assert(checkImage(png(257, 10)).error, "a PNG wider than 256 is refused");
assert(checkImage(jpeg(100, 200)).type === "jpeg" && checkImage(jpeg(100, 200)).h === 200, "a JPEG's size is read from its frame header");
assert(checkImage(jpeg(300, 20)).error, "a JPEG wider than 256 is refused");
assert(checkImage(Buffer.from("GIF89a" + "x".repeat(40))).error, "GIFs and other formats are refused");
assert(checkImage(Buffer.concat([png(10, 10), Buffer.alloc(MATERIAL_LIMITS.imageBytes)])).error, "images over 48 KB are refused");

// ---- look and image rules ----
const sent = [], said = [];
const store = new Map();
const locks = new Map();
const placed = {
  list: (w, cat) => [...store.values()].filter((x) => x.cat === cat),
  get: (w, id) => store.get(id) || null,
  put: (w, rec) => { const x = { sx: 1, sy: 1, sz: 1, ...rec }; store.set(x.id, x); return x; },
  drop: (w, id) => store.delete(id),
  meta: () => undefined,
  ready: async () => {},
  lockedFor: (w, id, c) => { const l = locks.get(id); return l && l.client !== c ? l : null; },
};
const world = { id: "w1", owner: "owner-1", official: false, placedLoaded: true };
const servers = new Map([["w1", world]]);
const mats = createMaterials({ servers, placed, rank: (c) => c.rank || 0, send: (ws, m) => said.push(m), broadcast: (w, m) => sent.push(m) });
const sam = { room: "w1", user: "sam", name: "Sam" };
const ann = { room: "w1", user: "ann", name: "Ann" };
const owner = { room: "w1", user: "owner-1", name: "Olly" };
const guest = { room: "w1", user: "g", guest: true };
store.set("s00000001", { id: "s00000001", cat: "script", owner: "sam", ownerName: "Sam", x: 1, y: 2, z: 3 });

const good = look([{ i: -1, m: "M" + MAT }]);
mats.handle(sam, { t: "look_set", target: "s00000001", data: good });
assert(sent.at(-1)?.t === "look" && store.get("ks00000001")?.kind === "s00000001", "the owner sets a look and everyone hears it");
mats.handle(ann, { t: "look_set", target: "s00000001", data: look([{ i: -1, m: GLASS }]) });
assert(said.at(-2)?.t === "look_error" && said.at(-1)?.t === "look" && said.at(-1).data === store.get("ks00000001").data, "others are refused and get the real look back");
mats.handle(guest, { t: "look_set", target: "s00000001", data: good });
assert(said.at(-2)?.t === "look_error", "guests can't change looks");
mats.handle(owner, { t: "look_set", target: "s00000001", data: look([{ i: -1, m: GLASS }]) });
assert(sent.at(-1)?.t === "look" && store.get("ks00000001").data.includes(GLASS), "the server owner may change any look");
locks.set("s00000001", { client: ann, name: "Ann" });
mats.handle(sam, { t: "look_set", target: "s00000001", data: good });
assert(said.at(-2)?.msg?.includes("Ann is editing"), "no changes while someone else holds the edit lock");
locks.clear();
mats.handle(sam, { t: "look_set", target: "nope", data: good });
assert(said.at(-2)?.msg === "That object is gone.", "looks need an object");
mats.handle(sam, { t: "look_set", target: "ks00000001", data: good });
assert(said.at(-2)?.msg === "That object is gone.", "a look can't have a look");
mats.handle(sam, { t: "look_set", target: "s00000001", data: look([{ i: 0, m: IMG_MAT }]) });
assert(said.at(-2)?.msg?.includes("didn't finish uploading"), "a look can only use images the server has");

// Image upload in pieces
const pic = png(64, 64);
const b64 = pic.toString("base64");
mats.handle(sam, { t: "img_upload", up: "u0011223344", i: 0, n: 2, part: b64.slice(0, 20) });
mats.handle(sam, { t: "img_upload", up: "u0011223344", i: 1, n: 2, part: b64.slice(20) });
mats.handle(sam, { t: "img_done", up: "u0011223344", id: imageIdOf(pic), name: "My <pic>" });
const id = imageIdOf(pic);
assert(sent.at(-1)?.t === "img_def" && sent.at(-1).id === id && store.get(id)?.label === "My pic", "an image uploads in pieces, is checked and shared");
mats.handle(guest, { t: "img_upload", up: "u0011223355", i: 0, n: 1, part: b64 });
mats.handle(guest, { t: "img_done", up: "u0011223355" });
assert(said.at(-1)?.t === "look_error", "guests can't add images");
// The id is inside base64; rebuild the material text with the real id instead.
const raw = Buffer.from(IMG_MAT.slice(1), "base64");
const at = raw.indexOf(Buffer.from(IMAGE_ID));
Buffer.from(id).copy(raw, at);
mats.handle(sam, { t: "look_set", target: "s00000001", data: look([{ i: 0, m: "M" + raw.toString("base64") }]) });
assert(sent.at(-1)?.t === "look" && store.get("ks00000001").data.includes(raw.toString("base64")), "a look using an uploaded image passes");

// Clear, and tidy when the object goes
mats.handle(ann, { t: "look_clear", target: "s00000001" });
assert(store.has("ks00000001"), "others can't clear a look");
mats.handle(sam, { t: "look_clear", target: "s00000001" });
assert(!store.has("ks00000001") && sent.at(-1)?.t === "look_gone", "the owner clears a look");
mats.handle(sam, { t: "look_set", target: "s00000001", data: good });
store.delete("s00000001");
mats.tidy(world);
assert(!store.has("ks00000001") && sent.at(-1)?.t === "look_gone", "looks go when their object is removed");

console.log("all materials checks passed");
