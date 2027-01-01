// Local checks for build.js: costs and free building, who may build, reach,
// overlapping pieces, doors in doorways, claims and authorization, locked
// doors, damage with and without PvP, box changes through the item ledger,
// removing, and pieces coming back after a restart (placed.js with a
// stand-in Supabase).
import { spawn } from "node:child_process";
import http from "node:http";
import WebSocket from "ws";
import { createBuild, KINDS } from "./build.js";
import { createAntiCheat } from "./anticheat.js";
import { createPlaced } from "./placed.js";
import { createPlay } from "./play.js";
import { HOUSES } from "./house-plans.js";
import { wireOf } from "./odhash.js";
import { strict as check } from "node:assert";

const procs = [];
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); for (const p of procs) p.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Deterministic paid ledger, including partial damage older than the repair cooldown.
{
  const w = { owner: "a", placedLoaded: true };
  const c = { user: "a", room: "test", id: 1, ws: {}, state: { x: 0, y: 0, z: 0 } };
  const store = new Map(), wallet = { 4: 20, 5: 20, 9: 0 }, direct = [], events = [];
  let free = false;
  const placed = {
    list: () => [...store.values()], get: (_, id) => store.get(id),
    put: (_, r) => { store.set(r.id, r); return r; }, drop: (_, id) => store.delete(id),
    setState: (_, id, state) => { store.get(id).state = state; },
    meta: (_, key) => key === "build.free" ? free : undefined,
  };
  const ac = {
    spend: (_, id, n) => { if (!(wallet[id] >= n)) return false; wallet[id] -= n; return true; },
    gained: (_, id, n) => { wallet[id] += n; },
  };
  const build = createBuild({ servers: new Map([["test", w]]), placed, ac, rank: () => 0,
    send: (ws, m) => { if (ws === c.ws) direct.push(m); }, broadcast: (_, m) => events.push(m) });
  function request(m) { direct.length = events.length = 0; build.handle(c, m); return direct[0] || {}; }
  {
    const stock=(payment,grade=0)=>request({t:"build_place",kind:"Wall",grade,payment,x:4,y:0,z:0,r:14,mode:"survival"});
    wallet[587]=1;wallet[580]=3;
    check.match(stock(9).msg,/supplies/);
    stock(1,1);
    check.equal(events[0].payment,1);check.equal(wallet[587],0);
    check.equal(wallet[4],20);check.equal(wallet[5],17);
    store.clear();
    check.match(stock(1).msg,/materials/);
    stock(2);
    check.equal(events[0].payment,2);check.equal(wallet[580],0);check.equal(wallet[4],20);
    store.clear();wallet[5]=20;c.buildRate={};
    assert(true,"kits and prepared components pay for a frame once, including separate finishes");
  }
  const place = (grade, kind = "Half wall") => request({ t: "build_place", kind, grade, r: 17 });
  const funds = () => [wallet[4], wallet[5], wallet[9]].join();
  assert([["Half wall",225,2],["Low wall",150,1],["Wide window",275,3],["Archway",325,3],["Railing",175,2],["Ramp",300,4]]
    .every(([name,hp,n]) => KINDS[name].slot === (name === "Ramp" ? "stairs" : "edge") &&
      KINDS[name].hp === hp && KINDS[name].cost.join() === "4," + n), "all six modules have the expected slot, HP and cost");
  assert(place(20).t === "build_error" && place(1, "Storage box").t === "build_error" && store.size === 0,
    "unknown grades and non-structural grades do not place");
  assert(place(3).t === "build_error" && funds() === "20,20,0" && store.size === 0 && !events.length,
    "insufficient twine rolls back a graded placement including the base cost");
  const receipt = place(1);
  const id = events[0].piece.id;
  const health = () => JSON.parse(store.get(id).state).hp;
  const grade = (grade) => request({ t: "build_grade", id, grade });
  assert(receipt.t === "build_graded" && receipt.fromGrade === 0 && receipt.grade === 1 && direct.length === 1 &&
    events.length === 1 && events[0].ref === 17 && funds() === "18,17,0" && health() === 450,
    "stone placement retains base ref and bills only its owner for the additional materials");
  assert(grade(3).t === "build_error" && funds() === "18,17,0" && health() === 450 && !events.length,
    "failed upgrade leaves the old piece and ledger intact");
  wallet[9] = 3;
  store.get(id).state = JSON.stringify({ hp: 227, hurtAt: Date.now() - 31000 });
  const delta = grade(3);
  assert(delta.t === "build_graded" && delta.fromGrade === 1 && delta.grade === 3 && funds() === "16,13,0" &&
    health() === 454 && events.length === 1 && events[0].ref === 0 && events[0].piece.id === id,
    "stone to reinforced charges only the two intervening tiers and preserves fractional health");
  assert(grade(0).t === "build_error" && health() === 454 && funds() === "16,13,0", "paid tier downgrades are refused");
  const fixed = request({ t: "build_repair", id });
  assert(fixed.t === "build_repaired" && fixed.wood === 2 && health() === 900 && funds() === "14,13,0",
    "repair cost and full health use the new maximum");
  free = true;
  store.get(id).state = '{"hp":453}';
  grade(2);
  assert(health() === 339 && !direct.length, "free downgrades round health down without payment");
  store.get(id).state = '{"hp":1}';
  grade(0);
  assert(health() === 1 && !Object.hasOwn(JSON.parse(store.get(id).data), "grade"), "timber keeps at least 1 HP and omits grade");
  grade(3);
  free = false;
  assert(request({ t: "build_remove", id }).t === "build_refund" && funds() === "15,13,0",
    "removal refunds half the base wood only, never upgrade materials");

  c.buildRate = {};
  const garage = { t: "build_place", kind: "Garage door", doorStyle: 4 };
  check.deepEqual(KINDS[garage.kind], { slot: "edge", hp: 500, cost: [4,6,5,2,9,2] });
  assert(/materials/.test(request(garage).msg) && funds() === "15,13,0" && !store.size,
    "a garage door with insufficient twine rolls back the wood and stone");
  wallet[9] = 2;
  for (const doorMotion of [0,1,2,4,5,7,9,3.5,null,"8"]) {
    check.match(request({ ...garage, doorMotion }).msg, /Unknown door motion/);
  }
  assert(/structural/.test(request({ ...garage, grade: 1 }).msg) && funds() === "15,13,2" && !store.size,
    "unsupported garage openings and grades cannot spend materials");
  request(garage);
  const gate = events[0].piece;
  check.deepEqual(JSON.parse(gate.data), { doorStyle: 4, doorMotion: 8 });
  assert(funds() === "9,11,0" && JSON.parse(gate.state).hp === 500 && store.size === 1,
    "a single paid garage door includes its frame and opens overhead by default");
  assert(/structural/.test(request({ t: "build_grade", id: gate.id, grade: 1 }).msg),
    "installed garage doors cannot be graded");
  for (const kind of ["Wall", "Doorway", "Door", "Garage door"]) {
    check.match(request({ t: "build_place", kind }).msg, /already there/);
  }
  c.state = { x: 6.01, y: 1.4, z: 0 };
  request({ t: "build_door", id: gate.id });
  check.equal(events.length, 0);
  c.state.x = 6;
  request({ t: "build_door", id: gate.id });
  assert(JSON.parse(events[0].state).open, "garage door reach includes 6 m and stops beyond it");
  request({ t: "build_remove", id: gate.id });
  assert(!store.size && funds() === "12,12,1", "garage removal refunds half of each material once");

  const kit = [
    ["Post and beam","edge",260,[4,2]], ["Shopfront","edge",300,[4,4,9,1]],
    ["Slit wall","edge",375,[4,3,5,1]], ["Cross brace","edge",310,[4,3,9,1]],
    ["Balustrade","edge",200,[4,2,9,1]], ["Wide stairs","stairs",350,[4,5,5,1]],
    ["Grate floor","cell",330,[4,2,5,2]], ["Hip roof","cell",335,[4,4,9,1]],
    ["Triangle foundation","cell",420,[4,2,5,1]], ["Triangle floor","cell",260,[4,2]],
    ["Skylight roof","cell",285,[4,3,5,1,9,1]]
  ];
  for (const [kind,slot,hp,cost] of kit) {
    check.deepEqual(KINDS[kind],{slot,hp,cost});
    c.buildRate = {};
    request({t:"build_place",kind,grade:7,mode:"create"});
    const r = events[0].piece;
    check.equal(JSON.parse(r.state).hp,hp*4);
    check.deepEqual(JSON.parse(r.data),{grade:7,freePlacement:true});
    check.match(place(0,{edge:"Wall",stairs:"Ramp",cell:"Floor"}[slot]).msg,/already there/);
    request({t:"build_grade",id:r.id,grade:4,mode:"create"});
    check.equal(JSON.parse(events[0].piece.state).hp,hp*2);
    request({t:"build_remove",id:r.id,mode:"survival"});
    check.ok(!store.size && !direct.length && funds()==="12,12,1");
  }
  // Exact added wood/stone/twine by current strength and target finish.
  // A null price marks a downgrade, unavailable in paid mode.
  const tier = [0,1,2,3,1,1,2,3];
  const prices = [
    [[0,0,0],[0,3,0],[2,3,1],[2,7,3],[3,0,1],[0,4,0],[1,5,1],[2,9,2]],
    [null,[0,3,0],[2,0,1],[2,4,3],[3,0,1],[0,4,0],[1,2,1],[2,6,2]],
    [null,null,[2,0,1],[0,4,2],null,null,[1,2,1],[0,6,1]],
    [null,null,null,[0,4,2],null,null,null,[0,6,1]]
  ];
  for (const fromGrade of tier.keys()) {
    c.buildRate = {};
    Object.assign(wallet,{4:20,5:20,9:20});
    const [wood,stone,twine] = prices[0][fromGrade];
    place(fromGrade,"Slit wall");
    const row = events[0].piece;
    check.equal(JSON.parse(row.state).hp,375*(1+tier[fromGrade]));
    check.equal(funds(),[17-wood,19-stone,20-twine].join());
    for (const target of tier.keys()) {
      Object.assign(wallet,{4:20,5:20,9:20});
      const damaged = {...store.get(row.id), data:row.data, state:'{"hp":121}'};
      store.set(row.id,damaged);
      const receipt = request({t:"build_grade",id:row.id,grade:target,mode:"survival"});
      const bill = prices[tier[fromGrade]][target];
      if (!bill || fromGrade === target) {
        check.equal(direct.length,bill ? 0 : 1);
        if (!bill) check.match(receipt.msg,/Lower grades/);
        check.ok(!events.length && funds()==="20,20,20" && store.get(row.id)===damaged);
        continue;
      }
      check.deepEqual(receipt,{t:"build_graded",fromGrade,grade:target});
      check.equal(funds(),bill.map(n=>20-n).join());
      check.equal(JSON.parse(events[0].piece.state).hp,Math.floor(121*(1+tier[target])/(1+tier[fromGrade])));
      check.equal(JSON.parse(store.get(row.id).data).grade,target);
    }
    store.clear();
  }
  console.log("ok   nine kit pieces, eight placement bills, all 64 paid grade transitions and free downgrades");
}

