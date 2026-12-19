// Local checks for media.js: sound, emitter and animation cleaning, and the
// place / update / remove / play-for-everyone rules with a stand-in placed store.
import { checkSound, checkEmitter, checkClip, checkPlayState, createMedia, MEDIA_LIMITS } from "./media.js";

const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); process.exit(1); } console.log("ok  ", msg); };

// ---- sounds ----
assert(checkSound("amb_bird") === "amb_bird" && checkSound("Coin") === "Coin", "game sounds and presets are known");
assert(checkSound("../../secret.wav") === "" && checkSound("http://x/y.mp3") === "" && checkSound(5) === "", "files and links are refused");
assert(checkSound("s1:0,99999,0,0,0.1,0.2,0,0,0,1,0,0.5,1,0.5,0") === "s1:0,4000,0,0,0.1,0.2,0,0,0,1,0,0.5,1,0.5,0", "synth codes are clamped");
assert(checkSound("snd:s0123456789abcdef") === "snd:s0123456789abcdef" && checkSound("snd:../x") === "" && checkSound("snd:s0123") === "", "imported sound ids are shape-checked");
assert(checkSound("s1:0,440") === "" && checkSound("s1:a,b,c,d,e,f,g,h,i,j,k,l,m,n,o") === "" && checkSound("s1:1e9,0,0,0,0,0,0,0,0,1,0,0.5,1,0.5,0") === "", "broken synth codes are refused");

// ---- emitters ----
let r = checkEmitter(JSON.stringify({ name: "<b>Bird</b>", sound: "amb_bird", bus: "Voice", play: "Always", vol: 7, pitch: 0, min: 50, max: 10, radius: 999, attach: "../x", loop: false }));
assert(!r.error && r.parsed.name === "bBird/b" && r.parsed.bus === "Effects" && r.parsed.play === "Start" && r.parsed.vol === 1 && r.parsed.pitch === 0.25
       && r.parsed.max > r.parsed.min && r.parsed.radius === 60 && r.parsed.attach === "" && r.parsed.loop === false, "emitter settings are clamped and cleaned");
assert(checkEmitter(JSON.stringify({ sound: "boom.ogg" })).error, "an emitter with an unknown sound is refused");
assert(checkEmitter("x".repeat(3000)).error && checkEmitter("nope").error, "oversized or broken emitters are refused");

// ---- animations ----
const clip = (more = {}) => JSON.stringify({ name: "Bob", host: "t00000001", len: 2, mode: 1, speed: 1, auto: false,
  tracks: [{ tg: "t00000001", p: "pos.y", k: [{ t: 0, v: 0, e: 2 }, { t: 1, v: 0.5, e: 2 }, { t: 2, v: 0, e: 2 }] }], ev: [{ t: 1, n: "Top" }], ...more });
r = checkClip(clip());
assert(!r.error && r.parsed.tracks[0].k.length === 3 && r.parsed.ev[0].n === "Top", "a plain animation passes");
r = checkClip(clip({ len: 999, mode: 9, speed: 0, tracks: [{ tg: "t00000001", p: "pos.y", k: [{ t: 500, v: 900, e: 42 }] }, { tg: "t00000001", p: "pos.y", k: [] }] }));
assert(r.parsed.len === 120 && r.parsed.mode === 1 && r.parsed.speed === 0.05 && r.parsed.tracks.length === 1 && r.parsed.tracks[0].k[0].v === 64 && r.parsed.tracks[0].k[0].e === 0,
       "lengths, modes, values and easing are clamped; duplicate tracks dropped");
assert(checkClip(clip({ tracks: [{ tg: "t1", p: "material.shader", k: [] }] })).error, "unknown channels are refused");
assert(!checkClip(clip({ tracks: [{ tg: "a00000001", p: "prop:Volume", k: [{ t: 0, v: 0.5 }] }] })).error, "custom values (prop:Name) are allowed");
assert(checkClip(clip({ tracks: Array.from({ length: 30 }, (_, i) => ({ tg: "t" + i, p: "pos.x", k: [] })) })).error, "too many tracks are refused");
assert(checkClip("x".repeat(MEDIA_LIMITS.clipJson + 1)).error.includes("too big"), "oversized animations are refused");
const ps = JSON.parse(checkPlayState(JSON.stringify({ on: true, t0: 123.5, sp: 99, n: 3, ht: 500, junk: 1 })));
assert(ps.on === true && ps.t0 === 123.5 && ps.sp === 10 && ps.n === 3 && ps.ht === 120 && ps.junk === undefined, "play states are cleaned");

// ---- place / update / remove / play ----
const sent = [], said = [];
const store = new Map();
const locks = new Map();
let clock = 1_000_000;
const placed = {
  list: (w, cat) => [...store.values()].filter((x) => x.cat === cat),
  get: (w, id) => store.get(id) || null,
  put: (w, rec) => { const x = { sx: 1, sy: 1, sz: 1, ...rec }; store.set(x.id, x); return x; },
  setState: (w, id, s) => { const x = store.get(id); if (x) x.state = s; return x; },
  drop: (w, id) => store.delete(id),
  meta: () => undefined,
  ready: async () => {},
  editors: {},
  editable: (cat, fn) => { placed.editors[cat] = fn; },
  lockedFor: (w, id, c) => { const l = locks.get(id); return l && l.client !== c ? l : null; },
};
const world = { id: "w1", owner: "owner-1", official: false, placedLoaded: true };
const servers = new Map([["w1", world]]);
const media = createMedia({ servers, placed, rank: (c) => c.rank || 0, send: (ws, m) => said.push(m), broadcast: (w, m) => sent.push(m), now: () => clock });
assert(typeof placed.editors.audio === "function" && typeof placed.editors.anim === "function", "sounds and animations can hold edit locks");
const sam = { room: "w1", user: "sam", name: "Sam", state: { x: 0, y: 0, z: 0 } };
const ann = { room: "w1", user: "ann", name: "Ann", state: { x: 0, y: 0, z: 0 } };
const guest = { room: "w1", user: "guest-1", guest: true, state: { x: 0, y: 0, z: 0 } };
const lastError = () => (said.at(-1)?.t === "media_error" ? said.at(-1).msg : null);
const reset = () => { said.length = 0; for (const c of [sam, ann, guest]) delete c.mediaRate; };
const emitter = (more = {}) => JSON.stringify({ name: "Birds", sound: "amb_bird", ...more });

