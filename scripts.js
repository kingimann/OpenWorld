// Player-made visual scripts (the game's Assets/Studio/Scripting).
//
// Each server keeps the objects players placed (logic blocks, doors, plates,
// lamps...) with their node graphs. The server:
//   - checks every graph before sharing it: known node types only, size and
//     count limits, clean text, links that point at real ports, Give item
//     nodes limited to plain supplies and at most 5;
//   - decides who may build (everyone or only the owner on player servers,
//     staff only on official servers unless SCRIPTS_OFFICIAL=all; never guests)
//     and who may edit (the object's owner, the server owner or staff);
//   - numbers player events (interact, enter, exit, hit) and relays them to
//     everyone in the server so every game runs the same script the same way;
//   - grants Give item rewards only when the object's script really has that
//     node, with per-player rate limits, and records them in the anti-cheat
//     item ledger so saves accept them;
//   - moves cash for Take cash / Give cash nodes (script_cash): Take cash
//     moves dollars from the player's purse into the object's till, Give cash
//     pays out of the till. Only objects on official servers (built by staff)
//     may pay out more than their till holds. Tills live in the placed store
//     (meta "till:<id>").
//
// Objects live in the shared placed-object store (placed.js, cat "script",
// data = graph JSON, state = live state reported by the keeper's game), so
// they come back after a restart and late joiners see doors, lamps and moved
// objects as they are now.
//
// Messages (game -> server): script_hello, script_place, script_update,
// script_remove, script_event, script_give, script_cash, script_rules.
// (server -> game): script_world (rules), placed_world (objects, placed.js),
// script_thing, script_gone, script_fire, script_given, script_cash (answer), script_error,
// script_rules, placed_state.

import { randomBytes } from "node:crypto";
import { allows } from "./perms.js";   // who may build, edit and shape here (server permissions)
import { MORE_NODES, checkMoreNode, listensMore, GIVE_NODES, CASH_NODE_MAX } from "./script-nodes.js";   // extra nodes (ScriptNodesMore.cs)
import { PLUS_NODES, checkPlusNode, listensPlus, PLUS_GIVE_NODES, isModelKind } from "./script-plus.js";   // On load, models, quests, Challenge (ScriptNodesPlus.cs)

