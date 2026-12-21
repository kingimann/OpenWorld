// Vehicles shared by everyone in the same server (see PROTOCOL.md in the
// Unity project, "Vehicle network protocol").
//
// - veh_enter / veh_exit: the server hands out seats (seat 0 drives). A player
//   must be within ENTER_RANGE of the vehicle and not already seated.
// - veh: the driver's reports, checked against AC_VEHICLE_SPEED (anticheat.js)
//   and relayed to the others. A bad move is refused with veh_fix (the last
//   accepted pose). Health and fuel can only go down.
// - veh_all: every vehicle the server knows in that server, sent on arrival.
// - veh_horn: the driver sounds the horn (at most one per HORN_MS), relayed.
// - veh_hit: the driver ran into a player. With PvP on, the server checks the
//   vehicle's speed and distance and works out the damage itself; it goes
//   through ctx.damage(world, attacker, target, dmg, 3) when the server keeps
//   health (combat), otherwise the target just gets a hurt message.
//   For an NPC the driver supplies npc, max and target x/y/z instead of pid.
//   NPC contact is independent of PvP, and only npc.js can change its HP.
// - Pushed empty vehicles: a player on foot may report a vehicle nobody drives
//   (within PUSH_RANGE). One pusher at a time; a pusher who has been quiet for
//   PUSH_STALE_MS can be replaced. A pusher cannot change hp, fuel, engine or
//   lights. Relayed with push: 1.
// - Round 3: van, police car and bicycle kinds; the siren flag (sr, like e/l);
//   a driver may push another empty vehicle (measured from their own vehicle);
//   veh_fuel (refuel at FUEL_RATE, never down) and veh_repair (+REPAIR_HP on
//   foot, REPAIR_MS cooldown), both answered with veh_state to everyone.
//
// Seats are freed when a player leaves, disconnects, respawns or is knocked
// down (hp 0). While seated, and for VEHICLE_GRACE_MS after, anticheat.js uses
// the vehicle speed limit for the player's own movement (client.vehicle,
// client.vehicleUntil).
import { createVehicleStorage } from "./vehicle-storage.js";
import { allows } from "./perms.js";   // who may build, edit and shape here (server permissions)

const VEH_LIMIT = Math.max(1, Number(process.env.VEH_LIMIT) || 200);   // vehicles kept per server
const ENTER_RANGE = 7;           // metres from the player to the vehicle
const CLIMB = 12;                // m/s upwards
const SLACK = 3;                 // metres allowed on top of speed * time
const MIN_GAP_MS = 40;           // reports closer than this are ignored (the game sends up to 20/s)
const VEHICLE_GRACE_MS = 4000;   // the raised movement limit lasts this long after leaving a seat
// Keep indices in sync with VehicleKind. Never renumber a saved vehicle.
const VEHICLES = [
  { name: "Car", seats: 4, impact: 1 },
  { name: "Pickup", seats: 2, impact: 1 },
  { name: "Motorbike", seats: 2, impact: .6 },
  { name: "Van", seats: 3, impact: 1.15 },
  { name: "Police", seats: 4, impact: 1 },
  { name: "Bicycle", seats: 1, impact: .3 },
  null, // 6 is reserved for the offline skid-steer loader.
  { name: "BoxTruck", seats: 2, impact: 1.15 },
  { name: "Flatbed", seats: 2, impact: 1.15 },
  { name: "ServiceTruck", seats: 2, impact: 1.15 },
  { name: "RefrigeratedTruck", seats: 2, impact: 1.15 },
  { name: "SUV", seats: 4, impact: 1 },
  { name: "TrailSUV", seats: 4, impact: 1 },
  { name: "Minivan", seats: 3, impact: 1.15 },
  { name: "CamperVan", seats: 3, impact: 1.15 },
  { name: "TowTruck", seats: 2, impact: 1.15 },
  { name: "Rollback", seats: 2, impact: 1.15 },
  { name: "MovingTruck", seats: 2, impact: 1.15 },
];
const vehicleKind = k => Number.isInteger(k) && VEHICLES[k] ? k : -1;
const BICYCLE = 5;               // takes no fuel
const HORN_MS = 400;             // one horn per this long per driver
const HIT_COOLDOWN_MS = 800;     // the same driver hurts the same player at most this often
const HIT_MIN_SPEED = 4;         // m/s, from the last accepted report
const HIT_FRESH_MS = 1000;       // that report must be this recent
const HIT_REACH = 3.5;           // metres, plus speed * HIT_REACH_PER_SPEED
const HIT_REACH_PER_SPEED = 0.2;
const PUSH_RANGE = 10;           // metres from a player on foot to the vehicle they push
const PUSH_STALE_MS = 1500;      // a pusher quiet this long can be replaced
const SLOW = 1.5;                // m/s: refuelling and repairs need a vehicle slower than this
const FUEL_RANGE = 6;            // metres from a player on foot to the vehicle they refuel
const FUEL_RATE = 20;            // fuel per second since the vehicle's last refuel
const FUEL_MAX_S = 5;            // ... counting at most this many seconds
const REPAIR_RANGE = 5;          // metres from a player on foot to the vehicle they repair
const REPAIR_HP = 35;            // health per repair
const REPAIR_MS = 3000;          // one repair per this long per player
const PLACE_RANGE = 60;          // metres from the player to a vehicle they place in Create mode
const PLACE_LIMIT = Math.max(1, Number(process.env.VEH_PLACED_PER_PLAYER) || 8);    // placed vehicles per player in a server
const PLACE_SERVER = Math.max(1, Number(process.env.VEH_PLACED_PER_SERVER) || 60);  // ... and in all
const CAT = "vehicle";           // placed-store cat (placed.js) for vehicles placed in Create mode
const OFFICIAL_BUILD = (process.env.SCRIPTS_OFFICIAL || "staff").toLowerCase();
const PLACE_ID = /^b[0-9a-f]{8}$/;
const DENT_MAX = 12;             // dents kept per vehicle (sent in veh_all to players who join later)
const DENT_MS = 150;             // one dent per this long per vehicle
const DENT_RANGE = 20;           // metres from the sender (or the vehicle they drive) to a vehicle they dent
const ID = /^[A-Za-z0-9_-]{1,40}$/;

