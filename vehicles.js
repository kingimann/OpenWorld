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

const VEH_LIMIT = Math.max(1, Number(process.env.VEH_LIMIT) || 200);   // vehicles kept per server
const ENTER_RANGE = 7;           // metres from the player to the vehicle
const CLIMB = 12;                // m/s upwards
const SLACK = 3;                 // metres allowed on top of speed * time
const MIN_GAP_MS = 40;           // reports closer than this are ignored (the game sends up to 20/s)
const VEHICLE_GRACE_MS = 4000;   // the raised movement limit lasts this long after leaving a seat
const SEATS = [4, 2, 2, 3, 4, 1];         // car, pickup, motorbike, van, police, bicycle
const HIT_MULT = [1, 1, 0.6, 1.15, 1, 0.3];   // run-over damage per kind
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
const PLACE_LIMIT = 5;           // placed vehicles per player kept in a server
const PLACE_ID = /^b[0-9a-f]{8}$/;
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
  const { servers, send, broadcast, ac, damage } = ctx;
  const SPEED = ac.vehicleSpeed ?? 48;

  function stateOf(world) {
    if (!world.vehicles) world.vehicles = new Map();
    return world.vehicles;
  }

  const pose = (v) => ({ x: v.x, y: v.y, z: v.z, qx: v.qx, qy: v.qy, qz: v.qz, qw: v.qw });
  const summary = (v) => ({ id: v.id, k: v.k, ...pose(v), hp: v.hp, fu: v.fu, e: v.e, l: v.l, sr: v.sr, seats: [...v.seats] });

  function seated(client) {
    return client?.vehicle ? { id: client.vehicle, seat: client.seat } : null;
  }

  // ---------------- Arriving and leaving ----------------

  function entered(client, world) {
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
    if (seat === 0) { v.vx = 0; v.vy = 0; v.vz = 0; }
    broadcast(world, { t: "veh_exit", id, seat, pid: client.id, n: client.netId });
  }

  function left(client, world) {
    exit(client, world);
    for (const v of world?.vehicles?.values() || []) if (v.pusher === client.id) v.pusher = null;
  }

  function closed(world) {
    world.vehicles = null;
  }

  // ---------------- Seats ----------------

  function deny(client, id, msg) {
    send(client.ws, { t: "veh_deny", id, msg });
  }

  // Room for one more: the oldest empty vehicle goes. False when all are in use.
  function makeRoom(list) {
    if (list.size < VEH_LIMIT) return true;
    let oldest = null;
    for (const v of list.values()) if (v.seats.every((s) => !s) && (!oldest || v.at < oldest.at)) oldest = v;
    if (!oldest) return false;
    list.delete(oldest.id);
    return true;
  }

  function enter(client, m) {
    const id = idOf(m);
    const world = servers.get(client.room);
    if (!world) return deny(client, id, "Join a server first.");
    if (!id) return deny(client, id, "Unknown vehicle.");
    const list = stateOf(world);
    const known = list.get(id);
    const k = int(m.k, 0, SEATS.length - 1, -1);
    if (k < 0 || (known && known.k !== k)) return deny(client, id, "Unknown vehicle.");
    const seat = int(m.seat, 0, SEATS[k] - 1, -1);
    if (seat < 0) return deny(client, id, "No such seat.");
    if (client.vehicle) return deny(client, id, "You are already in a vehicle.");
    const at = known || (Number.isFinite(m.x) && Number.isFinite(m.y) && Number.isFinite(m.z)
      ? { x: clamp(m.x, -5000, 5000), y: clamp(m.y, -5000, 5000), z: clamp(m.z, -5000, 5000) } : null);
    if (!at) return deny(client, id, "Unknown vehicle.");
    if (known && known.seats[seat]) return deny(client, id, "That seat is taken.");
    const me = client.state;
    if (!me || Math.hypot(me.x - at.x, me.y - at.y, me.z - at.z) > ENTER_RANGE) return deny(client, id, "You are too far away.");
    let v = known;
    if (!v) {
      if (!makeRoom(list)) return deny(client, id, "There are too many vehicles in this server.");
      const half = (pick(m.ry, -100000, 100000, 0) * Math.PI) / 360;
      v = { id, k, x: r3(at.x), y: r3(at.y), z: r3(at.z), qx: 0, qy: r4(Math.sin(half)), qz: 0, qw: r4(Math.cos(half)),
            vx: 0, vy: 0, vz: 0, hp: 100, fu: 100, e: 0, l: 0, sr: 0, seats: Array(SEATS[k]).fill(""), at: Date.now(), movedAt: 0, pusher: null, pushAt: 0 };
      list.set(id, v);
    }
    v.seats[seat] = client.id;
    v.at = Date.now();
    if (seat === 0) { v.movedAt = Date.now(); v.pusher = null; }   // the new driver's first report is timed from here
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
      const k = int(m.k, 0, SEATS.length - 1, -1);
      if (k < 0 || !Number.isFinite(m.x) || !Number.isFinite(m.y) || !Number.isFinite(m.z)) return;
      const x = clamp(m.x, -5000, 5000), y = clamp(m.y, -5000, 5000), z = clamp(m.z, -5000, 5000);
      if (Math.hypot(me.x - x, me.y - y, me.z - z) > PUSH_RANGE || !makeRoom(list)) return;
      const q = quat(m, { qx: 0, qy: 0, qz: 0, qw: 1 });
      v = { id, k, x: r3(x), y: r3(y), z: r3(z), ...q, vx: 0, vy: 0, vz: 0, hp: 100, fu: 100, e: 0, l: 0, sr: 0,
            seats: Array(SEATS[k]).fill(""), at: now, movedAt: now - 1000, pusher: null, pushAt: 0 };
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
    Object.assign(v, {
      x: r3(x), y: r3(y), z: r3(z), ...quat(m, v),
      vx: r3(pick(m.vx, -200, 200, v.vx)), vy: r3(pick(m.vy, -200, 200, v.vy)), vz: r3(pick(m.vz, -200, 200, v.vz)),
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
    let dmg = clamp(Math.round((speed - 3) * 2.2), 6, 40);
    dmg = Math.round(dmg * HIT_MULT[v.k]);   // lighter for bikes, heavier for a van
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

  function changed(world, client, v) {
    broadcast(world, { t: "veh_state", id: v.id, hp: v.hp, fu: v.fu, pid: client.id });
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
    changed(world, client, v);
  }

  // Create mode: a player places a new vehicle. The game picks the id ("b" + 8 hex).
  // Kept like any other vehicle (veh_all, VEH_LIMIT); a player's sixth placed
  // vehicle replaces their oldest empty one.
  function place(client, m) {
    const world = servers.get(client.room);
    const id = typeof m.id === "string" && PLACE_ID.test(m.id) ? m.id : "";
    const k = int(m.k, 0, SEATS.length - 1, -1);
    if (!world || !id || k < 0 || !client.state) return;
    if (![m.x, m.y, m.z].every(Number.isFinite)) return;
    const list = stateOf(world);
    if (list.has(id)) return;
    const at = { x: r3(clamp(m.x, -5000, 5000)), y: r3(clamp(m.y, -5000, 5000)), z: r3(clamp(m.z, -5000, 5000)) };
    if (!near(client.state, at, PLACE_RANGE)) return deny(client, id, "Too far away to place that.");
    const mine = [...list.values()].filter((v) => v.placedBy === client.id);
    if (mine.length >= PLACE_LIMIT) {
      const old = mine.filter((v) => v.seats.every((s) => !s)).sort((a, b) => a.placedAt - b.placedAt)[0];
      if (!old) return deny(client, id, `You can have ${PLACE_LIMIT} placed vehicles.`);
      list.delete(old.id);
      broadcast(world, { t: "veh_gone", id: old.id });
    }
    if (!makeRoom(list)) return deny(client, id, "This server has too many vehicles.");
    const now = Date.now();
    const v = { id, k, ...at, ...quat(m, { qx: 0, qy: 0, qz: 0, qw: 1 }), vx: 0, vy: 0, vz: 0, hp: 100, fu: 100, e: 0, l: 0, sr: 0,
                seats: Array(SEATS[k]).fill(""), at: now, movedAt: now - 1000, pusher: null, pushAt: 0, placedBy: client.id, placedAt: now };
    list.set(id, v);
    broadcast(world, { t: "veh_place", id, k, paint: int(m.paint, 0, 99999, 0), ...pose(v), pid: client.id }, client);
  }

  // Returns true when the message was a vehicle message. A knock-down (hp 0)
  // also frees the seat, but the hp message still goes on to play.js.
  function handle(client, m) {
    switch (m.t) {
      case "veh_enter": enter(client, m); return true;
      case "veh_exit": leave(client, m); return true;
      case "veh": drive(client, m); return true;
      case "veh_horn": horn(client, m); return true;
      case "veh_hit": hitPlayer(client, m); return true;
      case "veh_fuel": refuel(client, m); return true;
      case "veh_repair": repair(client, m); return true;
      case "veh_place": place(client, m); return true;
      case "hp":
        if (client.vehicle && Math.round(Number(m.hp)) === 0) exit(client, servers.get(client.room));
        return false;
    }
    return false;
  }

  return { handle, entered, left, closed, seated };
}
