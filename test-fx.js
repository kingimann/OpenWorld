// Local checks for fx.js: settings cleaning (checkSettings, checkState) and the
// place / update / remove rules, limits, parenting and edit locks with a
// stand-in placed store.
import { checkSettings, checkState, createFX, FX_LIMITS, sendFirePatches } from "./fx.js";
import { fireSnapshot } from "./fire.js";
import { createDrafts } from "./drafts.js";
import { createPlaced } from "./placed.js";

const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); process.exit(1); } console.log("ok  ", msg); };

// ---- checkSettings ----
assert(checkSettings("Light",'{"type":"Directional"}').parsed.type==="Directional","directional fixture retains its type");
assert(checkSettings("Empty",'{"camera":true}').parsed.camera===true,"camera survives save and reload");
assert(!checkSettings("Empty",'{"camera":"false"}').parsed.camera,"only boolean true creates a camera");
for (const fixture of ["Flush ceiling light","Pendant light","Wall sconce"])
  assert(checkSettings("Light",JSON.stringify({fixture,type:"Point",name:"Reading"})).parsed.fixture===fixture,fixture);
assert(!checkSettings("Light",'{"fixture":"Unknown"}').parsed.fixture,"reject unknown fixture");
assert(!checkSettings("Light",'{"fixture":"Wall sconce","type":"Spot"}').parsed.fixture,"ignore incompatible fixture");
assert(Array.from({length:96},(_,variant)=>variant).every(variant=>
  checkSettings("Nature",JSON.stringify({variant})).parsed.variant===variant),"all 96 nature ids survive validation");
assert(checkSettings("Nature",'{"variant":96}').parsed.variant===95,"nature variant upper bound");
let r = checkSettings("Light", JSON.stringify({ name: "Lamp", type: "Spot", color: "#ff8800", intensity: 99, range: -4, angle: 400, shadows: true, when: "Night" }));
assert(!r.error && r.parsed.type === "Spot" && r.parsed.color === "#FF8800" && r.parsed.intensity === 8 && r.parsed.range === 0.5 && r.parsed.angle === 160
       && r.parsed.shadows === true && r.parsed.when === "Night", "light settings are clamped and cleaned");
r = checkSettings("Light", JSON.stringify({ name: "<b>x</b>\u0001", type: "Laser", color: "red", when: "Sometimes", parent: "../../etc" }));
assert(r.parsed.name === "bx/b" && r.parsed.type === "Point" && r.parsed.color === "#FFC48A" && r.parsed.when === "Always" && r.parsed.parent === "",
       "unknown light types, colours, modes and bad parent ids fall back");
r = checkSettings("Emitter", JSON.stringify({ name: "Fountain", recipe: "Nuke", rate: 9999, gravity: 9, shape: "Torus", look: "Skull", size: 3, collide: "yes" }));
assert(r.parsed.recipe === "Custom" && r.parsed.rate === 200 && r.parsed.gravity === 2 && r.parsed.shape === "Point" && r.parsed.look === "Puff"
       && r.parsed.size === 1.5 && r.parsed.collide === false, "emitter settings are clamped and cleaned");
r = checkSettings("Empty", JSON.stringify({ name: "", parent: "f0000aaaa", junk: "x".repeat(100) }));
assert(r.parsed.name === "Empty" && r.parsed.parent === "f0000aaaa" && r.parsed.junk === undefined, "empties keep only a name and a parent");
assert(checkSettings("Bomb", "{}").error, "unknown kinds are refused");
assert(checkSettings("Light", "nope").error, "not JSON is refused");
assert(checkSettings("Light", "x".repeat(5000)).error, "oversized settings are refused");
const st = JSON.parse(checkState(JSON.stringify({ on: 1, color: "#00ff00", intensity: 50, rate: -3, extra: "x" })));
assert(st.on === 1 && st.color === "#00FF00" && st.intensity === 8 && st.rate === -1 && st.extra === undefined, "live state from scripts is cleaned");