const int = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const r3 = (v) => Math.round(v * 1000) / 1000;
const r4 = (v) => Math.round(v * 10000) / 10000;
// A number from the game, or `keep` when it is missing or not finite.
const pick = (v, lo, hi, keep) => (Number.isFinite(v) ? clamp(v, lo, hi) : keep);
const idOf = (m) => (typeof m.id === "string" && ID.test(m.id) ? m.id : "");
const flag = (v, keep) => (Number.isFinite(v) ? (v ? 1 : 0) : keep);

export function createVehicles(ctx) {
  const { servers, send, broadcast, ac, damage, placed, rank = () => 0, partyOf } = ctx;
  const SPEED = ac.vehicleSpeed ?? 48;

  function stateOf(world) {
    if (!world.vehicles) world.vehicles = new Map();
    const list = world.vehicles;
    // Placed vehicles kept in the placed store (placed.js) join the list once it has loaded.
    if (placed) for (const r of placed.list(world, CAT)) if (!list.has(r.id)) { const v = fromRecord(r); if (v) list.set(r.id, v); }
    return list;
  }

  function fromRecord(r) {
    let d = {};
    try { d = JSON.parse(r.data || "{}"); } catch { /* keep defaults */ }
    const k = vehicleKind(d?.k);
    if (k < 0) return null;
    const half = ((Number(r.ry) || 0) * Math.PI) / 360;
    return { id: r.id, k, x: r.x, y: r.y, z: r.z, qx: 0, qy: r4(Math.sin(half)), qz: 0, qw: r4(Math.cos(half)), vx: 0, vy: 0, vz: 0,
             hp: 100, fu: 100, e: 0, l: 0, sr: 0, seats: Array(VEHICLES[k].seats).fill(""), at: Date.now(), movedAt: 0, pusher: null, pushAt: 0,
             placedBy: r.owner, placedAt: 0, paint: int(d.paint, 0, 99999, 0), lk: d.lk ? 1 : 0 };
  }

  // Create mode rules (as scripts.js and fx.js): who may place, who may change a placed vehicle.
  const ownerOf = (c) => c.user || c.id;
  function canBuild(c, world) {
    if (c.guest) return false;
    if (rank(c) >= 1) return true;
    if (world.official) return OFFICIAL_BUILD === "all";
    if (!placed) return true;
    return allows(world, c, "build", placed);
  }
  // A locked placed vehicle: its owner, their party, the server owner and staff may get in.
  function mayRide(c, world, v) {
    if (!v.lk || !v.placedBy) return true;
    if (v.placedBy === ownerOf(c) || rank(c) >= 1 || (world.owner && world.owner === c.user)) return true;
    const mine = c.user && partyOf?.get(c.user);
    return !!mine && mine === partyOf.get(v.placedBy);
  }
  const canEdit = (c, world, v) => !c.guest && (v.placedBy === ownerOf(c) || rank(c) >= 1 || allows(world, c, "edit", placed));
  placed?.editable?.(CAT, (c, world, r) => canEdit(c, world, { placedBy: r.owner }));
  function busy(c, world, id) {
    const l = placed?.lockedFor?.(world, id, c);
    if (l) deny(c, id, `${l.name || "Someone"} is editing that right now.`);
    return !!l;
  }

  const pose = (v) => ({ x: v.x, y: v.y, z: v.z, qx: v.qx, qy: v.qy, qz: v.qz, qw: v.qw });
  // One physical key per motor vehicle, owned by a connection in this world.
  // No holder means the parked vehicle can hand it out. Do not persist socket IDs.
  const security = v => ({ holder: v.holder || "", disarmed: v.disarmed ? 1 : 0,
    alarmMs: Math.max(0, (v.alarmUntil || 0) - Date.now()) });
  function notifyKeys(world, v) {
    broadcast(world, { t: "veh_key", id: v.id, ...security(v) });
  }
  function alarm(world, v) {
    if (v.k === BICYCLE || v.disarmed || v.seats[0] || Date.now() < (v.alarmUntil || 0)) return;
    v.alarmUntil = Date.now() + 8160;
    notifyKeys(world, v);
  }
  function returnKey(world, v) {
    delete v.picked;
    v.holder = "";
    v.disarmed = false;
    v.alarmUntil = 0;
    notifyKeys(world, v);
  }
  const summary = (v) => ({ id: v.id, k: v.k, ...pose(v), hp: v.hp, fu: v.fu, e: v.e, l: v.l, sr: v.sr, seats: [...v.seats], owner: v.placedBy || "", paint: v.paint || 0,
                          ...security(v), dn: [...(v.dents || [])], lk: v.lk ? 1 : 0 });

  function seated(client) {
    return client?.vehicle ? { id: client.vehicle, seat: client.seat } : null;
  }

  // ---------------- Arriving and leaving ----------------

  function entered(client, world) {
    storage.close(client);
    client.vehicle = null;
    client.seat = -1;
    send(client.ws, { t: "veh_all", list: [...stateOf(world).values()].map(summary) });
  }

  // Frees the player's seat and tells everyone still in the server.
  function exit(client, world) {
    if (!client.vehicle) return;
    const id = client.vehicle;
    const v = world?.vehicles?.get(id);
    let seat = client.seat;
    client.vehicle = null;
    client.seat = -1;
    client.vehicleUntil = Date.now() + VEHICLE_GRACE_MS;
    if (!v) return;
    if (v.seats[seat] !== client.id) seat = v.seats.indexOf(client.id);
    if (seat < 0) return;
    v.seats[seat] = "";
    v.at = Date.now();
    if (seat === 0) { v.e = 0; v.vx = 0; v.vy = 0; v.vz = 0; }
    if (seat === 0 && v.holder === client.id && !mayRide(client, world, v)) returnKey(world, v);
    broadcast(world, { t: "veh_exit", id, seat, pid: client.id, n: client.netId });
  }

  function left(client, world) {
    storage.close(client);
    exit(client, world);
    for (const v of world?.vehicles?.values() || []) {
      if (v.pusher === client.id) v.pusher = null;
      if (v.holder === client.id) returnKey(world, v);
    }
  }

  function closed(world) {
    world.vehicles = null;
  }

  // ---------------- Seats ----------------

  function deny(client, id, msg) {
    send(client.ws, { t: "veh_deny", id, msg });
  }

  // Room for one more: the oldest empty vehicle goes. False when all are in use.
  function makeRoom(world, list) {
    if (list.size < VEH_LIMIT) return true;
    let oldest = null;
    for (const v of list.values()) if (!v.placedBy && v.seats.every((s) => !s) && (!oldest || v.at < oldest.at)) oldest = v;
    if (!oldest) return false;
    // Clear the matching key on all clients before this street slot can
    // reappear with the same id after streaming. Placed cars never evict.
    if (oldest.holder || oldest.alarmUntil) returnKey(world, oldest);
    list.delete(oldest.id);
    return true;
  }

  function keyAction(client, world, v, op, reject) {
    if (v.k === BICYCLE) return reject("This vehicle needs no key.");
    if (op === "access") {
      if (v.holder !== client.id) alarm(world, v);
      return;
    }
    if (v.seats[0] || v.e || Math.hypot(v.vx, v.vz) > .5) return reject("Park the vehicle first.");
    if (op === "take") {
      if (v.holder && v.holder !== client.id) {
        alarm(world, v);
        return reject("Someone else has the key.");
      }
      v.holder = client.id;
    } else if (v.holder !== client.id) return reject("You need the key.");
    v.at = Date.now();
    if (op === "return") return returnKey(world, v);
    v.disarmed = op !== "arm";
    v.alarmUntil = 0;
    notifyKeys(world, v);
  }

  function streetVehicle(world, list, id, k, at, ry) {
    // IDs in the placed namespace must already have a saved vehicle.
    if (PLACE_ID.test(id) || !makeRoom(world, list)) return null;
    const half = (pick(ry, -100000, 100000, 0) * Math.PI) / 360;
    const v = { id, k, x: r3(at.x), y: r3(at.y), z: r3(at.z), qx: 0, qy: r4(Math.sin(half)), qz: 0, qw: r4(Math.cos(half)),
          vx: 0, vy: 0, vz: 0, hp: 100, fu: 100, e: 0, l: 0, sr: 0, seats: Array(VEHICLES[k].seats).fill(""), at: Date.now(), movedAt: 0, pusher: null, pushAt: 0 };
    list.set(id, v);
    return v;
  }

  const storage = createVehicleStorage(ctx, {
    idOf, vehicleKind, stateOf, mayRide,
    discover: (world, id, m) => streetVehicle(world, world.vehicles, id, m.k, m, m.ry)
  });

  function pickVehicle(c, world, m) {
    const id = idOf(m), list = stateOf(world);
    let v = list.get(id);
    if (!id || placed?.lockedFor?.(world, id, null)) return { error: "Vehicle unavailable." };
    if (!v) {
      if (m.phase !== "start" || PLACE_ID.test(id) || vehicleKind(m.k) < 0 || m.k === BICYCLE ||
          ![m.x, m.y, m.z].every(n => Number.isFinite(n) && Math.abs(n) <= 5000) || !near(c.state, m, 5))
        return { error: "Unknown or distant vehicle." };
      v = streetVehicle(world, list, id, m.k, m, m.ry);
      if (!v) return { error: "Too many vehicles on this server." };
    }
    if (!near(c.state, v, 5)) return { error: "Move closer to the vehicle." };
    if (v.k === BICYCLE || v.k !== m.k || v.hp <= 0 || v.e || v.seats.some(Boolean) || Math.hypot(v.vx, v.vy, v.vz) > .5)
      return { error: "Choose a parked, empty motor vehicle." };
    if (v.holder || v.disarmed) return { error: "The key is in use or the vehicle is disarmed." };
    const privateLock = !mayRide(c, world, v);
    if (privateLock && !world.pvp) return { error: "Picking a private vehicle requires a PvP world." };
    return { target: v, resolve(success) {
      if (!success) { alarm(world, v); return true; }
      if (privateLock) v.picked = c.id;
      keyAction(c, world, v, "take", () => {});
      return v.holder === c.id;
    }};
  }

  // Reuse the same seat, proximity, kind, editing and first-sighting checks
  // for key requests. Unknown street vehicles have no server pose until seen.
  function enter(client, m, key = false) {
    const id = idOf(m);
    const world = servers.get(client.room);
    const reject = msg => key ? send(client.ws, { t: "veh_key", id, msg }) : deny(client, id, msg);
    if (key && !["take", "return", "arm", "disarm", "access"].includes(m.op)) return reject("Invalid key action.");
    if (!world) return reject("Join a server first.");
    if (!id) return reject("Unknown vehicle.");
    const list = stateOf(world);
    const known = list.get(id);
    const k = vehicleKind(m.k);
    if (k < 0 || (known && known.k !== k) || (!known && PLACE_ID.test(id))) return reject("Unknown vehicle.");
    const seat = key ? 0 : int(m.seat, 0, VEHICLES[k].seats - 1, -1);
    if (seat < 0) return reject("No such seat.");
    if (client.vehicle) return reject("You are already in a vehicle.");
    const at = known || (Number.isFinite(m.x) && Number.isFinite(m.y) && Number.isFinite(m.z)
      ? { x: clamp(m.x, -5000, 5000), y: clamp(m.y, -5000, 5000), z: clamp(m.z, -5000, 5000) } : null);
    if (!at) return reject("Unknown vehicle.");
    if (known && known.seats[seat]) return reject("That seat is taken.");
    const me = client.state;
    if (!me || Math.hypot(me.x - at.x, me.y - at.y, me.z - at.z) > ENTER_RANGE) return reject("You are too far away.");
    // A picked private key grants a single drive, never edit/repair access.
    const picked = world.pvp && known?.picked === client.id && known.holder === client.id &&
      (key ? m.op === "return" : seat === 0);
    if (known && !picked && !mayRide(client, world, known)) {
      alarm(world, known);
      return reject("This vehicle is locked.");
    }
    if (key && known && placed?.lockedFor?.(world, id, client)) return reject("Someone is editing this vehicle.");
    if (key && (k === BICYCLE || (!known && m.op !== "take" && m.op !== "access"))) return reject("No key available.");
    const v = known || streetVehicle(world, list, id, k, at, m.ry);
    if (!v) return reject("There are too many vehicles in this server.");
    if (key) return keyAction(client, world, v, m.op, reject);
    if (v.k !== BICYCLE && v.holder !== client.id) {
      alarm(world, v);
      if (seat === 0) return reject("You need this vehicle's key to drive.");
    }
    if (seat === 0 && v.k !== BICYCLE && !v.disarmed) {
      v.disarmed = true;
      v.alarmUntil = 0;
      notifyKeys(world, v);
    }
    v.seats[seat] = client.id;
    v.at = Date.now();
    if (seat === 0) { v.movedAt = Date.now(); v.pusher = null; v.contactSpeed = 0; }   // the new driver's first report is timed from here
    client.vehicle = id;
    client.seat = seat;
    broadcast(world, { t: "veh_enter", id, k, seat, pid: client.id, n: client.netId, ...pose(v) });
  }

  function leave(client, m) {
    if (!client.vehicle || m.id !== client.vehicle) return;
    exit(client, servers.get(client.room));
  }

  // ---------------- Driving ----------------

  // A report from the driver, or from someone pushing an empty vehicle: on foot
  // (measured from the player) or with their own vehicle (measured from it).
  function drive(client, m) {
    const world = servers.get(client.room);
    if (!world) return;
    if (!client.vehicle) return push(client, world, m, client.state);
    const v = world.vehicles?.get(client.vehicle);
    if (!v || v.seats[0] !== client.id) return;   // passengers neither drive nor push
    if (v.k !== BICYCLE && v.holder !== client.id) return;
    if (m.id !== client.vehicle) return push(client, world, m, v);
    if (!move(client, v, m, false)) return;
    v.hp = r3(Math.min(v.hp, pick(m.hp, 0, 100, v.hp)));
    v.fu = r3(Math.min(v.fu, pick(m.fu, 0, 100, v.fu)));
    v.e = flag(m.e, v.e);
    v.l = flag(m.l, v.l);
    v.sr = flag(m.sr, v.sr);
    const s = r3(pick(m.s, -1, 1, 0)), g = r3(pick(m.g, -1, 1, 0)), b = r3(pick(m.b, 0, 1, 0));
    broadcast(world, { t: "veh", id: v.id, ...pose(v), vx: v.vx, vy: v.vy, vz: v.vz, s, g, b, e: v.e, l: v.l, sr: v.sr, hp: v.hp, fu: v.fu, pid: client.id }, client);
  }

  // `me` is where the pusher is: their own state, or the vehicle they drive.
  function push(client, world, m, me) {
    const id = idOf(m);
    if (!id || !me) return;
    const list = stateOf(world);
    let v = list.get(id);
    const now = Date.now();
    if (!v) {
      const k = vehicleKind(m.k);
      if (k < 0 || PLACE_ID.test(id) || !Number.isFinite(m.x) || !Number.isFinite(m.y) || !Number.isFinite(m.z)) return;
      const x = clamp(m.x, -5000, 5000), y = clamp(m.y, -5000, 5000), z = clamp(m.z, -5000, 5000);
      if (Math.hypot(me.x - x, me.y - y, me.z - z) > PUSH_RANGE || !makeRoom(world, list)) return;
      const q = quat(m, { qx: 0, qy: 0, qz: 0, qw: 1 });
      v = { id, k, x: r3(x), y: r3(y), z: r3(z), ...q, vx: 0, vy: 0, vz: 0, hp: 100, fu: 100, e: 0, l: 0, sr: 0,
            seats: Array(VEHICLES[k].seats).fill(""), at: now, movedAt: now - 1000, pusher: null, pushAt: 0 };
      list.set(id, v);
    } else {
      if (v.seats[0]) return;
      if (Math.hypot(me.x - v.x, me.y - v.y, me.z - v.z) > PUSH_RANGE) return;
      if (v.pusher && v.pusher !== client.id && now - v.pushAt <= PUSH_STALE_MS) return;
    }
    if (!move(client, v, m, true)) return;
    v.pusher = client.id;
    v.pushAt = now;
    broadcast(world, { t: "veh", id: v.id, k: v.k, ...pose(v), vx: v.vx, vy: v.vy, vz: v.vz, s: 0, g: 0, b: 0, e: v.e, l: v.l, sr: v.sr, hp: v.hp, fu: v.fu,
                       pid: client.id, push: 1 }, client);
  }

  // The rotation in a report, normalised, or `keep` when it has none.
  function quat(m, keep) {
    let qx = pick(m.qx, -1, 1, keep.qx), qy = pick(m.qy, -1, 1, keep.qy), qz = pick(m.qz, -1, 1, keep.qz), qw = pick(m.qw, -1, 1, keep.qw);
    const len = Math.hypot(qx, qy, qz, qw);
    if (len > 1e-6) { qx /= len; qy /= len; qz /= len; qw /= len; } else ({ qx, qy, qz, qw } = keep);
    return { qx: r4(qx), qy: r4(qy), qz: r4(qz), qw: r4(qw) };
  }

  // Checks a reported move (speed and climb) and applies pose and velocity.
  // False when it was too soon or refused (the sender gets veh_fix).
  function move(client, v, m, pushing) {
    const now = Date.now();
    if (now - v.movedAt < MIN_GAP_MS) return false;
    const x = pick(m.x, -5000, 5000, v.x), y = pick(m.y, -5000, 5000, v.y), z = pick(m.z, -5000, 5000, v.z);
    const dt = Math.min(1, Math.max(0.05, (now - v.movedAt) / 1000));   // waiting earns no extra distance
    const flat = Math.hypot(x - v.x, z - v.z);
    if ((flat > SPEED * dt + SLACK || y - v.y > CLIMB * dt + SLACK) && !(ac.exempt?.(client) ?? !ac.enabled)) {
      ac.flag(client, "speed", `${pushing ? "pushed " : ""}vehicle ${flat.toFixed(1)} m in ${dt.toFixed(2)} s`, { once: 1000 });
      send(client.ws, { t: "veh_fix", id: v.id, ...pose(v) });
      return false;
    }
    // NPC impacts require a moving driver. A parked car reporting velocity,
    // a push or motion by a previous driver must not count as a collision.
    const vx = r3(pick(m.vx, -200, 200, v.vx)), vz = r3(pick(m.vz, -200, 200, v.vz));
    const speed = Math.hypot(vx, vz);
    v.contactSpeed = !pushing && speed <= SPEED && (x - v.x) * vx + (z - v.z) * vz > 0
      ? Math.min(speed, flat / Math.min(dt, 0.15) * 1.5) : 0;
    Object.assign(v, {
      x: r3(x), y: r3(y), z: r3(z), ...quat(m, v),
      vx, vy: r3(pick(m.vy, -200, 200, v.vy)), vz,
      at: now, movedAt: now,
    });
    return true;
  }

  // ---------------- Horn and run-overs ----------------

  function horn(client, m) {
    const world = servers.get(client.room);
    if (!world || !client.vehicle || m.id !== client.vehicle) return;
    const v = world.vehicles?.get(client.vehicle);
    if (!v || v.seats[0] !== client.id) return;
    const now = Date.now();
    if (now - (client.hornAt || 0) < HORN_MS) return;
    client.hornAt = now;
    broadcast(world, { t: "veh_horn", id: v.id, pid: client.id }, client);
  }

  function impactDamage(v, speed) {
    const base = clamp(Math.round((speed - 3) * 2.2), 6, 40);
    return Math.round(base * VEHICLES[v.k].impact);
  }

  function hitNpc(client, m) {
    if (!ctx.npcImpact || m.pid || !client.vehicle || m.id !== client.vehicle || (client.hp ?? 100) <= 0) return;
    const v = servers.get(client.room)?.vehicles?.get(client.vehicle);
    if (!v || v.seats[0] !== client.id || (v.k !== BICYCLE && v.holder !== client.id)) return;
    const speed = v.contactSpeed;
    if (!(speed >= HIT_MIN_SPEED) || Date.now() - v.movedAt > HIT_FRESH_MS) return;
    // NPC contact is close range, even when the vehicle moves quickly.
    const reach = HIT_REACH + Math.min(1.5, speed * 0.08);
    const scale = speed / Math.hypot(v.vx, v.vz);
    ctx.npcImpact(client, m, v, reach, impactDamage(v, speed), HIT_COOLDOWN_MS,
                  { vx: r3(v.vx * scale), vz: r3(v.vz * scale) });
  }

  // The driver says their vehicle ran into player m.pid.
  function hitPlayer(client, m) {
    const world = servers.get(client.room);
    if (!world?.pvp || !client.vehicle || m.id !== client.vehicle) return;
    const v = world.vehicles?.get(client.vehicle);
    if (!v || v.seats[0] !== client.id) return;
    const target = world.players.get(String(m.pid || ""));
    if (!target || target === client || target.vehicle || !target.state || (target.hp ?? 100) <= 0) return;
    const now = Date.now();
    if ((target.shieldUntil || 0) > now) return;   // just respawned: protected
    const hits = client.vehHits || (client.vehHits = new Map());   // target id -> last run-over
    if (now - (hits.get(target.id) || 0) < HIT_COOLDOWN_MS) return;
    const speed = Math.hypot(v.vx, v.vz);
    if (speed < HIT_MIN_SPEED || now - v.movedAt > HIT_FRESH_MS) return;
    const gap = Math.hypot(target.state.x - v.x, target.state.y - v.y, target.state.z - v.z);
    if (!ac.reach(client, "hitting a player with a vehicle", gap, HIT_REACH + speed * HIT_REACH_PER_SPEED)) return;
    hits.set(target.id, now);
    for (const [id, at] of hits) if (now - at >= HIT_COOLDOWN_MS) hits.delete(id);   // keep the map small
    const dmg = impactDamage(v, speed);
    if (damage) damage(world, client, target, dmg, 3);
    else send(target.ws, { t: "hurt", by: client.id, name: client.name, dmg, k: 3 });
  }

  // ---------------- Fuel and repairs ----------------

  // A known vehicle that is slow enough to refuel or repair, or null.
  function parked(world, m) {
    const v = world?.vehicles?.get(idOf(m));
    return v && Math.hypot(v.vx, v.vz) < SLOW ? v : null;
  }

  const near = (me, v, range) => !!me && Math.hypot(me.x - v.x, me.y - v.y, me.z - v.z) <= range;

  function changed(world, client, v, extra) {
    broadcast(world, { t: "veh_state", id: v.id, hp: v.hp, fu: v.fu, pid: client.id, ...extra });
  }

  // From the vehicle's driver, or from a player on foot nearby. Fuel goes up
  // toward m.fu by at most FUEL_RATE per second since the last refuel.
  function refuel(client, m) {
    const world = servers.get(client.room);
    const v = parked(world, m);
    if (!v || v.k === BICYCLE || !Number.isFinite(m.fu)) return;
    if (client.vehicle ? client.vehicle !== v.id || v.seats[0] !== client.id : !near(client.state, v, FUEL_RANGE)) return;
    const want = clamp(m.fu, 0, 100);
    if (want <= v.fu) return;
    const now = Date.now();
    const secs = v.fuelAt ? Math.min(FUEL_MAX_S, (now - v.fuelAt) / 1000) : 1;
    const fu = r3(Math.min(want, v.fu + FUEL_RATE * secs));
    if (fu <= v.fu) return;
    v.fu = fu;
    v.fuelAt = now;
    changed(world, client, v);
  }

  // A player on foot fixes a vehicle nearby: +REPAIR_HP, one per REPAIR_MS.
  function repair(client, m) {
    const world = servers.get(client.room);
    const v = parked(world, m);
    if (!v || client.vehicle || !near(client.state, v, REPAIR_RANGE) || v.hp >= 100) return;
    const now = Date.now();
    if (now - (client.repairAt || 0) < REPAIR_MS) return;
    client.repairAt = now;
    v.hp = r3(Math.min(100, v.hp + REPAIR_HP));
    v.dents = [];   // panels beaten out, lamps replaced
    changed(world, client, v, { fix: 1 });
  }

  // Create mode: a player places a new vehicle. The game picks the id ("b" + 8 hex).
  // With the placed store it is kept across restarts (cat "vehicle", data {k, paint},
  // back at the placed spot after a restart); either way it is in veh_all.
  function place(client, m) {
    const world = servers.get(client.room);
    const id = typeof m.id === "string" && PLACE_ID.test(m.id) ? m.id : "";
    const k = vehicleKind(m.k);
    if (!world || !id || k < 0 || !client.state) return;
    if (![m.x, m.y, m.z].every(Number.isFinite)) return;
    if (!canBuild(client, world)) return deny(client, id, client.guest ? "Guests can't build. Create an account to build." : "You can't build here.");
    const list = stateOf(world);
    if (list.has(id) || placed?.get(world, id)) return;
    const at = { x: r3(clamp(m.x, -5000, 5000)), y: r3(clamp(m.y, -5000, 5000)), z: r3(clamp(m.z, -5000, 5000)) };
    if (!near(client.state, at, PLACE_RANGE)) return deny(client, id, "Too far away to place that.");
    const all = [...list.values()].filter((v) => v.placedBy);
    if (all.filter((v) => v.placedBy === ownerOf(client)).length >= PLACE_LIMIT) return deny(client, id, `You can have ${PLACE_LIMIT} placed vehicles.`);
    if (all.length >= PLACE_SERVER) return deny(client, id, "This server has too many placed vehicles.");
    if (!makeRoom(world, list)) return deny(client, id, "This server has too many vehicles.");
    const now = Date.now();
    const paint = int(m.paint, 0, 99999, 0);
    const v = { id, k, ...at, ...quat(m, { qx: 0, qy: 0, qz: 0, qw: 1 }), vx: 0, vy: 0, vz: 0, hp: 100, fu: 100, e: 0, l: 0, sr: 0,
                seats: Array(VEHICLES[k].seats).fill(""), at: now, movedAt: now - 1000, pusher: null, pushAt: 0, placedBy: ownerOf(client), placedAt: now, paint };
    list.set(id, v);
    keep(client, world, v);
    broadcast(world, { t: "veh_place", id, k, paint, ...pose(v), owner: v.placedBy, pid: client.id }, client);
  }

  // Writes a placed vehicle to the placed store (its spot, kind and paint).
  function keep(client, world, v) {
    if (!placed) return;
    const yaw = (Math.atan2(2 * (v.qw * v.qy + v.qx * v.qz), 1 - 2 * (v.qy * v.qy + v.qx * v.qx)) * 180) / Math.PI;
    const old = placed.get(world, v.id);
    placed.put(world, { id: v.id, cat: CAT, kind: VEHICLES[v.k].name, owner: old?.owner ?? v.placedBy, ownerName: old?.ownerName ?? (client.name || ""),
                        label: VEHICLES[v.k].name, x: v.x, y: v.y, z: v.z, rx: 0, ry: r3(((yaw % 360) + 360) % 360), rz: 0, sx: 1, sy: 1, sz: 1,
                        data: JSON.stringify({ k: v.k, paint: v.paint || 0, ...(v.lk && { lk: 1 }) }), state: "" });
  }

  // A placed vehicle that this player may change in Create mode right now (empty, not held by someone else).
  function editable(client, world, m) {
    const id = typeof m.id === "string" && PLACE_ID.test(m.id) ? m.id : "";
    const v = id ? stateOf(world).get(id) : null;
    if (!v || !v.placedBy) return null;
    if (!canEdit(client, world, v)) { deny(client, id, "Only the owner, the server owner or staff can change this."); return null; }
    if (busy(client, world, id)) return null;
    if (v.seats.some((s) => s)) { deny(client, id, "Someone is in it."); return null; }
    return v;
  }

  // Create mode moved a placed vehicle (gizmo or undo).
  function moveTo(client, m) {
    const world = servers.get(client.room);
    if (!world || !client.state || ![m.x, m.y, m.z].every(Number.isFinite)) return;
    const v = editable(client, world, m);
    if (!v) return;
    const at = { x: r3(clamp(m.x, -5000, 5000)), y: r3(clamp(m.y, -5000, 5000)), z: r3(clamp(m.z, -5000, 5000)) };
    if (!near(client.state, at, PLACE_RANGE)) return deny(client, v.id, "Too far away to move that.");
    Object.assign(v, at, quat(m, v), { vx: 0, vy: 0, vz: 0, at: Date.now(), movedAt: Date.now(), pusher: null });
    keep(client, world, v);
    broadcast(world, { t: "veh_moved", id: v.id, ...pose(v), pid: client.id }, client);
  }

  // Create mode deleted a placed vehicle.
  function remove(client, m) {
    const world = servers.get(client.room);
    if (!world) return;
    const v = editable(client, world, m);
    if (!v) return;
    if (storage.hasContents(world, v)) return deny(client, v.id, "Empty the cargo and both cabin compartments before removing this vehicle.");
    stateOf(world).delete(v.id);
    placed?.drop(world, v.id);
    broadcast(world, { t: "veh_gone", id: v.id });
  }

  // ---------------- Dents and locks ----------------

  // A dent from the client that simulates the vehicle: its driver, or someone
  // nearby (on foot, or driving the vehicle that hit it) while it is empty.
  // x,y,z in the vehicle's own space, d = depth 0..1. Relayed; the last DENT_MAX kept.
  function dent(client, m) {
    const world = servers.get(client.room);
    const v = world?.vehicles?.get(idOf(m));
    if (!v || ![m.x, m.y, m.z, m.d].every(Number.isFinite) || m.d <= 0) return;
    if (v.seats[0] ? v.seats[0] !== client.id : client.vehicle && client.vehicle !== v.id
        ? !near(world.vehicles.get(client.vehicle), v, DENT_RANGE) : !near(client.state, v, DENT_RANGE)) return;
    const now = Date.now();
    if (now - (v.dentAt || 0) < DENT_MS) return;
    v.dentAt = now;
    alarm(world, v);
    const d = [r3(clamp(m.x, -6, 6)), r3(clamp(m.y, -6, 6)), r3(clamp(m.z, -6, 6)), r3(clamp(m.d, 0, 1))];
    v.dents = [...(v.dents || []), ...d].slice(-DENT_MAX * 4);
    broadcast(world, { t: "veh_dent", id: v.id, x: d[0], y: d[1], z: d[2], d: d[3], pid: client.id }, client);
  }

  // Create mode: lock a placed vehicle to its owner and party, or unlock it.
  function lock(client, m) {
    const world = servers.get(client.room);
    const id = typeof m.id === "string" && PLACE_ID.test(m.id) ? m.id : "";
    const v = world && id ? stateOf(world).get(id) : null;
    if (!v || !v.placedBy) return;
    if (!canEdit(client, world, v)) return deny(client, id, "Only the owner, the server owner or staff can lock this.");
    const on = m.on ? 1 : 0;
    if ((v.lk ? 1 : 0) === on) return;
    v.lk = on;
    if (on && v.holder && !v.seats[0]) {
      const holder = world.players?.get(v.holder);
      if (!holder || !mayRide(holder, world, v)) returnKey(world, v);
    }
    keep(client, world, v);
    broadcast(world, { t: "veh_lock", id, on });
  }

  // Returns true when the message was a vehicle message. A knock-down (hp 0)
  // also frees the seat, but the hp message still goes on to play.js.
  function handle(client, m) {
    // Vehicle placement belongs to the shared simulation, outside draft routing.
    // Reject before stateOf/keep or any optimistic placement could become public.
    if ((client.draft || client.draftJoining) &&
        (m.t === "veh_place" || m.t === "veh_move" || m.t === "veh_remove" || m.t === "veh_lock")) {
      deny(client, idOf(m), "Switch Create mode to Live to edit vehicles.");
      return true;
    }
    switch (m.t) {
      case "veh_storage": storage.handle(client, m); return true;
      case "veh_key": enter(client, m, true); return true;
      case "veh_enter": enter(client, m); return true;
      case "veh_exit": leave(client, m); return true;
      case "veh": drive(client, m); return true;
      case "veh_horn": horn(client, m); return true;
      case "veh_hit":
        if (m.npc == null || m.npc === "") hitPlayer(client, m);
        else hitNpc(client, m);
        return true;
      case "veh_fuel": refuel(client, m); return true;
      case "veh_repair": repair(client, m); return true;
      case "veh_place": place(client, m); return true;
      case "veh_move": moveTo(client, m); return true;
      case "veh_remove": remove(client, m); return true;
      case "veh_dent": dent(client, m); return true;
      case "veh_lock": lock(client, m); return true;
      case "hp":
        if (client.vehicle && Math.round(Number(m.hp)) === 0) exit(client, servers.get(client.room));
        return false;
    }
    return false;
  }

  // Called only through play.js after verifying the player's inventory ledger.
  function repairFromKit(client, id) {
    const world = servers.get(client.room);
    const v = parked(world, { id });
    if (!v || v.k === BICYCLE || client.vehicle || v.e || v.seats.some(Boolean) ||
        v.hp >= 100 || !near(client.state, v, REPAIR_RANGE) || !mayRide(client, world, v) ||
        Math.hypot(v.vx, v.vy, v.vz) > .5 || placed?.lockedFor?.(world, id, client)) return false;
    const now = Date.now();
    if (now - (client.repairAt || 0) < REPAIR_MS) return false;
    client.repairAt = now;
    v.hp = 100;
    v.dents = [];
    changed(world, client, v, { kit: 1, fix: 1 });
    return true;
  }
  // World health, never client-supplied damage. Spare vehicles on non-PvP maps.
  function blast(world, client, falloff) {
    if (!world.pvp) return;
    for (const v of world.vehicles?.values() || []) {
      const dmg = Math.round(falloff(v, .65) * .55);
      if (!dmg || !(v.hp > 0)) continue;
      v.hp = r3(Math.max(0, v.hp - dmg));
      if (!v.hp) v.e = 0;
      changed(world, client, v);
    }
  }

  return { handle, pickVehicle, entered, left, closed, seated, repairFromKit, blast };
}
