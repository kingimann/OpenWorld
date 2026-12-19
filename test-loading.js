// Local checks for loading.js: settings cleaning, the six layouts, who may edit,
// picture uploads in pieces (stored in several records), the manifest putting
// the loading pictures and music first (content.js), the HTTP route joining the
// pieces, and placed_world never carrying them.
import crypto from "node:crypto";
import { createLoading, cleanConfig, checkPicture, pictureIdOf, pictureBytes, isCustom, STYLES, LOADING_LIMITS, LOADING_CATS } from "./loading.js";
import { createContent } from "./content.js";
import { createPlaced } from "./placed.js";
import { createPerms } from "./perms.js";

const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); process.exit(1); } console.log("ok  ", msg); };

// A JPEG-shaped buffer of a given size and picture size (SOI, APP0, SOF0, filler).
function jpeg(w, h, size) {
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
                            0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([head, crypto.randomBytes(Math.max(0, size - head.length - 2)), Buffer.from([0xff, 0xd9])]);
}

// ---- Settings ----
const blank = cleanConfig(null);
assert(blank.style === "classic" && blank.tips.length === 0 && !isCustom(blank), "no settings = the game's own screen");
assert(STYLES.length === 6 && STYLES.every((s) => cleanConfig({ style: s }).style === s), "six layouts");
const dirty = cleanConfig({ style: "hack", title: "<b>My   place</b>\u0007", tips: ["one", "", "  two  ", ...Array(20).fill("x")], accent: "#ABCDEF", background: "red",
                            message: "Rules:\r\n\r\n\r\n\r\n1. Be nice<script>", slideSeconds: 999, dim: -1, volume: 3, minSeconds: 60, music: "snd:../../etc", logo: "lzzz",
                            pictures: ["l0123456789abcdef", { id: "l0123456789abcdef", caption: "dup" }, "nope"] });
assert(dirty.style === "classic" && dirty.title === "b My place /b", "unknown layout falls back; markup and control characters go");
assert(dirty.tips.length === LOADING_LIMITS.tips && dirty.tips[1] === "two", "tips trimmed, empties dropped, capped at " + LOADING_LIMITS.tips);
assert(dirty.accent === "#abcdef" && dirty.background === "", "colours must be #rrggbb");
assert(dirty.message === "Rules:\n\n1. Be nice script", "message keeps lines but not markup or runs of blank lines");
assert(dirty.slideSeconds === 30 && dirty.dim === 0 && dirty.volume === 1 && dirty.minSeconds === 10, "numbers are clamped");
assert(dirty.music === "" && dirty.logo === "" && dirty.pictures.length === 1, "bad ids go; a picture is listed once");
assert(isCustom({ style: "minimal" }) && isCustom({ title: "Hi" }), "any change makes it custom");

// ---- Pictures ----
assert(checkPicture(jpeg(1920, 1080, 4000)).w === 1920, "reads a JPEG's size");
assert(checkPicture(jpeg(4096, 1080, 4000)).error, "too wide is refused");
assert(checkPicture(jpeg(800, 600, LOADING_LIMITS.pictureBytes + 10)).error, "too many bytes is refused");
assert(checkPicture(Buffer.from("GIF89a" + "x".repeat(40))).error, "only PNG and JPEG");

// ---- A world ----
const said = [];
const send = (ws, m) => said.push({ to: ws.who, ...m });
const placed = createPlaced({ secretCall: null, send, broadcast: () => {}, hidden: [...LOADING_CATS] });
const ws = (who) => ({ who, readyState: 1, OPEN: 1 });
const rank = (c) => (c.role === "moderator" ? 1 : 0);
const owner = { user: "own", name: "Olive", ws: ws("own"), room: "w1" };
const ann = { user: "ann", name: "Ann", ws: ws("ann"), room: "w1", cv: 1 };
const mod = { user: "mod", name: "Mo", ws: ws("mod"), room: "w1", role: "moderator" };
const guest = { user: "g", name: "G", ws: ws("g"), room: "w1", guest: true };
const world = { id: "w1", name: "Olive's place", owner: "own", official: false, players: new Map([["o", owner], ["a", ann]]), banned: new Set(), placedLoaded: true };
const servers = new Map([[world.id, world]]);
createPerms({ placed, send, broadcast: () => {}, rank, outranks: (x, y) => rank(x) > rank(y), servers, notice: () => {}, leaveServer: () => {} });
const loading = createLoading({ servers, send, rank, placed, token: () => "tok" });
assert(loading.mayEdit(owner, world) && loading.mayEdit(mod, world) && !loading.mayEdit(ann, world) && !loading.mayEdit(guest, world), "owner and staff may edit; players and guests may not");

said.length = 0;
loading.handle(ann, { t: "load_set", config: { title: "Mine now" } });
assert(said.some((m) => m.t === "load_error") && loading.config(world).title === "", "a player's change is refused");
said.length = 0;
loading.handle(ann, { t: "load_get" });
const annView = said.find((m) => m.t === "load_config");
assert(annView && annView.edit === false && !annView.pictures && !annView.token, "players get the settings but not the editor lists");