export const NODE_TYPES = {
  // Keep in step with ScriptLibrary.cs: type -> [inputs, outputs]
  OnStart: [0, 1], OnInteract: [1, 2], OnEnter: [1, 2], OnExit: [1, 2], OnTimer: [1, 2], OnHit: [0, 3], OnMessage: [1, 2],
  Branch: [2, 2], Sequence: [1, 4], ForLoop: [3, 3], While: [2, 2], Delay: [2, 1], DoOnce: [1, 1], Cooldown: [2, 2],
  Chance: [2, 2], FlipFlop: [1, 3], Stop: [1, 0],
  Add: [2, 1], Subtract: [2, 1], Multiply: [2, 1], Divide: [2, 1], Modulo: [2, 1], Min: [2, 1], Max: [2, 1],
  Abs: [1, 1], Round: [1, 1], Negate: [1, 1], Clamp: [3, 1], Random: [3, 1], Distance: [2, 1],
  Compare: [3, 1], Same: [2, 1], And: [2, 1], Or: [2, 1], Not: [1, 1], Exists: [1, 1],
  Number: [1, 1], Bool: [1, 1], Text: [1, 1], Join: [2, 1], MakeVector: [3, 1], SplitVector: [1, 3], AddVector: [2, 1], Time: [0, 1],
  GetVar: [1, 1], SetVar: [3, 1], ChangeVar: [3, 1],
  Self: [0, 1], Find: [1, 1], PositionOf: [1, 1], PlayerName: [1, 1], PlayersNear: [1, 1],
  MoveTo: [4, 1], MoveBy: [4, 1], RotateBy: [4, 1], SetVisible: [3, 1], SetColor: [3, 1], Door: [3, 1], Light: [3, 1],
  SignText: [3, 1], Spawn: [3, 2], Destroy: [2, 1], Sound: [3, 1], Notify: [5, 1], Give: [4, 1], Send: [2, 1], Log: [2, 1],
  QuestProgress: [4, 1], StartQuest: [3, 1], QuestActive: [1, 1], QuestDone: [1, 1],
  OnUIButton: [2, 2], ShowUI: [4, 1], HideUI: [4, 1], SetUIText: [4, 1], SetUIValue: [4, 1], SetUIVisible: [4, 1], GetUIValue: [2, 1], GetUIText: [2, 1],
  // Sounds and animations (Assets/Studio/Media/MediaNodes.cs, media.js)
  PlayEmitter: [2, 1], StopEmitter: [3, 1], SetEmitterVolume: [4, 1], PlaySoundAt: [4, 1], EmitterPlaying: [1, 1],
  PlayAnim: [3, 1], StopAnim: [3, 1], SetAnimSpeed: [3, 1], OnAnimEvent: [2, 2], AnimPlaying: [1, 1], AnimTime: [1, 1],
  OnUIChanged: [2, 3], OnUITimerDone: [2, 1], SetUIOptions: [4, 1], AddUIItem: [4, 1], SetUIColor: [4, 1], PlayUIAnim: [4, 1], StartUITimer: [4, 1], StopUITimer: [3, 1],
  // Lights & FX (the game's Placeables/PlaceNodes.cs)
  LightOn: [3, 1], LightColor: [3, 1], LightBrightness: [3, 1], LightIsOn: [1, 1], EmitterOn: [3, 1], EmitterRate: [3, 1], EmitterColor: [3, 1], EmitBurst: [3, 1],
  // Math, vectors, flow, functions, variables, events, physics, world, gameplay (script-nodes.js)
  ...MORE_NODES,
  // On load, model animations, player quests, Challenge (script-plus.js)
  ...PLUS_NODES,
};
export const PROP_KINDS = ["Block", "Door", "Plate", "Lamp", "Crate", "Sign", "Pillar", "Ball", "Key"]; // append only (game: ScriptLibrary.PropKinds)
// A placeable kind: one of the props, or a model ("Model:<name>", script-plus.js).
export const isKind = (kind) => PROP_KINDS.includes(kind) || isModelKind(kind);
export const GIVE_ITEMS = ["Water flask", "Apple", "Herb sprig", "Firewood", "Stone", "Bandage roll", "Lantern", "Compass", "Twine", "Wooden torch"];
const EVENTS = { interact: "OnInteract", enter: "OnEnter", exit: "OnExit", hit: "OnHit", ui: "OnUIButton", anim: "OnAnimEvent", key: "OnKey", hurt: "OnPlayerHurt" };

const LIMITS = {
  json: 48 * 1024, nodes: 200, links: 400, notes: 40, vars: 32, values: 8, text: 200, name: 32,
  perPlayer: Number(process.env.SCRIPT_OBJECTS_PER_PLAYER) || 30,
  perServer: Number(process.env.SCRIPT_OBJECTS_PER_SERVER) || 200,
  give: 5, givesPerMinute: 20, giveCooldownMs: 2000,
  reach: Number(process.env.SCRIPT_REACH) || 30,   // metres from the player that objects may be placed or moved
};
const CLAIM_RADIUS = Number(process.env.CLAIM_RADIUS) || 25;   // same as build.js
const OFFICIAL_BUILD = (process.env.SCRIPTS_OFFICIAL || "staff").toLowerCase();   // "staff" or "all"

const int = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
const num = (v, limit) => (Number.isFinite(v) ? Math.max(-limit, Math.min(limit, v)) : 0);
const round = (v) => Math.round(v * 1000) / 1000;
const text = (raw, max) => String(raw ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, max);
// Turns in degrees (0-360) and sizes (0.1-10, 1 when missing) for Create mode.
const angle = (v) => round((((Number.isFinite(v) ? v : 0) % 360) + 360) % 360);
const size = (v) => (Number.isFinite(v) && v > 0 ? round(Math.min(1000, Math.max(0.1, v))) : 1);
const varName = (s) => typeof s === "string" && /^[A-Za-z0-9 _]{1,24}$/.test(s);

// Wire bend points (reroutes) and comment kinds/colours from the script editor.
const MAX_VIA = 8, NOTE_COLORS = 8;
const viaOf = (via) => (Array.isArray(via) ? via : []).filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y))
  .slice(0, MAX_VIA).map((p) => ({ x: round(num(p.x, 20000)), y: round(num(p.y, 20000)) }));

