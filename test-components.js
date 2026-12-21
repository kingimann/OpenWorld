// Local checks for components.js: set cleaning and limits (checkSet), tags and
// layers, world budgets, edit rights, physics authority and state checks,
// health, pickups and interact, with a stand-in placed store.
import { existsSync, readFileSync } from "node:fs";
import { checkSet, cleanTags, createComponents, COMP_NODES, LIMITS, SCHEMA } from "./components.js";
import { NODE_TYPES } from "./scripts.js";

const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); process.exit(1); } console.log("ok  ", msg); };
const comp = (t, values = {}, on = true) => ({ t, on, k: Object.keys(values), v: Object.values(values) });
const set = (c, more = {}) => JSON.stringify({ v: 1, tag: "", layer: "", c, ...more });
const tags = cleanTags({ tags: ["Coin"], layers: [{ name: "Ghosts", players: false, mask: 1 }] });

// ---- the schema is the game's ----
const game = process.env.UNITY_COMP_SCHEMA || new URL("../Assets/Studio/Resources/CompSchema.json", import.meta.url);
if (process.env.UNITY_COMP_SCHEMA || existsSync(game)) assert(JSON.stringify(JSON.parse(readFileSync(game, "utf8"))) === JSON.stringify(SCHEMA), "components-schema.json matches the game's CompSchema.json");
assert(Object.keys(COMP_NODES).every((k) => NODE_TYPES[k]), "component script nodes are known to scripts.js");

