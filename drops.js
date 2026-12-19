// What happens to items players drop on the ground, chosen by each server's owner:
//
//   "save"     kept on the ground, also across restarts (placed store, cat "drop")
//   "expire"   gone after `minutes` on the ground (the default, 30 minutes)
//   "destroy"  destroyed as soon as they are dropped
//
// world.drops = { mode, minutes } is set when a server is made (create dialog:
// drops, dropMinutes), changed by the owner (server_settings with the same two
// fields) or, on a player-hosted server, by the dashboard (HOST_DROPS and
// HOST_DROP_MINUTES in server.json). Servers with nothing chosen use DROP_MODE
// and DROP_MINUTES (env), or HOST_DROPS / HOST_DROP_MINUTES on a dedicated server.
//
// The policy covers ground items only (play.js drop/spawnItem/take). Death bags
// keep BAG_MINUTES and the dropped hatchet stays per player. In "destroy" mode
// the world's starting items and animal loot still appear (nobody dropped them)
// and go after `minutes` like in "expire". The item ledger (anticheat.js) is
// charged when an item is dropped, whatever the mode, and credited to whoever
// picks it up later, so destroyed or expired items are simply gone.

export const DROP_MODES = ["save", "expire", "destroy"];
export const DROP_CAT = "drop";              // placed store records of saved ground items
export const MIN_MINUTES = 1, MAX_MINUTES = 1440;

const minutesOf = (v, fallback) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= MIN_MINUTES && n <= MAX_MINUTES ? n : fallback;
};

// The default for servers that didn't choose (read each time: the dashboard can change the env).
export function defaultDrops() {
  const mode = process.env.HOST_DROPS || process.env.DROP_MODE;
  return {
    mode: DROP_MODES.includes(mode) ? mode : "expire",
    minutes: minutesOf(process.env.HOST_DROP_MINUTES || process.env.DROP_MINUTES, 30),
  };
}

// A policy from a message ({drops, dropMinutes}); fields left out or invalid keep `base`.
export function cleanDrops(m, base = defaultDrops()) {
  return {
    mode: DROP_MODES.includes(m?.drops) ? m.drops : base.mode,
    minutes: minutesOf(m?.dropMinutes, base.minutes),
  };
}

// Words for notices and the dashboard log.
export function dropsText(d) {
  if (d.mode === "save") return "Dropped items are saved, even across restarts.";
  if (d.mode === "destroy") return "Dropped items are destroyed.";
  return `Dropped items disappear after ${d.minutes} minute${d.minutes === 1 ? "" : "s"}.`;
}