// An authorized F2 build has no bill and cannot be cashed out on foot.
// Ordinary on-foot costs still apply even on worlds saved as free builds.
{
  const c = { user: "builder", room: "test", id: 1, ws: {}, state: { x: 0, y: 0, z: 0 } };
  const w = { owner: c.user, placedLoaded: true };
  const entries = new Map(), bills = [], messages = [];
  let legacy = false, stock = 0;
  const placed = { list: () => [...entries.values()], get: (_, id) => entries.get(id),
    put: (_, r) => { entries.set(r.id, r); return r; }, drop: (_, id) => entries.delete(id),
    setState: (_, id, state) => { entries.get(id).state = state; }, meta: (_, k) => k === "build.free" ? legacy : undefined };
  const build = createBuild({ servers: new Map([[c.room, w]]), placed, rank: () => 0,
    ac: { spend: (_, id, n) => { bills.push([id, n]); if (stock < n) return false; stock -= n; return true; },
      gained: (_, id, n) => { stock += n; } },
    send: (_, m) => messages.push(m), broadcast: (_, m) => messages.push(m) });
  function run(t, mode, args = {}) {
    messages.length = 0;
    build.handle(c, { t, mode, ...args });
    return messages[0] || {};
  }
  const wall = { kind: "Wall", grade: 1, r: 5 };
  assert(run("build_hello").buildModes, "capability is explicit");
  c.guest = true;
  assert(run("build_place", "create", wall).t === "build_error" && !entries.size, "guests cannot opt into free building");
  c.guest = false; w.owner = "other"; w.official = true;
  assert(run("build_place", "create", wall).t === "build_error", "public survival permission does not grant official world editing");
  w.owner = c.user; w.official = false;
  assert(run("build_place", "create", { ...wall, x: 200 }).t === "build_error", "free placement keeps reach checks");
  const a = run("build_place", "create", wall);
  assert(a.freePlacement && JSON.parse(a.piece.data).freePlacement && !bills.length, "free graded wall with an empty pack");
  const id = a.piece.id;
  entries.get(id).state = '{"hp":80}';
  run("build_repair", "create", { id });
  assert(JSON.parse(entries.get(id).state).hp === 800 && !bills.length, "edit repair is free");
  run("build_grade", "create", { id, grade: 3 });
  assert(JSON.parse(entries.get(id).data).grade === 3 && !bills.length, "edit upgrade is free");
  run("build_remove", "survival", { id });
  assert(!entries.size && !stock && !messages.some(m => m.t === "build_refund"), "editor builds do not mint supplies");
  legacy = true;
  assert(run("build_place", "survival", { kind: "Wall" }).t === "build_error", "on-foot plan requires wood even in an old free world");
  stock = 3;
  const b = run("build_place", "survival", { kind: "Wall" });
  assert(b.freePlacement === false && stock === 0, "survival spends exactly three wood");
  run("build_remove", "survival", { id: b.piece.id });
  assert(stock === 1, "only a paid frame refunds half its recipe rounded down");
}

// Actual item ledger, including its usual staff exemption. A recipe must
// debit the exact materials, regardless of rank or free placement.
{
  const c = { id: "p", user: "sam", room: "home", ws: {}, hp: 100, state: { x: 0, y: 0, z: 0 } };
  const w = { id: c.room, placedLoaded: true, players: new Map([[c.id, c]]) };
  const s = { id: "station", x: 4.5, y: 0, z: 0, kind: "Workbench", cat: "build", state: '{"hp":300}' };
  const objects = new Map([[s.id, s]]);
  const placed = { get: (_, id) => objects.get(id), list: () => [...objects.values()], meta: () => true };
  const rank = () => 0, ac = createAntiCheat({ rank: () => 3 });
  let serial = 0;
  const direct = [];
  const build = createBuild({ servers: new Map([[w.id, w]]), placed, ac, rank,
    broadcast: () => check.fail("broadcast crafting"), send: (ws, m) => { check.equal(ws, c.ws); direct.push(m); } });
  const next = () => (++serial).toString(16).padStart(32, "0");
  function request(recipe = "twine", op = next(), reset = true, id = s.id) {
    if (reset) c.buildRate = {};
    build.handle(c, { t: "build_craft", id, recipe, op, mode: "create", amount: 600 });
    check.equal(direct.length, 1);
    const message = direct.pop();
    check.equal(message.t, "build_crafted");
    check.equal(message.op, op);
    check.equal(typeof message.ok, "boolean");
    check.equal(typeof message.why, "string");
    check.equal(!message.ok, !!message.why);
    return message;
  }
  const failed = request();
  check.equal(failed.ok, false);
  ac.gained(c, 3, 3);
  check.deepEqual(request("twine", failed.op), failed);
  for(const key of ["tool-46","tool-47","tool-25"])check.equal(request(key).why,"Unknown station or recipe.");
  check.equal(request("toString").ok, false);
  check.equal(request("twine", "bad").ok, false);
  check.equal(request("roast").ok, false);
  for (const [o, key, bad] of [[c, "draft", {}], [c, "draftJoining", {}], [c, "room", null],
       [c, "hp", 0], [c, "state", null], [w, "placedLoaded", false], [s, "x", 4.51], [s, "x", NaN],
       [s, "kind", "Storage box"], [s, "cat", "fx"], [s, "state", '{"hp":0}']]) {
    const saved = o[key]; o[key] = bad;
    check.equal(request().ok, false, key);
    o[key] = saved;
  }
  w.players.delete(c.id);
  check.equal(request().ok, false);
  w.players.set(c.id, c);
  objects.set("claim", { owner: "ann", kind: "Claim post", x: 4, z: 0, data: '{"auth":["ann"]}' });
  check.equal(request().ok, false);
  objects.clear(); objects.set(s.id, s);
  check.equal(c.ac.ledger.get(3), 3);
  check.equal(request("bandage").ok, false);
  check.equal(c.ac.ledger.get(3), 3, "no partial charge");
  const made = request();
  check.ok(made.ok);
  check.deepEqual(request("twine", made.op), made);
  check.equal(request("bandage", made.op).ok, false);
  check.equal(c.ac.ledger.get(3), 0);
  check.equal(c.ac.ledger.get(9), 2);
  for (const [recipe, product, amount, ...cost] of [
    ["tool-172",172,1,4,2,5,2,9,1],
    ["tool-65",65,1,4,3,5,2,9,1],
    ["tool-152",152,1,4,4,5,6,9,2],
    ["tool-164",164,1,5,4,9,1],
    ["tool-22",22,1,5,4,4,2],
    ["tool-176",176,1,5,5,9,1],
    ["tool-163",163,1,5,4,4,3,9,2],
    ["tool-92",92,1,5,2,9,2],
    ["tool-7",7,1,5,3,4,2,9,1],
    ["tool-52",52,1,5,4,9,2,4,1],
    ["tool-175",175,1,5,3,9,1],
    ["tool-578",578,1,5,6,9,3,4,1],
    ["tool-579",579,1,5,5,9,2,4,1],
    ["build-580",580,1,4,1], ["build-581",581,1,5,1], ["build-582",582,1,9,1],
    ["build-583",583,1,5,3,4,1,9,1], ["build-584",584,1,5,2,9,2], ["build-585",585,1,4,2,5,2,9,1],
    ["build-586",586,1,...KINDS.Foundation.cost], ["build-642",642,1,...KINDS["Drain stack"].cost],
    ["bandage",6,1,3,2,9,1], ["torch",10,1,4,1,9,1], ["arrows",17,6,4,1,5,1,9,1],
    ["bat",23,1,4,3,9,1], ["satchel",14,1,44,2,9,2], ["aid",51,1,6,2,3,3,9,1],
    ["roast",43,1,42,1,4,1], ["crowbar",22,1,5,4,4,2], ["lantern",7,1,5,3,4,2,9,1],
  ]) {
    if (recipe === "roast") s.kind = "Furnace";
    c.ac.ledger.clear();
    for (let i = 0; i < cost.length; i += 2) ac.gained(c, cost[i], cost[i+1]);
    if(recipe.startsWith("tool-"))check.equal(request(recipe,next(),true,"@hands").ok,false,"bench needed "+recipe);
    check.ok(request(recipe).ok, recipe);
    check.deepEqual([...c.ac.ledger].filter(([, n]) => n), [[product, amount]], recipe);
    if (product === 51) check.equal(ac.kitCount(c, product), 1);
  }
  ac.gained(c, 42, 4); ac.gained(c, 4, 4);
  c.buildRate = {};
  for (let i = 0; i < 4; ++i) check.equal(request("roast", next(), false).ok, i < 3);
  check.equal(c.ac.ledger.get(42), 1);
  objects.clear();
  const hand = (recipe, op) => request(recipe, op, true, "@hands");
  c.ac.ledger.clear();
  check.equal(hand("twine").ok, false);
  ac.gained(c, 3, 5); ac.gained(c, 4, 1);
  c.hp = 0;
  check.equal(hand("twine").ok, false);
  c.hp = 100;
  c.draft = {};
  check.equal(hand("twine").ok, false);
  delete c.draft;
  const cord = hand("twine");
  check.ok(cord.ok);
  check.deepEqual(hand("twine", cord.op), cord);
  check.equal(request("twine", cord.op).ok, false);
  check.equal(c.ac.ledger.get(9), 2);
  check.ok(hand("bandage").ok);
  check.ok(hand("torch").ok);
  check.deepEqual([...c.ac.ledger].filter(([, n]) => n), [[6, 1], [10, 1]]);
  for (const id of [3,4,5,6,9,42,44]) ac.gained(c, id, 10);
  const prior = [...c.ac.ledger];
  for (const key of ["arrows","bat","satchel","aid","roast","crowbar","lantern"])
    check.equal(hand(key).ok, false, key);
  check.deepEqual([...c.ac.ledger], prior);
  console.log("ok   hand crafting, verified ingredients, receipt replay, station restrictions");
  console.log("ok   ten station recipes, ledger, authority, reach, membership, draft refusal, retry and rate checks");
}