// ---- checkSet ----
let r = checkSet(set([comp("Rigidbody", { mass: "2" }), comp("BoxCollider")]), "script", tags);
assert(!r.error && r.set.c.length === 2 && r.set.c[0].k.length === SCHEMA.types[0].fields.length, "a plain set passes with every field filled in");
assert(checkSet("nope", "script", tags).error, "not JSON is refused");
assert(checkSet(set([comp("System.IO.File")]), "script", tags).error, "unknown types are refused");
assert(checkSet(set([comp("Script")]), "script", tags).error, "the virtual Script type is never stored");
assert(checkSet(set([comp("Rigidbody"), comp("Rigidbody")]), "script", tags).error, "one Rigidbody per object");
assert(checkSet(set([comp("BoxCollider"), comp("BoxCollider"), comp("SphereCollider"), comp("CapsuleCollider"), comp("BoxCollider")]), "script", tags).error, `at most ${LIMITS.colliders} colliders`);
assert(checkSet(set([comp("HingeJoint")]), "script", tags).error, "joints need a Rigidbody");
assert(checkSet(set(Array.from({ length: LIMITS.perObject + 1 }, () => comp("Spin"))), "script", tags).error, `at most ${LIMITS.perObject} components`);
r = checkSet(set([comp("Rigidbody", { mass: "99999", gravity: "maybe", detection: "Magic" }), comp("Light", { color: "red", intensity: "NaN", offset: "1,2,<b>" })]), "model", tags);
const rb = r.set.c[0], light = r.set.c[1];
const val = (e, k) => e.v[e.k.indexOf(k)];
assert(val(rb, "mass") === "500" && val(rb, "gravity") === "true" && val(rb, "detection") === "Discrete", "numbers are clamped, bools and choices fall back");
{
  assert(val(rb, "interpolation") === "Interpolate" && val(rb, "freezePositionY") === "false", "existing bodies retain interpolation and unrestricted axes");
  const axes = ["X", "Y", "Z"].flatMap(a => ["freezePosition" + a, "freezeRotation" + a]);
  const options = Object.fromEntries(axes.map(key => [key, "true"]));
  const advanced = checkSet(set([comp("Rigidbody", { ...options, detection: "Speculative", interpolation: "Extrapolate", kinematic: "true" }),
    comp("BoxCollider", { contactOffset: "-1" }), comp("SphereCollider", { contactOffset: "3" }),
    comp("CapsuleCollider", { contactOffset: "0.024" }), comp("MeshCollider")]), "model", tags);
  assert(!advanced.error && axes.every(key => val(advanced.set.c[0], key) === "true"), "all six body constraints survive validation");
  assert(val(advanced.set.c[0], "detection") === "Speculative" && val(advanced.set.c[0], "interpolation") === "Extrapolate", "kinematic speculative collision and extrapolation are accepted");
  assert(advanced.set.c.slice(1).map(e => val(e, "contactOffset")).join(",") === "0.001,0.1,0.024,0.01", "collider contact margins are bounded and defaulted");
  const links = Array.from({length:8}, (_, i) => comp("Connection", {
    event: "Button pressed", target: "t0000000" + i, action: "Toggle door"
  }, i < 7));
  assert(checkSet(set(links), "model", tags).data === set(links), "eight button connections round-trip in order with independent targets and enabled states");
  assert(checkSet(set([...links, links[0]]), "model", tags).error, "a ninth connection is refused");
  const targetId = "t".repeat(96);
  const cleaned = checkSet(set([comp("Connection", { event: "Button pressed", target: "<>" + targetId + "x", action: "Toggle door" })]), "script", tags);
  assert(val(cleaned.set.c[0], "target") === targetId, "connection target IDs are cleaned and limited to 96 characters");
  assert(checkSet(set([comp("Connection", { event: "Unknown", action: "Unknown" })]), "script", tags).error,
    "unsupported events cannot be silently turned into button presses");
}
assert(val(light, "color") === "#FFE2B8" && val(light, "intensity") === "1.5" && val(light, "offset") === "1,2,0", "colours, NaN and vectors are cleaned");
r = checkSet(set([comp("Pickup", { prompt: "<script>alert(1)</script>\u0007Take" })]), "ui", tags);
assert(!val(r.set.c[0], "prompt").includes("<"), "text is cleaned");
assert(checkSet(set([], { tag: "Coin" }), "script", tags).data.includes("Coin"), "tags from this world are accepted");
assert(checkSet(set([], { tag: "Boss" }), "script", tags).error, "unknown tags are refused");
assert(checkSet(set([], { tag: "Player" }), "script", tags).error, "objects can't be tagged Player");
assert(checkSet(set([], { layer: "Ghosts" }), "script", tags).data.includes("Ghosts"), "layers from this world are accepted");
assert(checkSet(set([], { layer: "Nope" }), "script", tags).error, "unknown layers are refused");
assert(checkSet(set([]), "script", tags).data === "", "an empty set clears the record");
assert(checkSet("x".repeat(LIMITS.json + 1), "script", tags).error, "oversized sets are refused");

// ---- tags and layers ----
const t2 = cleanTags({ tags: ["A", "A", "<x>", ""], layers: [{ name: "Default" }, { name: "One", mask: 3 }, { name: "Two", mask: 1 }, { name: "One" }] });
assert(t2.tags.filter((x) => x === "A").length === 1 && t2.tags.includes("x") && t2.tags[0] === "Untagged", "tags are cleaned, unique, after the built-in ones");
assert(t2.layers.length === 2 && t2.layers[0].mask === 3 && t2.layers[1].mask === 1 && cleanTags({ layers: [{ name: "P", mask: 2 }, { name: "Q", mask: 0 }] }).layers[0].mask === 0, "layer names are unique, Default is reserved, the matrix is symmetric");
assert(cleanTags({ layers: Array.from({ length: 20 }, (_, i) => ({ name: "L" + i })) }).layers.length === LIMITS.layers, `at most ${LIMITS.layers} layers`);