// ---- place / update / remove ----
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
  editable: (cat, fn) => { placed.editors = { [cat]: fn }; },
  lockedFor: (w, id, c) => { const l = locks.get(id); return l && l.client !== c ? l : null; },
};
const world = { id: "w1", owner: "owner-1", official: false, placedLoaded: true };
const servers = new Map([["w1", world]]);
const fx = createFX({ servers, placed, rank: (c) => c.rank || 0, send: (ws, m) => said.push(m), broadcast: (w, m) => sent.push(m) });
assert(typeof placed.editors?.fx === "function", "fx objects can hold edit locks");
const sam = { room: "w1", user: "sam", name: "Sam", state: { x: 0, y: 0, z: 0 } };
const ann = { room: "w1", user: "ann", name: "Ann", state: { x: 0, y: 0, z: 0 } };
const guest = { room: "w1", user: "guest-1", guest: true, state: { x: 0, y: 0, z: 0 } };
const light = (id, more = {}) => ({ id, kind: "Light", data: JSON.stringify({ name: "L " + id, ...more }), x: 1, y: 2, z: 1 });
const empty = (id, more = {}) => ({ id, kind: "Empty", data: JSON.stringify({ name: "E " + id, ...more }), x: 0, y: 1, z: 0 });
const parentOf = (id) => JSON.parse(store.get(id).data).parent;
const lastError = () => said.at(-1)?.t === "fx_error" ? said.at(-1).msg : null;
const reset = () => { said.length = 0; for (const c of [sam, ann, guest]) delete c.fxRate; };

fx.handle(sam, { t: "fx_place", items: [{ ...light("f00000001"), sx: 1000, sy: 25.5, sz: 9999 }] });
const large = store.get("f00000001");
assert(large?.sx === 1000 && large.sy === 25.5 && large.sz === 1000, "effect sizes retain each axis up to 1000");
assert(sent.at(-1)?.t === "fx_put" && store.get("f00000001")?.owner === "sam" && store.get("f00000001").cat === "fx", "a player places a light and everyone hears it");
fx.handle(sam, { t: "fx_place", items: [light("f00000001")] });
assert(lastError() && store.size === 1, "an id already in use is refused");
reset();
fx.handle(guest, { t: "fx_place", items: [light("f00000002")] });
assert(lastError()?.includes("Guests") && !store.has("f00000002"), "guests can't build");
reset();
fx.handle(sam, { t: "fx_place", items: [{ ...light("f00000003"), x: 500 }] });
assert(lastError()?.includes("close") && !store.has("f00000003"), "objects must be placed near the player");

// A group: an empty with a light inside, placed in one batch.
reset();
fx.handle(sam, { t: "fx_place", items: [empty("f0000000a"), light("f0000000b", { parent: "f0000000a" })] });
assert(store.has("f0000000a") && parentOf("f0000000b") === "f0000000a", "an empty and a child arrive together");
reset();
fx.handle(sam, { t: "fx_place", items: [light("f0000000c", { parent: "f00000001" })] });
assert(lastError() && !store.has("f0000000c"), "only empties can hold other objects");
reset();
fx.handle(ann, { t: "fx_place", items: [light("f0000000d", { parent: "f0000000a" })] });
assert(lastError() && !store.has("f0000000d"), "players can't put things in someone else's empty");

// Moving the group sends the empty and its child together.
reset();
fx.handle(sam, { t: "fx_update", items: [{ id: "f0000000a", x: 3, y: 1, z: 0 }, { id: "f0000000b", x: 4, y: 2, z: 1 }] });
assert(store.get("f0000000a").x === 3 && store.get("f0000000b").x === 4 && sent.at(-1).items.length === 2, "a moved group is saved and shared in one message");
// Loops are refused.
reset();
fx.handle(sam, { t: "fx_place", items: [empty("f0000000e", { parent: "f0000000a" })] });
fx.handle(sam, { t: "fx_update", items: [{ id: "f0000000a", data: JSON.stringify({ name: "E", parent: "f0000000e" }) }] });
assert(lastError() && parentOf("f0000000a") === "", "an empty can't go inside its own child");
// Settings edits are checked and reset script state.
reset();
store.get("f0000000b").state = '{"on":0}';
fx.handle(sam, { t: "fx_update", items: [{ id: "f0000000b", data: JSON.stringify({ name: "Porch", parent: "f0000000a", intensity: 50 }) }] });
assert(store.get("f0000000b").label === "Porch" && JSON.parse(store.get("f0000000b").data).intensity === 8 && store.get("f0000000b").state === "", "edits are cleaned and scripts start fresh");
reset();
fx.handle(ann, { t: "fx_update", items: [{ id: "f0000000b", x: 0 }] });
assert(lastError()?.includes("owner") && store.get("f0000000b").x === 4, "others can't change your objects");
// Edit locks.
reset();
locks.set("f0000000b", { client: ann, name: "Ann" });
fx.handle(sam, { t: "fx_update", items: [{ id: "f0000000b", x: 2 }] });
assert(lastError()?.includes("Ann") && store.get("f0000000b").x === 4, "an object someone else is editing can't be changed");
locks.clear();
// Staff may change anything.
reset();
fx.handle({ ...ann, rank: 1 }, { t: "fx_update", items: [{ id: "f0000000b", x: 2 }] });
assert(store.get("f0000000b").x === 2, "staff can change anyone's objects");

