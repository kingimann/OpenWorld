// Server permissions: who may do what on a player's server.
//
// The player who made a server (and whoever owns it now) may do everything.
// They hand out permissions to other players, one flag at a time or with a
// role preset, and set what everyone else may do by default:
//
//   build           place new objects in Create mode (props, pieces, lights, models, prefabs, UI, media)
//   edit            change or delete objects other players placed
//   world           move, edit, delete and add the generated city itself (worldedit.js)
//   terrain         shape the ground anywhere, without a claim (terrain.js)
//   scripts         write visual scripts on objects (scripts.js)
//   import.model    bring in new 3D models          } "import" grants all three
//   import.texture  bring in new images/textures    }
//   import.sound    bring in new sounds             }
//   kick            remove players from the server, ban and unban them
//   manage          change other players' permissions (only the owner gives or takes "manage")
//
// Staff (moderator and up) may do everything on every server. Guests never get
// anything. On official servers nobody but staff (and a community host, who is
// the world's owner) gets anything from here: each module keeps its own
// official-server rule (SCRIPTS_OFFICIAL, BUILD_OFFICIAL, ...).
//
// Stored per world in the placed store (placed.js) as meta "perms":
//   { users: { <user>: { name, role, flags: [...] } }, everyone: [...], bans: { <user>: { name, until, reason, by } } }
// "build" for everyone stays the old scripts switch (meta "scripts.everyone"),
// so servers saved before this keep working.
//
// Other modules ask with allows(world, c, flag) (imported from this file) or
// perms.has(c, world, flag). Messages:
//   game -> server  perms_get; perm_set {user, name, flag, on}; perm_role {user, name, role};
//                   perm_everyone {flag, on}; perm_kick {id | user, ban, minutes, reason}; perm_unban {user}
//   server -> game  perms {mine, owner, manage, kick, roles, flags, everyone, users, bans} (on enter and after
//                   every change; users and bans only for players with manage or kick); perm_error {msg}

