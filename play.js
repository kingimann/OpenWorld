// In-game systems that sit on top of the server list (server.js):
//
// - Chat: server, lobby, party and whispers, with a spam limit, an optional
//   word filter, staff mutes and player reports.
// - Ping: the game measures its round trip; everyone in a server sees each
//   player's ping every few seconds.
// - Movement checks: moves faster than anyone can run are not relayed, and
//   repeated teleports send the player back to the list. Idle players are
//   moved to the list after AFK_MINUTES.
// - World: items on the ground, chests, the dropped hatchet and health are
//   shared by everyone in the same server. Optional PvP (set by the owner).
// - Saved progress: the game sends its inventory, vitals and position; the
//   server keeps the latest and writes it to Supabase (save_player_state) when
//   the player leaves, every few minutes, and before a restart.
//
// The game still runs its own inventory: the server checks shapes, ranges and
// distances, and decides who gets an item when two players grab it at once.

const AFK_MS = (Number(process.env.AFK_MINUTES) || 20) * 60_000;
const SAVE_MS = 3 * 60_000;
const MAX_ITEMS = 300;            // items lying around in one server
const CHAT_KEEP = 20;             // messages shown to someone who joins
const RUN_LIMIT = 9;              // m/s, about twice the run speed
const FILTER = (process.env.CHAT_FILTER || "").split(",").map((w) => w.trim().toLowerCase()).filter(Boolean);
const HIT_DAMAGE = [8, 12, 25];   // punch, kick, hatchet
const HIT_RANGE = [2.4, 2.6, 3.0];

