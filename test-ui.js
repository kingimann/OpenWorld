// Local checks for ui.js: design cleaning and limits (checkDoc), and the
// place / update / remove rules with a stand-in placed store.
import { checkDoc, createUI, UI_LIMITS } from "./ui.js";

const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); process.exit(1); } console.log("ok  ", msg); };

const el = (id, kind, name, more = {}) => ({ id, kind, name, x: 10, y: 10, w: 100, h: 40, anchor: 4, text: "Hi", size: 18, align: 0, bold: false, wrap: false,
                                            color: "Ink", fill: "None", style: "Secondary", icon: "Star", buttonIcon: false, value: 5, max: 10, hidden: false, ...more });
const doc = (more = {}) => JSON.stringify({ v: 1, name: "Shop", mode: "Screen", w: 1920, h: 1080, bg: "None", cursor: true, closable: true, nextId: 3,
                                            elements: [el(1, "Text", "Title"), el(2, "Button", "Buy")], ...more });

// ---- checkDoc ----
let r = checkDoc(doc());
assert(!r.error && r.parsed.elements.length === 2, "a plain design passes");
assert(checkDoc("nope").error, "not JSON is refused");
assert(checkDoc(doc({ elements: [el(1, "Script", "X")] })).error, "unknown element kinds are refused");
assert(checkDoc(doc({ elements: [el(1, "Text", "A"), el(1, "Text", "B")] })).error, "duplicate ids are refused");
assert(checkDoc(doc({ elements: [el(1, "Text", "A"), el(2, "Text", "a")] })).error, "duplicate names (any case) are refused");
assert(checkDoc(doc({ name: "" })).error, "a design needs a name");
const many = Array.from({ length: UI_LIMITS.elements + 1 }, (_, i) => el(i + 1, "Text", "T" + i));
assert(checkDoc(doc({ elements: many })).error, `more than ${UI_LIMITS.elements} elements are refused`);
r = checkDoc(doc({ elements: [el(1, "Text", "A", { text: "<b>bold</b>\u0001", color: "Hotpink", icon: "Nuke", size: 999, x: 99999 })] }));
const e = r.parsed.elements[0];
assert(e.text === "bbold/b" && e.color === "Ink" && e.icon === "Star" && e.size === 120 && e.x === 1920, "text, colours, icons, sizes and positions are cleaned");
r = checkDoc(doc({ elements: [el(1, "Row", "R"), el(2, "Text", "In", { parent: 1 }), el(3, "Text", "Loose", { parent: 2 }), el(4, "Text", "Self", { parent: 4 })] }));
assert(r.parsed.elements[1].parent === 1 && r.parsed.elements[2].parent === 0 && r.parsed.elements[3].parent === 0, "children only sit in containers, never in themselves");
const chain = Array.from({ length: 9 }, (_, i) => el(i + 1, "Column", "C" + i, { parent: i }));
r = checkDoc(doc({ elements: chain }));
assert(r.parsed.elements.some((x) => x.parent === 0 && x.id > 1), "containers nest at most 6 deep");
r = checkDoc(doc({ elements: [el(1, "Slider", "S", { color: "#12ab34", fill: "#12AB34CC", fill2: "red", font: "Wingdings", anim: "Bounce In", animLoop: "<script>", opacity: 7 })] }));
const s1 = r.parsed.elements[0];
assert(s1.color === "#12ab34" && s1.fill === "#12AB34CC" && s1.fill2 === "None" && s1.font === "Default" && s1.anim === "Bounce In" && s1.animLoop === "" && s1.opacity === 1,
  "hex colours, fonts, motions and opacity are checked");
r = checkDoc(doc({ mode: "Screen", w: 5, h: 5 }));
assert(r.parsed.w === 1920 && r.parsed.h === 1080, "screens are always 1920 x 1080");
r = checkDoc(doc({ mode: "Sign", w: 5000, h: 10 }));
assert(r.parsed.w === 512 && r.parsed.h === 320, "sign sizes outside the limits fall back");
assert(checkDoc("x".repeat(UI_LIMITS.json + 1)).error, "oversized designs are refused");

// ---- live data, button actions, always-on screens ----
r = checkDoc(doc({ show: "Always", elements: [
  el(1, "StatBar", "HP", { bind: "Health" }), el(2, "Text", "Coins", { bind: "Coins", text: "Coins: {value}" }),
  el(3, "Button", "Open", { action: "Show screen", target: "  Shop  " }), el(4, "Button", "Shut", { action: "Close this screen", target: "Shop" }),
  el(5, "Icon", "I", { bind: "Health" }), el(6, "Text", "T", { bind: "Passwords", action: "Show screen", target: "X" }),
  el(7, "Button", "B", { action: "rm -rf" })] }));
