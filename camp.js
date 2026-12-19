// Campfires and cooking, wired in through play.js (like wildlife.js).
//
// Players build campfires from firewood and cook raw meat on them (and on the
// fixed camp sites the game places in parks). The server keeps the fires of
// each world, checks reach and the anti-cheat item ledger, and times cooking.
//
// Client -> server:
//   {t:"fire_build", ref, x, y, z}   3 firewood (item 4), within 6 m. CAMP_LIMIT
//                                    fires per world and 3 per player: past
//                                    either, the oldest (of the world / of the
//                                    player's) goes out. Refused: {t:"fire_denied", ref, why}.
//   {t:"cook", fire}                 one raw meat (42) onto a server fire (within
//                                    5 m) or a camp site ("c<x>_<z>"); at most 4
//                                    cooking per player. Refused: {t:"cook_denied", fire, why}.
//   {t:"cooked", fire}               one cooked meat (43) off: needs a start at
//                                    least 0.8 x CAMP_COOK_SECONDS old, which goes
//                                    into the item ledger. Too early: rate flag, ignored.
//   {t:"fire_out", id}               the builder (or staff) puts a fire out.
// Server -> client:
//   {t:"fires", list:[{id,x,y,z,left}]}           on entering a world
//   {t:"fire", fire:{id,x,y,z,left}, ref, by}     a new fire (everyone, builder too; by: client id)
//   {t:"fire_out", id}                            a fire went out (put out, burnt down, replaced)
// left: seconds the fire still burns.

export const FIREWOOD = 4;
export const RAW_MEAT = 42;
export const COOKED_MEAT = 43;
export const FIRE_COST = 3;
export const PER_PLAYER = 3;
export const COOKING_MAX = 4;
export const BUILD_REACH = 6;
export const COOK_REACH = 5;
export const CAMP_SITE = /^c-?\d{1,4}_-?\d{1,4}$/;   // the game's fixed park camp sites

const MESSAGES_PER_SECOND = 6;   // camp messages per client, all kinds together
const BUILD_GAP_MS = 500;

const env = (name, fallback) => {
  const v = Number(process.env[name]);
  return process.env[name] === undefined || process.env[name] === "" || !Number.isFinite(v) || v <= 0 ? fallback : v;
};
const int = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
const num = (v, limit) => (Number.isFinite(v) ? Math.max(-limit, Math.min(limit, v)) : 0);
const round = (v) => Math.round(v * 1000) / 1000;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