// ---- the module ----
const store = new Map();
const meta = new Map();
const dropHooks = [];
const placed = {
  list: (w, cat) => [...store.values()].filter((x) => x.cat === cat),
  get: (w, id) => store.get(id) || null,
  put: (w, rec) => { const x = { sx: 1, sy: 1, sz: 1, ...rec }; store.set(x.id, x); return x; },
  drop: (w, id) => { const had = store.delete(id); if (had) for (const fn of dropHooks) fn(w, id); return had; },
  meta: (w, key, v) => { if (v === undefined) return meta.get(key); meta.set(key, v); return v; },
  ready: async () => {},
  keeperOf: (w) => w.players.values().next().value || null,
  lockedFor: (w, id, c) => (w.locks?.[id] && w.locks[id] !== c ? { name: "Ann" } : null),
  onDrop: (fn) => dropHooks.push(fn),
};
const sent = [], said = [], flags = [], gained = [];
const sam = { id: 1, room: "w1", user: "sam", name: "Sam", state: { x: 0, y: 0, z: 0 }, ws: "sam" };
const ann = { id: 2, room: "w1", user: "ann", name: "Ann", state: { x: 1, y: 0, z: 0 }, ws: "ann" };
const guest = { id: 3, room: "w1", user: "guest-1", guest: true, state: { x: 0, y: 0, z: 0 }, ws: "guest" };
const world = { id: "w1", owner: "owner-1", official: false, placedLoaded: true, placed: true, players: new Map([[1, sam], [2, ann]]) };
const servers = new Map([["w1", world]]);
const ac = { gained: (c, item, n) => gained.push([c.user, item, n]), flag: (c, kind) => flags.push([c.user, kind]) };
const comps = createComponents({ servers, placed, ac, rank: (c) => c.rank || 0, send: (ws, m) => said.push({ ws, ...m }), broadcast: (w, m, except) => sent.push({ ...m, except }) });
const last = (t) => [...sent].reverse().find((m) => m.t === t);
const told = (ws) => [...said].reverse().find((m) => m.ws === ws);

store.set("t00000001", { id: "t00000001", cat: "script", kind: "Crate", owner: "sam", label: "Crate", x: 0, y: 0, z: 0, data: "" });
store.set("t00000002", { id: "t00000002", cat: "script", kind: "Ball", owner: "ann", label: "Ball", x: 2, y: 0, z: 0, data: "" });
store.set("b1", { id: "b1", cat: "build", owner: "sam", x: 0, y: 0, z: 0 });

comps.handle(sam, { t: "comp_set", id: "t00000001", data: set([comp("Rigidbody"), comp("BoxCollider"), comp("Health", { max: "30", respawn: "5" }), comp("Pickup", { item: "Stone", count: "3" })]) });
assert(store.has("c:t00000001") && last("comp_set")?.id === "t00000001", "the owner adds components and everyone hears it");
comps.handle(ann, { t: "comp_set", id: "t00000001", data: set([comp("Spin")]) });
assert(told("ann")?.t === "comp_error" && told("ann").msg.includes("owner"), "other players can't change someone's object");
comps.handle(guest, { t: "comp_set", id: "t00000001", data: set([comp("Spin")]) });
assert(told("guest")?.t === "comp_error", "guests can't change objects");
comps.handle(sam, { t: "comp_set", id: "b1", data: set([comp("Spin")]) });
assert(told("sam")?.msg.includes("gone"), "only object kinds that take components");
world.locks = { t00000001: ann };
comps.handle(sam, { t: "comp_set", id: "t00000001", data: set([comp("Spin")]) });
assert(told("sam")?.msg.includes("editing"), "objects someone else is editing are refused");
world.locks = {};
comps.handle({ ...sam, rank: 1, compRate: {} }, { t: "comp_set", id: "t00000002", data: set([comp("Rigidbody"), comp("Light")]) });
assert(store.has("c:t00000002"), "staff can change anyone's object");

// ---- budgets ----
for (let i = 0; i < LIMITS.lights; i++) store.set("c:x" + i, { id: "c:x" + i, cat: "comp", kind: "script", owner: "zed", data: set([comp("Light")]) });
const busy = { ...sam, compRate: {} };
comps.handle(busy, { t: "comp_set", id: "t00000001", data: set([comp("Rigidbody"), comp("BoxCollider"), comp("Health", { max: "30", respawn: "5" }), comp("Pickup", { item: "Stone", count: "3" }), comp("Light")]) });
assert(told("sam")?.msg.includes("lights"), "a full world budget refuses one more light");
for (let i = 0; i < LIMITS.lights; i++) store.delete("c:x" + i);