// Removing an empty moves what's left inside to the top level.
reset();
fx.handle(sam, { t: "fx_remove", ids: ["f0000000a"] });
assert(!store.has("f0000000a") && parentOf("f0000000b") === "" && parentOf("f0000000e") === "" && sent.some((m) => m.t === "fx_gone"), "removing an empty frees its children");

// Limits.
reset();
store.clear();
const many = [];
for (let i = 0; i < FX_LIMITS.player.Light; i++) many.push(light("f1" + String(i).padStart(7, "0")));
fx.handle(sam, { t: "fx_place", items: many.slice(0, 20) });
fx.handle(sam, { t: "fx_place", items: many.slice(20) });
assert(placed.list(world, "fx").length === FX_LIMITS.player.Light, "a player can place up to the light limit");
reset();
fx.handle(sam, { t: "fx_place", items: [light("f2abcdef0")] });
assert(lastError()?.includes("most lights"), `more than ${FX_LIMITS.player.Light} lights per player are refused`);
reset();
const big = Array.from({ length: FX_LIMITS.batch + 1 }, (_, i) => empty("f3" + String(i).padStart(7, "0")));
fx.handle(sam, { t: "fx_place", items: big });
assert(lastError()?.includes("at once"), `more than ${FX_LIMITS.batch} objects in one message are refused`);
// Rate limit.
said.length = 0;
for (let i = 0; i < 10; i++) fx.handle(sam, { t: "fx_place", items: [empty("f4" + String(i).padStart(7, "0"))] });
assert(said.some((m) => m.msg?.includes("Slow down")), "placing too fast is slowed down");

reset();
const field = (id,kind,d) => ({id,kind,x:3,y:1,z:0,data:JSON.stringify(d)});
store.clear();
const ambient = ["Rain", "Snow", "FallingLeaves", "Embers", "Mist", "Ripples", "DustMotes", "Fireflies", "Orbs"];
for (const [i,recipe] of ambient.entries()) {
  const item=field("f9820000"+i, "Emitter", {recipe, shape:"Box", radius:4, collide:true, rate:105});
  reset();
  fx.handle(sam, {t:"fx_place",items:[item]});
  const saved=store.get(item.id);
  const shared=sent.at(-1)?.items?.[0];
  assert(shared?.id===item.id && shared.data===saved?.data && JSON.parse(shared.data).recipe===recipe &&
    checkSettings("Emitter", saved.data).data===saved.data, recipe+" saves and broadcasts without losing the recipe");
}
reset();
const lamps = ["Torch","Neon","Campfire"].map((flickerMode,i)=>light("f9830000"+i,{flicker:true,flickerMode,flickerSpeed:1.3,flickerAmount:.4}));
fx.handle(sam,{t:"fx_place",items:[...lamps,field("f98300004","Nature",{variant:11,sway:0})]});
assert(sent.at(-1)?.items?.length===4 && lamps.every(l=>{
  const d=JSON.parse(store.get(l.id).data);
  return d.flicker && d.flickerMode===JSON.parse(l.data).flickerMode && d.flickerSpeed===1.3 && d.flickerAmount===.4;
}) && JSON.parse(store.get("f98300004").data).sway===0,"light profiles and still vegetation survive shared placement");
const badLamp=checkSettings("Light",'{"flickerMode":"Flash","flickerAmount":50,"flickerSpeed":0}').parsed;
assert(badLamp.flickerMode==="Classic" && badLamp.flickerSpeed===.1 && badLamp.flickerAmount===1 &&
  checkSettings("Nature","{}").parsed.sway===1 && checkSettings("Nature",'{"sway":42}').parsed.sway===2,"old maps and out-of-range wind and lighting");
