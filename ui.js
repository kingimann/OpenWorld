// Player-made interfaces (the game's Assets/Studio/UIDesign): screens that
// scripts show over the game, and UI signs placed in Create mode.
//
// The server:
//   - checks every design before sharing it: known element kinds, colours,
//     button styles and icons only, size and count limits, clean text;
//   - decides who may build (the same rules and "Everyone can build" switch
//     as scripts.js) and who may edit (the owner, the server owner or staff);
//   - keeps designs in the shared placed-object store (placed.js, cat "ui",
//     data = design JSON, state = text and bar changes made by scripts,
//     reported by the keeper's game), so they come back after a restart.
//
// Button presses are script events ("ui", On UI button), relayed by scripts.js.
// A player's input (toggle, slider, dropdown, typed text) is sent as ui_input
// and relayed to everyone in order, just before that player's script event,
// so every game's scripts see the same value.
//
// Messages (game -> server): ui_place, ui_update, ui_remove, ui_input.
// (server -> game): ui_doc, ui_gone, ui_input, ui_error; designs also arrive in placed_world.

import { randomBytes } from "node:crypto";
import { checkTexture, hasImage } from "./materials.js";
import { allows } from "./perms.js";   // who may build, edit and shape here (server permissions)

// Keep in step with UIDoc.cs.
export const UI_KINDS = ["Text", "Button", "Icon", "Image", "Divider", "Panel", "Card", "Row", "Column", "Grid", "Scroll",
  "Bar", "Ring", "Meter", "StatBar", "Stat", "Badge", "Chip", "Avatar", "StatusDot", "KeyHint", "Spinner", "Timer", "List", "Table",
  "Toggle", "Checkbox", "Slider", "Stepper", "Dropdown", "Input", "Segmented", "Radio", "Tabs"];
export const UI_CONTAINERS = ["Panel", "Card", "Row", "Column", "Grid", "Scroll"];
// Live game data an element can follow, button actions that need no script, and how a screen shows (UIDoc.cs Binds/Actions/ShowModes).
export const UI_BINDS = ["None", "Health", "Hunger", "Thirst", "Stamina", "Warmth", "Coins", "Level", "Level progress",
  "Time of day", "Weather", "Moon phase", "Players here", "Speed", "Ping", "FPS", "Compass", "Position"];
export const UI_ACTIONS = ["None", "Close this screen", "Show screen", "Hide screen", "Toggle screen"];
export const UI_SHOW = ["Script", "Always"];
const UI_HAS_TEXT = ["Text", "Button", "Badge", "Chip", "Stat", "StatBar", "KeyHint", "Avatar", "Toggle", "Checkbox", "Slider", "Stepper", "Dropdown", "Input", "Card", "Timer"];
const UI_HAS_VALUE = ["Bar", "Ring", "Meter", "StatBar", "Slider", "Stepper", "Toggle", "Checkbox", "Dropdown", "Segmented", "Radio", "Tabs", "Timer"];
const needsTarget = (a) => a === "Show screen" || a === "Hide screen" || a === "Toggle screen";
export const UI_INPUTS = ["Toggle", "Checkbox", "Slider", "Stepper", "Dropdown", "Input", "Segmented", "Radio", "Tabs"];
export const UI_COLORS = ["None", "Ink", "Muted", "Faint", "Accent", "Good", "Warn", "Danger", "Info", "Glass", "Sheet", "Raised", "Line", "Shade", "White", "Black"];
export const UI_BUTTONS = ["Primary", "Secondary", "Ghost", "Outline", "Danger", "Success", "Link"];
export const UI_GRADIENTS = ["None", "Vertical", "Horizontal"];
export const UI_PATTERNS = ["Gradient", "Stripes", "Checker", "Dots", "Grid", "Noise", "Waves", "Rays"];
export const UI_TIMERS = ["Countdown", "Stopwatch"];
export const UI_FONTS = ["Default", "Segoe UI", "Arial", "Verdana", "Tahoma", "Trebuchet MS", "Georgia", "Times New Roman", "Palatino Linotype",
  "Courier New", "Consolas", "Lucida Console", "Impact", "Comic Sans MS", "Segoe Script"];