// ---- physics authority ----
sent.length = 0;
comps.tick();
assert(last("comp_auth")?.by === "1", "the keeper simulates bodies by default");
const state = (x, y = 0, z = 0, v = [0, 0, 0]) => [x, y, z, 0, 0, 0, 1, ...v];
comps.handle(ann, { t: "comp_phys", ids: ["t00000001"], p: state(0.5) });
assert(!last("comp_phys"), "only the authority may report a body");
comps.handle(sam, { t: "comp_phys", ids: ["t00000001"], p: state(0.5) });
assert(last("comp_phys")?.except === sam && last("comp_phys").ids[0] === "t00000001", "the authority's states go to everyone else");
comps.handle(ann, { t: "comp_claim", id: "t00000001" });
assert(last("comp_auth")?.by === "2", "a nearby player claims a body");
comps.handle(sam, { t: "comp_claim", id: "t00000001" });
assert(last("comp_auth")?.by === "2", "a claim can't be snatched while it's being pushed");
sent.length = 0;
ann.compRate = {}; const fast = ann;   // the same client (claims are held by the connection)
comps.handle(fast, { t: "comp_phys", ids: ["t00000001"], p: state(0.6, 0, 0, [500, 0, 0]) });
assert(!last("comp_phys"), "states faster than the speed limit are refused");
comps.handle(fast, { t: "comp_phys", ids: ["t00000001"], p: state(200) });
assert(!last("comp_phys"), "states far from where the object was placed are refused");
comps.handle(fast, { t: "comp_phys", ids: ["t00000001"], p: [0.6, NaN, 0, 0, 0, 0, 1, 0, 0, 0] });
assert(!last("comp_phys"), "non-numbers are refused");
comps.handle(fast, { t: "comp_phys", ids: ["t00000001"], p: state(0.7) });
assert(last("comp_phys")?.p[0] === 0.7, "a sensible state from the claimer passes");
const far = { ...ann, id: 9, state: { x: 40, y: 0, z: 0 } };
world.players.set(9, far);
comps.handle(far, { t: "comp_claim", id: "t00000001" });
assert(last("comp_auth")?.by !== "9", "players far away can't claim");
world.players.delete(9);
world.players.delete(2);
sent.length = 0;
comps.tick();
assert(last("comp_auth")?.by === "1", "a claimer who leaves hands the body back to the keeper");
world.players.set(2, ann);

// ---- health, pickups, interact ----
sent.length = 0;
comps.handle(ann, { t: "comp_hit", id: "t00000001", amount: 999 });
assert(last("comp_hp")?.hp === 0, "health is the server's: one capped hit of 50 breaks a 30 health crate");
const hpAfter = last("comp_hp").hp;
assert(hpAfter >= 0 && hpAfter <= 30, "health stays in range");
comps.handle({ ...ann, compRate: {} }, { t: "comp_hit", id: "t00000001", amount: 50 });
assert(last("comp_hp")?.hp === 0 && last("comp_hp").wait === 5, "health reaches zero and says when it comes back");
assert(last("script_fire")?.ev === "broken", "a broken scripted object fires On broken");
const picker = { ...sam, compRate: {} };
comps.handle(picker, { t: "comp_pickup", id: "t00000001" });
assert(gained.length === 0, "broken objects can't be picked up");
const live = world.comp.hp.get("t00000001"); live.until = 0;
comps.tick();
assert(last("comp_hp")?.hp === 30, "health refills after the respawn time");
comps.handle(picker, { t: "comp_pickup", id: "t00000001" });
assert(gained.at(-1)?.[1] === 5 && gained.at(-1)[2] === 3 && told("sam")?.t === "comp_given" && last("comp_taken")?.wait === 30, "a pickup gives its item through the ledger");
comps.handle({ ...picker, compRate: {} }, { t: "comp_pickup", id: "t00000001" });
assert(gained.length === 1, "a taken pickup can't be taken again until it's back");
comps.handle({ ...guest, compRate: {} }, { t: "comp_pickup", id: "t00000001" });
assert(gained.length === 1, "guests can't take pickups");
comps.handle(sam, { t: "comp_set", id: "t00000002", data: set([comp("Interactable", { cooldown: "10", range: "3" })]) });
comps.handle({ ...sam, rank: 1, compRate: {} }, { t: "comp_set", id: "t00000002", data: set([comp("Interactable", { cooldown: "10", range: "3" })]) });
sent.length = 0;
comps.handle({ ...ann, compRate: {} }, { t: "comp_use", id: "t00000002" });
assert(last("comp_used")?.by === "2", "interact presses go to everyone");
sent.length = 0;
comps.handle({ ...ann, compRate: {} }, { t: "comp_use", id: "t00000002" });
assert(!last("comp_used"), "the cooldown holds presses back");
comps.handle({ ...ann, compRate: {}, state: { x: 30, y: 0, z: 0 } }, { t: "comp_use", id: "t00000002" });
assert(!last("comp_used"), "presses from far away are ignored");