media.handle(sam, { t: "media_place", cat: "audio", id: "a00000001", data: emitter(), x: 1, y: 1, z: 1 });
assert(sent.at(-1)?.t === "media_item" && store.get("a00000001")?.owner === "sam" && store.get("a00000001").cat === "audio", "a player places a sound and everyone hears of it");
media.handle(sam, { t: "media_place", cat: "anim", id: "n00000001", data: clip(), x: 1, y: 1, z: 1 });
assert(store.get("n00000001")?.cat === "anim" && store.get("n00000001").label === "Bob", "a player makes an animation");
media.handle(sam, { t: "media_place", cat: "audio", id: "a00000001", data: emitter(), x: 1, y: 1, z: 1 });
assert(store.size === 3 && [...store.keys()].some((k) => k !== "a00000001" && k.startsWith("a")), "a taken id gets a fresh one");
reset();
media.handle(sam, { t: "media_place", cat: "audio", data: emitter({ sound: "snd:s0123456789abcdef" }), x: 1, y: 1, z: 1 });
assert(lastError()?.includes("imported"), "an imported sound must be on the server");
store.set("s0123456789abcdef", { id: "s0123456789abcdef", cat: "sdef" });
reset();
media.handle(sam, { t: "media_place", cat: "audio", data: emitter({ sound: "snd:s0123456789abcdef" }), x: 1, y: 1, z: 1 });
assert(!lastError() && [...store.values()].some((r) => r.cat === "audio" && r.data.includes("snd:s0123456789abcdef")), "a sound imported here can be placed");
store.delete("s0123456789abcdef");
reset();
media.handle(guest, { t: "media_place", cat: "audio", data: emitter() });
assert(lastError()?.includes("Guests"), "guests can't build");
reset();
media.handle(sam, { t: "media_place", cat: "script", data: emitter() });
assert(lastError() === "Unknown object.", "only audio and anim cats");
reset();
media.handle(sam, { t: "media_place", cat: "audio", data: emitter(), x: 500, y: 0, z: 0 });
assert(lastError()?.includes("close"), "sounds go near the player");
reset();
media.handle(ann, { t: "media_update", id: "a00000001", data: emitter({ name: "Mine now" }) });
assert(lastError()?.includes("owner") && store.get("a00000001").label === "Birds", "others can't change your sound");
reset();
media.handle({ ...ann, user: "owner-1" }, { t: "media_update", id: "a00000001", data: emitter({ name: "Owner edit", vol: 0.3 }), x: 1, y: 1, z: 1 });
assert(store.get("a00000001").label === "Owner edit" && JSON.parse(store.get("a00000001").data).vol === 0.3, "the server owner can");
reset();
locks.set("a00000001", { client: ann, name: "Ann" });
media.handle(sam, { t: "media_update", id: "a00000001", data: emitter({ name: "Locked" }) });
assert(lastError()?.includes("Ann is editing") && store.get("a00000001").label === "Owner edit", "edit locks are respected");
locks.clear();
reset();
media.handle(sam, { t: "media_update", id: "n00000001", data: clip({ tracks: [{ tg: "t1", p: "bad", k: [] }] }) });
assert(lastError()?.includes("unknown channel"), "edits are checked too");

// play for everyone
reset();
media.handle(ann, { t: "anim_play", id: "n00000001", on: true });
assert(lastError()?.includes("owner") && !store.get("n00000001").state, "others can't play your animation for everyone");
media.handle(sam, { t: "anim_play", id: "n00000001", on: true, sp: 2 });
let st = JSON.parse(store.get("n00000001").state);
assert(sent.at(-1)?.t === "anim_state" && st.on === true && st.t0 === clock / 1000 && st.sp === 2 && st.n === 1, "play for everyone uses the server clock");
clock += 1500;   // 1.5 s at speed 2 = 3 s into a 2 s loop -> 1 s
media.handle(sam, { t: "anim_play", id: "n00000001", on: false, hold: true });
st = JSON.parse(store.get("n00000001").state);
assert(st.on === false && st.n === 2 && Math.abs(st.ht - 1) < 0.001, "stop and hold keeps the frame it reached");

reset();
media.handle(ann, { t: "media_remove", id: "a00000001" });
assert(store.has("a00000001"), "others can't remove your sound");
media.handle(sam, { t: "media_remove", id: "a00000001" });
assert(!store.has("a00000001") && sent.at(-1)?.t === "media_gone", "the owner removes it");
assert(media.handle(sam, { t: "ui_place" }) === false, "other messages are left alone");
console.log("media: all checks passed");