// The actual placed store, pack cache and ledger must agree on one house.
// Use an account with split stacks so both save formats pay the whole bill.
{
  const rank = () => 0, replies = [], events = [];
  const c = { id:"builder", user:"alice", room:"town", token:"account", ws:{}, hp:100, state:{x:0,y:0,z:0} };
  const w = { id:c.room, owner:c.user, players:new Map([[c.id,c]]) };
  const send = (ws,m) => { check.equal(ws,c.ws); replies.push(m); };
  const broadcast = (world,m) => { check.equal(world,w); events.push(m); };
  const servers = new Map([[w.id,w]]), placed = createPlaced({send,broadcast}), ac = createAntiCheat({rank});
  const play = createPlay({servers, rank, ac, send, broadcast, byUser:new Map(), parties:new Map(), partyOf:new Map(), notice(){}});
  const build = createBuild({servers, placed, ac, rank, send, broadcast, exchange:play.craft});
  await placed.ready(w);
  placed.meta(w,"build.free",true);
  let serial=0;
  function ask(options={}, reset=true) {
    if (reset) c.buildRate = {};
    events.length=0;
    const op = (++serial).toString(16).padStart(32,"0");
    const request = {t:"build_house", op, plan:"pine", mode:"survival", x:9,y:0,z:0,ry:0, ...options};
    build.handle(c,request);
    check.equal(replies.length,1);
    const msg=replies.pop();
    check.equal(msg.t,"build_house_result");
    check.equal(msg.op,request.op);
    check.equal(typeof msg.ok,"boolean");
    check.equal(typeof msg.why,"string");
    check.equal(msg.ok,!msg.why);
    return msg;
  }
  function stock(wood,stone,twine) {
    const ids=[4,5,4,9];
    c.save={hi:ids.map(wireOf),amounts:[wood-7,stone,7,twine],worn:[11]};
    c.saveDirty=false;
    for (const [id,n] of [[4,wood],[5,stone],[9,twine]]) ac.gained(c,id,n-(c.ac?.ledger.get(id)||0));
  }
  function refuse(opts) {
    const before=structuredClone([placed.list(w),c.save,c.ac.ledger,c.saveDirty]);
    const msg=ask(opts);
    check.equal(msg.ok,false,JSON.stringify(opts));
    check.equal(events.length,0);
    check.deepEqual([placed.list(w),c.save,c.ac.ledger,c.saveDirty],before);
    return msg;
  }
  check.deepEqual(KINDS["Gable roof"],{slot:"cell",hp:320,cost:[4,3]});
  check.deepEqual(HOUSES.map(p=>p.key),["pine","cott","lodge","kiosk","hall","fort","bay","watch","studio"]);
  stock(21,1,1);
  const short=refuse({});
  stock(21,2,1);
  check.deepEqual(refuse({op:short.op}),short);
  for (const bad of [{mode:undefined},{mode:"free"},{op:"bad"},{plan:"unknown"},{x:NaN},{y:Infinity},
                     {z:"4"},{ry:45},{ry:Infinity},{x:0},{x:27}]) refuse(bad);
  for (const [o,k,v] of [[c,"guest",true],[c,"draft",{}],[c,"draftJoining",{}],[c,"hp",0],[c,"state",null],
      [c,"room",null],[c,"replaced",true],[w,"placedLoaded",false],[c,"save",{}],
      [c,"save",{ids:[4,5,9],amounts:[20,2,1]}]]) {
    const old=o[k]; o[k]=v; refuse({}); o[k]=old;
  }
  w.players.delete(c.id); refuse({}); w.players.set(c.id,c);
  w.owner="other"; w.official=true; refuse({mode:"create"});
  w.official=false; placed.meta(w,"scripts.everyone",false); refuse({}); w.owner=c.user;
  const occupied = {id:"other",state:{x:9,y:0,z:3.35}};
  w.players.set(occupied.id,occupied); refuse({plan:"cott",ry:90,mode:"create"}); w.players.delete(occupied.id);
  w.vehicles=new Map([["parked",{x:9,y:0,z:0}]]); refuse({}); w.vehicles.clear();
  for (const obj of [{cat:"build",kind:"Claim post",x:35},{cat:"build",kind:"Foundation",x:11.9},
                      {cat:"build",kind:"Wall",x:11.7},{cat:"fx",kind:"Workshop",x:9}]) {
    placed.put(w,{id:"busy",owner:"other",y:0,z:0,...obj}); refuse({}); placed.drop(w,"busy");
  }
  for (const limit of ["perPlayer","perServer"]) {
    const old=build.LIMITS[limit]; build.LIMITS[limit]=6; refuse({}); build.LIMITS[limit]=old;
  }
  check.equal(placed.insertBatch(w,[{id:"a",cat:"build"},{id:"a",cat:"build"}],
    ()=>check.fail("charged for conflicting ids")),null);
  for (const [key,n,wood,stone,twine,style] of [
    ["pine",7,21,2,1,1], ["cott",11,34,4,1,3], ["lodge",19,60,8,1,6],
    ["kiosk",6,33,2,6], ["hall",22,92,40,14], ["fort",17,62,71,9,4],
    ["bay",8,38,22,4], ["watch",7,32,52,17,4], ["studio",17,87,46,12,3]
  ]) {
    const plan = HOUSES.find(p=>p.key===key);
    stock(wood,stone,twine-1);
    refuse({plan:key,grade:0,parts:[],cost:[],freePlacement:true});
    stock(wood,stone,twine);
    const opts={plan:key,ry:90,grade:3,freePlacement:true,cost:[],parts:[{kind:"Furnace"}]};
    const ok=ask(opts);
    check.equal(ok.ok,true,ok.why);
    check.equal(events.length,n);
    check.equal(placed.list(w,"build").length,n);
    check.ok(events.every(m=>m.t==="build_piece" && m.by===c.id && m.ref===0 && !m.freePlacement));
    for (const [i,{piece:r}] of events.entries()) {
      const part = plan.parts[i], grade = part.grade ?? 0;
      check.equal(r.kind,part.kind);
      check.deepEqual([r.x,r.y,r.z,r.ry],[9+part.z,part.y,0-part.x,(part.yaw+90)%360]);
      check.equal(JSON.parse(r.state).hp,KINDS[r.kind].hp*[1,2,3,4,2,2,3,4,2,2,3,4][grade]);
      check.deepEqual(JSON.parse(r.data || "{}"),part.kind==="Door" ? {doorStyle:style} : grade ? {grade} : {});
    }
    check.equal(events.filter(m=>m.piece.kind==="Door").length,style ? 1 : 0);
    check.deepEqual(c.save,{hi:[],ids:[],amounts:[],worn:[11]});
    check.equal(c.saveDirty,true);
    check.deepEqual([...c.ac.ledger.values()],[0,0,0]);
    check.deepEqual(ask({...opts,op:ok.op}),ok);
    check.equal(events.length,0);
    refuse({...opts,x:15,op:ok.op});
    for(const row of placed.list(w)) placed.drop(w,row.id);
  }
  // Captured from Unity's L-shaped red brick house with a hip roof,
  // two Cottage doors and a wide window. Recompute parts and bill on the server.
  const home = "home121211101100000000004110001023000000000010410101000000000000";
  const replaceDigit=(i,v)=>home.slice(0,i)+v+home.slice(i+1);
  for(const plan of [null, {}, home+"0", replaceDigit(5,"5"),replaceDigit(7,"8"),
        replaceDigit(24,"1"),replaceDigit(24,"0"),replaceDigit(63,"4"),replaceDigit(31,"4"),
        replaceDigit(15,"1"),replaceDigit(46,"1"),replaceDigit(46,"2")])
    refuse({plan,mode:"create"});
  stock(77,54,6);
  refuse({plan:home,parts:[],cost:[],freePlacement:true});
  stock(77,54,7);
  const design={plan:home,ry:90,parts:[{kind:"Furnace"}],cost:[],freePlacement:true};
  const house=ask(design);
  check.equal(house.ok,true,house.why);
  check.equal(events.length,23);
  check.equal(events.filter(m=>m.piece.kind==="Hip roof").length,5);
  check.equal(events.filter(m=>m.piece.kind==="Door" && JSON.parse(m.piece.data).doorStyle===3).length,2);
  check.equal(events.filter(m=>m.piece.kind==="Furnace" || m.freePlacement).length,0);
  check.deepEqual(c.save.amounts,[]);
  check.deepEqual(ask({...design,op:house.op}),house);
  check.equal(events.length,0);
  refuse({...design,op:house.op,plan:replaceDigit(7,"1")});
  refuse({plan:home,mode:"create"});
  for(const row of placed.list(w)) placed.drop(w,row.id);
  assert(true,"custom homes validate reachable rooms, charge once and reject changed or overlapping layouts");
  check.equal(ask({mode:"create",plan:"hall",ry:-90}).ok,true);
  check.ok(events.every(m=>m.freePlacement && JSON.parse(m.piece.data).freePlacement));
  check.equal(JSON.parse(events.find(m=>m.piece.kind==="Skylight roof").piece.data).grade,6);
  check.equal(ask({mode:"create",x:-9},false).ok,true);
  check.match(ask({mode:"create",z:10},false).why,/Wait/);
  console.log("ok   all six house plans, atomic cost, rotation, claims, occupancy, permissions, retries, rate and capacity");
}