// ---- script events ----
store.get("t00000001").data = JSON.stringify({ nodes: [{ id: 4, type: "OnTriggerTag", values: ["Player"] }] });
sent.length = 0;
comps.handle({ ...ann, compRate: {} }, { t: "comp_event", id: "t00000001", ev: "trigger", node: 4 });
assert(last("script_fire")?.ev === "trigger" && last("script_fire").node === 4, "trigger events become script_fire");
sent.length = 0;
comps.handle({ ...ann, compRate: {} }, { t: "comp_event", id: "t00000001", ev: "trigger", node: 5 });
comps.handle({ ...ann, compRate: {} }, { t: "comp_event", id: "t00000001", ev: "interact", node: 4 });
assert(!last("script_fire"), "only nodes the script really has, only component events");

// ---- tags ----
comps.handle(sam, { t: "comp_tags", data: JSON.stringify({ tags: ["Gem"] }) });
assert(told("sam")?.msg.includes("owner"), "only the server owner or staff set tags");
const owner = { id: 7, room: "w1", user: "owner-1", ws: "owner", state: { x: 0, y: 0, z: 0 } };
comps.handle(owner, { t: "comp_tags", data: JSON.stringify({ tags: ["Gem"], layers: [{ name: "Ghosts", players: false }] }) });
assert(last("comp_tags")?.data.includes("Gem") && meta.get("comp.tags").layers[0].players === false, "the server owner sets tags and layers");
comps.handle(sam, { t: "comp_hello" });
assert(told("sam")?.t === "comp_live" && told("sam").tags.includes("Gem"), "late joiners get tags, authority, health and pickups");

// ---- objects going ----
sent.length = 0;
placed.drop(world, "t00000001");
assert(!store.has("c:t00000001") && last("comp_gone")?.id === "t00000001", "an object's components go with it");

console.log("all component checks passed");

// Cross-project parity and server-side validation of visual connections.
assert(SCHEMA.types.length === 22 && SCHEMA.types.some(x => x.type === "Connection"), "the editor's Connection and Door Motion types are supported");
const sourceId = "t00000091", doorId = "t00000092";
store.set(sourceId, {id:sourceId, cat:"script", kind:"Block", owner:"sam", x:0,y:0,z:0});
store.set(doorId, {id:doorId, cat:"script", kind:"Door", owner:"sam", x:1,y:0,z:0});
const link = (action, target=doorId, event="Button pressed") => comp("Connection", {event,target,action});
const connect = (...entries) => {
  sam.compRate = {};
  comps.handle(sam, {t:"comp_set", id:sourceId,data:set([comp("Interactable"), ...entries])});
};
connect(link("Open door"));
const savedLink = store.get("c:"+sourceId)?.data;
assert(savedLink?.includes(doorId) && savedLink.includes("Open door"), "valid same-owner button connection saved");
for (const links of [[link("Play sound")], [link("Toggle door","absent")], [link("Close door", doorId,"Collision")],
                     [link("Invalid")], [link("Toggle door"),link("Toggle door")]]) {
  connect(...links);
  assert(told("sam")?.t==="comp_error" && store.get("c:"+sourceId).data===savedLink,"unsupported connection refused without destroying saved link");
}
store.get(doorId).owner = "ann";
connect(link("Close door"));
assert(told("sam")?.t==="comp_error" && store.get("c:"+sourceId).data===savedLink,"cross-owner link refused");