const int = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
const num = (v, limit) => (Number.isFinite(v) ? Math.max(-limit, Math.min(limit, v)) : 0);
const round = (v) => Math.round(v * 1000) / 1000;
const text = (raw, max) => String(raw ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const blocks = (a, b) => !!(a?.blocked?.has(b?.user) || b?.blocked?.has(a?.user));   // blocking (server.js, social.sql)

function filtered(msg) {
  if (!FILTER.length) return msg;
  return msg.replace(/[A-Za-z']+/g, (word) => (FILTER.includes(word.toLowerCase()) ? "*".repeat(word.length) : word));
}

// Item shapes the game understands: ids 1-15 (16, the hatchet, is per player),
// amounts 1-99, bags may carry one level of contents.
function cleanItem(raw, depth = 0) {
  if (!raw || typeof raw !== "object") return null;
  const id = int(raw.id, 1, 15, 0);
  if (!id) return null;
  const item = { id, a: int(raw.a, 1, 99, 1), x: int(raw.x, 0, 15, 0), y: int(raw.y, 0, 15, 0), r: raw.r === true };
  if (depth === 0 && Array.isArray(raw.inner) && raw.inner.length) {
    item.inner = raw.inner.slice(0, 40).map((i) => cleanItem(i, 1)).filter(Boolean);
  }
  return item;
}

export function createPlay(ctx) {
  const { servers, byUser, parties, partyOf, send, broadcast, notice, rank, outranks, leaveServer, rest, ROLE_NAME } = ctx;
  const mutes = new Map();      // user -> until
  const reports = [];           // the latest reports, newest last (staff see them as they come in)
  let nextItem = 1;

  // Per-world state is kept on the world object itself.
  function stateOf(world) {
    if (!world.play) world.play = { items: new Map(), chests: new Map(), chat: [], seeded: false };
    return world.play;
  }

  // ---------------- Joining and leaving ----------------

  function entered(client, world) {
    const w = stateOf(world);
    client.freeMoveUntil = Date.now() + 3000;   // arrive anywhere
    client.stateAt = Date.now();
    client.activeAt = Date.now();
    client.afkWarned = false;
    client.hp = client.hp ?? 100;
    const others = [...world.players.values()].filter((c) => c !== client);
    send(client.ws, {
      t: "world", pvp: !!world.pvp, seed: !w.seeded,
      items: [...w.items.values()],
      chests: [...w.chests.entries()].map(([c, v]) => ({ c, rev: v.rev, items: v.items })),
      gear: others.filter((c) => c.gear).map((c) => ({ id: c.id, ...c.gear })),
      health: others.map((c) => ({ id: c.id, hp: c.hp ?? 100 })),
      pings: others.map((c) => ({ id: c.id, ms: c.ms || 0 })),
    });
    w.seeded = true;   // the first player in uploads their starting items (seed: true)
    if (w.chat.length) send(client.ws, { t: "chat_history", messages: w.chat });
    if (client.hp !== 100) broadcast(world, { t: "hp", id: client.id, hp: client.hp }, client);
  }

  function left(client, world) {
    client.gear = null;
    client.suspect = null;
  }

  function closed(world) {
    world.play = null;
  }

  // ---------------- Movement checks ----------------

  // Returns false when a move is impossible. Three reports in a row from the
  // new place are taken as a teleport (respawns, fixes) and counted; more than
  // five in a minute sends the player back to the list.
  function moved(client, next) {
    const now = Date.now();
    const prev = client.state;
    if (next.mx || next.my || (prev && next.f !== prev.f)) touch(client);
    if (!prev || now < (client.freeMoveUntil || 0)) { client.stateAt = now; return true; }
    const dt = Math.min(1, Math.max(0.05, (now - (client.stateAt || now)) / 1000));   // waiting earns no extra distance
    const flat = Math.hypot(next.x - prev.x, next.z - prev.z);
    const up = next.y - prev.y;
    if (flat <= RUN_LIMIT * dt + 1.5 && up <= 7 * dt + 1.5) { client.stateAt = now; client.suspect = null; return true; }
    const s = client.suspect;
    if (s && Math.hypot(next.x - s.x, next.z - s.z) < 3) s.count++;
    else client.suspect = { x: next.x, z: next.z, count: 1 };
    if (client.suspect.count < 3) return false;
    client.suspect = null;
    client.stateAt = now;
    client.strikes = (client.strikes || []).filter((t) => now - t < 60_000);
    client.strikes.push(now);
    if (client.strikes.length > 5) {
      console.log(`${client.name} moved too fast and was sent to the list`);
      leaveServer(client, "You were moved to the server list: your character moved faster than the game allows.");
      return false;
    }
    return true;
  }

  // The server moved the player (spawn, respawn): the next reports may jump.
  function teleported(client) {
    client.freeMoveUntil = Date.now() + 3000;
    client.stateAt = Date.now();
    client.suspect = null;
  }

  function touch(client) {
    client.activeAt = Date.now();
    client.afkWarned = false;
  }

  // ---------------- Chat ----------------

  function chat(client, m) {
    const msg = filtered(text(m.text, 200));
    if (!msg) return;
    const now = Date.now();
    const until = mutes.get(client.user);
    if (until && until > now) return notice(client.user, `You are muted for ${Math.ceil((until - now) / 60_000)} more minute(s).`);
    client.chatTokens = Math.min(5, (client.chatTokens ?? 5) + (now - (client.chatAt || now)) / 1500);
    client.chatAt = now;
    if (client.chatTokens < 1) return notice(client.user, "You are sending messages too fast.");
    client.chatTokens -= 1;
    touch(client);
    const ch = ["server", "lobby", "party", "whisper"].includes(m.ch) ? m.ch : client.room ? "server" : "lobby";
    const out = { t: "chat", ch, from: client.user, id: client.id, name: client.name, role: client.role, text: msg, at: now };
    if (ch === "server") {
      const world = servers.get(client.room);
      if (!world) return notice(client.user, "Join a server to chat there.");
      const w = stateOf(world);
      w.chat.push(out);
      if (w.chat.length > CHAT_KEEP) w.chat.shift();
      for (const c of world.players.values()) if (!blocks(client, c)) send(c.ws, out);
    } else if (ch === "lobby") {
      if (client.room) return;
      for (const c of byUser.values()) if (c.authed && !c.room && !blocks(client, c)) send(c.ws, out);
    } else if (ch === "party") {
      const party = parties.get(partyOf.get(client.user));
      if (!party) return notice(client.user, "You are not in a party.");
      for (const user of party.members.keys()) { const c = byUser.get(user); if (c?.authed) send(c.ws, out); }
    } else {
      const target = typeof m.to === "string" ? byUser.get(m.to) : null;
      if (!target?.authed) return notice(client.user, "That player is not online.");
      if (target === client) return;
      if (blocks(client, target)) return notice(client.user, "You can't message that player.");
      const whisper = { ...out, to: target.user, toName: target.name };
      send(target.ws, whisper);
      send(client.ws, whisper);
    }
  }

  // Moderators and up mute players they outrank, from 1 minute to a day (0 unmutes).
  function mute(client, m) {
    if (rank(client) < 1) return;
    const target = typeof m.to === "string" ? byUser.get(m.to) : null;
    if (!target?.authed) return notice(client.user, "That player is not online.");
    if (!outranks(client, target)) return notice(client.user, `${target.name} has the same or a higher role than you.`);
    const minutes = int(m.minutes, 0, 1440, 10);
    if (minutes === 0) { mutes.delete(target.user); notice(target.user, "You can chat again."); return notice(client.user, `Unmuted ${target.name}.`); }
    mutes.set(target.user, Date.now() + minutes * 60_000);
    notice(target.user, `${ROLE_NAME[client.role]} ${client.name} muted you for ${minutes} minute(s).`);
    notice(client.user, `Muted ${target.name} for ${minutes} minute(s).`);
  }

  // Anyone can report a player; online staff get it straight away.
  function report(client, m) {
    const target = typeof m.to === "string" ? byUser.get(m.to) : null;
    if (!target || target === client) return;
    const now = Date.now();
    if (now - (client.reportedAt || 0) < 30_000) return notice(client.user, "Wait a little before sending another report.");
    client.reportedAt = now;
    const entry = { t: "report", from: client.name, fromUser: client.user, about: target.name, aboutUser: target.user,
                    reason: text(m.reason, 200), server: servers.get(target.room)?.name || "", at: now };
    reports.push(entry);
    if (reports.length > 100) reports.shift();
    console.log(`Report from ${client.name} about ${target.name}: ${entry.reason}`);
    for (const c of byUser.values()) if (c.authed && rank(c) >= 1) send(c.ws, entry);
    notice(client.user, `Thanks. Staff have been told about ${target.name}.`);
  }

  // ---------------- World items ----------------

  function here(client) {
    const world = servers.get(client.room);
    return world ? [world, stateOf(world)] : [null, null];
  }

  function drop(client, m) {
    const [world, w] = here(client);
    if (!world) return;
    const item = cleanItem(m);
    if (!item) return;
    const pos = { x: round(num(m.x, 5000)), y: round(num(m.y, 5000)), z: round(num(m.z, 5000)) };
    // Thrown items can land a little way off; starting items are spread around the arrival point.
    if (client.state && dist(pos, client.state) > (m.seed ? 14 : 12)) return;
    const n = "i" + (nextItem++).toString(36);
    const placed = { n, id: item.id, a: item.a, ...(item.inner ? { inner: item.inner } : {}), ...pos, ry: round(num(m.ry, 360)) };
    w.items.set(n, placed);
    if (w.items.size > MAX_ITEMS) {
      const oldest = w.items.keys().next().value;
      w.items.delete(oldest);
      broadcast(world, { t: "item_gone", n: oldest });
    }
    broadcast(world, { t: "item", item: placed, by: client.id, ref: int(m.ref, 0, 1e9, 0) });
  }

  // First grab wins. The loser is told so the game can hand the item back.
  function take(client, m) {
    const [world, w] = here(client);
    if (!world) return;
    const item = w.items.get(String(m.n || ""));
    if (!item || (client.state && dist(item, client.state) > 5)) return send(client.ws, { t: "take_denied", n: String(m.n || "") });
    const left = int(m.left, 0, 98, 0);   // part of a stack can stay on the ground
    if (left > 0 && left < item.a) {
      item.a = left;
      broadcast(world, { t: "item", item });
      return;
    }
    w.items.delete(item.n);
    send(client.ws, { t: "took", n: item.n });
    broadcast(world, { t: "item_gone", n: item.n, by: client.id }, client);
  }

  // Chests are built the same way in every game (same places, same starting loot).
  // Once someone changes one, the server keeps its contents. `rev` stops two
  // players overwriting each other: a stale change gets the current contents back.
  function chest(client, m) {
    const [world, w] = here(client);
    if (!world) return;
    const c = int(m.c, 0, 31, -1);
    if (c < 0 || !Array.isArray(m.items)) return;
    const current = w.chests.get(c) || { rev: 0, items: null };
    if (int(m.rev, 0, 1e9, -1) !== current.rev) {
      return send(client.ws, { t: "chest", c, rev: current.rev, items: current.items, refused: true });
    }
    const items = m.items.slice(0, 40).map((i) => cleanItem(i)).filter(Boolean);
    const next = { rev: current.rev + 1, items };
    w.chests.set(c, next);
    broadcast(world, { t: "chest", c, rev: next.rev, items, by: client.id });
  }

  // The hatchet lying on the ground (g: 1) or back with its owner (g: 0).
  function gear(client, m) {
    const [world] = here(client);
    if (!world) return;
    client.gear = m.g ? { g: 1, x: round(num(m.x, 5000)), y: round(num(m.y, 5000)), z: round(num(m.z, 5000)),
                          rx: round(num(m.rx, 360)), ry: round(num(m.ry, 360)), rz: round(num(m.rz, 360)) } : null;
    broadcast(world, { t: "gear", id: client.id, ...(client.gear || { g: 0 }) }, client);
  }

  function health(client, m) {
    const hp = int(Math.round(Number(m.hp)), 0, 100, null);
    if (hp === null || hp === client.hp) return;
    client.hp = hp;
    const [world] = here(client);
    if (world) broadcast(world, { t: "hp", id: client.id, hp }, client);
  }

  // PvP hits, only on servers whose owner turned PvP on. The server checks
  // range and timing; the player who was hit applies the damage.
  function hit(client, m) {
    const [world] = here(client);
    if (!world?.pvp) return;
    const target = world.players.get(String(m.id || ""));
    const k = int(m.k, 0, 2, 0);
    if (!target || target === client || !client.state || !target.state || (target.hp ?? 100) <= 0) return;
    const now = Date.now();
    if (now - (client.hitAt || 0) < 450) return;
    if (dist(client.state, target.state) > HIT_RANGE[k] + 1) return;
    client.hitAt = now;
    touch(client);
    send(target.ws, { t: "hurt", by: client.id, name: client.name, dmg: HIT_DAMAGE[k], k });
  }

  // ---------------- Ping ----------------

  function ping(client, m) {
    send(client.ws, { t: "pong", c: Number.isFinite(m.c) ? m.c : 0 });
    if (Number.isInteger(m.ms) && m.ms >= 0 && m.ms < 10_000) client.ms = m.ms;
  }

  // ---------------- Saved progress ----------------

  async function signedIn(client) {
    if (!client.token || String(client.token).startsWith("guest:")) return send(client.ws, { t: "saved", data: null });
    const data = await rest(client.token, "rpc/load_player_state", {});
    if (client.ws.readyState !== client.ws.OPEN) return;
    send(client.ws, { t: "saved", data: data && typeof data === "object" ? data : null });
  }

  function keep(client, m) {
    if (!m.data || typeof m.data !== "object") return;
    const raw = JSON.stringify(m.data);
    if (raw.length > 12_000) return;
    client.save = m.data;
    client.saveDirty = true;
  }

  async function save(client) {
    if (!client.saveDirty || !client.save || !client.token || String(client.token).startsWith("guest:")) return;
    client.saveDirty = false;
    const ok = await rest(client.token, "rpc/save_player_state", { state: client.save });
    if (ok === null) client.saveDirty = true;   // try again later (for example before the SQL ran)
  }

  function offline(client) {
    save(client).catch(() => {});
  }

  async function saveAll() {
    await Promise.all([...byUser.values()].map((c) => save(c).catch(() => {})));
  }

  // ---------------- Timers ----------------

  setInterval(() => {
    const now = Date.now();
    for (const world of servers.values()) {
      const list = [];
      for (const c of world.players.values()) {
        list.push({ id: c.id, ms: c.ms || 0 });
        if (!AFK_MS || !c.activeAt) continue;
        const idle = now - c.activeAt;
        if (idle > AFK_MS) leaveServer(c, "You were moved to the server list for being idle.");
        else if (idle > AFK_MS - 60_000 && !c.afkWarned) { c.afkWarned = true; notice(c.user, "You seem to be away. Move within a minute to stay in this server."); }
      }
      if (list.length > 1) broadcast(world, { t: "pings", list });
    }
  }, 5000);

  setInterval(() => { saveAll().catch(() => {}); }, SAVE_MS);

  function handle(client, m) {
    switch (m.t) {
      case "chat": return chat(client, m);
      case "mute": return mute(client, m);
      case "report": return report(client, m);
      case "ping": return ping(client, m);
      case "drop": return drop(client, m);
      case "take": return take(client, m);
      case "chest": return chest(client, m);
      case "gear": return gear(client, m);
      case "hp": return health(client, m);
      case "hit": return hit(client, m);
      case "save": return keep(client, m);
    }
  }

  return { handle, entered, left, closed, moved, teleported, signedIn, offline, saveAll, touch };
}
