// Day, night and weather, shared by everyone in the same server (server.js):
//
// - Clock: each server has its own time of day, 0..86400 game seconds. It is
//   kept as an anchor (game time at a moment, and how fast it runs), so the
//   game can run the clock itself between messages. DAY_MINUTES (default 48)
//   real minutes make one game day. Official servers start at START_HOUR
//   (default 9), player servers at a random hour between 7 and 17.
// - Weather: clear, cloudy, rain, storm or fog. Every WEATHER_MIN..WEATHER_MAX
//   real minutes (default 8..20) it moves on along a weighted table. Fog only
//   rolls in between 3:00 and 10:00. The game blends to the new weather over
//   `blend` seconds. During a storm everyone sees the same lightning.
// - Staff, and the owner of a server, can set the time, the speed of the day
//   and the weather, and lock the weather so it stops changing by itself.
//
// Messages to the game:
//   { t: "sky", time, speed, weather, blend, locked, at }   on joining, on any change, and every 2 minutes
//       time: game seconds now (0..86400), speed: game seconds per real second (0 = frozen),
//       at: the server's Date.now() when `time` was read.
//   { t: "sky_flash", seed, dist }                          a lightning strike; dist 0.2 (close) .. 1 (far)
// Messages from the game:
//   { t: "sky_get" }                                        sends "sky" back
//   { t: "sky_set", time?, speed?, dayMinutes?, weather?, lock?, server? }
//       time in hours 0..24, speed 0..720, dayMinutes 1..1440 (speed wins), server: id (staff)
//
// Nothing runs for empty servers: one shared timer looks at servers with players.

const DAY = 86400;
const WEATHERS = ["clear", "cloudy", "rain", "storm", "fog"];
const NEXT = {
  clear: [["clear", 0.35], ["cloudy", 0.45], ["fog", 0.2]],
  cloudy: [["clear", 0.35], ["cloudy", 0.15], ["rain", 0.4], ["fog", 0.1]],
  rain: [["cloudy", 0.45], ["rain", 0.25], ["storm", 0.3]],
  storm: [["rain", 0.7], ["cloudy", 0.3]],
  fog: [["clear", 0.5], ["cloudy", 0.5]],
};
const FOG_FROM = 3 * 3600, FOG_TO = 10 * 3600;   // fog only starts in the early morning
const AUTO_BLEND = 45;                           // seconds the game takes to blend an automatic change
const STAFF_BLEND = 8;                           // and a staff change
const SYNC_MS = 120_000;                         // drift correction

const envNum = (name, fallback, ok = (v) => v > 0) => {
  const v = Number(process.env[name]);
  return process.env[name] !== undefined && process.env[name] !== "" && Number.isFinite(v) && ok(v) ? v : fallback;
};
const DAY_MINUTES = envNum("DAY_MINUTES", 48);
const SPEED = DAY / (DAY_MINUTES * 60);
const START_HOUR = envNum("START_HOUR", 9, (v) => v >= 0 && v <= 24);
const START_WEATHER = WEATHERS.includes(process.env.START_WEATHER) ? process.env.START_WEATHER : "clear";
const WEATHER_MIN_MS = envNum("WEATHER_MIN", 8, (v) => v >= 0) * 60_000;
const WEATHER_MAX_MS = Math.max(WEATHER_MIN_MS, envNum("WEATHER_MAX", 20, (v) => v >= 0) * 60_000);
const FLASH_MIN_MS = envNum("LIGHTNING_MIN", 6) * 1000;   // seconds between strikes during a storm
const FLASH_MAX_MS = Math.max(FLASH_MIN_MS, envNum("LIGHTNING_MAX", 22) * 1000);
const TICK_MS = Math.max(200, Math.min(1000, WEATHER_MIN_MS / 2, FLASH_MIN_MS / 2));

const between = (lo, hi) => lo + Math.random() * (hi - lo);
const wrap = (t) => ((t % DAY) + DAY) % DAY;

// Game seconds (0..86400) of a sky state at `now` (ms).
export function gameTime(state, now = Date.now()) {
  return wrap(state.base + ((now - state.anchorAt) / 1000) * state.speed);
}