const rigid = checkSet(set([comp("Rigidbody",{interpolation:"Extrapolate",freezeRotationX:"true",detection:"Speculative"}),comp("BoxCollider",{contactOffset:"0.037"})]),"script",tags);
const kept = (part,key,value)=>part.v[part.k.indexOf(key)]===value;
assert(kept(rigid.set.c[0],"interpolation","Extrapolate") && kept(rigid.set.c[0],"freezeRotationX","true") &&
  kept(rigid.set.c[0],"detection","Speculative") && kept(rigid.set.c[1],"contactOffset","0.037"),"motion constraints and collider contact offset survive a save");

// Pressure plates use only authenticated world members' authoritative positions.
// No trigger packet from the player is required.
placed.setState = (w,id,state) => { store.get(id).state = state; };
const padId = "t00000093", pad2 = "t00000094";
const pad = { id:padId, cat:"script", kind:"Plate", owner:"sam", x:0,y:0,z:0 };
store.set(padId,pad);
store.set(pad2,{...pad,id:pad2,x:7});
const door = store.get(doorId);
door.owner = "sam";
door.state = JSON.stringify({sign:"Welcome",open:false});
const trigger = comp("BoxCollider",{trigger:"true",center:"0,0.8,0",size:"2,2,2"});
const hold = link("Hold door open",doorId,"Player enters");
const motion = opening => comp("DoorMotion",{opening});
const choices = ["Standard swing","Swing out","Right hinge","Double swing","Slide left","Slide right","Split slide","Bi-fold","Overhead"];
assert(choices.every(opening=>checkSet(set([motion(opening)]),"script",tags).data===set([motion(opening)])),
  "all nine door motions round trip");
assert(checkSet(set([motion("Unknown")]),"script",tags).error && checkSet(set([motion("Slide left")]),"model",tags).error &&
  checkSet(set([motion("Slide left"),motion("Slide right")]),"script",tags).error, "bad, mismatched and duplicate motions refused");
sam.compRate={};
comps.handle(sam,{t:"comp_set",id:padId,data:set([motion("Slide left")])});
assert(told("sam")?.t==="comp_error" && !store.has("c:"+padId),"a plate cannot masquerade as a door");
comps.handle(sam,{t:"comp_set",id:doorId,data:set([motion("Split slide")])});
assert(store.get("c:"+doorId)?.data===set([motion("Split slide")]),"script Door accepts a split slide before sensor wiring");
const savePad = (who=sam,id=padId,parts=[trigger,hold]) => {
  who.compRate = {};
  const before = said.length;
  comps.handle(who,{t:"comp_set",id,data:set(parts)});
  return said.length>before ? said.at(-1).msg : "";
};
assert(savePad(guest) && savePad(ann), "neither a guest nor another builder can wire Sam's sensor");
world.locks = {[doorId]:ann};
assert(savePad().includes("edited"), "sensor respects the door edit lock");
world.locks = {};
meta.set("scripts.everyone",false);
assert(savePad().includes("permission"), "sensor wiring checks builder rights");
meta.delete("scripts.everyone");
store.set("claim",{id:"claim",cat:"build",kind:"Claim post",owner:"ann",x:1,z:0,data:"{}"});
assert(savePad().includes("claim"), "sensor rejects placement in another player's claim");
store.delete("claim");
door.owner = "ann";
assert(savePad().includes("same owner"), "sensors preserve target ownership");
door.owner = "sam";
door.data = JSON.stringify({nodes:[{type:"LockedDoor"}]});
assert(savePad().includes("plain Door"), "a locked door cannot be bypassed by a sensor");
door.data = JSON.stringify({nodes:[{type:"OnInteract"},{type:"Door"}]});
assert(savePad(sam,padId,[hold]) && savePad(sam,padId,[trigger,hold,comp("Mover")]) &&
  savePad(sam,padId,[trigger,link("Hold door open")]) && savePad(sam,padId,[trigger,link("Toggle door",doorId,"Player enters")]),
  "unbounded, moving and incompatible sensors cannot be created");