// ---- Stand-in Supabase: Sam and Ann (players), Mo (moderator) ----
// (Guests are refused like in scripts.js; the test login "guest:x" is a plain player.)
const USERS = {
  "tok-sam": { id: "00000000-0000-0000-0000-0000000000a1", name: "Sam", role: "player" },
  "tok-ann": { id: "00000000-0000-0000-0000-0000000000a2", name: "Ann", role: "player" },
  "tok-mo": { id: "00000000-0000-0000-0000-0000000000b2", name: "Mo", role: "moderator" },
};
const saved = new Map();
let housePack = false;
const mock = http.createServer(async (req, res) => {
  const reply = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const auth = (req.headers.authorization || "").replace("Bearer ", "");
  if (auth === "sk-test") {
    const b = raw ? JSON.parse(raw) : {};
    if (req.url.startsWith("/rest/v1/rpc/progress_")) return reply(200, null);   // progress.js saves (not placed objects)
    const rows = saved.get(b.p_world) || new Map();
    saved.set(b.p_world, rows);
    if (req.url === "/rest/v1/rpc/load_placed") return reply(200, [...rows.values()]);
    if (req.url === "/rest/v1/rpc/save_placed") { for (const i of b.p_items) rows.set(i.id, { ...i, owner_name: i.ownerName }); return reply(200, b.p_items.length); }
    if (req.url === "/rest/v1/rpc/remove_placed") { for (const id of b.p_ids) rows.delete(id); return reply(200, b.p_ids.length); }
    return reply(200, null);
  }
  const u = USERS[auth];
  if (!u) return reply(401, { msg: "bad token" });
  if (req.url === "/auth/v1/user") return reply(200, { id: u.id, email: "x@x.com", user_metadata: { username: u.name.toLowerCase() } });
  if (req.url.startsWith("/rest/v1/profiles")) return reply(200, [{ username: u.name.toLowerCase(), display_name: u.name, role: u.role }]);
  if (req.url === "/rest/v1/rpc/load_player_state" && auth === "tok-ann")
    return reply(200, { ids: [3, 42, 4], amounts: [3, 1, 1] });
  if (housePack && req.url === "/rest/v1/rpc/load_player_state" && auth === "tok-sam")
    return reply(200, { ids: [4, 5, 9], amounts: [21, 2, 1] });
  if (req.url === "/rest/v1/rpc/my_ban") return reply(200, []);
  if (req.url === "/rest/v1/rpc/friend_ids") return reply(200, []);
  reply(200, null);
});
await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
let PORT = 0;
async function start() {
  PORT = 24000 + Math.floor(Math.random() * 1000);
  const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: `http://127.0.0.1:${mock.address().port}`, SUPABASE_KEY: "k",
                                                               SUPABASE_SECRET: "sk-test", PLACED_FLUSH_MS: "200", SPAWN_POINTS: "0,0,0,0", AC_STARTER_ALLOWANCE: "3" },
                                                       stdio: ["ignore", "pipe", "inherit"] });
  procs.push(proc);
  await new Promise((ok) => proc.stdout.on("data", (d) => { if (String(d).includes("Listening")) ok(); }));
  return proc;
}
const first = await start();
const health = await (await fetch(`http://127.0.0.1:${PORT}/health`)).json();
assert(health.garageDoors === 1, "public health reports garage doors");
const kitAdvertised = m => m.buildingGrades === 20 && m.homeStyles === 1 && m.homeUtilities === 3 && m.buildStock === 1 && m.benchTools === 1 && m.constructionKit === 1 && m.homeDesigner === 1 && m.homeLevels === 3;
assert(kitAdvertised(health) && health.houseBlueprints === 9, "health reports all finishes, kit and nine blueprints");

function client(hello) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const inbox = [], waiters = [];
  ws.on("message", (d) => { const m = JSON.parse(d); const w = waiters.findIndex((x) => x.pred(m)); if (w >= 0) waiters.splice(w, 1)[0].ok(m); else inbox.push(m); });
  ws.on("open", () => ws.send(JSON.stringify(hello)));
  const next = (pred, ms = 3000) => new Promise((ok, no) => {
    const i = inbox.findIndex(pred); if (i >= 0) return ok(inbox.splice(i, 1)[0]);
    const w = { pred, ok }; waiters.push(w);
    setTimeout(() => { const at = waiters.indexOf(w); if (at >= 0) { waiters.splice(at, 1); no(new Error("timeout waiting for " + pred)); } }, ms);
  });
  const none = async (pred, ms = 400) => { try { await next(pred, ms); return false; } catch { return true; } };
  const say = (m) => ws.send(JSON.stringify(m));
  const drain = () => { inbox.length = 0; };
  return { ws, next, none, say, drain };
}
const join = async (who, server) => {
  const c = client({ t: "hello", token: who, v: 2 });
  await c.next((m) => m.t === "lobby");
  c.say({ t: "join", server });
  await c.next((m) => m.t === "welcome");
  return c;
};
const err = (c) => c.next((m) => m.t === "build_error");
const piece = (c, kind) => c.next((m) => m.t === "build_piece" && m.piece.kind === kind);