export const FLAGS = ["build", "edit", "world", "terrain", "scripts", "import.model", "import.texture", "import.sound", "kick", "manage"];
const IMPORTS = ["import.model", "import.texture", "import.sound"];
// Role presets: a quick way to set several flags. "custom" is whatever was picked by hand.
export const ROLES = {
  player: [],
  builder: ["build", "world", "terrain", "scripts", ...IMPORTS],
  moderator: ["build", "edit", "kick"],
  admin: ["build", "edit", "world", "terrain", "scripts", ...IMPORTS, "kick", "manage"],
};
const DEFAULT_EVERYONE = ["build", "scripts"];   // what everyone could do before permissions existed
const META = "perms";
const LEGACY_EVERYONE = "scripts.everyone";
const MAX_USERS = 200, MAX_BANS = 500;
const text = (v, max) => String(v ?? "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, max);
const isUser = (u) => typeof u === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(u);

let current = null;   // the running instance (one per process); modules ask through allows()

// For modules: may this player do this here? Without a perms instance (module
// tests) it falls back to the old rule: the owner, or anyone for "build" and
// "scripts" unless the scripts switch is off.
export function allows(world, c, flag, placed = null) {
  if (!world || !c || c.guest || !c.user) return false;
  if (current) return current.has(c, world, flag);
  if (world.owner === c.user) return true;
  if (flag !== "build" && flag !== "scripts") return false;
  if (placed?.meta) return placed.meta(world, LEGACY_EVERYONE) !== false;
  const r = world.placed?.get?.("m:" + LEGACY_EVERYONE);
  if (!r) return true;
  try { return JSON.parse(r.data) !== false; } catch { return true; }
}

export function createPerms({ placed, send, broadcast, rank, outranks, notice, leaveServer, servers, byId }) {
  const blank = () => ({ users: {}, everyone: null, bans: {} });
  function table(world) {
    const t = placed.meta(world, META);
    if (!t || typeof t !== "object") return blank();
    return { users: t.users && typeof t.users === "object" ? t.users : {}, everyone: Array.isArray(t.everyone) ? t.everyone : null,
             bans: t.bans && typeof t.bans === "object" ? t.bans : {} };
  }
  const save = (world, t) => placed.meta(world, META, t);

  // The player who made the server, from its saved key ("p:<user>:<name>"), or world.creator.
  function creatorOf(world) {
    if (world.creator) return world.creator;
    const key = world.placedKey || placed.keyOf?.(world) || "";
    const m = /^p:([^:]+):/.exec(key);
    return m ? m[1] : null;
  }
  const isOwner = (c, world) => !!(c?.user && !c.guest && (world.owner === c.user || creatorOf(world) === c.user));

  function everyoneFlags(world, t = table(world)) {
    const list = t.everyone ? t.everyone.filter((f) => FLAGS.includes(f)) : (world.studio ? [...DEFAULT_EVERYONE, "edit"] : [...DEFAULT_EVERYONE]);
    // "build" for everyone is the old scripts switch.
    const legacy = placed.meta(world, LEGACY_EVERYONE);
    const set = new Set(list);
    if (legacy === false) set.delete("build"); else if (legacy === true) set.add("build");
    set.delete("kick"); set.delete("manage");   // never for everyone
    return [...set];
  }
  const expand = (flags) => {
    const set = new Set(flags);
    if (set.has("import")) for (const f of IMPORTS) set.add(f);
    set.delete("import");
    return set;
  };

  function banOf(world, user) {
    const b = table(world).bans[user];
    if (!b) return null;
    if (b.until && b.until < Date.now()) return null;
    return b;
  }
  // Banned from this world right now (in-memory session bans from the old "kick" too).
  const banned = (world, user) => !!(user && (world.banned?.has(user) || banOf(world, user)));

  // Everything this player may do here.
  function flagsOf(c, world) {
    if (!c?.user || c.guest) return [];
    if (rank(c) >= 1 || isOwner(c, world)) return [...FLAGS];
    if (world.official) return [];
    if (banOf(world, c.user)) return [];
    const t = table(world);
    const set = expand(everyoneFlags(world, t));
    const u = t.users[c.user];
    if (u) for (const f of expand(u.flags || [])) set.add(f);
    return FLAGS.filter((f) => set.has(f));
  }
  function has(c, world, flag) {
    if (!c?.user || c.guest || !world) return false;
    if (rank(c) >= 1 || isOwner(c, world)) return true;
    if (world.official) return false;
    if (flag === "import") return IMPORTS.some((f) => has(c, world, f));
    return flagsOf(c, world).includes(flag);
  }

  // ---- What each player sees ----
  function view(c, world) {
    const mine = flagsOf(c, world);
    const t = table(world);
    const owner = isOwner(c, world) || rank(c) >= 1;
    const manage = mine.includes("manage"), kick = mine.includes("kick");
    const out = { t: "perms", mine, owner, manage, kick, roles: ROLES, flags: FLAGS, everyone: everyoneFlags(world, t),
                  creator: creatorOf(world) || "", official: !!world.official };
    if (manage || kick) {
      const online = new Map([...world.players.values()].map((p) => [p.user, p]));
      const users = [];
      const seen = new Set();
      for (const [user, u] of Object.entries(t.users)) {
        seen.add(user);
        users.push({ user, name: online.get(user)?.name || u.name || "", role: u.role || "custom", flags: u.flags || [], online: online.has(user),
                     owner: user === world.owner || user === creatorOf(world) });
      }
      for (const p of world.players.values())
        if (p.user && !seen.has(p.user))
          users.push({ user: p.user, name: p.name || "", role: "player", flags: [], online: true, owner: p.user === world.owner || p.user === creatorOf(world),
                       guest: !!p.guest, staff: rank(p) >= 1 });
      out.users = users;
      out.bans = Object.entries(t.bans).filter(([u]) => banOf(world, u)).map(([user, b]) => ({ user, name: b.name || "", until: b.until || 0, reason: b.reason || "", by: b.by || "" }));
    }
    return out;
  }
  const tell = (c, world) => send(c.ws, view(c, world));
  const tellAll = (world) => { for (const p of world.players.values()) tell(p, world); };
  const error = (c, msg) => send(c.ws, { t: "perm_error", msg });

  // ---- Changes ----
  function grantable(c, world, user, flag) {
    if (!has(c, world, "manage")) return "Only the server owner, or players they let manage permissions, can change permissions.";
    if (!isUser(user)) return "Pick a player.";
    if (user === c.user && !isOwner(c, world) && rank(c) < 1) return "You can't change your own permissions.";
    if (user === world.owner || user === creatorOf(world)) return "The server owner can always do everything.";
    const t = table(world);
    const target = t.users[user];
    const ownerish = isOwner(c, world) || rank(c) >= 1;
    if ((flag === "manage" || expand(target?.flags || []).has("manage")) && !ownerish) return "Only the server owner can change who manages permissions.";
    return null;
  }
  function setFlags(world, user, name, flags, role) {
    const t = table(world);
    const list = FLAGS.filter((f) => flags.has(f));
    if (list.length === 0 && (!role || role === "player")) delete t.users[user];
    else {
      if (!t.users[user] && Object.keys(t.users).length >= MAX_USERS) return false;
      t.users[user] = { name: text(name || t.users[user]?.name, 40), role: role || "custom", flags: list };
    }
    save(world, t);
    return true;
  }
  function nameOf(world, user, fallback) {
    for (const p of world.players.values()) if (p.user === user) return p.name;
    return text(fallback || table(world).users[user]?.name || table(world).bans[user]?.name, 40);
  }

  function set(c, world, m) {
    const flag = m.flag === "import" ? "import" : FLAGS.includes(m.flag) ? m.flag : null;
    if (!flag) return error(c, "Unknown permission.");
    const problem = grantable(c, world, m.user, flag);
    if (problem) return error(c, problem);
    const t = table(world);
    const flags = expand(t.users[m.user]?.flags || []);
    for (const f of flag === "import" ? IMPORTS : [flag]) { if (m.on === false) flags.delete(f); else flags.add(f); }
    if (!setFlags(world, m.user, nameOf(world, m.user, m.name), flags, "custom")) return error(c, "Too many players have permissions here.");
    changed(world, m.user, `${c.name} ${m.on === false ? "took away" : "gave you"} "${flag}".`);
  }
  function role(c, world, m) {
    const r = typeof m.role === "string" && ROLES[m.role] ? m.role : null;
    if (!r) return error(c, "Unknown role.");
    const problem = grantable(c, world, m.user, r === "admin" ? "manage" : "build");
    if (problem) return error(c, problem);
    if (!setFlags(world, m.user, nameOf(world, m.user, m.name), new Set(ROLES[r]), r)) return error(c, "Too many players have permissions here.");
    changed(world, m.user, `${c.name} made you ${r === "player" ? "a player" : "a " + r} on this server.`);
  }
  function everyone(c, world, m) {
    if (!isOwner(c, world) && rank(c) < 1 && !has(c, world, "manage")) return error(c, "Only the server owner can change what everyone may do.");
    const flag = m.flag === "import" ? "import" : FLAGS.includes(m.flag) ? m.flag : null;
    if (!flag || flag === "kick" || flag === "manage") return error(c, "That can't be given to everyone.");
    const t = table(world);
    const set = new Set(everyoneFlags(world, t));
    for (const f of flag === "import" ? IMPORTS : [flag]) { if (m.on === false) set.delete(f); else set.add(f); }
    t.everyone = FLAGS.filter((f) => set.has(f));
    save(world, t);
    if (flag === "build") {
      placed.meta(world, LEGACY_EVERYONE, m.on !== false);   // the old switch other modules and older games read
      broadcast(world, { t: "script_rules", everyone: m.on !== false });
    }
    changed(world, null, null);
  }

  // Removes a player now; with ban (minutes 0 = for good) they can't come back.
  function kick(c, world, m) {
    if (!has(c, world, "kick")) return error(c, "You can't remove players here.");
    let target = null;
    if (m.id != null) target = world.players.get(Number(m.id)) || world.players.get(m.id) || null;
    if (!target && isUser(m.user)) for (const p of world.players.values()) if (p.user === m.user) target = p;
    const user = target?.user || (isUser(m.user) ? m.user : null);
    if (!user) return error(c, "That player isn't here.");
    if (user === c.user) return error(c, "You can't remove yourself.");
    if (user === world.owner || user === creatorOf(world)) return error(c, "The server owner can't be removed.");
    if (target && rank(target) >= 1 && !outranks(c, target)) return error(c, `${target.name} is staff.`);
    const ownerish = isOwner(c, world) || rank(c) >= 1;
    if (!ownerish && expand(table(world).users[user]?.flags || []).has("manage")) return error(c, "Only the server owner can remove players who manage permissions.");
    const name = target?.name || nameOf(world, user, m.name);
    const reason = text(m.reason, 120);
    if (m.ban) {
      const t = table(world);
      const minutes = Math.max(0, Math.min(60 * 24 * 365, Math.floor(Number(m.minutes) || 0)));
      if (!t.bans[user] && Object.keys(t.bans).length >= MAX_BANS) return error(c, "This server has too many bans. Unban someone first.");
      t.bans[user] = { name, until: minutes ? Date.now() + minutes * 60_000 : 0, reason, by: c.name || "" };
      save(world, t);
    }
    if (target) leaveServer(target, `${c.name} ${m.ban ? "banned" : "removed"} you from ${world.name}.${reason ? " Reason: " + reason : ""}`, "kicked");
    else if (!m.ban) return error(c, "That player isn't here.");
    notice(c.user, `${m.ban ? "Banned" : "Removed"} ${name || "the player"}.`);
    changed(world, null, null);
  }
  function unban(c, world, m) {
    if (!has(c, world, "kick")) return error(c, "You can't unban players here.");
    if (!isUser(m.user)) return error(c, "Pick a player.");
    const t = table(world);
    world.banned?.delete(m.user);
    if (t.bans[m.user]) { delete t.bans[m.user]; save(world, t); }
    notice(c.user, `Unbanned ${nameOf(world, m.user, m.name) || "the player"}.`);
    changed(world, null, null);
  }

  function changed(world, user, msg) {
    tellAll(world);
    if (user && msg) for (const p of world.players.values()) if (p.user === user) notice(user, msg);
  }

  // A player arrived (after their content download, if any): send their table.
  function entered(c, world) {
    placed.ready(world).then(() => {
      if (c.room !== world.id) return;
      if (banned(world, c.user) && !isOwner(c, world) && rank(c) < 1) return leaveServer(c, "You are banned from that server.", "kicked");
      tell(c, world);
    });
  }
  // Someone left or joined: managers' lists show who is online.
  function roster(world) {
    for (const p of world.players.values()) if (has(p, world, "manage") || has(p, world, "kick")) tell(p, world);
  }

  function handle(c, world, m) {
    switch (m.t) {
      case "perms_get": tell(c, world); return true;
      case "perm_set": set(c, world, m); return true;
      case "perm_role": role(c, world, m); return true;
      case "perm_everyone": everyone(c, world, m); return true;
      case "perm_kick": kick(c, world, m); return true;
      case "perm_unban": unban(c, world, m); return true;
    }
    return false;
  }
  function run(c, world, m) {
    if (typeof m.t !== "string" || !(m.t === "perms_get" || m.t.startsWith("perm_"))) return false;
    if (!world.placedLoaded) { placed.ready(world).then(() => { if (c.room === world.id) handle(c, world, m); }); return true; }
    return handle(c, world, m);
  }

  const api = { has, flagsOf, isOwner, creatorOf, banned, entered, roster, handle: run, view, tellAll, FLAGS, ROLES };
  current = api;
  return api;
}