store.clear();
reset();
const p=[{x:0,y:0,z:0},{x:0,y:1,z:8},{x:5,y:1,z:20}];
for(const surface of [2,3,4,5])assert(checkSettings("Road",JSON.stringify({points:p,variant:6,surface})).parsed.surface===surface,"country road surface "+surface);
const env=[field("f98100001","Range",{variant:2}), field("f98100002","Road",{points:p,lanes:4,surface:1}),
  field("f98100003","Water",{width:5000,color:"#aadd77"}),field("f98100004","Blaze",{damage:false}),
  field("f98100005","Nature",{variant:11}),field("f98100006","Roadside",{variant:6,light:false})];
fx.handle(sam,{t:"fx_place",items:env});
assert(sent.at(-1)?.items?.length===6 && env.every(e=>store.get(e.id)?.kind===e.kind),"six new kinds persist and replicate together");
const get = i => JSON.parse(store.get(env[i].id).data);
assert(get(1).lanes===4 && get(1).points[1].y===1 && get(2).width===60 && get(4).variant===11 && !get(5).light,"placement settings are bounded and retained");
fx.handle(ann,{t:"fx_hit",id:env[0].id,x:.2,y:.2,side:-1});
assert(sent.at(-1)?.t==="fx_hit" && sent.at(-1).side===-1,"another player can shoot a practice target");
const countBefore=sent.length;
fx.handle(ann,{t:"fx_hit",id:env[0].id,x:2,y:.2});
fx.handle(ann,{t:"fx_hit",id:env[1].id,x:0,y:0});
assert(sent.length===countBefore,"out-of-bounds and non-target hits are ignored");
const blaze = settings => checkSettings("Blaze", JSON.stringify(settings)).parsed;
const oldBlaze = blaze({});
assert(!oldBlaze.damage && !oldBlaze.spread && oldBlaze.spreadRate===1,
  "old and decorative fire stays harmless and stationary");
assert(!blaze({spread:true}).spread && !blaze({damage:1,spread:true}).spread &&
  !blaze({damage:true,spread:"true"}).spread && !blaze({damage:true}).spread,
  "fire spread needs both literal switches enabled");
const wildfire = {damage:true, spread:true, spreadRate:8};
assert(blaze({spreadRate:-6}).spreadRate===.25 && blaze({spreadRate:"2"}).spreadRate===1 &&
  blaze(wildfire).spreadRate===2, "spread rate is numeric and bounded");
fx.handle(sam,{t:"fx_place",items:[field("f9810000a","Blaze",wildfire)]});
assert(!store.has("f9810000a") && lastError()?.includes("owner"), "builders cannot place spreading fire");
fx.handle(sam,{t:"fx_update",items:[field(env[3].id,"Blaze",wildfire)]});
assert(!get(3).damage && !get(3).spread && lastError()?.includes("owner"),"builders cannot enable damaging fire");
fx.handle({...sam,user:world.owner},{t:"fx_update",items:[field(env[3].id,"Blaze",wildfire)]});
assert(get(3).damage && get(3).spread && get(3).spreadRate===2,"host can enable and tune spreading fire");
fx.handle(sam,{t:"fx_update",items:[{id:env[3].id,x:6}]});
assert(store.get(env[3].id).x===3 && lastError()?.includes("owner"),"creator cannot move fire made dangerous by host");
fx.handle({...ann,rank:1},{t:"fx_update",items:[field(env[3].id,"Blaze",{...wildfire,spreadRate:.8})]});
assert(get(3).spreadRate===.8,"staff can edit spreading fire");
reset();
fx.handle(ann,{t:"fx_update",items:[field(env[1].id,"Road",{points:p,lanes:2})]});
assert(get(1).lanes===4,"other users cannot change a road");
fx.handle(sam,{t:"fx_update",items:[field(env[1].id,"Road",{points:p,lanes:2})]});
assert(get(1).lanes===2,"owner can edit the road");
for (const points of [[],p.slice(0,1),Array(49).fill(p[0]),[p[0],p[0]],[p[0],{}]])
  assert(checkSettings("Road",JSON.stringify({points})).error,"reject malformed road");

// Old saves and clients omit variant. Every new style should survive placement,
// owner edits and the exact JSON delivered to the other client.
assert(get(1).variant===0 && get(1).shoulder===.45, "legacy roads default to the original style");
const road = data => checkSettings("Road",JSON.stringify({points:p,...data}));
const styles=Array.from({length:7},(_,variant)=>field("fa0bad00"+variant,"Road",
    {variant,points:p,width:16,lanes:4,shoulder:3.5,lines:false}));