const sam = client({ t: "hello", token: "tok-sam", v: 2 });
await sam.next((m) => m.t === "lobby");
sam.say({ t: "create", name: "Sam's base", max: 8, access: "public" });
const made = await sam.next((m) => m.t === "welcome");
const ann = await join("tok-ann", made.server.id);
const mo = await join("tok-mo", made.server.id);

sam.say({ t: "build_hello" });
const rules = await sam.next((m) => m.t === "build_rules");
assert(rules.garageDoors === 1 && rules.doorMotions === 9, "build rules advertise garages and all fitted door motions");
assert(rules.free === false && rules.officialAll === true, "pieces cost materials by default and official servers allow building");

sam.say({ t: "build_place", kind: "Foundation", x: 2, y: 0.3, z: 2, ry: 0, r: 1 });
assert(/materials/.test((await err(sam)).msg), "a piece the player can't pay for is refused");
sam.say({ t: "build_place", kind: "Wall", x: -2, y: 0.3, z: -2, ry: 0, r: 9 });
const paid = (await piece(sam, "Wall")).piece;
sam.say({ t: "build_place", kind: "Wall", x: -2, y: 0.3, z: -5, ry: 0 });
assert(/materials/.test((await err(sam)).msg), "materials are taken from the item ledger: three firewood buy one wall, not two");
sam.say({ t: "build_remove", id: paid.id });
const back1 = await sam.next((m) => m.t === "build_refund");
assert(back1.kind === "Wall" && back1.share === 0.5, "removing a piece gives half its cost back");

ann.say({ t: "build_free", free: true });
assert(/server owner/.test((await err(ann)).msg), "only the server owner changes building costs");
sam.say({ t: "build_free", free: true });
const changedRules = await ann.next((m) => m.t === "build_rules");
assert(kitAdvertised(rules) && kitAdvertised(changedRules), "joining and changing rules both advertise all kit grades");
assert(changedRules.free === true && changedRules.garageDoors === 1, "free building broadcasts retain garage support");


// A visitor uses both live stations. Free construction never supplies the recipe.
assert(rules.stations === true, "server advertises station recipes");
{
  const station = async (kind, x) => {
    sam.say({ t: "build_place", mode: "create", kind, x, y: 0, z: 0 });
    return (await piece(ann, kind)).piece;
  };
  const bench = await station("Workbench", 1), stove = await station("Furnace", -1);
  assert(!KINDS.Workbench.box && !KINDS.Furnace.box && KINDS.Workbench.cost.join() === "4,5,5,2,9,1" &&
      KINDS.Furnace.cost.join() === "5,8,4,3" && JSON.parse(bench.state).hp === 300 && JSON.parse(stove.state).hp === 400,
    "non-storage workbench and furnace have the matching costs and health");
  const craft = async (id, recipe, op) => {
    ann.say({ t: "build_craft", id, recipe, op });
    return ann.next(m => m.t === "build_crafted" && m.op === op);
  };
  assert((await craft(bench.id, "twine", "1".repeat(32))).ok &&
         (await craft(bench.id, "twine", "1".repeat(32))).ok &&
         !(await craft(bench.id, "twine", "2".repeat(32))).ok, "one verified ingredient stack supports a single craft with a safe retry");
  assert((await craft(stove.id, "roast", "3".repeat(32))).ok &&
         await sam.none(m => m.t === "build_crafted", 180), "furnace conversion replies only to the visitor");
  for (const { id } of [bench, stove]) {
    sam.say({ t: "build_remove", mode: "create", id });
    await ann.next(m => m.t === "build_gone" && m.id === id);
  }
  await pause(450);
}

sam.say({ t: "build_place", kind: "Foundation", x: 2, y: 0.3, z: 2, ry: 0, r: 2 });
const found = await piece(ann, "Foundation");
assert(/^b[0-9a-z]+$/.test(found.piece.id) && found.piece.ownerName === "Sam" && JSON.parse(found.piece.state).hp === 500, "a foundation reaches everyone with its owner and full health");
const mine = await piece(sam, "Foundation");
assert(mine.ref === 2, "the builder gets their reference back (so the game takes the materials then)");

ann.say({ t: "build_grade", id: mine.piece.id, grade: 1 });
assert(/authorized/.test((await err(ann)).msg), "a visitor cannot change the owner's foundation grade");
sam.say({ t: "build_grade", id: mine.piece.id, grade: 1.5 });
assert(/Unknown building grade/.test((await err(sam)).msg), "grades must be discrete tiers");
sam.say({ t: "build_grade", id: mine.piece.id, grade: 3 });
for (const peer of [sam, ann]) {
  const updated = await piece(peer, "Foundation");
  assert(updated.piece.id === mine.piece.id && updated.ref === 0 && JSON.parse(updated.piece.data).grade === 3 &&
    JSON.parse(updated.piece.state).hp === 2000, "both players see the reinforced foundation in place");
}

sam.say({ t: "build_place", kind: "Foundation", x: 2.1, y: 0.3, z: 2, ry: 0 });
assert(/already there/.test((await err(sam)).msg), "two pieces can't share a spot");
sam.say({ t: "build_place", kind: "Wall", x: 200, y: 0.3, z: 2, ry: 0 });
assert(/far/.test((await err(sam)).msg), "pieces must be placed near the player");
sam.say({ t: "build_place", kind: "Door", x: 2, y: 0.3, z: 3.5, ry: 0 });
assert(/doorway/.test((await err(sam)).msg), "a door needs a doorway");
await pause(1500);   // placing is limited to a few pieces a second
sam.say({ t: "build_place", kind: "Doorway", x: 2, y: 0.3, z: 3.5, ry: 0 });
const doorway = (await piece(sam, "Doorway")).piece;
for (const doorMotion of [-1,9,3.5,null,"2"]) {
  sam.say({ t:"build_place",kind:"Door",x:2,y:.3,z:3.5,ry:0,doorMotion });
  assert(/Unknown door motion/.test((await err(sam)).msg),"invalid opening refused before placement");
}
sam.say({ t: "build_place", kind: "Door", x: 2, y: 0.3, z: 3.5, ry: 0, doorStyle: 6, doorMotion: 6 });
const door = (await piece(sam, "Door")).piece;
assert(JSON.parse(door.data).doorStyle === 6, "a glass storefront style survives placement");
assert(JSON.parse((await piece(ann, "Door")).piece.data).doorMotion===6,"second player sees the split slide");
ann.say({ t: "build_door_style", id: door.id, style: 2, doorMotion: 7 });
assert(/authorized/.test((await err(ann)).msg), "a visitor cannot restyle someone else's door");
sam.say({ t: "build_door_style", id: door.id, style: 9 });
assert(/Unknown door style/.test((await err(sam)).msg), "only known door styles can be applied");
sam.say({ t:"build_door_style",id:door.id,style:2,doorMotion:9 });
assert(/Unknown door motion/.test((await err(sam)).msg),"an invalid opening cannot change an installed door");
sam.say({ t: "build_door_style", id: doorway.id, style: 3 });
assert(/fitted door/.test((await err(sam)).msg), "only a fitted door can be restyled");
assert(door.x === 2 && door.z === 3.5, "a door goes into an empty doorway");

sam.say({ t: "build_place", kind: "Wall", x: 0.5, y: 0.3, z: 2, ry: 90 });
const wall = (await piece(sam, "Wall")).piece;

// The garage is one wall-edge piece. Its moving panel uses the same live
// state and claim checks as a fitted door even without a separate doorway.
const garagePlace = { t: "build_place", kind: "Garage door", x: -1, y: .3, z: 2, ry: 90, doorStyle: 1 };
for (const occupied of [wall, door]) {
  sam.say({ ...garagePlace, x: occupied.x, z: occupied.z });
  assert(/already there/.test((await err(sam)).msg), "garage placement cannot replace " + occupied.kind);
}
sam.say(garagePlace);
const garage = (await piece(sam, "Garage door")).piece;
check.deepEqual((await piece(ann, "Garage door")).piece, garage);
const editGarage = { t: "build_door_style", id: garage.id, style: 8, doorMotion: 3 };
ann.say(editGarage);
assert(/authorized/.test((await err(ann)).msg), "a visitor cannot restyle another player's garage");
sam.say({ ...editGarage, doorMotion: 7 });
assert(/Unknown door motion/.test((await err(sam)).msg), "a fitted-door-only motion cannot replace a garage opening");
ann.say({ t: "build_door", id: garage.id });
const garageState = (await sam.next(m => m.t === "build_state" && m.id === garage.id)).state;
assert(JSON.parse(garageState).open, "a visitor can open an unclaimed garage");
sam.say(editGarage);
for (const peer of [sam, ann]) {
  const changed = (await piece(peer, "Garage door")).piece;
  check.deepEqual(JSON.parse(changed.data), { doorStyle: 8, doorMotion: 3, freePlacement: true });
  assert(changed.id === garage.id && changed.state === garageState, "both players see double swing without resetting the open garage");
}
sam.say({ ...editGarage, doorMotion: 6 });
const sliding = (await piece(sam, "Garage door")).piece;
check.deepEqual((await piece(ann, "Garage door")).piece, sliding);
sam.say({ ...garagePlace, x: -4, ...JSON.parse(sliding.data) });
const copied = (await piece(ann, "Garage door")).piece;
assert(copied.id !== garage.id && JSON.parse(copied.data).doorMotion === 6 && JSON.parse(copied.data).doorStyle === 8 &&
  !JSON.parse(copied.state).open, "a copy keeps the finish and split slide with its own closed state");