// Keep in step with KitIcon.Glyph (Assets/Studio/UI/StudioKitIcons.cs).
export const UI_ICONS = ("Close Check Plus Minus ChevronDown ChevronUp ChevronLeft ChevronRight ArrowUp ArrowDown ArrowLeft ArrowRight Search Refresh Menu " +
  "MoreHorizontal MoreVertical Dot Circle Square Signal Wifi Lock Unlock Key Star Heart Play Pause Stop SkipNext SkipBack Info Warning Error Question User " +
  "Users Globe Home Gear Filter Sort Eye EyeOff Bell Trash Edit Copy Download Upload Link Clock Volume Mute Mic Chat Send Flag Pin Shield Bolt Crown Exit " +
  "Enter Grid List Server Ping Trophy Sword Bag Map Compass Sun Moon Camera Controller Keyboard Mouse Battery Cloud Folder File Save Expand Collapse").split(" ");

export const UI_LIMITS = {
  json: 60 * 1024, elements: 64, text: 120, options: 600, name: 32, depth: 6, screenW: 1920, screenH: 1080, minSign: 128, maxSign: 1024,
  perPlayer: Number(process.env.UI_PER_PLAYER) || 20,
  perServer: Number(process.env.UI_PER_SERVER) || 120,
  reach: Number(process.env.SCRIPT_REACH) || 30,
};
const OFFICIAL_BUILD = (process.env.SCRIPTS_OFFICIAL || "staff").toLowerCase();

