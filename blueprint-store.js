// Paid houses only. The RPC is deliberately opt-in after migration. Never
// downgrade to a normal placement when durable mode encounters an outage.
import { randomUUID } from "node:crypto";

export function createBlueprintStore({ rpc, canSave, craft, ac, playerWrites, stamp, retryMs = 3000 }) {
  const resolving = new Set();
  const call = async args => {
    try { return await rpc("commit_blueprint", args); }
    catch { return null; } // Uncertain, even when an HTTP request timed out.
  };

  async function lookup(c, args) {
    if (!canSave(c) || !c.blueprintBase || resolving.has(c.user)) return null;
    return call(args);
  }

  function disconnect(c) {
    c.playerLoad = "failed"; // No final flush of uncertain inventory.
    c.saveDirty = false;
    c.ws.close?.(1012, "Restoring blueprint and inventory");
  }

  function commit(c, args, cost, rows, publish, finish) {
    const user = c.user;
    if (!canSave(c) || !c.blueprintBase || playerWrites.has(user) || resolving.has(user))
      return finish("busy");
    const prior = c.save;
    if (!craft(c, cost, null, 0)) return finish("short");
    // Reserve exactly once. All normal per-account flushes and reconnects
    // queue behind this operation. Gameplay can still change health or cash.
    const next = structuredClone(c.save);
    stamp(c, next);
    const attempt = randomUUID();
    next._houseCommit = attempt;
    const transaction = { ...args, p_attempt: attempt, p_before: c.blueprintBase, p_after: next, p_rows: rows };
    const cancel = { ...args, p_attempt: attempt, p_cancel: true };

    function settle(result) {
      if (result === "committed") {
        c.blueprintBase = next;
        c.save._houseCommit = attempt;
        publish();
      } else if (result === "refused") {
        // No durable write. Return only the reserved materials, retaining
        // concurrent changes to other server-owned portions of the pack.
        for (let i = 0; i < cost.length; i += 2) ac.gained(c, cost[i], cost[i+1]);
        for (const key of ["ids","hi","amounts"]) {
          if (prior[key] === undefined) delete c.save[key];
          else c.save[key] = prior[key];
        }
      } else {
        // A conflicting revision or concurrent original belongs to a different
        // session. Reload it rather than letting this socket overwrite it.
        disconnect(c);
      }
      finish(result);
    }

    async function write() {
      let answer = await call(transaction);
      if (!["committed","refused","stale","replay","conflict"].includes(answer)) {
        // The cancellation has the same account lock as the commit. It either
        // observes our receipt or fences a delayed original before it can run.
        answer = await call(cancel);
      }
      if (["committed","refused","stale","replay","conflict"].includes(answer)) {
        settle(answer);
        return true;
      }
      // Keep other worlds running. Only this buyer and this world's placements
      // need to wait for a definitive answer. No negative reply on ambiguity.
      resolving.add(user);
      disconnect(c);
      console.warn("[blueprints] Resolving an unconfirmed purchase.");
      async function recover() {
        const status = await call(cancel);
        if (!["committed","refused","replay","conflict"].includes(status)) {
          setTimeout(recover, retryMs).unref?.();
          return;
        }
        try {
          if (status === "committed") publish();
        } catch {
          console.error("[blueprints] Could not publish confirmed house. Reload affected world.");
        } finally {
          resolving.delete(user);
          finish("recovered");
        }
      }
      setTimeout(recover, retryMs).unref?.();
      return false;
    }
    const task = write().catch(() => { disconnect(c); finish("failed"); return false; });
    playerWrites.set(user, task);
    task.then(() => { if (playerWrites.get(user) === task) playerWrites.delete(user); });
  }
  return { lookup, commit, pending: user => resolving.has(user), unsettled: () => resolving.size };
}