sam.say({ t: "build_remove", id: copied.id });
await ann.next(m => m.t === "build_gone" && m.id === copied.id);

// Without a claim anyone may open the door; Sam's pieces don't take Ann's blows without PvP.
ann.say({ t: "build_door", id: door.id });
const opened = JSON.parse((await sam.next((m) => m.t === "build_state" && m.id === door.id)).state);
assert(opened.open && Math.abs(opened.swing) === 1, "visitors opening an unclaimed door also send its swing side");
sam.say({ t: "build_door_style", id: door.id, style: 8 });
for (const peer of [ann, sam]) {
  const changed = (await piece(peer, "Door")).piece;
  const state = JSON.parse(changed.state);
  assert(changed.id === door.id && changed.owner === door.owner && JSON.parse(changed.data).doorStyle === 8 &&
         JSON.parse(changed.data).doorMotion === 6 && state.open && state.swing === opened.swing && state.hp === 250, "style reaches both players without resetting the door or its opening");
}
for (const doorMotion of [0,8]) {
  sam.say({t:"build_door_style",id:door.id,style:8,doorMotion});
  for (const peer of [ann,sam]) {
    const changed=(await piece(peer,"Door")).piece;
    assert(JSON.parse(changed.data).doorMotion===doorMotion && JSON.parse(changed.state).open,"both players see the new motion on the same open door");
  }
}
ann.say({ t: "build_hit", id: wall.id, k: 2 });
assert(await sam.none((m) => m.t === "build_state" && m.id === wall.id), "others' pieces take no damage while PvP is off");
sam.say({ t: "build_hit", id: wall.id, k: 2 });
assert(JSON.parse((await ann.next((m) => m.t === "build_state" && m.id === wall.id)).state).hp === 375, "the owner's hatchet blow takes 25 off their wall");
sam.say({ t: "build_repair", id: wall.id });
assert(/moments ago/.test((await err(sam)).msg), "a piece can't be repaired right after a hit");
sam.say({ t: "build_grade", id: wall.id, grade: 3 });
assert(/moments ago/.test((await err(sam)).msg), "grading cannot bypass the repair cooldown");
// Weapons from the weapon slots (weapon-table.js): melee by its pieces factor, shots never.
await pause(500);
sam.say({ t: "arm", w: "90b8b1764e0eb970" });   // weapons.js only takes hits from the drawn weapon
await pause(100);
sam.say({ t: "build_hit", id: wall.id, k: 10, w: "90b8b1764e0eb970" });   // crowbar: 24 x 1.5
assert(JSON.parse((await ann.next((m) => m.t === "build_state" && m.id === wall.id)).state).hp === 339, "a crowbar pries 36 off a wall");
await pause(900);
sam.say({ t: "build_hit", id: wall.id, k: 11, w: "4013a010fe11cbc5" });
assert(await ann.none((m) => m.t === "build_state" && m.id === wall.id), "bullets don't break walls");
sam.say({ t: "build_hit", id: wall.id, k: 10, w: "4013a010fe11cbc5" });
assert(await ann.none((m) => m.t === "build_state" && m.id === wall.id), "a pistol isn't a melee weapon");

await pause(1000);
// A claim post: Ann can't build or open the door until she authorizes.
sam.say({ t: "build_place", kind: "Claim post", x: 3, y: 0.3, z: 1, ry: 0 });
const claim = (await piece(sam, "Claim post")).piece;
assert(JSON.parse(claim.data).auth[0] === made.user, "the claim post's builder is authorized on it");
sam.say({ t: "build_place", kind: "Claim post", x: 6, y: 0.3, z: 1, ry: 0 });
assert(/another claim/.test((await err(sam)).msg), "claim posts keep their distance");
ann.say({ t: "build_place", kind: "Wall", x: 3.5, y: 0.3, z: 2, ry: 90 });
assert(/claim/.test((await err(ann)).msg), "others can't build inside a claim");
ann.say({ t: "build_door", id: door.id });
assert(/Locked/.test((await err(ann)).msg), "doors inside a claim are locked to others");
ann.say({ t: "build_door", id: garage.id });
assert(/Locked/.test((await err(ann)).msg), "claimed garage doors reject unauthorized toggles");
ann.say({ t: "build_remove", id: wall.id });
assert(/authorized/.test((await err(ann)).msg), "others can't remove pieces inside a claim");
ann.say({ t: "build_auth", id: claim.id, on: true });
const authed = await piece(sam, "Claim post");
assert(JSON.parse(authed.piece.data).auth.length === 2 && JSON.parse(authed.piece.data).names.includes("Ann"), "anyone at the post can authorize themselves");
ann.say({ t: "build_door", id: door.id });
assert(JSON.parse((await sam.next((m) => m.t === "build_state" && m.id === door.id)).state).open === false, "an authorized player can use the door");
ann.say({ t: "build_place", kind: "Wall", x: 3.5, y: 0.3, z: 2, ry: 90 });
assert((await piece(sam, "Wall")).piece.ownerName === "Ann", "an authorized player can build in the claim");
ann.drain();
sam.say({ t: "build_auth", id: claim.id, clear: true });
assert(JSON.parse((await piece(ann, "Claim post")).piece.data).auth.length === 0, "an authorized player can clear the list");
sam.say({ t: "build_auth", id: claim.id, on: true });
await piece(ann, "Claim post");

await pause(800);
// Boxes: only items the player was seen getting can go in; a stale revision is refused.
sam.say({ t: "build_place", kind: "Storage box", x: 1.5, y: 0.3, z: 1.5, ry: 0 });
const box = (await piece(sam, "Storage box")).piece;
sam.say({ t: "build_box", id: box.id, rev: 0, items: [{ id: 2, a: 5, x: 0, y: 0 }] });
const refused = await sam.next((m) => m.t === "build_state" && m.id === box.id);
assert(refused.refused === true && !(JSON.parse(refused.state).items || []).length, "a box can't take items the player never had");
sam.say({ t: "build_box", id: box.id, rev: 7, items: [] });
assert((await sam.next((m) => m.t === "build_state" && m.id === box.id)).refused === true, "a change from an old revision gets the box's contents back");
// Food, ammo and weapons fit in boxes too (ids past 15 used to be dropped).
{
  sam.drain();
  sam.say({ t: "build_box", id: box.id, rev: 0, items: [{ id: 28, a: 2, x: 0, y: 0 }, { id: 18, a: 3, x: 1, y: 0 }] });
  const kept = await sam.next((m) => m.t === "build_state" && m.id === box.id);
  const ids = (JSON.parse(kept.state).items || []).map((i) => i.id).sort((a, b) => a - b);
  assert(!kept.refused && ids.join() === "18,28", "a box keeps food and ammo");
}

// Breaking the door: ten hatchet blows, at most one per swing.
sam.drain();
for (let i = 0; i < 10; i++) { sam.say({ t: "build_hit", id: door.id, k: 2 }); await pause(470); }
assert((await ann.next((m) => m.t === "build_gone" && m.id === door.id, 4000)).id === door.id, "a door breaks after enough blows");

// Removing the doorway, and staff may remove anything.
sam.say({ t: "build_remove", id: doorway.id });
assert((await ann.next((m) => m.t === "build_gone" && m.id === doorway.id)).id === doorway.id, "the owner can remove a piece");
// Create mode edit lock: while Sam has the wall selected, even staff can't remove it.
sam.say({ t: "placed_lock", id: wall.id, on: true });
await ann.next((m) => m.t === "placed_locked" && m.id === wall.id);
mo.say({ t: "build_grade", id: wall.id, grade: 1 });
assert(/editing/.test((await err(mo)).msg), "edit locks prevent competing grade changes");
mo.say({ t: "build_remove", id: wall.id });
assert(/editing/.test((await err(mo)).msg), "a piece someone has selected in Create mode can't be removed by others");
sam.say({ t: "placed_lock", id: wall.id, on: false });
await ann.next((m) => m.t === "placed_locked" && m.id === wall.id && !m.user);
mo.say({ t: "build_remove", id: wall.id });
assert((await ann.next((m) => m.t === "build_gone" && m.id === wall.id)).id === wall.id, "staff can remove any piece");

