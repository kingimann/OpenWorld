// Local checks for imports.js: sound checks (checkSound) and the upload rules
// with a stand-in placed store.
import { checkSound, createImports, soundIdOf, SOUND_LIMITS } from "./imports.js";

const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); process.exit(1); } console.log("ok  ", msg); };

const sound = (samples = 16000, rate = 16000, version = 1) => {
  const b = Buffer.alloc(10 + Math.ceil(samples / 2));
  b[0] = version; b.writeUInt16LE(rate, 1); b.writeUInt32LE(samples, 3);
  for (let i = 10; i < b.length; i++) b[i] = (i * 37) & 0xff;
  return b;
};

// ---- checkSound ----
assert(!checkSound(sound()).error, "a one-second sound passes");
assert(checkSound(sound(16000 * 7)).error.includes("6 seconds"), "sounds over 6 seconds are refused");
assert(checkSound(sound(1000, 1000)).error, "odd rates are refused");
assert(checkSound(sound(100, 16000, 2)).error.includes("version"), "other versions are refused");
assert(checkSound(Buffer.concat([sound(100), Buffer.alloc(1)])).error, "a wrong length is refused");
assert(soundIdOf(sound()).length === 17 && soundIdOf(sound()).startsWith("s"), "ids are s + 16 hex");

// ---- upload ----
const sent = [], said = [];
const store = new Map();
let everyone;
const placed = {
  list: (w, cat) => [...store.values()].filter((x) => (cat ? x.cat === cat : x.cat !== "meta")),
  get: (w, id) => store.get(id) || null,
  put: (w, rec) => { store.set(rec.id, rec); return rec; },
  drop: (w, id) => store.delete(id),
  meta: (w, key) => (key === "scripts.everyone" ? everyone : undefined),
  ready: async () => {},
};
const world = { id: "w1", owner: "owner-1", official: false, placedLoaded: true };
const imports = createImports({ servers: new Map([["w1", world]]), placed, rank: (c) => c.rank || 0, send: (ws, m) => said.push(m), broadcast: (w, m) => sent.push(m) });
const sam = { room: "w1", user: "sam", name: "Sam" };
const guest = { room: "w1", user: "guest-1", guest: true };

function up(c, buf, { id = soundIdOf(buf), up = "u0011223344", name = "Door creak" } = {}) {
  const b64 = buf.toString("base64");
  const n = Math.ceil(b64.length / SOUND_LIMITS.pieceChars);
  for (let i = 0; i < n; i++) imports.handle(c, { t: "snd_upload", up, i, n, part: b64.slice(i * SOUND_LIMITS.pieceChars, (i + 1) * SOUND_LIMITS.pieceChars) });
  imports.handle(c, { t: "snd_done", up, id, name });
}

const s1 = sound(16000 * 5);
up(sam, s1);
const id1 = soundIdOf(s1);
assert(store.get(id1)?.cat === "sdef" && store.get(id1).label === "Door creak" && sent.at(-1)?.t === "snd_def", "a player uploads a sound in pieces and everyone gets it");
assert(Buffer.from(store.get(id1).data, "base64").equals(s1), "the stored sound is the same bytes");
const before = sent.length;
up(sam, s1, { up: "u0011223355" });
assert(sent.length === before && said.at(-1)?.t === "snd_def", "uploading it again just answers the sender");
up(sam, sound(200), { id: "s0000000000000000" });
assert(said.at(-1)?.t === "snd_error" && said.at(-1).id === "s0000000000000000", "a wrong id is refused, naming it");
up(guest, sound(300));
assert(said.at(-1)?.msg.includes("Guests"), "guests can't add sounds");
everyone = false;
up({ ...sam, user: "ann" }, sound(400));
assert(said.at(-1)?.msg.includes("server owner"), "the Everyone can build switch applies");
everyone = undefined;
imports.handle(sam, { t: "snd_done", up: "u9999999999", id: "s1" });
assert(said.at(-1)?.msg.includes("didn't finish"), "an unfinished upload is refused");
imports.handle(sam, { t: "snd_upload", up: "u0011223366", i: 0, n: 99, part: "AAAA" });
assert(said.at(-1)?.msg.includes("broken"), "too many pieces are refused");
// ---- unused sounds go ----
store.set("x1", { id: "x1", cat: "audio", data: JSON.stringify({ sound: "snd:" + id1 }) });
const fresh = sound(500);
const bo = { room: "w1", user: "bo", name: "Bo" };   // a new player: fresh rate limits
up(bo, fresh, { up: "u00112233aa" });
const idFresh = soundIdOf(fresh);
imports.tidy(world, Date.now() + SOUND_LIMITS.unusedMs + 1000);
assert(store.has(id1), "a sound an emitter names stays");
assert(!store.has(idFresh) && sent.at(-1)?.t === "snd_gone" && sent.at(-1).id === idFresh, "a sound nothing names goes once it's old enough");
up({ ...bo, soundRate: undefined, user: "bo2" }, fresh, { up: "u00112233bb" });
imports.tidy(world);
assert(store.has(idFresh), "a fresh upload gets time for its emitter to arrive");
assert(imports.handle(sam, { t: "img_upload" }) === false, "other messages pass through");
console.log("imports.js checks passed");
