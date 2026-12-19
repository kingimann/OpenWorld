// Vehicles shared by everyone in the same server (see PROTOCOL.md in the
// Unity project, "Vehicle network protocol").
//
// - veh_enter / veh_exit: the server hands out seats (seat 0 drives). A player
//   must be within ENTER_RANGE of the vehicle and not already seated.
// - veh: the driver's reports, checked against AC_VEHICLE_SPEED (anticheat.js)
//   and relayed to the others. A bad move is refused with veh_fix (the last
//   accepted pose). Health and fuel can only go down.
// - veh_all: every vehicle the server knows in that server, sent on arrival.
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
const SEATS = [4, 2, 2];         // car, pickup, bike
const ID = /^[A-Za-z0-9_-]{1,40}$/;

const int = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const r3 = (v) => Math.round(v * 1000) / 1000;
const r4 = (v) => Math.round(v * 10000) / 10000;
// A number from the game, or `keep` when it is missing or not finite.
const pick = (v, lo, hi, keep) => (Number.isFinite(v) ? clamp(v, lo, hi) : keep);

export function createVehicles(ctx) {
  const { servers, send, broadcast, ac } = ctx;
  const SPEED = ac.vehicleSpeed ?? 48;

  function stateOf(world) {
    if (!world.vehicles) world.vehicles = new Map();
    return world.vehicles;
  }

  const pose = (v) => ({ x: v.x, y: v.y, z: v.z, qx: v.qx, qy: v.qy, qz: v.qz, qw: v.qw });
  const summary = (v) => ({ id: v.id, k: v.k, ...pose(v), hp: v.hp, fu: v.fu, e: v.e, l: v.l, seats: [...v.seats] });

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
    const id = typeof m.id === "string" && ID.test(m.id) ? m.id : "";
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
            vx: 0, vy: 0, vz: 0, hp: 100, fu: 100, e: 0, l: 0, seats: Array(SEATS[k]).fill(""), at: Date.now(), movedAt: 0 };
      list.set(id, v);
    }
    v.seats[seat] = client.id;
    v.at = Date.now();
    if (seat === 0) v.movedAt = Date.now();   // the new driver's first report is timed from here
    client.vehicle = id;
    client.seat = seat;
    broadcast(world, { t: "veh_enter", id, k, seat, pid: client.id, n: client.netId, ...pose(v) });
  }

  function leave(client, m) {
    if (!client.vehicle || m.id !== client.vehicle) return;
    exit(client, servers.get(client.room));
  }

  // ---------------- Driving ----------------

  function drive(client, m) {
    const world = servers.get(client.room);
    if (!world || !client.vehicle || m.id !== client.vehicle) return;
    const v = world.vehicles?.get(client.vehicle);
    if (!v || v.seats[0] !== client.id) return;
    const now = Date.now();
    if (now - v.movedAt < MIN_GAP_MS) return;
    const x = pick(m.x, -5000, 5000, v.x), y = pick(m.y, -5000, 5000, v.y), z = pick(m.z, -5000, 5000, v.z);
    const dt = Math.min(1, Math.max(0.05, (now - v.movedAt) / 1000));   // waiting earns no extra distance
    const flat = Math.hypot(x - v.x, z - v.z);
    if ((flat > SPEED * dt + SLACK || y - v.y > CLIMB * dt + SLACK) && !(ac.exempt?.(client) ?? !ac.enabled)) {
      ac.flag(client, "speed", `vehicle ${flat.toFixed(1)} m in ${dt.toFixed(2)} s`, { once: 1000 });
      return send(client.ws, { t: "veh_fix", id: v.id, ...pose(v) });
    }
    let qx = pick(m.qx, -1, 1, v.qx), qy = pick(m.qy, -1, 1, v.qy), qz = pick(m.qz, -1, 1, v.qz), qw = pick(m.qw, -1, 1, v.qw);
    const len = Math.hypot(qx, qy, qz, qw);
    if (len > 1e-6) { qx /= len; qy /= len; qz /= len; qw /= len; } else ({ qx, qy, qz, qw } = v);
    Object.assign(v, {
      x: r3(x), y: r3(y), z: r3(z), qx: r4(qx), qy: r4(qy), qz: r4(qz), qw: r4(qw),
      vx: r3(pick(m.vx, -200, 200, v.vx)), vy: r3(pick(m.vy, -200, 200, v.vy)), vz: r3(pick(m.vz, -200, 200, v.vz)),
      e: Number.isFinite(m.e) ? (m.e ? 1 : 0) : v.e, l: Number.isFinite(m.l) ? (m.l ? 1 : 0) : v.l,
      hp: r3(Math.min(v.hp, pick(m.hp, 0, 100, v.hp))), fu: r3(Math.min(v.fu, pick(m.fu, 0, 100, v.fu))),
      at: now, movedAt: now,
    });
    const s = r3(pick(m.s, -1, 1, 0)), g = r3(pick(m.g, -1, 1, 0)), b = r3(pick(m.b, 0, 1, 0));
    broadcast(world, { t: "veh", id: v.id, ...pose(v), vx: v.vx, vy: v.vy, vz: v.vz, s, g, b, e: v.e, l: v.l, hp: v.hp, fu: v.fu, pid: client.id }, client);
  }

  // Returns true when the message was a vehicle message. A knock-down (hp 0)
  // also frees the seat, but the hp message still goes on to play.js.
  function handle(client, m) {
    switch (m.t) {
      case "veh_enter": enter(client, m); return true;
      case "veh_exit": leave(client, m); return true;
      case "veh": drive(client, m); return true;
      case "hp":
        if (client.vehicle && Math.round(Number(m.hp)) === 0) exit(client, servers.get(client.room));
        return false;
    }
    return false;
  }

  return { handle, entered, left, closed, seated };
}