// Move one apple through the last cell of every F2 Storage grid.
// Keep the final case and its contents across a server restart.
const storage = [
  ["Cardboard box", 4, 3],
  ["Toolbox", 4, 2],
  ["Shipping crate", 8, 5],
  ["Footlocker", 6, 4],
  ["Treasure chest", 7, 4],
  ["Ice chest", 5, 3],
  ["Dumpster", 8, 6],
  ["Wheeled garbage bin", 5, 5],
  ["Metal trash can", 4, 4],
  ["Recycling bin", 5, 4],
  ["Equipment case", 6, 3],
];
let caseId;
for (const [i, [kind, width, height]] of storage.entries()) {
  if (i === 8) await pause(1000);   // refill the placement burst
  assert(KINDS[kind]?.slot === "free" && KINDS[kind].box === width * height, kind + " has the expected capacity");
  sam.say({ t: "build_place", kind, x: -1, y: 0, z: -1, ry: 45 });
  const { id, state } = (await piece(sam, kind)).piece;
  assert(JSON.parse(state).hp === KINDS[kind].hp && !JSON.parse(state).items?.length, kind + " starts empty at full health");
  const x = width - 1, y = height - 1;
  sam.say({ t: "build_box", id, rev: 0, items: [{ id: 2, a: 1, x, y }] });
  const kept = JSON.parse((await sam.next((m) => m.t === "build_state" && m.id === id)).state);
  const item = kept.items?.[0];
  assert(kept.rev === 1 && item?.id === 2 && item.x === x && item.y === y, kind + " keeps the item and its position");
  if (kind === "Equipment case") {
    caseId = id;
    ann.say({ t: "build_box", id, rev: 1, items: [] });
    await ann.next((m) => m.t === "build_state" && m.id === id && m.refused);
    sam.say({ t: "build_remove", id });
    assert(/Empty/.test((await err(sam)).msg), "claims protect contents and a full case cannot be removed");
    continue;
  }
  sam.say({ t: "build_box", id, rev: 1, items: [] });
  const cleared = JSON.parse((await sam.next((m) => m.t === "build_state" && m.id === id)).state);
  assert(cleared.rev === 2 && !cleared.items.length, kind + " can be emptied");
  sam.say({ t: "build_remove", id });
  await sam.next((m) => m.t === "build_gone" && m.id === id);
}

// The snapshot carries pieces; after a restart they come back with the server.
const late = await join("tok-mo", made.server.id).catch(() => null);
await pause(700);
const key = [...saved.keys()].find((k) => k.startsWith("p:"));
const rows = key ? [...saved.get(key).values()].filter((r) => r.cat === "build") : [];
assert(rows.length === 6, "pieces are written to Supabase (foundation, garage door, claim post, Ann's wall, box, equipment case)");
first.kill("SIGKILL");
housePack = true;
await start();
const sam2 = client({ t: "hello", token: "tok-sam", v: 2 });
await sam2.next((m) => m.t === "lobby");
sam2.say({ t: "create", name: "Sam's base", max: 8, access: "public" });
const restoredRoom = await sam2.next((m) => m.t === "welcome");
sam2.say({ t: "placed_hello" });
const back = (await sam2.next((m) => m.t === "placed_world")).items.filter((r) => r.cat === "build");
assert(back.some((r) => r.id === mine.piece.id && JSON.parse(r.data).grade === 3 && JSON.parse(r.state).hp === 2000),
       "grade and scaled health survive a server restart");
assert(back.length === 6 && back.some((r) => r.kind === "Claim post" && JSON.parse(r.data).auth.length === 1), "after a restart the base comes back with its claim");
assert(back.some(r => r.id === garage.id && r.kind === "Garage door" && r.data === sliding.data && r.state === garageState),
  "the open garage, its finish and split slide survive a restart");
const restored = back.find((r) => r.id === caseId && r.kind === "Equipment case");
const caseState = restored && JSON.parse(restored.state);
assert(restored?.ry === 45 && caseState.rev === 1 && caseState.items[0]?.id === 2, "the case retains its orientation, revision and item after restart");
sam2.say({ t: "build_hello" });
assert((await sam2.next((m) => m.t === "build_rules")).free === true, "and so does the free building setting");

assert(rules.houses === true, "server advertises house blueprints");
const observer = await join("tok-ann", restoredRoom.server.id);
const plan = { t:"build_house", plan:"pine", mode:"survival", x:12, y:0, z:12, ry:90, op:"d".repeat(32) };
sam2.say(plan);
const built = await sam2.next(m=>m.t==="build_house_result");
assert(built.ok && built.op===plan.op, "a fully paid blueprint is accepted on a legacy free server");
for (const part of HOUSES[0].parts) {
  const [mine, theirs] = await Promise.all([piece(sam2,part.kind),piece(observer,part.kind)]);
  check.deepEqual(mine,theirs);
  check.equal(theirs.ref,0);
  check.equal(theirs.freePlacement,false);
}
sam2.say(plan);
assert((await sam2.next(m=>m.t==="build_house_result")).ok &&
       await observer.none(m=>m.t==="build_house_result" || m.t==="build_piece",150),
       "both clients see each piece once and only the owner receives the receipt");
sam2.say({...plan,x:-12,op:"e".repeat(32)});
assert(!(await sam2.next(m=>m.t==="build_house_result")).ok,"a second house cannot reuse spent materials");

await pause(2100);
const floorPlan={...plan,x:-12,z:-12,mode:"create",op:"f".repeat(32),
  plan:"home121211101100000000004110001023000000000010410101000000000000"};
sam2.say(floorPlan);
const designed=await sam2.next(m=>m.t==="build_house_result");
check.equal(designed.ok,true,designed.why);
const received=new Set();
for(let i=0;i<23;i++){
  const [mine,theirs]=await Promise.all([sam2,observer].map(client=>client.next(m=>m.t==="build_piece")));
  check.deepEqual(mine,theirs);
  check.equal(theirs.freePlacement,true);
  received.add(theirs.piece.id);
}
assert(received.size===23,"two clients receive all custom home pieces once with matching IDs");

// Three storeys, two flights and protected landings, captured in Unity.
await pause(2100);
sam2.say({...floorPlan,x:12,z:-12,op:"a1".repeat(16),
  plan:"home2221000000000000000000111000004110000011100000111000000000000000000000000000000000000034300000000000000000000011500000333000000000000000000000000000000000000000200200000100100000200200000100100000000000000000000000000000000000000011100000112000001110000011100000000000000000000000000000000000003230000000000000000000001140000033300000000000000000000000000000000000000020020000010010000020020000010010000000000000000000000000000000000000001110000011100000111000001110000000000000000000000000000000000000323000000000000000000000114000003330000000000000000000000000000000000000002002000001001000002002000001001000000000000000000000"});
const town=await sam2.next(m=>m.t==="build_house_result");
check.equal(town.ok,true,town.why);
const upper=new Set();
let flights=0,rails=0;
for(let i=0;i<106;i++) {
  const [mine,theirs]=await Promise.all([sam2,observer].map(client=>client.next(m=>m.t==="build_piece")));
  check.deepEqual(mine,theirs);
  upper.add(mine.piece.id);
  if(mine.piece.kind==="Wide stairs")flights++;
  if(mine.piece.kind==="Balustrade")rails++;
}
assert(upper.size===106 && flights===2 && rails===4,"both clients receive the townhouse and both flights");
observer.say({ t:"build_auth",id:claim.id,on:true });
await Promise.all([piece(sam2,"Claim post"),piece(observer,"Claim post")]);
// Work-in-progress is shared, temporary and non-economic.
const siteEvent=m=>m.t==="build_site" || m.t==="build_error";
sam2.say({t:"build_site",op:"open",plan:"pine",x:0,y:0,z:0,ry:90,flags:15});
const site=await sam2.next(siteEvent);
check.equal(site.op,"joined",site.msg);
const step={t:"build_site",op:"advance",id:site.id,index:2,stage:0};
sam2.say(step);
check.equal((await sam2.next(siteEvent)).stage,0);
sam2.say({...step,op:"deliver"});
check.equal((await sam2.next(siteEvent)).delivered,true);
observer.say({t:"build_site",op:"join"});
const joined=await observer.next(siteEvent);
check.equal(joined.id,site.id,joined.msg);
check.equal(joined.work[0].delivered,true);
observer.say(step);
const states=await Promise.all([sam2.next(siteEvent),observer.next(siteEvent)]);
check.deepEqual(states[0],states[1]);
check.equal(states[0].stage,1);
sam2.say(step);
check.equal((await sam2.next(siteEvent)).stage,1);
check.ok(await observer.none(m=>m.t==="build_site",100));
sam2.say({...step,stage:1});
check.equal((await observer.next(siteEvent)).stage,2);
check.equal((await sam2.next(siteEvent)).stage,2);
observer.say({...step,op:"leave"});
observer.say({...step,stage:2});
check.equal((await observer.next(siteEvent)).t,"build_error");
assert(await observer.none(m=>m.t==="build_piece",120),"crew delivery, late join, two builders, stale stroke and leave do not mint pieces");
await pause(1100);
sam2.say({t:"build_site",op:"open",plan:"cott",x:-2,y:.2,z:0,ry:0,flags:9});
const cottage=await sam2.next(siteEvent);
check.equal(cottage.op,"joined",cottage.msg);
observer.say({t:"build_site",op:"join"});
check.equal((await observer.next(siteEvent)).id,cottage.id);
for(const [index,client] of [sam2,observer].entries()){
  client.say({...step,index,id:cottage.id});
  for(const peer of [sam2,observer]){
    const update=await peer.next(siteEvent);
    check.equal(update.index,index,update.msg);
    check.equal(update.stage,1);
  }
  client.say({t:"build_place",kind:"Foundation",x:-3.5+3*index,y:.2,z:0,ry:0});
  const [a,b]=await Promise.all([piece(sam2,"Foundation"),piece(observer,"Foundation")]);
  check.equal(a.piece.id,b.piece.id);
}
observer.say({t:"build_site",op:"join"});
check.deepEqual((await observer.next(siteEvent)).work,[]);
assert(true,"two builders complete different cottage sections and rejoin with no stale forms");