reset();
fx.handle(sam,{t:"fx_place",items:styles});
const reply=sent.at(-1);
assert(reply?.t==="fx_put" && reply.items.length===styles.length && styles.every(({id},i)=>{
  const saved=store.get(id)?.data;
  if(!saved || reply.items.find(it=>it.id===id)?.data!==saved)return false;
  const s=JSON.parse(saved);
  return s.variant===i && s.shoulder===3.5 && s.width===16 && !s.lines && s.lanes===4;
}),"all seven road variants and full-width shoulders persist and replicate");
fx.handle(sam,{t:"fx_update",items:[field(env[1].id,"Road",{points:p,variant:6,shoulder:3.25})]});
assert(get(1).variant===6 && get(1).shoulder===3.25 && sent.at(-1).items[0].data===store.get(env[1].id).data,
       "the owner can upgrade an existing road and broadcast its new style");
const low=road({variant:-2,shoulder:-1,width:.01}).parsed;
const high=road({variant:16,shoulder:19,width:40}).parsed;
assert(low.variant===0 && low.shoulder===0 && low.width===2 && high.variant===6 && high.shoulder===3.5 && high.width===16,
       "road widths, shoulders and variants are clamped");
assert(road({variant:"6"}).parsed.variant===0 && road({variant:2.9}).parsed.variant===3,
       "non-numeric road variants fall back and fractional indices round to a valid variant");

// Unity serializes all fields of FieldSettings. A valid 48-point road can
// exceed 4 KiB before normalization even though the persisted form is small.
const detailed=JSON.stringify({
  name:"Northbound freeway",variant:6,width:16,shoulder:3.5,lanes:4,lines:true,surface:0,
  parent:"",v:1,thickness:.14,smooth:.72,wind:0,height:1.6,intensity:1,length:8,depth:1.4,
  wave:.085,speed:1,opacity:.66,radius:.34,reset:2,travel:3,smoke:true,sparks:true,
  light:true,damage:false,foam:true,ripples:true,color:"#23818C",
  points:Array.from({length:48},(_,i)=>({
    x:Math.fround(i-.000012345567),y:Math.fround(-.0000100210321),z:Math.fround(-.00002997543)
  }))
});
const complete=checkSettings("Road",detailed);
const frame=JSON.stringify({t:"fx_place",items:[{id:"f012abcde",kind:"Road",data:detailed,x:1,y:0,z:1}]});
assert(detailed.length>4096 && Buffer.byteLength(frame)<16384 && complete.parsed?.points.length===48 &&
       complete.parsed.points[47].x===47 && complete.data.length<4096 &&
       checkSettings("Road",complete.data).data===complete.data,
       "48 full-precision road points fit one WebSocket message and round-trip in compact form");
assert(checkSettings("Road",detailed.padEnd(6144)).parsed?.points.length===48 &&
       checkSettings("Road",detailed.padEnd(6145)).error && checkSettings("Empty","{}".padEnd(4097)).error,
       "the larger input cap is bounded and exclusive to roads");
const beforeRoad=store.get(env[1].id).data;
fx.handle(sam,{t:"fx_update",items:[field(env[1].id,"Road",{points:[...p,{x:513,y:0,z:0}]})]});
assert(lastError()?.includes("road point") && store.get(env[1].id).data===beforeRoad,
       "an out-of-bounds edit leaves the existing road intact");
reset();
const racks = Array.from({length:10}, (_,variant) => field("fb000000"+variant, "Shelving",
  {variant, finish:variant%6, stocked:variant%2===1}));
fx.handle(sam,{t:"fx_place",items:racks});
const displayed = sent.at(-1);
assert(displayed?.t==="fx_put" && displayed.items.length===10 && racks.every(({id},i)=>{
  const data = store.get(id)?.data;
  if(!data || displayed.items.find(it=>it.id===id)?.data!==data)return false;
  const shelf = JSON.parse(data);
  return shelf.variant===i && shelf.finish===i%6 && shelf.stocked===(i%2===1);
}),"all industrial and shop shelves save and broadcast with the chosen finish and stock");
const rack = racks[0].id;
const restock = {t:"fx_update",items:[field(rack,"Shelving",{variant:9,finish:5,stocked:true})]};
fx.handle(ann,restock);
assert(!JSON.parse(store.get(rack).data).stocked,"visitors cannot change a shelf");
fx.handle(sam,restock);
const changedRack = JSON.parse(store.get(rack).data);
assert(changedRack.variant===9 && changedRack.finish===5 && changedRack.stocked &&
  sent.at(-1).items[0].data===store.get(rack).data,"shelf edits update the shared world");