// "21:00" for game seconds.
export function clockText(seconds) {
  const m = Math.floor(wrap(seconds) / 60);
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

// The weather after `weather`, from the table. `time` is game seconds, for the fog rule.
export function nextWeather(weather, time, roll = Math.random()) {
  const row = NEXT[weather] || NEXT.clear;
  let pick = row[row.length - 1][0];
  for (const [w, p] of row) { if (roll < p) { pick = w; break; } roll -= p; }
  if (pick === "fog" && weather !== "fog" && !(time >= FOG_FROM && time < FOG_TO)) pick = "cloudy";
  return pick;
}

export function createSky(ctx) {
  const { servers, send, broadcast, notice, rank } = ctx;

  // Per-world state is kept on the world object itself.
  function stateOf(world) {
    if (!world.sky) {
      const now = Date.now();
      const hour = world.official ? START_HOUR : between(7, 17);
      world.sky = { base: wrap(hour * 3600), anchorAt: now, speed: SPEED, weather: START_WEATHER, locked: false,
                    nextWeatherAt: now + between(WEATHER_MIN_MS, WEATHER_MAX_MS), nextFlashAt: 0, syncAt: now };
    }
    return world.sky;
  }

  function message(world, blend, now = Date.now()) {
    const s = stateOf(world);
    return { t: "sky", time: Math.round(gameTime(s, now) * 10) / 10, speed: s.speed, weather: s.weather, blend, locked: s.locked, at: now };
  }

  function tell(world, blend) {
    const now = Date.now();
    stateOf(world).syncAt = now;
    broadcast(world, message(world, blend, now));
  }

  function setWeather(s, weather, now) {
    s.weather = weather;
    if (weather === "storm") s.nextFlashAt = now + between(FLASH_MIN_MS, FLASH_MAX_MS);
  }

  // Moves the weather on when its time has come. Returns true when it changed.
  function roll(world, now) {
    const s = stateOf(world);
    if (s.locked || now < s.nextWeatherAt) return false;
    s.nextWeatherAt = now + between(WEATHER_MIN_MS, WEATHER_MAX_MS);
    const next = nextWeather(s.weather, gameTime(s, now));
    if (next === s.weather) return false;
    setWeather(s, next, now);
    return true;
  }

  // ---------------- Joining ----------------

  function entered(client, world) {
    // Back in a server that stood empty: catch up on the weather before telling.
    if (world.players.size <= 1) roll(world, Date.now());
    send(client.ws, message(world, 0));
  }

  // ---------------- The shared timer ----------------

  function tick() {
    const now = Date.now();
    for (const world of servers.values()) {
      if (!world.players.size) continue;
      const s = stateOf(world);
      if (roll(world, now)) tell(world, AUTO_BLEND);
      else if (now - s.syncAt >= SYNC_MS) tell(world, 0);
      if (s.weather === "storm" && now >= s.nextFlashAt) {
        s.nextFlashAt = now + between(FLASH_MIN_MS, FLASH_MAX_MS);
        broadcast(world, { t: "sky_flash", seed: Math.floor(Math.random() * 2 ** 31), dist: Math.round(between(0.2, 1) * 100) / 100 });
      }
    }
  }
  const timer = setInterval(tick, TICK_MS);
  timer.unref?.();

  // ---------------- Staff and owner changes ----------------

  function set(client, m) {
    const now = Date.now();
    if (now - (client.skySetAt || 0) < 1000) return;   // one a second; extras are dropped
    client.skySetAt = now;
    const byId = typeof m.server === "string" ? servers.get(m.server.trim().toLowerCase().slice(0, 40)) : null;
    const world = byId || servers.get(client.room);
    if (!world) return notice(client.user, "Join a server first.");
    if (rank(client) < 1 && world.owner !== client.user) return notice(client.user, "Only staff or the server owner can change the time and weather.");

    const hours = Number.isFinite(m.time) && m.time >= 0 && m.time <= 24 ? m.time : null;
    let speed = Number.isFinite(m.speed) && m.speed >= 0 && m.speed <= 720 ? m.speed : null;
    if (speed === null && Number.isFinite(m.dayMinutes) && m.dayMinutes >= 1 && m.dayMinutes <= 1440) speed = DAY / (m.dayMinutes * 60);
    const weather = WEATHERS.includes(m.weather) ? m.weather : null;
    const lock = typeof m.lock === "boolean" ? m.lock : null;
    if (hours === null && speed === null && weather === null && lock === null) return notice(client.user, "Nothing to change.");

    const s = stateOf(world);
    s.base = hours !== null ? wrap(hours * 3600) : gameTime(s, now);
    s.anchorAt = now;
    if (speed !== null) s.speed = Math.round(speed * 1000) / 1000;
    const changed = weather !== null && weather !== s.weather;
    if (weather !== null) setWeather(s, weather, now);
    if (lock !== null) s.locked = lock;
    // A manual change (or unlocking) starts the automatic countdown again.
    if (weather !== null || lock === false) s.nextWeatherAt = now + between(WEATHER_MIN_MS, WEATHER_MAX_MS);
    tell(world, changed ? STAFF_BLEND : 0);

    const parts = [clockText(gameTime(s, now)), s.weather];
    if (speed !== null) parts.push(s.speed === 0 ? "time frozen" : `${Math.round((DAY / s.speed / 60) * 10) / 10}-minute days`);
    notice(client.user, `Set ${world.name} to ${parts.join(", ")}${s.locked ? " (locked)" : ""}.`);
    console.log(`${client.name} set the sky in ${world.name}: ${parts.join(", ")}${s.locked ? " (locked)" : ""}`);
  }

  // Returns true for the messages it handles.
  function handle(client, m) {
    switch (m.t) {
      case "sky_set": set(client, m); return true;
      case "sky_get": {
        const world = servers.get(client.room);
        if (world) send(client.ws, message(world, 0));
        else notice(client.user, "Join a server first.");
        return true;
      }
    }
    return false;
  }

  function stop() {
    clearInterval(timer);
  }

  return { entered, handle, stop, stateOf };
}
