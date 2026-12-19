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
//
// Messages (game -> server): ui_place, ui_update, ui_remove.
// (server -> game): ui_doc, ui_gone, ui_error; designs also arrive in placed_world.

import { randomBytes } from "node:crypto";

export const UI_KINDS = ["Panel", "Text", "Button", "Icon", "Bar", "Badge", "Divider"];
export const UI_COLORS = ["None", "Ink", "Muted", "Faint", "Accent", "Good", "Warn", "Danger", "Info", "Glass", "Sheet", "Raised", "Line", "Shade"];
export const UI_BUTTONS = ["Primary", "Secondary", "Ghost", "Outline", "Danger", "Success"];
// Keep in step with KitIcon.Glyph (Assets/Studio/UI/StudioKitIcons.cs).
export const UI_ICONS = ("Close Check Plus Minus ChevronDown ChevronUp ChevronLeft ChevronRight ArrowUp ArrowDown ArrowLeft ArrowRight Search Refresh Menu " +
  "MoreHorizontal MoreVertical Dot Circle Square Signal Wifi Lock Unlock Key Star Heart Play Pause Stop SkipNext SkipBack Info Warning Error Question User " +
  "Users Globe Home Gear Filter Sort Eye EyeOff Bell Trash Edit Copy Download Upload Link Clock Volume Mute Mic Chat Send Flag Pin Shield Bolt Crown Exit " +
  "Enter Grid List Server Ping Trophy Sword Bag Map Compass Sun Moon Camera Controller Keyboard Mouse Battery Cloud Folder File Save Expand Collapse").split(" ");

export const UI_LIMITS = {
  json: 24 * 1024, elements: 64, text: 120, name: 32, screenW: 1920, screenH: 1080, minSign: 128, maxSign: 1024,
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
const angle = (v) => round((((Number.isFinite(v) ? v : 0) % 360) + 360) % 360);
const size = (v) => (Number.isFinite(v) && v > 0 ? round(Math.min(10, Math.max(0.1, v))) : 1);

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
  const ids = new Set(), names = new Set();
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
    const max = num(e.max, 0.001, 1e6, 100);
    elements.push({
      id, kind: e.kind, name: ename,
      x: round(num(e.x, -w, w, 0)), y: round(num(e.y, -h, h, 0)), w: round(num(e.w, 4, w, 100)), h: round(num(e.h, 2, h, 40)),
      anchor: int(e.anchor, 0, 8, 0), text: text(e.text, UI_LIMITS.text), size: round(num(e.size, 8, 96, 16)), align: int(e.align, 0, 2, 0),
      bold: e.bold === true, wrap: e.wrap === true, color: pick(e.color, UI_COLORS, "Ink"), fill: pick(e.fill, UI_COLORS, "None"),
      style: pick(e.style, UI_BUTTONS, "Secondary"), icon: pick(e.icon, UI_ICONS, "Star"), buttonIcon: e.buttonIcon === true,
      value: round(num(e.value, 0, max, 0)), max: round(max), hidden: e.hidden === true,
    });
  }
  const nextId = Math.max(int(d.nextId, 1, 2_000_000, 1), ...elements.map((e) => e.id + 1), 1);
  const doc = { v: 1, name, mode, w, h, bg: pick(d.bg, UI_COLORS, "None"), cursor: d.cursor !== false, closable: d.closable !== false, nextId, elements };
  return { doc: JSON.stringify(doc), parsed: doc };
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
    return world.owner === c.user || everyone(world);
  }
  const canEdit = (c, world, r) => !c.guest && (r.owner === c.user || world.owner === c.user || rank(c) >= 1);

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
    if (!allowed(c, "update", 4, 10)) return error(c, "Slow down a little.");
    let data = r.data, label = r.label, kind = r.kind;
    if (typeof m.data === "string" && m.data !== r.data) {
      const checked = checkDoc(m.data);
      if (checked.error) return error(c, checked.error);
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
    placed.drop(world, r.id);
    broadcast(world, { t: "ui_gone", id: r.id });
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
    }
    return false;
  }

  return { handle, checkDoc, LIMITS: UI_LIMITS };
}
