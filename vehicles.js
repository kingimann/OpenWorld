import { allocateSlot, earthRoom, freeHandles } from "./earthmoving.js";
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
//   veh_fuel refuels. Only a verified kit_use can repair damage.
//
// Seats are freed when a player leaves, disconnects, respawns or is knocked
// down (hp 0). While seated, and for VEHICLE_GRACE_MS after, anticheat.js uses
// the vehicle speed limit for the player's own movement (client.vehicle,
// client.vehicleUntil).
import { campTrailers } from "./camp-trailers.js";
import { createGarage } from "./garage.js";
import { createVehicleSystems } from "./vehicle-systems.js";
import { createVehicleStorage } from "./vehicle-storage.js";
import { allows } from "./perms.js";   // who may build, edit and shape here (server permissions)

const VEH_LIMIT = Math.max(1, Number(process.env.VEH_LIMIT) || 200);   // vehicles kept per server
const ENTER_RANGE = 7;           // metres from the player to the vehicle
const CLIMB = 12;                // m/s upwards
const SLACK = 3;                 // maximum banked jitter per vehicle, in metres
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
  { name: "Earthmover", seats: 1, impact: .75 }, // placed machines only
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
  { name: "HeavyTow", seats: 2, impact: 1.15 },
  { name: "GolfCart", seats: 2, impact: .5 },
  { name: "PatrolSUV", seats: 4, impact: 1 },
  { name: "FieldTruck", seats: 2, impact: 1.15 },
  { name: "Roadster", seats: 2, impact: 1 },
  { name: "Fastback", seats: 4, impact: 1 },
  { name: "Estate", seats: 4, impact: 1 },
  { name: "ClubSpyder", seats: 2, impact: 1 },
  { name: "ClassicCabrio", seats: 2, impact: 1 },
  { name: "Berlinetta", seats: 2, impact: 1 },
  { name: "MuscleCoupe", seats: 2, impact: 1 },
  { name: "CircuitGT", seats: 2, impact: 1 },
  { name: "GrandTourer", seats: 2, impact: 1 },
  { name: "StreetCoupe", seats: 2, impact: 1 },
  { name: "RallySpecial", seats: 4, impact: 1 },
  { name: "MetroCompact", seats: 4, impact: 1 },
  { name: "TurboHatch", seats: 4, impact: 1 },
  { name: "Executive", seats: 4, impact: 1 },
  { name: "SportSaloon", seats: 4, impact: 1 },
  { name: "CityCab", seats: 4, impact: 1 },
  { name: "Heritage", seats: 4, impact: 1 },
  { name: "SportWagon", seats: 4, impact: 1 },
  { name: "ShootingBrake", seats: 2, impact: 1 },
  { name: "Allroad", seats: 4, impact: 1 },
  { name: "CoupeSUV", seats: 4, impact: 1 },
  { name: "Summit", seats: 4, impact: 1 },
  { name: "FamilySUV", seats: 4, impact: 1 },
];
const vehicleKind = k => Number.isInteger(k) && k!==6 && VEHICLES[k] ? k : -1;
const SKID_STEER = 6;           // single-mode work lights
const BICYCLE = 5;               // takes no fuel
const HORN_MS = 400;             // one horn per this long per driver
const HIT_COOLDOWN_MS = 800;     // the same driver hurts the same player at most this often
const HIT_MIN_SPEED = 4;         // PvP, m/s from the last accepted report
const NPC_HIT_MIN_SPEED = 2.5;   // pedestrians, corroborated by actual travel
// StudioVehicleModels.Commercial and .Heavy colliders are offset from
// the cab. Front is centre.z + size.z/2, rear is size.z/2 - centre.z.
const freight = { halfWidth: 1.04, front: 2.51, rear: 3.43 };
const truckBounds = {
  7: freight, 8: freight, 9: freight, 10: freight, 21: freight,
  19: { halfWidth: .598, front: 1.225, rear: 1.225 },
  20: { halfWidth: .86, front: 2.21, rear: 2.58 },
  15: { halfWidth: 1.11, front: 2.51, rear: 4.23 },
  16: { halfWidth: 1.16, front: 2.51, rear: 6.78 },
  17: { halfWidth: 1.18, front: 2.51, rear: 6.03 },
  18: { halfWidth: 1.11, front: 2.51, rear: 4.23 },
};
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
    const k = d?.k===6 && int(d.slot,1,65535,0) && int(d.machine,0,3,-1)>=0 ? 6 : vehicleKind(d?.k);
    if (k < 0) return null;
    const half = ((Number(r.ry) || 0) * Math.PI) / 360;
    if(d.motorhome && (k!==7 || !Number.isInteger(d.motorhome) || d.motorhome<1 || d.motorhome>3))return null;
    return { id: r.id, k, ...(d.motorhome && {motorhome:d.motorhome}), ...(k===6 && {machine:d.machine,slot:d.slot}), x: r.x, y: r.y, z: r.z, qx: 0, qy: r4(Math.sin(half)), qz: 0, qw: r4(Math.cos(half)), vx: 0, vy: 0, vz: 0,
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
  const systems = createVehicleSystems(ctx,exit);
  const campers=campTrailers({placed,send,broadcast,mayRide,canEdit});
  const summary = (v,world) => ({ ...(v.motorhome && {motorhome:v.motorhome}), ...(v.slot && {slot:v.slot,machine:v.machine,tool:v.tool,cartUser:v.cartUser}), sys: systems.info(v), rack: storage.roof(world,v), id: v.id, k: v.k, ...pose(v), hp: v.hp, fu: v.fu, e: v.e, l: v.l, sr: v.sr, seats: [...v.seats], owner: v.placedBy || "", paint: v.paint || 0,
                          ...security(v), dn: [...(v.dents || [])], lk: v.lk ? 1 : 0 });

  function seated(client) {
    return client?.vehicle ? { id: client.vehicle, seat: client.seat } : null;
  }

  // ---------------- Arriving and leaving ----------------

  function entered(client, world) {
    storage.close(client);
    client.vehicle = null;
    client.seat = -1;
    const list = stateOf(world);
    send(client.ws, { t: "veh_all", list: [...list.values()].map(v=>summary(v,world)) });
    campers.sync(world,client);
    garage.sync(client,world);
    for (const v of list.values()) if (v.garage) send(client.ws,garage.message(v,"sync"));
    for (const truck of list.values()) if (truck.tow) {
      const car = list.get(truck.tow.target);
      if (car?.carrier !== truck.id) continue;
      send(client.ws, towMessage("sync", truck, car));
      if (truck.tow.landing) send(client.ws, towMessage("release", truck, car, truck.tow.landing));
    }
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
    if (seat === 0 && v.tow) dropTow(world, v);
    if(seat===0 && v.campLink)campers.follow(world,v,true);
    v.seats[seat] = "";
    v.at = Date.now();
    if (seat === 0) { systems.release(v); v.e = 0; v.vx = 0; v.vy = 0; v.vz = 0; }
    if (seat === 0 && v.holder === client.id && !mayRide(client, world, v)) returnKey(world, v);
    broadcast(world, { t: "veh_exit", id, seat, pid: client.id, n: client.netId });
  }

  function left(client, world) {
    client.earthRoom=null; client.voxRoom=null; client.voxCredit=0;
    garage.stow(client);
    storage.close(client);
    exit(client, world);
    for (const v of world?.vehicles?.values() || []) {
      if(v.campLink?.driver===client.user && !v.seats[0])campers.park(world,v);
      if(v.cartUser===client.id) freeHandles(world,v,broadcast);
      if (v.garage?.user===client) garage.release(world,v);
      if (v.pusher === client.id) v.pusher = null;
      if (v.holder === client.id) returnKey(world, v);
    }
  }

  function closed(world) {
    for (const v of world.vehicles?.values() || []) if (v.tow) clearTimeout(v.tow.timer);
    for(const v of world.vehicles?.values()||[])if(v.campLink)campers.park(world,v);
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
    for (const v of list.values()) if (!v.campLink && !v.garage && !v.carrier && !v.placedBy && v.seats.every((s) => !s) && (!oldest || v.at < oldest.at)) oldest = v;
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
    idOf, vehicleKind, stateOf, mayRide: (c, world, v) => !v.carrier && mayRide(c, world, v),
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
    if (v.garage || v.carrier || v.k === BICYCLE || v.k !== m.k || v.hp <= 0 || v.e || v.seats.some(Boolean) || Math.hypot(v.vx, v.vy, v.vz) > .5)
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
    const k = m.k===6 && known?.slot && known.machine!==3 && earthRoom(client,world) ? 6 : vehicleKind(m.k);
    if (k < 0 || (known && known.k !== k) || (!known && PLACE_ID.test(id))) return reject("Unknown vehicle.");
    const seat = key ? 0 : int(m.seat, 0, VEHICLES[k].seats - 1, -1);
    if (seat < 0) return reject("No such seat.");
    if (client.vehicle) return reject("You are already in a vehicle.");
    const at = known || (Number.isFinite(m.x) && Number.isFinite(m.y) && Number.isFinite(m.z)
      ? { x: clamp(m.x, -5000, 5000), y: clamp(m.y, -5000, 5000), z: clamp(m.z, -5000, 5000) } : null);
    if (!at) return reject("Unknown vehicle.");
    if (known?.garage) return reject("Lower the vehicle first.");
    if (known?.carrier) return reject("This vehicle is being towed.");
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
    if(seat===0 && v.campLink)v.campLink.driver=client.user;
    v.seats[seat] = client.id;
    v.at = Date.now();
    if (seat === 0) { systems.join(v); v.movedAt = Date.now(); v.pusher = null; v.contactSpeed = 0; }   // the new driver's first report is timed from here
    client.vehicle = id;
    client.seat = seat;
    if (client.state) delete client.state.cover;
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
    const engine=v.e, previous=v.movedAt;
    if (!move(client, v, m, false)) return;
    if (v.tow) followTow(world, v);
    if (v.campLink) campers.follow(world,v);
    v.hp = r3(Math.min(v.hp, pick(m.hp, 0, 100, v.hp)));
    v.fu = r3(Math.min(v.fu, pick(m.fu, 0, 100, v.fu)));
    v.e = flag(m.e, v.e);
    // 0 off, 1 dipped, 2 high beam. Older clients send only 0 or 1.
    if (m.l === 0 || m.l === 1) v.l = m.l;
    else if (m.l === 2) v.l = v.k === BICYCLE || v.k === SKID_STEER ? 1 : 2;
    v.sr = flag(m.sr, v.sr);
    const s = r3(pick(m.s, -1, 1, 0)), g = r3(pick(m.g, -1, 1, 0)), b = r3(pick(m.b, 0, 1, 0));
    broadcast(world, { t: "veh", id: v.id, ...pose(v), vx: v.vx, vy: v.vy, vz: v.vz, s, g, b, e: v.e, l: v.l, sr: v.sr, hp: v.hp, fu: v.fu, pid: client.id }, client);
    systems.drive(world,client,v,m,Math.min(1,(v.movedAt-previous)/1000),engine);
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
      if (v.slot || v.campLink || v.garage || v.carrier || v.seats[0]) return;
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
    const dt = Math.min(1, (now - v.movedAt) / 1000);   // waiting earns no extra distance
    const flat = Math.hypot(x - v.x, z - v.z);
    // Carry only unused jitter across updates, including driver/push changes.
    // An invalid report cannot move the baseline or replenish credit.
    const travel = SPEED * dt + (v.travelSlack ?? SLACK) - flat;
    const rise = CLIMB * dt + (v.climbSlack ?? SLACK) - Math.max(0,y-v.y);
    if ((travel < -0.001 || rise < -0.001) && !(ac.exempt?.(client) ?? !ac.enabled)) {
      ac.flag(client, "speed", `${pushing ? "pushed " : ""}vehicle ${flat.toFixed(1)} m in ${dt.toFixed(2)} s`, { once: 1000 });
      send(client.ws, { t: "veh_fix", id: v.id, ...pose(v) });
      return false;
    }
    v.travelSlack = clamp(travel,0,SLACK);
    v.climbSlack = clamp(rise,0,SLACK);
    // Player and NPC impacts require a moving driver. A parked car reporting velocity,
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

  // ---------------- Vehicle recovery ----------------
  // The carrier's accepted movement is the only source of motion for a load.
  // No second driver, client-supplied load trajectory, or persistent seat ID.
  // Dimensions in metres from the Unity vehicle rig origin to the bumper, axle
  // and collider centre. Only the heavy wrecker can lift an empty recovery rig.
  const commercial = { nose: 2.51, axle: 1.6, heavy: true };
  const van = { nose: 2.5, axle: 1.6, center: 0 };
  const recovery = {
    0: { nose: 2.1, axle: 1.25, center: .05 },
    1: { nose: 2.4, axle: 1.6, center: -.1 },
    3: van, 4: { nose: 2.4, axle: 1.4, center: -.025 },
    7: commercial, 8: commercial, 9: commercial, 10: commercial,
    11: { nose: 2.1, axle: 1.35, center: -.1 },
    12: { nose: 2.1, axle: 1.35, center: -.24 },
    13: van, 14: van, 15: commercial, 16: commercial, 17: commercial,
    19: { nose: 1.225, axle: .827, center: 0 },
    20: { nose: 2.21, axle: 1.35, center: -.185 }, 21: commercial,
    22: { nose: 2.1, axle: 1.25, center: .05 }, 23: { nose: 2.1, axle: 1.25, center: .05 },
    24: { nose: 2.1, axle: 1.35, center: -.1 },
    ...Object.fromEntries(Array.from({length:20},(_,i) => [25+i,i<14
      ? { nose:2.1, axle:1.25, center:.05 } : { nose:2.1, axle:1.35, center:-.1 }])),
  };
  const towHeading = v => Math.atan2(2 * (v.qw * v.qy + v.qx * v.qz), 1 - 2 * (v.qy * v.qy + v.qx * v.qx));
  const level = (v, min) => 1 - 2 * (v.qx ** 2 + v.qz ** 2) >= min;
  const still = v => Math.hypot(v.vx, v.vy, v.vz) <= .55;
  const towDuration = (truck, car) => truck.k === 16 ? 3740 : recovery[car.k].heavy ? 3820 : 2720;
  function towMessage(op, truck, car, at = car) {
    return { t: "veh_tow", op, id: truck.id, target: car.id, k: car.k, pid: truck.tow.pid, ...pose(at),
      tk: truck.k, tx: truck.x, ty: truck.y, tz: truck.z, tqx: truck.qx, tqy: truck.qy, tqz: truck.qz, tqw: truck.qw };
  }

  // Match StudioVehicleTow.TryUnload and the lift/deck sockets. Clients solve
  // individual wheel pitch and articulation against their streamed road meshes.
  function behind(truck, car, ground = false) {
    const { nose, axle, center, heavy } = recovery[car.k];
    const deck = truck.k === 16, h = towHeading(truck);
    const gap = ground ? (deck ? 8.76 : heavy ? 6.64 : 6.14) + nose :
      deck ? 3.88 + center : (heavy ? 6.54 : 5.65) + axle;
    return { x: r3(truck.x - gap * Math.sin(h)), z: r3(truck.z - gap * Math.cos(h)),
      y: r3(truck.y + (ground ? .015 : deck ? .99 : .2)),
      qx: 0, qy: r4(Math.sin(h / 2)), qz: 0, qw: r4(Math.cos(h / 2)) };
  }

  function dropTow(world, truck) {
    const job = truck.tow;
    if (!job) return;
    const car = world.vehicles?.get(job.target);
    clearTimeout(job.timer);
    if (car?.carrier === truck.id) {
      // On interruption before lift-off use the original spot. Once travelling,
      // fall back to the truck's current location, never the original map cell.
      const at = job.landing || (Date.now() < job.ready && near(truck, job.origin, .5)
        ? job.start : behind(truck, car, true));
      Object.assign(car, at, { vx: 0, vy: 0, vz: 0, at: Date.now(), movedAt: Date.now() });
      delete car.carrier;
      broadcast(world, towMessage("clear", truck, car));
    }
    delete truck.tow;
  }

  function followTow(world, truck) {
    const job = truck.tow;
    const car = world.vehicles.get(job.target);
    if (!car || car.carrier !== truck.id || !level(truck, .55) ||
        ((job.landing || Date.now() < job.ready) && (!near(truck, job.origin, .65) || !still(truck)))) {
      dropTow(world, truck);
      return;
    }
    Object.assign(car, behind(truck, car), { at: truck.at, movedAt: truck.movedAt });
  }

  function canHitch(truck, car, spec) {
    // Compare the front bumper in the carrier's frame, not centre distance.
    const h = towHeading(truck), a = towHeading(car), deck = truck.k === 16;
    const x = car.x + spec.nose * Math.sin(a) - truck.x;
    const z = car.z + spec.nose * Math.cos(a) - truck.z;
    const lateral = x * Math.cos(h) - z * Math.sin(h);
    const gap = -(x * Math.sin(h) + z * Math.cos(h)) - (deck ? 6.78 : 4.23);
    // Small slack for suspension settling between the last two network ticks.
    return Math.abs(lateral) <= 1.78 && Math.abs(car.y - truck.y) <= 1.1 &&
      Math.cos(a - h) >= Math.cos(39 * Math.PI / 180) && level(car, .87) &&
      gap >= (deck ? 1.65 : -.28) && gap <= (deck ? 5.63 : 4.38);
  }

  function tow(client, m) {
    const world = servers.get(client.room);
    const id = idOf(m), target = idOf({ id: m.target });
    const denyTow = msg => send(client.ws, { t: "veh_tow", op: "deny", id, target, msg });
    const truck = world?.vehicles?.get(id);
    if (!truck || truck.campLink || truck.carrier || (truck.k !== 15 && truck.k !== 16 && truck.k !== 18) || !target || target === id ||
        client.vehicle !== id || truck.seats[0] !== client.id || truck.holder !== client.id ||
        client.replaced || world.players.get(client.id) !== client)
      return denyTow("Use the recovery truck from the driver's seat.");
    const job = truck.tow;
    if (m.op === "abort" && job?.target === target) return dropTow(world, truck);
    if (client.draft || client.draftJoining || (client.hp ?? 100) <= 0 ||
        !still(truck) || !level(truck, .91)) return denyTow("Stop the truck on level ground in the live world.");
    const list = stateOf(world);
    let car = list.get(target);
    if (m.op === "release") {
      if (job?.target !== target || car?.carrier !== id || job.landing || Date.now() < job.ready)
        return denyTow("Wait for the vehicle to finish loading.");
      const at = behind(truck, car, true);
      // Accept only the surface height from the driver. The landing line and
      // heading come from the carrier, even for a corrupt or stale request.
      if (![m.x, m.y, m.z].every(Number.isFinite) ||
          Math.hypot(at.x - m.x, at.z - m.z) > .5 || Math.abs(at.y - m.y) > 1.5)
        return denyTow("Stop on level ground and check the unloading area.");
      at.y = r3(m.y);
      job.origin = pose(truck);
      job.landing = at;
      broadcast(world, towMessage("release", truck, car, at));
      job.timer = setTimeout(() => {
        if (truck.tow === job) dropTow(world, truck);
      }, towDuration(truck, car));
      job.timer.unref();
      return;
    }
    if (m.op !== "attach" || job || truck.hp <= 0 || !mayRide(client, world, truck))
      return denyTow("This recovery truck is unavailable.");
    const spec = recovery[vehicleKind(m.k)];
    if (!spec || (truck.k === 16 && spec.heavy) || ((m.k === 15 || m.k === 16) && truck.k !== 18))
      return denyTow("Choose a compatible vehicle for this truck.");
    if (placed?.lockedFor?.(world, id, null) || placed?.lockedFor?.(world, target, null))
      return denyTow("Someone is editing a vehicle.");
    if (!car) {
      // Like veh_enter, allow a parked street spawn's first sighting. Never
      // allocate a slot or evict a vehicle before all geometric checks pass.
      if (PLACE_ID.test(target) || ![m.x,m.y,m.z].every(n => Number.isFinite(n) && Math.abs(n) <= 5000))
        return denyTow("Unknown vehicle.");
      const q = quat(m, { qx: 0, qy: 0, qz: 0, qw: 1 });
      if (!canHitch(truck, { x:m.x, y:m.y, z:m.z, ...q }, spec)) return denyTow("Line up behind the truck.");
      car = streetVehicle(world, list, target, m.k, m, 0);
      if (!car) return denyTow("No room on this server.");
      Object.assign(car, q);
    }
    if (car.k !== m.k || car.campLink || car.garage || car.carrier || car.tow || car.seats.some(Boolean) || car.e || !still(car) ||
        !canHitch(truck, car, spec)) return denyTow("Line up an empty parked vehicle behind the truck.");
    if (!mayRide(client, world, car) || (car.holder && car.holder !== client.id))
      return denyTow("This vehicle is locked or another player holds the key.");
    truck.tow = { target, pid: client.id, origin: pose(truck), start: pose(car),
      ready: Date.now() + towDuration(truck, car) };
    car.carrier = id;
    car.pusher = null;
    car.vx = car.vy = car.vz = 0;
    broadcast(world, towMessage("attach", truck, car));
    followTow(world, truck);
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

  function vehicleContact(v, speed) {
    const box = truckBounds[v.k];
    if (!box) {
      const reach = HIT_REACH + Math.min(1.5, speed * .08);
      return p => Math.abs(v.y - p.y) <= 2.5 &&
        Math.hypot(v.x - p.x, v.y - p.y, v.z - p.z) <= reach;
    }
    // The rollback can touch a pedestrian seven metres behind its cab,
    // but not seven metres to its side. Project against the accepted yaw.
    // Allow the Unity overlap padding, NPC capsule and one physics tick.
    const yaw = towHeading(v), sin = Math.sin(yaw), cos = Math.cos(yaw);
    const pad = .35 + .30 + speed * .02;
    return p => {
      const dx = p.x - v.x, dz = p.z - v.z;
      const along = dx * sin + dz * cos, across = dx * cos - dz * sin;
      return Math.abs(v.y - p.y) <= 2.5 && Math.abs(across) <= box.halfWidth + pad &&
        along >= -box.rear - pad && along <= box.front + pad;
    };
  }

  function hitNpc(client, m) {
    if (!ctx.npcImpact || m.pid || !client.vehicle || m.id !== client.vehicle || (client.hp ?? 100) <= 0) return;
    const v = servers.get(client.room)?.vehicles?.get(client.vehicle);
    if (!v || v.seats[0] !== client.id || (v.k !== BICYCLE && v.holder !== client.id)) return;
    const speed = v.contactSpeed;
    if (!(speed >= NPC_HIT_MIN_SPEED) || Date.now() - v.movedAt > HIT_FRESH_MS) return;
    const scale = speed / Math.hypot(v.vx, v.vz);
    ctx.npcImpact(client, m, vehicleContact(v, speed), impactDamage(v, speed), HIT_COOLDOWN_MS,
                  { vx: r3(v.vx * scale), vz: r3(v.vz * scale) });
  }

  // The driver says their vehicle ran into player m.pid.
  function hitPlayer(client, m) {
    const world = servers.get(client.room);
    if (!world?.pvp || !client.vehicle || m.id !== client.vehicle || (client.hp ?? 100) <= 0) return;
    const v = world.vehicles?.get(client.vehicle);
    if (!v || v.seats[0] !== client.id || (v.k !== BICYCLE && v.holder !== client.id)) return;
    const target = world.players.get(String(m.pid || ""));
    if (!target || target === client || target.vehicle || !target.state || (target.hp ?? 100) <= 0) return;
    const now = Date.now();
    if ((target.shieldUntil || 0) > now) return;   // just respawned: protected
    const hits = client.vehHits || (client.vehHits = new Map());   // target id -> last run-over
    if (now - (hits.get(target.id) || 0) < HIT_COOLDOWN_MS) return;
    const speed = v.contactSpeed;
    if (!(speed >= HIT_MIN_SPEED) || now - v.movedAt > HIT_FRESH_MS) return;
    const gap = Math.hypot(target.state.x - v.x, target.state.y - v.y, target.state.z - v.z);
    const box = truckBounds[v.k];
    const reach = Math.max(HIT_REACH + speed * HIT_REACH_PER_SPEED, box ? Math.max(box.rear,box.front) + 3 : 0);
    if (!ac.reach(client, "hitting a player with a vehicle", gap, reach) || !vehicleContact(v,speed)(target.state)) return;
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
    return v && !v.garage && !v.carrier && Math.hypot(v.vx, v.vz) < SLOW ? v : null;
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


  // Create mode: a player places a new vehicle. The game picks the id ("b" + 8 hex).
  // With the placed store it is kept across restarts (cat "vehicle", data {k, paint},
  // back at the placed spot after a restart); either way it is in veh_all.
  function place(client, m) {
    const world = servers.get(client.room);
    const id = typeof m.id === "string" && PLACE_ID.test(m.id) ? m.id : "";
    const k = m.k===6 && earthRoom(client,world) && int(m.machine,0,3,-1)>=0 ? 6 : vehicleKind(m.k);
    if (!world || !id || k < 0 || !client.state) return;
    if(m.motorhome!=null && (!Number.isInteger(m.motorhome) || m.motorhome<0 || m.motorhome>3 || (m.motorhome && k!==7)))
      return deny(client,id,"Unknown motorhome.");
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
    const slot=k===6?allocateSlot(world,list):0;
    if(k===6 && !slot) return deny(client,id,"Machine limit reached.");
    const v = { id, k, ...at, ...quat(m, { qx: 0, qy: 0, qz: 0, qw: 1 }), vx: 0, vy: 0, vz: 0, hp: 100, fu: 100, e: 0, l: 0, sr: 0,
                seats: Array(VEHICLES[k].seats).fill(""), at: now, movedAt: now - 1000, pusher: null, pushAt: 0, placedBy: ownerOf(client), placedAt: now, paint };
    if(m.motorhome)v.motorhome=m.motorhome;
    if(slot) Object.assign(v,{machine:m.machine,slot});
    list.set(id, v);
    keep(client, world, v);
    broadcast(world, { t: "veh_place", id, k, paint, ...(v.motorhome && {motorhome:v.motorhome}), ...(slot && {slot,machine:m.machine}), ...pose(v), owner: v.placedBy, pid: client.id }, slot?null:client);
  }

  // Writes a placed vehicle to the placed store (its spot, kind and paint).
  function keep(client, world, v) {
    if (!placed) return;
    const yaw = (Math.atan2(2 * (v.qw * v.qy + v.qx * v.qz), 1 - 2 * (v.qy * v.qy + v.qx * v.qx)) * 180) / Math.PI;
    const old = placed.get(world, v.id);
    placed.put(world, { id: v.id, cat: CAT, kind: VEHICLES[v.k].name, owner: old?.owner ?? v.placedBy, ownerName: old?.ownerName ?? (client.name || ""),
                        label: VEHICLES[v.k].name, x: v.x, y: v.y, z: v.z, rx: 0, ry: r3(((yaw % 360) + 360) % 360), rz: 0, sx: 1, sy: 1, sz: 1,
                        data: JSON.stringify({ k: v.k, ...(v.motorhome && {motorhome:v.motorhome}), ...(v.slot && {machine:v.machine,slot:v.slot}), paint: v.paint || 0, ...(v.lk && { lk: 1 }) }), state: "" });
  }

  // A placed vehicle that this player may change in Create mode right now (empty, not held by someone else).
  function editable(client, world, m) {
    const id = typeof m.id === "string" && PLACE_ID.test(m.id) ? m.id : "";
    const v = id ? stateOf(world).get(id) : null;
    if (!v || !v.placedBy) return null;
    if (!canEdit(client, world, v)) { deny(client, id, "Only the owner, the server owner or staff can change this."); return null; }
    if (busy(client, world, id)) return null;
    if (v.campLink) { deny(client,id,"Unhitch the trailer first.");return null; }
    if (v.garage) { deny(client,id,"Lower the vehicle first."); return null; }
    if (v.carrier) { deny(client, id, "This vehicle is being towed."); return null; }
    if (v.cartUser || v.seats.some((s) => s)) { deny(client, id, "Someone is in it."); return null; }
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
    if (storage.hasContents(world, v)) return deny(client, v.id, "Empty the cargo, roof rack and both cabin compartments before removing this vehicle.");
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
    broadcast(world, { t: "veh_dent", id: v.id, x: d[0], y: d[1], z: d[2], d: d[3], pid: client.id });
  }

  // Create mode: lock a placed vehicle to its owner and party, or unlock it.
  function lock(client, m) {
    const world = servers.get(client.room);
    const id = typeof m.id === "string" && PLACE_ID.test(m.id) ? m.id : "";
    const v = world && id ? stateOf(world).get(id) : null;
    if (!v || !v.placedBy) return;
    if (v.garage || v.carrier || v.tow) return deny(client, id, "Finish recovery before changing locks.");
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
      case "veh_camp": campers.handle(servers.get(client.room),client,m);return true;
      case "veh_garage": garage.handle(client,m,idOf(m)); return true;
      case "veh_tow": tow(client, m); return true;
      case "veh_systems": {
        const world=servers.get(client.room), id=idOf(m);
        if (!world || !id || client.draft || client.draftJoining) return true;
        const list=stateOf(world);
        let v=list.get(id);
        if (!v && m.op==="hood" && !client.vehicle && vehicleKind(m.k)>=0 && ![2,5].includes(m.k) &&
            [m.x,m.y,m.z].every(Number.isFinite) && near(client.state,m,5))
          v=streetVehicle(world,list,id,m.k,m,m.ry);
        if (v && v.k===m.k && (v.seats[0]===client.id || mayRide(client,world,v)))
          systems.action(client,world,v,m);
        return true;
      }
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
      case "veh_repair": return true; // obsolete packet, never grant free repairs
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
        (v.hp >= 100 && !v.dents?.length && !v.systems?.glass && !v.systems?.wheels) || !near(client.state, v, REPAIR_RANGE) || !mayRide(client, world, v) ||
        Math.hypot(v.vx, v.vy, v.vz) > .5 || placed?.lockedFor?.(world, id, client)) return false;
    const now = Date.now();
    if (now - (client.repairAt || 0) < REPAIR_MS) return false;
    client.repairAt = now;
    v.hp = 100;
    v.dents = [];
    systems.reset(v);
    changed(world, client, v, { kit: 1, fix: 1, sys:systems.info(v) });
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

  const garage=createGarage(ctx,{stateOf,mayRide,near,towHeading,level,still,systems});
  function parkedLeaks(world,now) {
    for(const v of world.vehicles?.values()||[]) if(v.cartUser && now-v.cartAt>2400) freeHandles(world,v,broadcast);
    systems.parkedLeaks(world,now);
    garage.tick(world,now);
  }
  return { mayRide, parkedLeaks, changeTire:garage.changeTire, handle, pickVehicle, entered, left, closed, seated, repairFromKit, blast };
}