const at = (p,x,z=0,y=0) => { p.state = {x,y,z}; };
at(sam,4); at(ann,4);
world.players = new Map([[1,sam],[2,ann]]);
assert(!savePad() && comps.controlsDoor(world,doorId) && !last("comp_door").open, "empty plate starts closed");
const opened = () => JSON.parse(door.state).open;
const poll = () => { comps.tickDoors(world); return opened(); };
at(sam,0);
assert(poll() && last("comp_door").open && JSON.parse(door.state).sign==="Welcome" && JSON.parse(door.state).x===1,
  "first occupant opens door without erasing the door pose or unrelated state");
const count = sent.length;
at(ann,.45); poll(); at(sam,4);
assert(poll() && sent.length===count, "no extra toggles or broadcasts when the first of two leaves");
comps.handle(sam,{t:"comp_hello"});
const snapshots = told("sam");
assert(snapshots.sensors && snapshots.doorIds[0]===doorId && snapshots.doorOpen[0], "late join sees open door from server");
world.players.delete(2);
assert(!poll(), "disconnect closes the door after the last occupant leaves");
world.players.set(2,ann);
assert(poll(), "rejoining in the volume reopens the door");
ann.hp = 0;
assert(!poll(), "dead players do not hold the door");
ann.hp = 100; ann.draft = {};
assert(!poll(), "private draft players cannot drive a live door");
ann.draft = null;
comps.handle(ann,{t:"comp_preview",preview:true});
assert(!poll(), "a builder testing in the live editor is excluded from shared sensors");
at(sam,0);
assert(poll(), "local Play does not exclude the other player");
at(sam,4);
comps.handle(ann,{t:"comp_hello",preview:true});
assert(!poll() && !told("ann").doorOpen[0], "rejoining in Play restores the exclusion");
comps.handle(ann,{t:"comp_preview",preview:false});
assert(poll(), "Stop restores ordinary door participation");
comps.handle(ann,{t:"comp_preview",preview:true});
const systemNow = Date.now;
Date.now = () => systemNow()+16000;
assert(poll(), "a missed Stop cannot leave the player excluded indefinitely");
Date.now = systemNow;
at(ann,0,0,3);
assert(!poll(), "players upstairs do not trip the ground-floor plate");
at(ann,7);
assert(!savePad(sam,pad2) && poll(), "a second sensor can drive the same door");
at(sam,0); at(ann,4);
assert(poll(), "leaving the second plate cannot close an occupied first plate");
placed.drop(world,padId);
assert(!poll() && comps.controlsDoor(world,doorId), "deleting one plate releases only that input");
store.set(pad2,{...store.get(pad2),ry:90,sx:2});
assert(!savePad(sam,pad2,[comp("BoxCollider",{trigger:"true",center:"1,0.5,0",size:"1,2,1"}),hold]),"rotated scaled sensor accepted");
at(sam,7,-2);
assert(poll(), "rotated center and nonuniform box scale match the editable local volume");
at(sam,7.6,-2);
assert(!poll(), "player outside narrow sensor width stays outside");
at(sam,7,-2); poll();
placed.drop(world,pad2);
assert(!opened() && !comps.controlsDoor(world,doorId) && !last("comp_door").controlled,
  "last removed sensor closes and releases the door for ordinary interactions");