const bounded = checkSettings("Shelving",JSON.stringify({variant:80,finish:-7,stocked:"true"})).parsed;
assert(bounded.variant===9 && bounded.finish===0 && !bounded.stocked,"invalid shelf options resolve safely");
reset();
const tools = Array.from({length:9}, (_,variant) => field("fc000000"+variant, "Workshop",
  {variant, finish:variant%6, stocked:true, inventory:[1]}));
fx.handle(sam,{t:"fx_place",items:tools});
const packet = sent.at(-1);
assert(packet?.t==="fx_put" && packet.items.length===tools.length && tools.every(({id},i)=>{
  const data=store.get(id)?.data;
  if(!data || packet.items.find(it=>it.id===id)?.data!==data)return false;
  const d=JSON.parse(data);
  return d.variant===i && d.finish===i%6 && d.stocked===undefined && d.inventory===undefined;
}),"all nine workshop props replicate as scenery with saved finishes");
for(let start=9;start<217;start+=9){
  reset();
  const group=Array.from({length:Math.min(9,217-start)},(_,j)=>field("fc0000"+String(start+j).padStart(3,"0"),"Workshop",
    {variant:start+j,finish:j%6,owner:"other",notes:"private",messages:["secret"]}));
  fx.handle(sam,{t:"fx_place",items:group});
  const update=sent.at(-1);
  assert(update?.t==="fx_put" && update.items.length===group.length && group.every(({id},j)=>{
    const stored=store.get(id)?.data;
    if(!stored || update.items.find(r=>r.id===id)?.data!==stored)return false;
    const d=JSON.parse(stored);
    return d.variant===start+j && d.finish===j%6 && !d.notes && !d.messages && !d.owner;
  }),"replicated furniture and electronics "+start+" retain style only");
  // Cycle test fixtures without increasing production limits per player.
  if(start>=54)fx.handle(sam,{t:"fx_remove",ids:group.map(v=>v.id)});
}
const tool=tools[0].id;
const repaint={t:"fx_update",items:[field(tool,"Workshop",{variant:7,finish:5})]};
fx.handle(ann,repaint);
assert(JSON.parse(store.get(tool).data).variant===0,"visitors cannot repaint workshop assets");
fx.handle(sam,repaint);
const after=JSON.parse(store.get(tool).data);
assert(after.variant===7 && after.finish===5 && sent.at(-1).items[0].data===store.get(tool).data,
  "workshop finish and model changes reach other players");