// Checks a graph and returns { graph } with a cleaned copy, or { error }.
export function checkGraph(raw) {
  if (raw === "" || raw == null) return { graph: "" };
  if (typeof raw !== "string") return { error: "That script isn't valid." };
  if (raw.length > LIMITS.json) return { error: "That script is too big." };
  let g;
  try { g = JSON.parse(raw); } catch { return { error: "That script isn't valid." }; }
  if (!g || typeof g !== "object" || Array.isArray(g)) return { error: "That script isn't valid." };
  const nodes = Array.isArray(g.nodes) ? g.nodes : [];
  const links = Array.isArray(g.links) ? g.links : [];
  const notes = Array.isArray(g.notes) ? g.notes : [];
  const vars = Array.isArray(g.vars) ? g.vars : [];
  if (nodes.length > LIMITS.nodes) return { error: `Scripts can have at most ${LIMITS.nodes} nodes.` };
  if (links.length > LIMITS.links) return { error: `Scripts can have at most ${LIMITS.links} links.` };
  if (notes.length > LIMITS.notes || vars.length > LIMITS.vars) return { error: "That script has too many comments or variables." };
  const byId = new Map();
  const outNodes = [];
  for (const n of nodes) {
    if (!n || typeof n !== "object") return { error: "That script isn't valid." };
    const shape = Object.hasOwn(NODE_TYPES, n.type) ? NODE_TYPES[n.type] : null;
    if (!shape) return { error: `Unknown node "${text(n.type, 24)}".` };
    const id = int(n.id, 1, 1_000_000, 0);
    if (!id || byId.has(id)) return { error: "That script has broken node ids." };
    if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) return { error: "That script isn't valid." };
    const values = (Array.isArray(n.values) ? n.values : []).slice(0, Math.min(LIMITS.values, shape[0])).map((v) => text(v, LIMITS.text));
    if (n.type === "Give") {
      if (!GIVE_ITEMS.includes(values[1] ?? GIVE_ITEMS[1])) return { error: "Give item can only hand out plain supplies." };
      const count = Number(values[2] ?? "1");
      if (!Number.isFinite(count) || count < 1 || count > LIMITS.give) return { error: `Give item gives at most ${LIMITS.give}.` };
    }
    if (n.type === "Spawn" && values[1] != null && !PROP_KINDS.includes(values[1])) return { error: "Unknown prop to spawn." };
    if ((n.type === "GetVar" && values[0] != null && !varName(values[0])) || ((n.type === "SetVar" || n.type === "ChangeVar") && values[1] != null && !varName(values[1])))
      return { error: "Variable names use letters, numbers and spaces." };
    const more = checkMoreNode(n.type, values, { giveItems: GIVE_ITEMS, propKinds: PROP_KINDS, maxGive: LIMITS.give }); if (more) return { error: more };
    const plus = checkPlusNode(n.type, values, { giveItems: GIVE_ITEMS, maxGive: LIMITS.give }); if (plus) return { error: plus };
    const clean = { id, type: n.type, x: round(num(n.x, 20000)), y: round(num(n.y, 20000)), values };
    byId.set(id, clean);
    outNodes.push(clean);
  }
  const outLinks = [];
  const taken = new Set();
  for (const l of links) {
    if (!l || typeof l !== "object") return { error: "That script isn't valid." };
    const a = byId.get(l.a), b = byId.get(l.b);
    if (!a || !b || a === b) return { error: "That script has a broken link." };
    const ap = int(l.ap, 0, NODE_TYPES[a.type][1] - 1, -1), bp = int(l.bp, 0, NODE_TYPES[b.type][0] - 1, -1);
    if (ap < 0 || bp < 0) return { error: "That script has a broken link." };
    const key = `${l.a}:${ap}>${l.b}:${bp}`;
    if (taken.has(key)) continue;
    taken.add(key);
    outLinks.push({ a: a.id, ap, b: b.id, bp, via: viaOf(l.via) });
  }
  const outNotes = notes.map((c) => ({
    x: round(num(c?.x, 20000)), y: round(num(c?.y, 20000)),
    w: Math.max(120, Math.min(4000, Number.isFinite(c?.w) ? c.w : 320)), h: Math.max(60, Math.min(4000, Number.isFinite(c?.h) ? c.h : 200)),
    text: text(c?.text, LIMITS.text),
    kind: c?.kind === 1 ? 1 : 0, color: int(c?.color, 0, NOTE_COLORS - 1, 0),
  }));
  const names = new Set();
  const outVars = [];
  for (const v of vars) {
    if (!v || !varName(v.name) || names.has(v.name)) return { error: "Variable names use letters, numbers and spaces, once each." };
    names.add(v.name);
    outVars.push({ name: v.name, type: ["Number", "Bool", "Text"].includes(v.type) ? v.type : "Number", value: text(v.value, LIMITS.text) });
  }
  const nextId = Math.max(int(g.nextId, 1, 2_000_000, 1), ...outNodes.map((n) => n.id + 1), 1);
  const graph = { v: 1, name: text(g.name, LIMITS.name) || "Script", nextId, nodes: outNodes, links: outLinks, notes: outNotes, vars: outVars };
  return { graph: JSON.stringify(graph), parsed: graph };
}