const num = (v, lo, hi, fallback) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback);
const int = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
const round = (v) => Math.round(v * 1000) / 1000;
const text = (raw, max) => String(raw ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").slice(0, max);
const pick = (v, list, fallback) => (list.includes(v) ? v : fallback);
const color = (v, fallback) => (UI_COLORS.includes(v) || (typeof v === "string" && /^#([0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/.test(v)) ? v : fallback);
const motion = (v) => (typeof v === "string" && /^[A-Za-z ]{0,40}$/.test(v.trim()) && v.trim() !== "None" ? v.trim() : "");
// Image textures (the Materials system, materials.js). Uploaded images a design
// uses are collected so place/update can check the server has them.
function tex(v, images) {
  if (typeof v !== "string" || !v) return "";
  const r = checkTexture(v);
  if (!r || r.error) return "";
  if (r.image) images.add(r.image);
  return r.tex;
}
const angle = (v) => round((((Number.isFinite(v) ? v : 0) % 360) + 360) % 360);
const size = (v) => (Number.isFinite(v) && v > 0 ? round(Math.min(1000, Math.max(0.1, v))) : 1);

// Checks a design and returns { doc, parsed } with a cleaned copy, or { error }.
export function checkDoc(raw) {
  if (typeof raw !== "string" || !raw) return { error: "That design isn't valid." };
  if (raw.length > UI_LIMITS.json) return { error: "That design is too big." };
  let d;
  try { d = JSON.parse(raw); } catch { return { error: "That design isn't valid." }; }
  if (!d || typeof d !== "object" || Array.isArray(d)) return { error: "That design isn't valid." };
  const mode = d.mode === "Sign" ? "Sign" : "Screen";
  const name = text(d.name, UI_LIMITS.name).trim();
  if (!name) return { error: "Give the interface a name." };
  const els = Array.isArray(d.elements) ? d.elements : [];
  if (els.length > UI_LIMITS.elements) return { error: `An interface can have at most ${UI_LIMITS.elements} elements.` };
  const w = mode === "Sign" ? int(d.w, UI_LIMITS.minSign, UI_LIMITS.maxSign, 512) : UI_LIMITS.screenW;
  const h = mode === "Sign" ? int(d.h, UI_LIMITS.minSign, UI_LIMITS.maxSign, 320) : UI_LIMITS.screenH;
  const ids = new Set(), names = new Set(), images = new Set();
  const elements = [];
  for (const e of els) {
    if (!e || typeof e !== "object") return { error: "That design isn't valid." };
    if (!UI_KINDS.includes(e.kind)) return { error: `Unknown element "${text(e.kind, 16)}".` };
    const id = int(e.id, 1, 1_000_000, 0);
    if (!id || ids.has(id)) return { error: "That design has broken element ids." };
    ids.add(id);
    const ename = text(e.name, UI_LIMITS.name).trim();
    if (!ename || names.has(ename.toLowerCase())) return { error: "Every element needs its own name." };
    names.add(ename.toLowerCase());
    const min = num(e.min, -1e6, 1e6, 0);
    const max = num(e.max, min + 0.001, 1e6, Math.max(min + 1, 100));
    const bind = UI_HAS_TEXT.includes(e.kind) || UI_HAS_VALUE.includes(e.kind) ? pick(e.bind, UI_BINDS, "None") : "None";
    const action = e.kind === "Button" ? pick(e.action, UI_ACTIONS, "None") : "None";
    elements.push({
      id, kind: e.kind, name: ename, parent: int(e.parent, 0, 1_000_000, 0),
      x: round(num(e.x, -w, w, 0)), y: round(num(e.y, -h, h, 0)), w: round(num(e.w, 2, w, 100)), h: round(num(e.h, 1, h, 40)),
      anchor: int(e.anchor, 0, 8, 0), fillW: e.fillW === true, fillH: e.fillH === true,
      text: text(e.text, UI_LIMITS.text), options: text(e.options, UI_LIMITS.options), placeholder: text(e.placeholder, UI_LIMITS.text), tooltip: text(e.tooltip, UI_LIMITS.text),
      icon: pick(e.icon, UI_ICONS, "Star"), buttonIcon: e.buttonIcon === true, pattern: pick(e.pattern, UI_PATTERNS, "Gradient"), tex: tex(e.tex, images), timer: pick(e.timer, UI_TIMERS, "Countdown"),
      value: round(num(e.value, -1e6, 1e6, 0)), min: round(min), max: round(max), step: round(num(e.step, 0, 1e5, 0)),
      size: round(num(e.size, 8, 120, 16)), align: int(e.align, 0, 2, 0), bold: e.bold === true, italic: e.italic === true, wrap: e.wrap === true,
      font: pick(e.font, UI_FONTS, "Default"), spacing: round(num(e.spacing, -5, 30, 0)),
      color: color(e.color, "Ink"), fill: color(e.fill, "None"), fill2: color(e.fill2, "None"), gradient: pick(e.gradient, UI_GRADIENTS, "None"),
      style: pick(e.style, UI_BUTTONS, "Secondary"), border: round(num(e.border, 0, 16, 0)), borderColor: color(e.borderColor, "Line"),
      radius: round(num(e.radius, 0, 200, 0)), opacity: round(num(e.opacity, 0, 1, 1)), rotate: round(num(e.rotate, -180, 180, 0)), shadow: e.shadow === true,
      padding: round(num(e.padding, 0, 120, 0)), gap: round(num(e.gap, 0, 120, 0)), items: int(e.items, 0, 3, 0), justify: int(e.justify, 0, 4, 0), wrapItems: e.wrapItems === true,
      anim: motion(e.anim), animOut: motion(e.animOut), animPress: motion(e.animPress), animLoop: motion(e.animLoop),
      hidden: e.hidden === true,
      bind, action, target: needsTarget(action) ? text(e.target, UI_LIMITS.name).trim() : "",
    });
  }
  // Parents must be containers, with no loops and not too deep.
  const byId = new Map(elements.map((e) => [e.id, e]));
  for (const e of elements) { const p = byId.get(e.parent); if (!p || p === e || !UI_CONTAINERS.includes(p.kind)) e.parent = 0; }
  for (const e of elements) {
    let d = 0;
    for (let p = byId.get(e.parent); p; p = byId.get(p.parent)) if (++d > UI_LIMITS.depth || p === e) { e.parent = 0; break; }
  }
  const nextId = Math.max(int(d.nextId, 1, 2_000_000, 1), ...elements.map((e) => e.id + 1), 1);
  const doc = { v: 2, name, mode, w, h, bg: color(d.bg, "None"), cursor: d.cursor !== false, closable: d.closable !== false, anim: motion(d.anim),
    show: mode === "Sign" ? "Script" : pick(d.show, UI_SHOW, "Script"), nextId, elements };
  return { doc: JSON.stringify(doc), parsed: doc, images: [...images] };
}

export function createUI({ servers, send, broadcast, rank, placed }) {
  const CAT = "ui";
  const worldOf = (c) => (c.room ? servers.get(c.room) : null);
  const error = (c, msg) => send(c.ws, { t: "ui_error", msg });
  const everyone = (world) => placed.meta(world, "scripts.everyone") !== false;
  const newId = () => "u" + randomBytes(4).toString("hex");
  const idFor = (world, id) => (typeof id === "string" && /^u[0-9a-f]{8}$/.test(id) && !placed.get(world, id) ? id : newId());
  const docs = (world) => placed.list(world, CAT);
  const wire = (r) => ({ id: r.id, kind: r.kind, label: r.label, owner: r.owner, ownerName: r.ownerName, data: r.data, state: r.state || "",
                         x: r.x, y: r.y, z: r.z, rx: r.rx, ry: r.ry, rz: r.rz, sx: r.sx, sy: r.sy, sz: r.sz });

  function allowed(c, kind, perSecond, burst) {
    const now = Date.now();
    const b = (c.uiRate ||= {})[kind] ||= { tokens: burst, at: now };
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSecond);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  function canBuild(c, world) {
    if (c.guest) return false;
    if (rank(c) >= 1) return true;
    if (world.official) return OFFICIAL_BUILD === "all";
    return allows(world, c, "build", placed);
  }
  const canEdit = (c, world, r) => !c.guest && (r.owner === c.user || rank(c) >= 1 || allows(world, c, "edit", placed));
  placed.editable?.(CAT, canEdit);   // who may hold the edit lock (placed.js)
  function busy(c, world, r) {
    const l = placed.lockedFor?.(world, r.id, c);
    if (!l) return false;
    send(c.ws, { t: "ui_doc", doc: wire(r) });   // put this player's copy back
    error(c, `${l.name || "Someone"} is editing this right now.`);
    return true;
  }

  function near(c, x, y, z) {
    const s = c.state;
    if (!s) return true;
    return Math.hypot(s.x - x, s.y - y, s.z - z) <= UI_LIMITS.reach;
  }

  function place(c, m) {
    const world = worldOf(c);
    if (!world) return;
    if (!canBuild(c, world)) return error(c, world.official ? "Only staff can build on official servers." : c.guest ? "Guests can't build. Create an account to build." : "Only the server owner can build here.");
    if (!allowed(c, "place", 1, 3)) return error(c, "Slow down a little.");
    const all = docs(world);
    if (all.length >= UI_LIMITS.perServer) return error(c, `This server has the most interfaces allowed (${UI_LIMITS.perServer}).`);
    if (rank(c) < 1 && all.filter((r) => r.owner === c.user).length >= UI_LIMITS.perPlayer) return error(c, `You have made the most interfaces allowed (${UI_LIMITS.perPlayer}).`);
    const checked = checkDoc(m.data);
    if (checked.error) return error(c, checked.error);
    if (checked.images.some((id) => !hasImage(placed, world, id))) return error(c, "That image isn't on this server.");
    if (all.some((r) => r.owner === c.user && r.label.toLowerCase() === checked.parsed.name.toLowerCase())) return error(c, `You already have an interface called "${checked.parsed.name}".`);
    const x = num(m.x, -5000, 5000, 0), y = num(m.y, -5000, 5000, 0), z = num(m.z, -5000, 5000, 0);
    if (!near(c, x, y, z)) return error(c, "Place it close to you.");
    const r = placed.put(world, { id: idFor(world, m.id), cat: CAT, kind: checked.parsed.mode, owner: c.user, ownerName: c.name || "", label: checked.parsed.name,
                                  x: round(x), y: round(y), z: round(z), rx: angle(m.rx), ry: angle(m.ry), rz: angle(m.rz), sx: size(m.sx), sy: size(m.sy), sz: size(m.sz),
                                  data: checked.doc, state: "" });
    broadcast(world, { t: "ui_doc", doc: wire(r) });
  }

  function update(c, m) {
    const world = worldOf(c);
    const r = world && placed.get(world, String(m.id || ""));
    if (!r || r.cat !== CAT) return error(c, "That interface is gone.");
    if (!canEdit(c, world, r)) return error(c, "Only the owner, the server owner or staff can change this.");
    if (busy(c, world, r)) return;
    if (!allowed(c, "update", 4, 10)) return error(c, "Slow down a little.");
    let data = r.data, label = r.label, kind = r.kind;
    if (typeof m.data === "string" && m.data !== r.data) {
      const checked = checkDoc(m.data);
      if (checked.error) return error(c, checked.error);
      if (checked.images.some((id) => !hasImage(placed, world, id))) return error(c, "That image isn't on this server.");
      if (checked.parsed.mode !== r.kind) return error(c, "A screen can't turn into a sign.");
      const clash = docs(world).some((o) => o.id !== r.id && o.owner === r.owner && o.label.toLowerCase() === checked.parsed.name.toLowerCase());
      if (clash) return error(c, `There is already an interface called "${checked.parsed.name}".`);
      data = checked.doc; label = checked.parsed.name; kind = checked.parsed.mode;
    }
    const next = { ...r, data, label, kind };
    if (kind === "Sign") {
      const x = num(m.x, -5000, 5000, r.x), y = num(m.y, -5000, 5000, r.y), z = num(m.z, -5000, 5000, r.z);
      const moved = Math.hypot(x - r.x, y - r.y, z - r.z) > 0.001;
      if (moved && !near(c, x, y, z)) return error(c, "Move it close to you.");
      Object.assign(next, { x: round(x), y: round(y), z: round(z) });
      for (const k of ["rx", "ry", "rz"]) if (Number.isFinite(m[k])) next[k] = angle(m[k]);
      for (const k of ["sx", "sy", "sz"]) if (Number.isFinite(m[k])) next[k] = size(m[k]);
    }
    if (data !== r.data) next.state = "";   // edited: start fresh
    const saved = placed.put(world, next);
    broadcast(world, { t: "ui_doc", doc: wire(saved) });
  }

  function remove(c, m) {
    const world = worldOf(c);
    const r = world && placed.get(world, String(m.id || ""));
    if (!r || r.cat !== CAT) return;
    if (!canEdit(c, world, r)) return error(c, "Only the owner, the server owner or staff can remove this.");
    if (busy(c, world, r)) return;
    placed.drop(world, r.id);
    broadcast(world, { t: "ui_gone", id: r.id });
  }

  // A player changed an input: relay it to everyone (in order, before their script event).
  function input(c, m) {
    const world = worldOf(c);
    const r = world && placed.get(world, String(m.id || ""));
    if (!r || r.cat !== CAT || c.guest) return;
    if (!allowed(c, "input", 10, 20)) return;
    let d;
    try { d = JSON.parse(r.data); } catch { return; }
    const name = text(m.el, UI_LIMITS.name).trim().toLowerCase();
    const el = (d.elements || []).find((e) => String(e.name).toLowerCase() === name);
    if (!el || !UI_INPUTS.includes(el.kind)) return;
    const v = Number.isFinite(m.v) ? Math.max(-1e6, Math.min(1e6, m.v)) : 0;
    broadcast(world, { t: "ui_input", id: r.id, el: el.name, v: round(v), s: text(m.s, UI_LIMITS.text), by: String(c.id) });
  }

  function handle(c, m) {
    if (typeof m.t !== "string" || !m.t.startsWith("ui_")) return false;
    const world = worldOf(c);
    if (!world) return true;
    if (!world.placedLoaded) { placed.ready(world).then(() => { if (c.room === world.id) run(c, m); }); return true; }
    return run(c, m);
  }
  function run(c, m) {
    switch (m.t) {
      case "ui_place": place(c, m); return true;
      case "ui_update": update(c, m); return true;
      case "ui_remove": remove(c, m); return true;
      case "ui_input": input(c, m); return true;
    }
    return false;
  }

  return { handle, checkDoc, LIMITS: UI_LIMITS };
}