// In a shared house the main and the load have independent switches.
// The route belongs to the receiving fixture and survives either switch.
const fittings=[];
for(const [i,kind] of ["Breaker panel","Switched lamp","Water main","Kitchen tap","Drain stack","Water heater","Plumbed basin"].entries()){
  sam2.say({t:"build_place",kind,x:-2.4+.7*i,y:.2,z:.5,ry:0,mode:"create"});
  const [a,b]=await Promise.all([piece(sam2,kind),piece(observer,kind)]);
  check.deepEqual(a,b);fittings.push(a.piece.id);
}
async function action(client,id,feed,bends=[],options={}){
  client.say(feed===undefined?{t:"build_utility",id,...options}:{t:"build_connect",id,feed,bends,mode:"survival",...options});
  const [a,b]=await Promise.all([sam2,observer].map(peer=>peer.next(m=>m.t==="build_state" && m.id===id)));
  check.deepEqual(a,b);return JSON.parse(a.state);
}
const [panelId,lightId,mainId,tapId,drainId,heaterId,basinId]=fittings;
sam2.say({t:"build_utility",id:lightId});
check.match((await sam2.next(m=>m.t==="build_error")).msg,/breaker/);
sam2.say({t:"build_connect",id:tapId,feed:panelId,bends:[]});
check.match((await sam2.next(m=>m.t==="build_error")).msg,/source/);
sam2.say({t:"build_connect",id:lightId,feed:panelId,bends:[0,1,200]});
check.match((await sam2.next(m=>m.t==="build_error")).msg,/40 m/);
const bends=[-2,.24,.4,-1.8,.24,.4];
check.deepEqual((await action(sam2,lightId,panelId,bends)).bends,bends);
check.equal((await action(sam2,panelId)).open,true);
for (const [i,kind] of ["Flush ceiling light","Pendant light","Wall sconce"].entries()){
  await pause(1050);
  sam2.say({t:"build_place",kind,x:-2.4+.7*i,y:[3,2.4,1.7][i],z:.5,ry:0,mode:"create"});
  const [a,b]=await Promise.all([piece(sam2,kind),piece(observer,kind)]);
  check.deepEqual(a,b);
  await action(sam2,a.piece.id,panelId);
  check.equal((await action(observer,a.piece.id)).open,true);
  check.equal((await action(sam2,a.piece.id)).open,false);
}
assert(true,"three mounted lights can be wired and operated by two players");
await pause(1050);
const lit=await action(observer,lightId);
check.equal(lit.open,true);
check.equal(lit.concealed,undefined);
const hidden=await action(sam2,lightId,panelId,[],{concealed:true,coverOnly:true});
check.deepEqual(hidden.bends,bends);
check.equal(hidden.open,true);
check.equal(hidden.concealed,true);
await pause(1050); // Start a fresh utility action budget for validation.
sam2.say({t:"build_connect",id:lightId,feed:panelId,bends:[],concealed:"true"});
check.match((await sam2.next(m=>m.t==="build_error")).msg,/installation/);
sam2.say({t:"build_connect",id:lightId,feed:mainId,coverOnly:true,concealed:false});
check.match((await sam2.next(m=>m.t==="build_error")).msg,/changed/);
const visible=await action(sam2,lightId,panelId,[0,.2,1],{concealed:false,coverOnly:true});
check.deepEqual(visible.bends,bends);
check.equal(visible.concealed,undefined);
check.equal(visible.open,true);
check.equal((await action(observer,panelId)).open,false);
await pause(650);
const pipe=await action(sam2,tapId,mainId,bends,{concealed:true});
check.equal(pipe.feed,mainId);
check.equal(pipe.concealed,true);
check.deepEqual(pipe.bends,bends);
check.equal((await action(observer,mainId)).open,true);
sam2.say({t:"build_utility",id:tapId});
check.match((await sam2.next(m=>m.t==="build_error")).msg,/drain/);
await pause(900);
sam2.say({t:"build_connect",id:tapId,port:2,feed:drainId,bends:[0,1,0],mode:"survival"});
check.match((await sam2.next(m=>m.t==="build_error")).msg,/slope/);
check.equal((await action(sam2,tapId,drainId,[],{port:2})).waste.feed,drainId);
await action(sam2,drainId);
const runningTap=await action(observer,tapId);
check.equal(runningTap.open,true);
check.equal(runningTap.concealed,true);
await pause(950);
await action(sam2,heaterId,mainId);
await action(sam2,heaterId,panelId,[],{port:3});
sam2.say({t:"build_utility",id:heaterId});
check.match((await sam2.next(m=>m.t==="build_error")).msg,/power/);
await action(sam2,panelId);
await action(sam2,heaterId);
await action(sam2,tapId,heaterId,[],{port:1});
await pause(1550);
check.equal((await action(observer,tapId)).mix,1);
check.equal((await action(observer,tapId)).mix,2);
check.equal((await action(observer,tapId)).open,false);
await action(sam2,basinId,drainId,[],{port:2});
await action(sam2,basinId,heaterId,[],{port:1});
await action(sam2,panelId);
sam2.say({t:"build_utility",id:basinId});
check.match((await sam2.next(m=>m.t==="build_error")).msg,/supply/);
await action(sam2,panelId);
check.equal((await action(observer,basinId)).mix,2);
await pause(950);
await action(sam2,drainId);
sam2.say({t:"build_utility",id:tapId});
check.match((await sam2.next(m=>m.t==="build_error")).msg,/drain/);
assert(true,"hot, cold, heater interlocks, mixer, shared stack and drain slope on both clients");
const detached=await action(sam2,tapId,"");
check.equal(detached.feed,undefined);
check.equal(detached.concealed,undefined);
check.equal(detached.bends,undefined);
assert(true,"concealing and exposing preserve the actual route and switch state on both clients");
assert(true,"two clients share manual wire bends, light switches, water, and disconnects");

await pause(1250);
const fixLine=id=>action(sam2,id,undefined,[],{repair:true,mode:"create"});
await action(sam2,drainId);
sam2.say({t:"build_connect",id:tapId,feed:mainId,bends:[],spec:8});
check.match((await sam2.next(m=>m.t==="build_error")).msg,/line type/);
const badHot=await action(sam2,tapId,heaterId,[],{port:1,spec:3});
check.equal(badHot.hot.spec,3);
const split=await action(observer,tapId);
check.equal(split.fault,1);check.equal(split.hp,KINDS["Kitchen tap"].hp-10);
sam2.say({t:"build_utility",id:tapId,repair:true,mode:"survival"});
check.match((await sam2.next(m=>m.t==="build_error")).msg,/plumbing tools/);
check.equal((await fixLine(tapId)).hot.spec,undefined);
await pause(1000);
await action(sam2,tapId,drainId,[],{port:2,spec:5});
check.equal((await action(observer,tapId)).fault,2);
await fixLine(tapId);
await action(sam2,heaterId,panelId,[],{port:3,spec:6});
check.equal((await action(observer,heaterId)).fault,3);
await fixLine(heaterId);
await pause(1100);
await action(sam2,panelId);
await action(sam2,lightId,panelId,[],{spec:8});
const shorted=await action(observer,lightId);
check.equal(shorted.fault,4);check.equal(shorted.hp,KINDS["Switched lamp"].hp-45);
check.equal((await fixLine(lightId)).fault,undefined);
assert(true,"two clients agree on leaks, floods, trips, short circuits, repair tools and damage");

for (const p of procs) p.kill("SIGKILL");
mock.close();
console.log("all build checks passed");
process.exit(0);