export function createScripts({ servers, send, broadcast, rank, ac, placed }) {
  const CAT = "script";

  // Per-world script state. Objects are placed-store records (cat "script");
  // `things` is a live view of them by id.
  function stateOf(world) {
    if (!world.scripts) world.scripts = { seq: 0, things: { get: (id) => thingOf(world, id), get size() { return placed.list(world, CAT).length; }, values: () => placed.list(world, CAT).map(asThing) } };
    return world.scripts;
  }
  const everyone = (world) => placed.meta(world, "scripts.everyone") !== false;
  const asThing = (r) => ({ id: r.id, kind: r.kind, label: r.label, owner: r.owner, ownerName: r.ownerName, x: r.x, y: r.y, z: r.z,
                           rx: r.rx || 0, ry: r.ry, rz: r.rz || 0, sx: r.sx || 1, sy: r.sy || 1, sz: r.sz || 1, graph: r.data, state: r.state });
  function thingOf(world, id) {
    const r = placed.get(world, id);
    return r && r.cat === CAT ? asThing(r) : null;
  }
  const store = (world, t) => placed.put(world, { id: t.id, cat: CAT, kind: t.kind, owner: t.owner, ownerName: t.ownerName, label: t.label,
                                                  x: t.x, y: t.y, z: t.z, rx: t.rx, ry: t.ry, rz: t.rz, sx: t.sx, sy: t.sy, sz: t.sz,
                                                  data: t.graph || "", state: t.state || "" });
  const newId = () => "t" + randomBytes(4).toString("hex");
  const worldOf = (c) => (c.room ? servers.get(c.room) : null);
  const error = (c, msg) => send(c.ws, { t: "script_error", msg });
  const wire = (t, world) => ({ id: t.id, kind: t.kind, label: t.label, owner: t.owner, ownerName: t.ownerName, x: t.x, y: t.y, z: t.z,
                                rx: t.rx, ry: t.ry, rz: t.rz, sx: t.sx, sy: t.sy, sz: t.sz, graph: t.graph, state: t.state || "",
                                rev: world ? revOf(world, t.id) : 0 });
  // The game picks the id (so its undo can find the object again); a fresh one when it's taken or malformed.
  const idFor = (world, id) => (typeof id === "string" && /^t[0-9a-f]{8}$/.test(id) && !placed.get(world, id) ? id : newId());

  // A small token bucket per player and kind of message.
  function allowed(c, kind, perSecond, burst) {
    const now = Date.now();
    const b = (c.scriptRate ||= {})[kind] ||= { tokens: burst, at: now };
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
  const canEdit = (c, world, t) => !c.guest && (t.owner === c.user || rank(c) >= 1 || allows(world, c, "edit", placed));
  placed.editable?.(CAT, canEdit);   // who may hold the edit lock (placed.js)
  const override = (c, world) => !c.guest && (rank(c) >= 1 || allows(world, c, "edit", placed));

  // Base building claim posts (cat "build", build.js): inside someone else's
  // claim only players authorized at that post (or staff / the server owner) build.
  function claimed(c, world, x, z) {
    if (override(c, world)) return false;
    for (const r of placed.list(world, "build")) {
      if (r.kind !== "Claim post" || Math.hypot(r.x - x, r.z - z) > CLAIM_RADIUS) continue;
      let auth = [];
      try { auth = JSON.parse(r.data || "{}").auth || []; } catch { auth = []; }
      if (r.owner !== c.user && !auth.includes(c.user)) return true;
    }
    return false;
  }

  // Revisions: each change bumps an object's rev. A script saved from an older
  // rev by someone other than the last editor is a conflict and is refused.
  const revs = (world) => (world.scriptRevs ||= new Map());
  const revOf = (world, id) => revs(world).get(id)?.rev || 0;
  const bump = (world, id, c) => revs(world).set(id, { rev: revOf(world, id) + 1, by: c.user });
  // Puts one player's copy back to what the server has (after a refused change).
  const resync = (c, world, t) => t && send(c.ws, { t: "script_thing", thing: wire(t, world) });
  function busy(c, world, t) {
    const l = placed.lockedFor?.(world, t.id, c);
    if (!l) return false;
    resync(c, world, t);
    error(c, `${l.name || "Someone"} is editing this right now.`);
    return true;
  }

  // The player must be near where they place or move something.
  function near(c, x, y, z, limit = LIMITS.reach) {
    const s = c.state;
    if (!s) return true;
    return Math.hypot(s.x - x, s.y - y, s.z - z) <= limit;
  }

  function hello(c) {
    const world = worldOf(c);
    if (!world) return;
    // official: building here stays with staff. The game blocks Create mode on
    // its side when this is true, so a server with SCRIPTS_OFFICIAL=all says false.
    send(c.ws, { t: "script_world", everyone: everyone(world), official: !!world.official && OFFICIAL_BUILD !== "all" });
    placed.snapshot(c, world);   // every placed object, scripts included (placed.js)
  }

  function place(c, m) {
    const world = worldOf(c);
    if (!world) return;
    if (!canBuild(c, world)) return error(c, world.official ? "Only staff can build on official servers." : c.guest ? "Guests can't build. Create an account to build." : "Only the server owner can build here.");
    if (!allowed(c, "place", 1, 3)) return error(c, "Slow down a little.");
    const s = stateOf(world);
    const kind = isKind(m.kind) ? m.kind : null;
    if (!kind) return error(c, "Unknown object.");
    if (s.things.size >= LIMITS.perServer) return error(c, `This server has the most objects allowed (${LIMITS.perServer}).`);
    let mine = 0;
    for (const t of s.things.values()) if (t.owner === c.user) mine++;
    if (mine >= LIMITS.perPlayer && rank(c) < 1) return error(c, `You have placed the most objects allowed (${LIMITS.perPlayer}).`);
    const x = num(m.x, 5000), y = num(m.y, 5000), z = num(m.z, 5000);
    if (!near(c, x, y, z)) return error(c, "Place objects close to you.");
    if (claimed(c, world, x, z)) return error(c, "That's inside someone else's claim.");
    if (typeof m.graph === "string" && m.graph && m.graph !== starter(kind) && !isStarter(kind, m.graph) && !allows(world, c, "scripts", placed)) return error(c, "The server owner hasn't let you write scripts here.");
    const checked = checkGraph(typeof m.graph === "string" ? m.graph : "");
    if (checked.error) return error(c, checked.error);
    const t = { id: idFor(world, m.id), kind, label: text(m.label, LIMITS.name) || kind, owner: c.user, ownerName: c.name || "",
                x: round(x), y: round(y), z: round(z), rx: angle(m.rx), ry: angle(m.ry), rz: angle(m.rz), sx: size(m.sx), sy: size(m.sy), sz: size(m.sz),
                graph: typeof m.graph === "string" ? checked.graph : starter(kind) };
    store(world, t);
    revs(world).delete(t.id);
    bump(world, t.id, c);
    broadcast(world, { t: "script_thing", thing: wire(t, world) });
  }

  function update(c, m) {
    const world = worldOf(c);
    const t = world && stateOf(world).things.get(m.id);
    if (!t) return error(c, "That object is gone.");
    if (!canEdit(c, world, t)) { resync(c, world, t); return error(c, "Only the owner, the server owner or staff can change this."); }
    if (busy(c, world, t)) return;
    if (!allowed(c, "update", 4, 10)) { resync(c, world, t); return error(c, "Slow down a little."); }
    let graph = t.graph;
    const newGraph = typeof m.graph === "string" && m.graph !== t.graph;
    if (newGraph) {
      if (!allows(world, c, "scripts", placed)) { resync(c, world, t); return error(c, "The server owner hasn't let you write scripts here."); }
      const r = revs(world).get(t.id);
      if (Number.isInteger(m.base) && m.base > 0 && r && m.base !== r.rev && r.by !== c.user) {
        resync(c, world, t);
        return error(c, "Someone else changed this script first. Their version is loaded, so make your change again.");
      }
      const checked = checkGraph(m.graph);
      if (checked.error) return error(c, checked.error);
      graph = checked.graph;
    }
    const x = num(m.x, 5000), y = num(m.y, 5000), z = num(m.z, 5000);
    const moved = Math.hypot(x - t.x, y - t.y, z - t.z) > 0.001;
    if (moved && !near(c, x, y, z)) { resync(c, world, t); return error(c, "Move objects close to you."); }
    if (moved && claimed(c, world, x, z)) { resync(c, world, t); return error(c, "That's inside someone else's claim."); }
    if (moved) { t.x = round(x); t.y = round(y); t.z = round(z); }
    for (const k of ["rx", "ry", "rz"]) if (Number.isFinite(m[k])) t[k] = angle(m[k]);
    for (const k of ["sx", "sy", "sz"]) if (Number.isFinite(m[k])) t[k] = size(m[k]);
    if (typeof m.label === "string") t.label = text(m.label, LIMITS.name) || t.kind;
    t.graph = graph;
    if (newGraph) t.state = "";   // new script: start fresh (moving keeps doors open, lights on...)
    store(world, t);
    bump(world, t.id, c);
    broadcast(world, { t: "script_thing", thing: wire(t, world) });
  }

  function remove(c, m) {
    const world = worldOf(c);
    const s = world && stateOf(world);
    const t = s && s.things.get(m.id);
    if (!t) return;
    if (!canEdit(c, world, t)) { resync(c, world, t); return error(c, "Only the owner, the server owner or staff can remove this."); }
    if (!override(c, world) && busy(c, world, t)) return;   // staff and the server owner can still remove it
    placed.drop(world, t.id);
    revs(world).delete(t.id);
    broadcast(world, { t: "script_gone", id: t.id });
  }

  // Player events: the server numbers them so every game seeds its random
  // numbers the same, and only relays events the object's script listens for.
  function event(c, m) {
    const world = worldOf(c);
    const s = world && stateOf(world);
    const t = s && s.things.get(m.id);
    if (!t || !Object.hasOwn(EVENTS, m.ev)) return;
    if (!allowed(c, "event", 10, 20)) return;
    if (m.ev !== "ui" && m.ev !== "anim" && c.state && Math.hypot(c.state.x - t.x, c.state.y - t.y, c.state.z - t.z) > 80) return;   // far away: ignore (UI buttons and animation events work from anywhere)
    const listens = t.graph && (m.ev === "ui" ? /"OnUI(Button|Changed)"/.test(t.graph) : (t.graph.includes(`"${EVENTS[m.ev]}"`) || listensMore(m.ev, t.graph) || listensPlus(m.ev, t.graph)));
    if (!listens) return;
    const amount = m.ev === "hit" ? Math.max(0, Math.min(50, Number(m.amount) || 0))
                 : m.ev === "ui" ? Math.max(-1e6, Math.min(1e6, Number(m.amount) || 0))   // slider / toggle value
                 : m.ev === "hurt" ? Math.max(0, Math.min(200, Number(m.amount) || 0)) : 0;   // health lost
    broadcast(world, { t: "script_fire", id: t.id, ev: m.ev, node: int(m.node, 0, 1_000_000, 0), by: c.id, seq: ++s.seq, amount });
  }

  // Give item: the object's script must contain a Give node with this item and
  // count. Limited per player, then recorded in the anti-cheat item ledger.
  function give(c, m) {
    const world = worldOf(c);
    const s = world && stateOf(world);
    const t = s && s.things.get(m.id);
    if (!t || !t.graph) return;
    const item = int(m.item, 1, GIVE_ITEMS.length, 0), n = int(m.n, 1, LIMITS.give, 0);
    if (!item || !n) return;
    let graph;
    try { graph = JSON.parse(t.graph); } catch { return; }
    const node = graph.nodes.find((x) => x.id === m.node && (GIVE_NODES.includes(x.type) || PLUS_GIVE_NODES.includes(x.type)));   // Give item, Pickup, Quest giver
    if (!node || node.values[1] !== GIVE_ITEMS[item - 1] || Number(node.values[2] ?? "1") !== n) return ac?.flag?.(c, "items", `script give that the object's script doesn't have (${t.id})`);
    if (c.state && Math.hypot(c.state.x - t.x, c.state.y - t.y, c.state.z - t.z) > 30) return;
    const now = Date.now();
    const g = (c.scriptGives ||= { at: [], last: new Map() });
    g.at = g.at.filter((at) => now - at < 60_000);
    const key = t.id + ":" + node.id;
    if (g.at.length >= LIMITS.givesPerMinute || now - (g.last.get(key) || 0) < LIMITS.giveCooldownMs) return error(c, "That gives items a bit too often. Try again in a moment.");
    g.at.push(now);
    g.last.set(key, now);
    ac?.gained?.(c, item, n);
    send(c.ws, { t: "script_given", item, n });
  }

  // Take cash / Give cash. {t:"script_cash", id, node, op:"take"|"give", n, r}
  // The node must be in the object's script with exactly that amount. Take:
  // the purse must hold it (anti-cheat ledger for cash), it goes into the
  // object's till. Give: paid from the till, or minted by objects on official
  // servers (only staff build there). Answer {t:"script_cash", r, ok, why}.
  const CASH = 45;
  const tillKey = (t) => "till:" + t.id;
  function till(world, t) { const v = placed.meta(world, tillKey(t)); return Number.isInteger(v) && v > 0 ? v : 0; }
  function cash(c, m) {
    const r = int(m.r, 0, 1e9, 0);
    const answer = (ok, why) => send(c.ws, { t: "script_cash", r, ok, why: why || undefined, op: m.op === "give" ? "give" : "take" });
    const world = worldOf(c);
    const s = world && stateOf(world);
    const t = s && s.things.get(m.id);
    if (!t || !t.graph || (m.op !== "take" && m.op !== "give")) return answer(false, "That object can't move cash.");
    if (c.guest && m.op === "give") return answer(false, "Guests can't be paid. Create an account first.");
    const n = int(m.n, 1, CASH_NODE_MAX, 0);
    if (!n) return answer(false, "That amount isn't allowed.");
    let graph;
    try { graph = JSON.parse(t.graph); } catch { return answer(false); }
    const type = m.op === "give" ? "GiveCash" : "TakeCash";
    const node = (graph.nodes || []).find((x) => x.id === m.node && x.type === type);
    if (!node || Number(node.values?.[1] ?? "10") !== n) { ac?.flag?.(c, "items", `script cash that the object's script doesn't have (${t.id})`); return answer(false, "That object's script doesn't do that."); }
    if (c.state && Math.hypot(c.state.x - t.x, c.state.y - t.y, c.state.z - t.z) > LIMITS.reach) return answer(false, "Too far away.");
    if (!allowed(c, "cash", 1, 5)) return answer(false, "Slow down a little.");
    if (m.op === "take") {
      if (!ac?.spend?.(c, CASH, n, "paying a scripted object")) return answer(false, "Not enough cash.");
      placed.meta(world, tillKey(t), till(world, t) + n);
      return answer(true);
    }
    const now = Date.now();
    const g = (c.scriptGives ||= { at: [], last: new Map() });
    g.at = g.at.filter((at) => now - at < 60_000);
    const key = t.id + ":" + node.id;
    if (g.at.length >= LIMITS.givesPerMinute || now - (g.last.get(key) || 0) < LIMITS.giveCooldownMs) return answer(false, "That pays out a bit too often. Try again in a moment.");
    const mint = !!world.official && OFFICIAL_BUILD !== "all";
    const have = till(world, t);
    if (!mint && have < n) return answer(false, "This object's till is empty.");
    g.at.push(now);
    g.last.set(key, now);
    if (!mint) placed.meta(world, tillKey(t), have - n);
    ac?.gained?.(c, CASH, n);   // into the purse; the game follows the wallet
    answer(true);
  }

  function rules(c, m) {
    const world = worldOf(c);
    if (!world || world.official) return;
    if (world.owner !== c.user && rank(c) < 2) return error(c, "Only the server owner can change who builds.");
    const on = placed.meta(world, "scripts.everyone", m.everyone !== false);
    broadcast(world, { t: "script_rules", everyone: on });
  }

  // Every message waits for the world's saved objects to be loaded first.
  function handle(c, m) {
    if (typeof m.t !== "string" || !m.t.startsWith("script_")) return false;
    const world = worldOf(c);
    if (!world) return true;
    if (!world.placedLoaded) { placed.ready(world).then(() => { if (c.room === world.id) run(c, m); }); return true; }
    return run(c, m);
  }
  function run(c, m) {
    switch (m.t) {
      case "script_hello": hello(c); return true;
      case "script_place": place(c, m); return true;
      case "script_update": update(c, m); return true;
      case "script_remove": remove(c, m); return true;
      case "script_event": event(c, m); return true;
      case "script_give": give(c, m); return true;
      case "script_cash": cash(c, m); return true;
      case "script_rules": rules(c, m); return true;
    }
    return false;
  }

  return { handle, checkGraph, LIMITS };
}

// The example script a new object starts with when the game didn't send one.
// The script the game puts on a new object (ScriptWorld.Starter in the game).
// The game writes it with its own JSON (every node carries all its default
// values), so it never equals starter() above character for character, and a
// player without the "scripts" permission was refused a plain Lamp, Sign or
// Plate. This compares the shape instead: the same nodes at the same places,
// the same links, and the values the game sets on purpose. Other values are the
// node defaults (sound, colour), which a player could pick in Create mode anyway.
const STARTERS = {
  Door: { nodes: [["OnInteract", 0, 0, { 0: "Open / close" }], ["Door", 300, 0, {}]], links: [[1, 0, 2, 0]] },
  Lamp: { nodes: [["OnInteract", 0, 0, { 0: "Switch" }], ["FlipFlop", 280, 0, {}], ["Light", 520, 0, {}]],
          links: [[1, 0, 2, 0], [2, 0, 3, 0], [2, 1, 3, 0], [2, 2, 3, 2]] },
  Plate: { nodes: [["OnEnter", 0, 0, { 0: "1" }], ["Sound", 300, 0, { 1: "Click" }]], links: [[1, 0, 2, 0]] },
  Sign: { nodes: [["OnStart", 0, 0, {}], ["SignText", 300, 0, { 2: "Welcome" }]], links: [[1, 0, 2, 0]] },
};
const otherStarter = (kind) => ({ nodes: [["OnInteract", 0, 0, {}], ["Notify", 300, 0, { 1: `Hello from your ${kind.toLowerCase()}!` }], ["Sound", 300, 240, {}]],
                                  links: [[1, 0, 2, 0], [2, 0, 3, 0]] });
export function isStarter(kind, json) {
  let g;
  try { g = JSON.parse(json); } catch { return false; }
  const want = STARTERS[kind] || otherStarter(String(kind || ""));
  const nodes = Array.isArray(g?.nodes) ? g.nodes : [], links = Array.isArray(g?.links) ? g.links : [];
  if (nodes.length !== want.nodes.length || links.length !== want.links.length) return false;
  if ((Array.isArray(g.notes) && g.notes.length) || (Array.isArray(g.vars) && g.vars.length)) return false;
  for (let i = 0; i < want.nodes.length; i++) {
    const [type, x, y, values] = want.nodes[i], n = nodes[i];
    if (!n || n.id !== i + 1 || n.type !== type || Number(n.x) !== x || Number(n.y) !== y) return false;
    for (const [k, v] of Object.entries(values)) if (!Array.isArray(n.values) || n.values[k] !== v) return false;
  }
  for (let i = 0; i < want.links.length; i++) {
    const [a, ap, b, bp] = want.links[i], l = links[i];
    if (!l || l.a !== a || l.ap !== ap || l.b !== b || l.bp !== bp || (Array.isArray(l.via) && l.via.length)) return false;
  }
  return true;
}

function starter(kind) {
  const g = { v: 1, name: kind + " script", nextId: 3, nodes: [], links: [], notes: [], vars: [] };
  if (kind === "Door") {
    g.nodes.push({ id: 1, type: "OnInteract", x: 0, y: 0, values: ["Open / close"] }, { id: 2, type: "Door", x: 300, y: 0, values: ["", "", "Toggle"] });
    g.links.push({ a: 1, ap: 0, b: 2, bp: 0 });
  } else return "";
  return JSON.stringify(g);
}