const bounds=checkSettings("Workshop",JSON.stringify({variant:500,finish:-3})).parsed;
assert(bounds.variant===216 && bounds.finish===0,"unknown workshop options stay in range");
// Simulate two live sockets plus an editor, a joining editor and a stale
// membership. Fire patches are complete replacements, never map edits.
{
  const peer = () => ({ room:"live", ws:{ OPEN:1, readyState:1 }, received:[] });
  const a=peer(), b=peer(), editor=peer(), joining=peer(), elsewhere=peer();
  editor.draft={}; joining.draftJoining=true; elsewhere.room="elsewhere";
  const live={id:"live",players:new Map([[1,a],[2,b],[3,editor],[4,joining],[5,elsewhere]])};
  const deliver=(c,wire)=>c.received.push(JSON.parse(wire));
  const fxRows=[field("f12345678","Blaze",blaze(wildfire)),field("f12345679","Nature",{variant:10})];
  const objects={list:(w,cat)=>cat==="fx" ? fxRows : []};
  fireSnapshot(live,objects,1000);
  const patches=fireSnapshot(live,objects,2000);
  assert(patches.length===1 && patches[0].id===fxRows[1].id,"the live simulation sets the burning target");
  sendFirePatches(live,patches,deliver);
  assert(a.received[0]?.t==="fire_patches" && JSON.stringify(a.received[0].patches)===JSON.stringify(patches) &&
    JSON.stringify(a.received)===JSON.stringify(b.received),"both live players get the same replacement fire snapshot");
  assert(!editor.received.length && !joining.received.length && !elsewhere.received.length,
    "no patch broadcasts to private editors, draft transitions or other worlds");
  const late=peer();
  live.players.set(6,late);
  sendFirePatches(live,[...patches],deliver);
  assert(a.received.length===1 && b.received.length===1 && late.received[0]?.patches.length===1,
    "unchanged snapshots catch up late joins without repeating for others");
  a.draft={};
  sendFirePatches(live,patches,deliver);
  a.draft=null;
  sendFirePatches(live,patches,deliver);
  assert(a.received.length===2 && b.received.length===1,"return from draft resyncs the same live fire");
  sendFirePatches({...live,draft:true},[],deliver);
  assert(a.received.length===2 && b.received.length===1,"draft simulation cannot publish to live players");
  fxRows.shift();
  sendFirePatches(live,fireSnapshot(live,objects,3000),deliver);
  sendFirePatches(live,[],deliver);
  assert(a.received.length===3 && b.received.length===2 && [a,b,late].every(c=>c.received.at(-1).patches.length===0),
    "extinguishing the last fire sends a single clear to each live player");
  createDrafts({sendText:()=>{}}).quiet(()=>{})(live,{t:"world_reset"});
  sendFirePatches(live,[],deliver);
  assert(a.received.length===4 && b.received.length===3,"world resets force a fresh snapshot even if unchanged");
}
{
  const live={id:"fire",name:"Fire",owner:"former",players:new Map(),placedLoaded:true};
  const c={user:live.owner,room:live.id,ws:[]}, send=(arr,m)=>arr.push(m);
  const placed=createPlaced({send});
  const drafts=createDrafts({servers:new Map([[live.id,live]]),placed,send});
  drafts.handle(c,{t:"draft_on"});
  await Promise.resolve();
  const row={...field("f12345678","Blaze",blaze(wildfire)),cat:"fx",owner:c.user};
  placed.put(c.draft,row);
  live.owner="new";
  drafts.handle(c,{t:"draft_publish"});
  assert(c.ws.at(-1)?.error?.includes("damaging fire") && !placed.get(live,row.id) && placed.get(c.draft,row.id),
    "former host cannot publish a private fire after losing permission");
  drafts.closed(live);
}
// Two players share a platter. Only the first valid request receives nutrition.
{
  const {createNeeds}=await import("./needs.js");
  const prev=process.env.NEEDS;
  process.env.NEEDS="off";
  const send=(ws,m)=>ws.push(m);
  const needs=createNeeds({send,here:c=>[servers.get(c.room)]});
  if (prev===undefined) delete process.env.NEEDS; else process.env.NEEDS=prev;
  const player=()=>({room:"w1",ws:[],hp:100,state:{x:0,y:0,z:0},needs:{hu:15,th:15,at:0,dmg:0}});
  const a=player(),b=player();
  const broadcast=(w,m)=>{send(a.ws,m);send(b.ws,m);};
  const kitchen=createFX({servers,placed,rank:()=>0,send,broadcast,serve:needs.serve});
  const id="f31415926",msg={t:"fx_consume",id,variant:150,hu:100};
  const dish=(variant)=>placed.put(world,{id,cat:"fx",kind:"Workshop",x:1,y:0,z:0,data:JSON.stringify({variant}),state:""});
  dish(117);b.state.z=12;kitchen.handle(b,msg);b.state.z=0;
  assert(!store.get(id).state && b.needs.hu===15,"distant player cannot consume");
  kitchen.handle(a,msg);kitchen.handle(b,msg);
  assert(a.needs.hu===43 && b.needs.hu===15 && a.ws.some(m=>m.t==="ate") && !b.ws.some(m=>m.t==="ate"),"first player only gets actual baguette nutrition");
  assert([a,b].every(c=>c.ws.some(m=>m.t==="fx_put" && JSON.parse(m.items[0].state).servingUntil>Date.now())),"both clients see shared cooldown");
  dish(108);kitchen.handle(b,msg);assert(!store.get(id).state,"cow is not edible");
  dish(126);kitchen.handle(b,msg);assert(b.needs.th===47,"juice hydrates second player");
  for(let i=117;i<=152;i++){
    const c=player();dish(i);kitchen.handle(c,msg);
    assert(c.needs.hu+c.needs.th>30 && store.get(id).state,"edible workshop variant "+i);
  }
  dish(152);const dead=player();dead.hp=0;kitchen.handle(dead,msg);assert(!store.get(id).state,"dead players cannot consume");
  store.delete(id);
}
await import("./test-shelf-storage.js");
console.log("fx.js: all checks passed");