let [hp, coins, open, shut, icon, bad, odd] = r.parsed.elements;
assert(r.parsed.show === "Always", "screens can be always on (HUD)");
assert(hp.bind === "Health" && coins.bind === "Coins" && coins.text === "Coins: {value}", "elements keep their live data and {value}");
assert(open.action === "Show screen" && open.target === "Shop", "buttons keep their action and a trimmed target screen");
assert(shut.action === "Close this screen" && shut.target === "", "actions with no target drop the target");
assert(icon.bind === "None" && bad.bind === "None" && bad.action === "None" && bad.target === "", "unknown data, and data or actions on the wrong kinds, are dropped");
assert(odd.action === "None", "unknown actions are dropped");
assert(checkDoc(doc({ show: "Sometimes" })).parsed.show === "Script", "unknown show modes fall back to Script");
assert(checkDoc(doc({ mode: "Sign", show: "Always" })).parsed.show === "Script", "signs are never HUD screens");

// ---- place / update / remove ----
const sent = [], said = [];
const store = new Map();
const placed = {
  list: (w, cat) => [...store.values()].filter((x) => x.cat === cat),
  get: (w, id) => store.get(id) || null,
  put: (w, rec) => { const x = { sx: 1, sy: 1, sz: 1, ...rec }; store.set(x.id, x); return x; },
  drop: (w, id) => store.delete(id),
  meta: () => undefined,
  ready: async () => {},
};
const world = { id: "w1", owner: "owner-1", official: false, placedLoaded: true };
const servers = new Map([["w1", world]]);
const ui = createUI({ servers, placed, rank: (c) => c.rank || 0, send: (ws, m) => said.push(m), broadcast: (w, m) => sent.push(m) });
const sam = { room: "w1", user: "sam", name: "Sam", state: { x: 0, y: 0, z: 0 } };
const ann = { room: "w1", user: "ann", name: "Ann", state: { x: 0, y: 0, z: 0 } };
const guest = { room: "w1", user: "guest-1", guest: true, state: { x: 0, y: 0, z: 0 } };

ui.handle(sam, { t: "ui_place", id: "u0000abcd", data: doc(), x: 1, y: 0, z: 1, sx: 35.5, sy: 1001 });
assert(store.get("u0000abcd")?.sx === 35.5 && store.get("u0000abcd").sy === 1000, "UI object sizes are bounded per axis");
assert(sent.at(-1)?.t === "ui_doc" && store.has("u0000abcd") && store.get("u0000abcd").owner === "sam", "a player places a screen and everyone hears it");
ui.handle(sam, { t: "ui_place", id: "u0000abce", data: doc(), x: 1, y: 0, z: 1 });
assert(said.at(-1)?.t === "ui_error" && !store.has("u0000abce"), "two interfaces of one player can't share a name");
ui.handle(guest, { t: "ui_place", data: doc({ name: "G" }), x: 0, y: 0, z: 0 });
assert(said.at(-1)?.msg.includes("Guests"), "guests can't build");
ui.handle(sam, { t: "ui_place", data: doc({ name: "Far", mode: "Sign", w: 512, h: 320 }), x: 500, y: 0, z: 0 });
assert(said.at(-1)?.msg.includes("close"), "signs must be placed near the player");
ui.handle(ann, { t: "ui_update", id: "u0000abcd", data: doc({ name: "Mine now" }) });
assert(said.at(-1)?.msg.includes("Only the owner"), "others can't edit");
ui.handle(sam, { t: "ui_update", id: "u0000abcd", data: doc({ name: "Shop 2", mode: "Sign" }) });
assert(said.at(-1)?.msg.includes("can't turn"), "a screen can't become a sign");
ui.handle(sam, { t: "ui_update", id: "u0000abcd", data: doc({ name: "Shop 2" }) });
assert(store.get("u0000abcd").label === "Shop 2" && sent.at(-1)?.doc.label === "Shop 2", "the owner renames and edits");
const sliderDoc = doc({ name: "Mixer", elements: [el(1, "Slider", "Volume"), el(2, "Text", "Label")] });
ui.handle(ann, { t: "ui_place", id: "u0000beef", data: sliderDoc, x: 1, y: 0, z: 1 });
ui.handle(sam, { t: "ui_input", id: "u0000beef", el: "volume", v: 1e9, s: "<x>" });
assert(sent.at(-1)?.t === "ui_input" && sent.at(-1).el === "Volume" && sent.at(-1).v === 1e6 && sent.at(-1).s === "x", "inputs are relayed to everyone, clamped and cleaned");
const before = sent.length;
ui.handle(sam, { t: "ui_input", id: "u0000beef", el: "Label", v: 1 });
assert(sent.length === before, "only input elements relay values");
ui.handle({ ...ann, user: "owner-1" }, { t: "ui_remove", id: "u0000abcd" });
assert(!store.has("u0000abcd") && sent.at(-1)?.t === "ui_gone", "the server owner can remove it");
console.log("ui.js checks passed");