// Upload a 300 KB picture in pieces: it is kept in several records.
const big = jpeg(1920, 1080, 300 * 1024);
const id = pictureIdOf(big);
const b64 = big.toString("base64");
const n = Math.ceil(b64.length / LOADING_LIMITS.pieceChars);
for (let i = 0; i < n; i++) loading.handle(owner, { t: "load_upload", up: "u00aa11bb", i, n, part: b64.slice(i * LOADING_LIMITS.pieceChars, (i + 1) * LOADING_LIMITS.pieceChars) });
said.length = 0;
loading.handle(owner, { t: "load_done", up: "u00aa11bb", name: "Skyline.jpg" });
assert(said.some((m) => m.t === "load_added" && m.id === id), "the picture arrives in " + n + " pieces");
const rec = placed.get(world, id);
assert(rec && rec.cat === "ldef" && placed.list(world, "lpart").length === Math.ceil(b64.length / LOADING_LIMITS.storeChars) - 1, "stored as one record plus pieces under 64 K characters");
assert(rec.data.length <= 60000 && placed.list(world, "lpart").every((r) => r.data.length <= 60000), "no record is over the placed store's limit");
assert(pictureBytes(placed, world, rec).equals(big), "the pieces join back into the same bytes");
const ownerView = said.find((m) => m.t === "load_config" && m.to === "own");
assert(ownerView && ownerView.edit && ownerView.pictures.length === 1 && ownerView.token === "tok", "editors get the picture list and a download token");

// A broken upload.
said.length = 0;
loading.handle(owner, { t: "load_upload", up: "u00aa11cc", i: 0, n: 2, part: "AAAA" });
loading.handle(owner, { t: "load_done", up: "u00aa11cc", name: "half" });
assert(said.some((m) => m.t === "load_error"), "a picture with missing pieces is refused");

// A sound for the music, then the settings.
const snd = crypto.randomBytes(400);
const sid = "s" + crypto.createHash("sha256").update(snd).digest("hex").slice(0, 16);
placed.put(world, { id: sid, cat: "sdef", label: "Theme", data: snd.toString("base64") });
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), crypto.randomBytes(200)]);
placed.put(world, { id: "i" + crypto.createHash("sha256").update(png).digest("hex").slice(0, 16), cat: "tdef", label: "Brick", data: png.toString("base64") });
said.length = 0;
loading.handle(owner, { t: "load_set", config: { style: "slideshow", title: "Olive's", tips: ["Be nice"], pictures: [{ id, caption: "The city" }, "l0000000000000000"], music: sid, minSeconds: 2 } });
const cfg = loading.config(world);
assert(cfg.style === "slideshow" && cfg.pictures.length === 1 && cfg.pictures[0].caption === "The city", "settings saved; a picture the server doesn't have is left out");
assert(cfg.music === "snd:" + sid && placed.get(world, "m:loading").data.includes("snd:" + sid), "music is named snd:<id> so imports.js keeps the sound");
assert(said.filter((m) => m.t === "load_config").length === 2, "everyone in the server hears the change");

// ---- Content: the manifest and the download route ----
const finished = [];
const content = createContent({ servers, send, rank, placed, finish: (c, w) => finished.push(c), loadingOf: (w) => loading.forManifest(w) });
const man = content.manifest(world);
assert(man.items[0].id === id && man.items[0].cat === "ldef" && man.items[0].bytes === big.length, "the loading picture comes first");
assert(man.items[1].id === sid, "then the loading music");
assert(man.loading && man.loading.style === "slideshow", "the manifest carries the settings");
said.length = 0;
content.hold(ann, world, {});
await new Promise((r) => setTimeout(r, 10));
const sent = said.find((m) => m.t === "content_manifest");
assert(sent && sent.loading && sent.loading.title === "Olive's", "content_manifest has the loading screen");

const token = content.tokenFor(ann, world);
const got = await new Promise((done) => {
  const chunks = [];
  const res = { writeHead(code, h) { this.code = code; this.h = h; }, end(b) { if (b) chunks.push(b); done({ code: this.code, body: Buffer.concat(chunks) }); } };
  content.route({ url: `/content/w1/${id}?t=${encodeURIComponent(token)}`, method: "GET", headers: {} }, res);
});
assert(got.code === 200 && got.body.equals(big), "the download route joins the pieces");

// A server with a custom screen but nothing else to download still sends the manifest.
const w2 = { id: "w2", name: "Plain", owner: "own", official: false, players: new Map(), banned: new Set(), placedLoaded: true };
servers.set(w2.id, w2);
said.length = 0;
const ben = { user: "ben", name: "Ben", ws: ws("ben"), cv: 1 };
content.hold(ben, w2, {});
await new Promise((r) => setTimeout(r, 10));
assert(!said.some((m) => m.t === "content_manifest") && finished.includes(ben), "no custom screen, no content: straight in");
loading.set(w2, { style: "minimal", title: "Plain" });
said.length = 0;
const cat = { user: "cat", name: "Cat", ws: ws("cat"), cv: 1 };
content.hold(cat, w2, {});
await new Promise((r) => setTimeout(r, 10));
const m2 = said.find((m) => m.t === "content_manifest");
assert(m2 && m2.items.length === 0 && m2.loading.style === "minimal", "a custom screen with no content still shows (empty manifest)");

// ---- The snapshot never carries the pictures ----
said.length = 0;
placed.snapshot(ann, world);
const snap = said.find((m) => m.t === "placed_world");
assert(snap && !snap.items.some((r) => r.cat === "ldef" || r.cat === "lpart"), "placed_world leaves loading pictures out");

// ---- Removing ----
said.length = 0;
loading.handle(owner, { t: "load_drop", id });
assert(!placed.get(world, id) && placed.list(world, "lpart").length === 0 && loading.config(world).pictures.length === 0, "removing a picture removes its pieces and takes it off the screen");
loading.handle(mod, { t: "load_reset" });
assert(!isCustom(loading.config(world)), "reset goes back to the game's own screen");

console.log("loading: all checks passed");
