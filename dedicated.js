// Dedicated servers: what a self-hosted server (a VPS, a spare PC) needs to run
// on its own, with nobody playing on the machine.
//
// - Settings file. DATA_DIR/server.json holds the settings changed from the
//   dashboard (admin.js). They are loaded into process.env before the other
//   modules read it, so this file is imported first in server.js. A value in
//   the file wins over the same environment variable: whatever the host last
//   saved in the dashboard is what runs after a restart.
// - Local saves. Without SUPABASE_SECRET a player-hosted server used to keep
//   placed objects (Create mode, base building, world edits, permissions and
//   bans) in memory only. createLocalStore() keeps them in DATA_DIR/worlds/
//   as JSON files instead, answering the same calls placed.js makes.
// - Log buffer. The last LOG_LINES lines the server printed, for the dashboard.
//
// Dedicated mode is on when MASTER_URL is set (the server announces itself to
// the main server list, community.js). DATA_DIR defaults to ./data.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const HOSTING = !!process.env.MASTER_URL;
export const DATA_DIR = path.resolve(process.env.DATA_DIR || "data");
const CONFIG = path.join(DATA_DIR, "server.json");

// The settings the dashboard may change. Each one is also an environment variable.
// restart: takes effect after a restart (other modules read it once at start).
export const SETTINGS = {
  HOST_NAME:        { live: true },
  HOST_PASSWORD:    { live: true, secret: true },
  HOST_MAX:         { live: true },
  HOST_PVP:         { live: true },
  HOST_DROPS:       { live: true },    // dropped items: save, expire or destroy (drops.js)
  HOST_DROP_MINUTES:{ live: true },    // minutes before dropped items disappear (expire, and starting items/animal loot when destroy)
  HOST_LISTED:      { live: true },
  HOST_REGION:      { live: true },
  HOST_OWNER:       { live: true },
  HOST_MOTD:        { live: true },
  PUBLIC_URL:       { live: true },
  HOST_WORLD_ID:    { live: false },
  HOST_SEED:        { live: false },   // world seed (1..2147483647; empty = 1931): the whole city / voxel land comes from it
  HOST_MAP:         { live: false },   // city, flat (green flats) or voxel (voxel land): the world is rebuilt on restart   // set once on the first start; keeps saves when the name changes
  SCRIPTS_OFFICIAL: { live: false },   // "all": everyone may use Create mode here
  BUILD_OFFICIAL:   { live: false },   // "all": everyone may build bases here
  AFK_MINUTES:      { live: false },
};

let saved = {};
function readConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG, "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch (e) {
    if (e.code !== "ENOENT") console.warn(`${CONFIG} could not be read (${e.message}); using the environment.`);
    return {};
  }
}

if (HOSTING) {
  saved = readConfig();
  for (const [k, v] of Object.entries(saved)) if (Object.hasOwn(SETTINGS, k) && typeof v === "string") process.env[k] = v;
}

export const settings = () => ({ ...saved });

// Writes changed settings to the file (and process.env). Only names in SETTINGS.
// The file can hold the server password, so only its owner may read it.
export function saveSettings(patch) {
  for (const [k, v] of Object.entries(patch || {})) {
    if (!Object.hasOwn(SETTINGS, k)) continue;
    const value = v == null ? "" : String(v).slice(0, 512);
    saved[k] = value;
    process.env[k] = value;
  }
  writeAtomic(CONFIG, JSON.stringify(saved, null, 2) + "\n", 0o600);
}

export function writeAtomic(file, text, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}

// ---------------- Dashboard key ----------------
// ADMIN_TOKEN, or one made on the first start and kept in DATA_DIR/admin-token.
export function adminToken() {
  const env = String(process.env.ADMIN_TOKEN || "").trim();
  if (env) return env;
  const file = path.join(DATA_DIR, "admin-token");
  try {
    const t = fs.readFileSync(file, "utf8").trim();
    if (t.length >= 16) return t;
  } catch { /* first start */ }
  const t = crypto.randomBytes(18).toString("base64url");
  writeAtomic(file, t + "\n", 0o600);
  return t;
}

