// Single-use attempts. Only a start receipt debits a client inventory slot.
// The client runs the puzzle. Eligibility and all changes to the world live here.
import { randomUUID } from "node:crypto";
import { LOCKPICK } from "./weapon-table.js";

const MIN_MS = 1000, MAX_MS = 18000;

export function createLockpicks({ servers, send, ac, build, vehicles, now = Date.now }) {
  const active = new WeakMap();
  const left = c => active.delete(c);

  function handle(c, m) {
    const world = servers.get(c.room);
    const id = typeof m.id === "string" && m.id.length <= 40 ? m.id : "";
    const kind = ["base", "vehicle", "door"].includes(m.kind) ? m.kind : "";
    const time = now(), previous = active.get(c);
    const token = typeof m.token === "string" && m.token.length <= 64 ? m.token : "";
    const reply = (phase, msg, key = token) =>
      send(c.ws, { t: "lockpick", kind, id, phase, token: key, spent: phase === "start", msg });
    const reject = msg => reply("error", msg);
    if (m.phase === "finish") {
      if (!previous || previous.token !== token) return reject("Invalid or expired pick attempt.");
      left(c); // even a malformed finish may never be retried
      if (previous.world !== world || previous.id !== id || previous.kind !== kind)
        return reject("The target changed.");
    } else if (m.phase === "start") {
      if (previous && time - previous.time <= MAX_MS) return reject("Finish your current pick first.");
      left(c);
    } else return reject("Unknown pick action.");

    if (!world?.placedLoaded || world.players.get(c.id) !== c || !c.state || c.guest || (c.hp ?? 100) <= 0 ||
        c.vehicle || c.draft || c.draftJoining || c.blueprintBusy)
      return reject("Join a live world on foot to pick a lock.");
    if (kind === "door") return reject("Private apartment and city locks are protected.");
    if (!id || !kind) return reject("Invalid lock.");
    if (m.phase === "start" && !ac.holds(c, LOCKPICK)) return reject("You need a lockpick.");

    const lock = kind === "vehicle" ? vehicles.pickVehicle(c, world, m) : build.pickDoor(c, world, m);
    if (lock.error) return reject(lock.error);
    if (m.phase === "start") {
      const key = randomUUID();
      if (!ac.spend(c, LOCKPICK, 1, "lockpick")) return reject("You need a lockpick.");
      active.set(c, { world, id, kind, time, token: key, target: lock.target });
      return reply("start", "Lockpick used.", key);
    }

    if (previous.target !== lock.target) return reject("The lock changed.");
    const elapsed = time - previous.time;
    if (elapsed < MIN_MS || elapsed > MAX_MS || typeof m.success !== "boolean") {
      lock.resolve(false);
      return reject("Invalid or expired pick attempt.");
    }
    if (!lock.resolve(m.success)) return reject("The lock jammed.");
    if (!m.success) return reply("result", "Pick failed. Alarm triggered.");
    return reply("result", kind === "vehicle" ? "You have the vehicle key." : "Door opened.");
  }
  return { handle, left };
}