export function createCamp(ctx) {
  const { servers, send, broadcast, ac, here, touch, rank } = ctx;
  const LIMIT = Math.floor(env("CAMP_LIMIT", 40));
  const FIRE_MS = env("CAMP_FIRE_SECONDS", 600) * 1000;
  const COOK_MS = env("CAMP_COOK_SECONDS", 8) * 1000;
  let seq = 1;

  function firesOf(world) {
    if (!world.camp) world.camp = new Map();   // id -> {id, x, y, z, by (user), until}
    return world.camp;
  }

  const note = (f, now = Date.now()) => ({ id: f.id, x: f.x, y: f.y, z: f.z, left: Math.max(0, Math.round((f.until - now) / 100) / 10) });

  function out(world, id) {
    if (!world.camp?.delete(id)) return;
    broadcast(world, { t: "fire_out", id });
  }

  // Token bucket over every camp message; floods are dropped and counted.
  function allowed(client) {
    const now = Date.now();
    client.campTokens = Math.min(MESSAGES_PER_SECOND, (client.campTokens ?? MESSAGES_PER_SECOND) + (now - (client.campAt || now)) / 1000 * MESSAGES_PER_SECOND);
    client.campAt = now;
    if (client.campTokens < 1) { ac.flood(client); return false; }
    client.campTokens -= 1;
    return true;
  }

  // ---------------- Joining and leaving ----------------

  function entered(client, world) {
    const now = Date.now();
    send(client.ws, { t: "fires", list: [...firesOf(world).values()].filter((f) => f.until > now).map((f) => note(f, now)) });
  }

  function left(client) {
    client.cooking = null;
  }

  function closed(world) {
    world.camp = null;
  }

  // ---------------- Fires ----------------

  function build(client, m) {
    const [world] = here(client);
    if (!world) return;
    const ref = int(m.ref, 0, 1e9, 0);
    const deny = (why) => send(client.ws, { t: "fire_denied", ref, why });
    if ((client.hp ?? 100) <= 0) return deny("You are knocked out.");
    const at = { x: round(num(m.x, 5000)), y: round(num(m.y, 5000)), z: round(num(m.z, 5000)) };
    if (client.state && !ac.reach(client, "building a campfire", dist(at, client.state), BUILD_REACH)) return deny("Too far away.");
    const now = Date.now();
    if (now - (client.fireAt || 0) < BUILD_GAP_MS) { ac.rate(client, "building campfires too fast"); return deny("Too fast."); }
    if (!ac.consume(client, FIREWOOD, FIRE_COST, "building a campfire", "firewood")) return deny("You need 3 firewood.");
    client.fireAt = now;
    touch(client);
    const fires = firesOf(world);
    const mine = [...fires.values()].filter((f) => f.by === client.user);
    if (mine.length >= PER_PLAYER) out(world, mine[0].id);
    while (fires.size >= LIMIT) out(world, fires.keys().next().value);
    const fire = { id: "f" + (seq++).toString(36), ...at, by: client.user, until: now + FIRE_MS };
    fires.set(fire.id, fire);
    broadcast(world, { t: "fire", fire: note(fire, now), ref, by: client.id });
  }

  function putOut(client, m) {
    const [world] = here(client);
    const fire = world && world.camp?.get(String(m.id ?? ""));
    if (!fire) return;
    if (fire.by !== client.user && !(rank(client) >= 1)) return;
    touch(client);
    out(world, fire.id);
  }

  // ---------------- Cooking ----------------

  function cook(client, m) {
    const [world] = here(client);
    if (!world) return;
    const id = typeof m.fire === "string" ? m.fire : "";
    const deny = (why) => send(client.ws, { t: "cook_denied", fire: id.slice(0, 32), why });
    if ((client.hp ?? 100) <= 0) return deny("You are knocked out.");
    const fire = world.camp?.get(id);
    if (fire) {
      if (fire.until <= Date.now()) return deny("The fire is out.");
      if (client.state && !ac.reach(client, "cooking", dist(fire, client.state), COOK_REACH)) return deny("Too far away.");
    } else if (!CAMP_SITE.test(id)) return deny("The fire is out.");
    const queue = client.cooking || (client.cooking = []);
    if (queue.length >= COOKING_MAX) return deny("The fire is full.");
    if (!ac.consume(client, RAW_MEAT, 1, "cooking", "raw meat")) return deny("You have no raw meat.");
    touch(client);
    queue.push(Date.now());
  }

  function cooked(client, m) {
    const [world] = here(client);
    if (!world || typeof m.fire !== "string" || m.fire.length > 32) return;
    const queue = client.cooking;
    if (!queue?.length || Date.now() - queue[0] < COOK_MS * 0.8) return ac.rate(client, "taking meat off the fire before it cooked");
    queue.shift();
    touch(client);
    ac.gained(client, COOKED_MEAT, 1);
  }

  // ---------------- Timers ----------------

  setInterval(() => {
    const now = Date.now();
    for (const world of servers.values()) {
      if (!world.camp) continue;
      for (const f of [...world.camp.values()]) if (f.until <= now) out(world, f.id);
    }
  }, Math.min(1000, Math.max(100, FIRE_MS / 4))).unref?.();

  function handle(client, m) {
    switch (m.t) {
      case "fire_build": if (allowed(client)) build(client, m); return true;
      case "fire_out": if (allowed(client)) putOut(client, m); return true;
      case "cook": if (allowed(client)) cook(client, m); return true;
      case "cooked": if (allowed(client)) cooked(client, m); return true;
    }
    return false;
  }

  return { handle, entered, left, closed, fires: firesOf };
}