// ---------------- Local saves for placed objects ----------------
// The same calls placed.js makes to Supabase (load_placed, save_placed,
// remove_placed), kept in one JSON file per world key.
// Reject the entire file on a bad record. Dropping only broken rows would
// overwrite the last recoverable backup on the next automatic save.
export function validWorldItems(items) {
  if (!Array.isArray(items)) return false;
  const ids = new Set();
  for (const r of items) {
    if (!r || typeof r.id !== "string" || !r.id || r.id.length > 40 || ids.has(r.id) ||
        typeof r.cat !== "string" || !r.cat || r.cat.length > 16) return false;
    ids.add(r.id);
  }
  return true;
}

export function createLocalStore(dir = path.join(DATA_DIR, "worlds")) {
  const worlds = new Map();     // key -> Map(id -> row)
  const writing = new Map();    // key -> Promise (one write at a time per world)
  const fileOf = (key) => path.join(dir, crypto.createHash("sha256").update(String(key)).digest("hex").slice(0, 24) + ".json");

  function load(key) {
    if (worlds.has(key)) return worlds.get(key);
    const map = new Map();
    try {
      const raw = JSON.parse(fs.readFileSync(fileOf(key), "utf8"));
      if (!validWorldItems(raw?.items)) throw new Error("Invalid saved world file");
      for (const r of raw.items) map.set(r.id, r);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;  // only a missing file is a new world
    }
    worlds.set(key, map);
    return map;
  }

  function persist(key) {
    const run = (writing.get(key) || Promise.resolve()).then(() => {
      const map = load(key);
      writeAtomic(fileOf(key), JSON.stringify({ key, saved: new Date().toISOString(), items: [...map.values()] }));
    });
    writing.set(key, run.catch(() => {}));
    return run;
  }

  async function call(fn, body = {}) {
    const key = String(body.p_world || "");
    if (!key) return null;
    switch (fn) {
      case "load_placed": return [...load(key).values()];
      case "save_placed": {
        const map = load(key);
        for (const it of Array.isArray(body.p_items) ? body.p_items : []) {
          if (!it || typeof it.id !== "string") continue;
          const { ownerName, ...rest } = it;
          map.set(it.id, { ...rest, owner_name: ownerName ?? it.owner_name ?? "" });
        }
        await persist(key);
        return null;
      }
      case "remove_placed": {
        const map = load(key);
        for (const id of Array.isArray(body.p_ids) ? body.p_ids : []) map.delete(id);
        await persist(key);
        return null;
      }
    }
    return null;   // anything else (progress, hub) has no local copy
  }

  // A whole world as a backup, and putting one back.
  const backup = (key) => ({ key, saved: new Date().toISOString(), items: [...load(key).values()] });
  async function restore(key, items) {
    if (!validWorldItems(items)) throw new Error("Invalid world backup");
    const map = new Map(items.map(r => [r.id, r]));
    // Only replace the cached world once the complete backup is on disk.
    await writing.get(key);
    writeAtomic(fileOf(key), JSON.stringify({ key, saved: Date.now(), items }));
    worlds.set(key, map);
    return map.size;
  }

  return { call, backup, restore, dir, fileOf };
}

// ---------------- Log buffer ----------------
const LOG_LINES = 1000;
const lines = [];
let next = 1;
for (const level of ["log", "warn", "error"]) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    original(...args);
    const text = args.map((a) => (typeof a === "string" ? a : a instanceof Error ? a.message : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(" ");
    lines.push({ n: next++, at: Date.now(), level, text: text.slice(0, 2000) });
    if (lines.length > LOG_LINES) lines.shift();
  };
}
// Lines after number `after`, oldest first.
export const logsAfter = (after = 0, max = 500) => lines.filter((l) => l.n > after).slice(-max);
