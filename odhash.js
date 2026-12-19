// ODHash on the server: the same 64-bit asset ids as the game
// (Assets/ODHash/Runtime/ODHash.cs), and the checks that go with them.
//
// odregistry.json is written by the Unity editor (Studio > ODHash, and before
// every player build). It lists every networked entry: id, name, category,
// flags and the old integer id, plus aliases (old names) that point at them.
//
// What the server does with it:
//   - hello: games below the registry's minimum content version are told to
//     update (same path as an outdated build). Newer or different registries
//     are allowed; every id is still checked one by one.
//   - items: a message naming an item by hash ("h") is accepted only when the
//     id is known, networked and allowed from clients (ClientPlaceable), and,
//     when it also sends the old integer id, both agree. Unknown ids are refused.
//   - outgoing items carry both the hash and the old id, so old and new games
//     understand each other.
// A hash names content; it is never treated as proof of anything. Who may do
// what is still decided by the anti-cheat ledger, ranges and roles.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FLAGS = { Spawnable: 1, Networked: 2, ClientPlaceable: 4, Runtime: 8, Critical: 16, Code: 32 };
const ITEM_MAX = 45;   // ground items and chest contents use InventoryModel ids 1-45 (45 cash): 17-20 ammo, 21-27 weapons, 28-33 food and drink, 34-41 fishing, 42-44 raw meat, cooked meat, animal hide
const GEAR = new Set([16]);   // the hatchet is per-player gear, never a ground item or chest content
const HEX16 = /^[0-9a-f]{16}$/;

// ---------------- xxHash64 (seed 0), BigInt ----------------

const M = (1n << 64n) - 1n;
const P1 = 11400714785074694791n, P2 = 14029467366897019727n, P3 = 1609587929392839161n, P4 = 9650029242287828579n, P5 = 2870177450012600261n;
const rotl = (x, r) => ((x << BigInt(r)) | (x >> BigInt(64 - r))) & M;
const round = (acc, lane) => (rotl((acc + lane * P2) & M, 31) * P1) & M;
const merge = (h, v) => ((((h ^ round(0n, v)) * P1) & M) + P4) & M;

export function xxh64(bytes) {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const len = b.length;
  let p = 0, h;
  if (len >= 32) {
    let v1 = (P1 + P2) & M, v2 = P2, v3 = 0n, v4 = (M + 1n - P1) & M;
    while (p <= len - 32) {
      v1 = round(v1, b.readBigUInt64LE(p)); v2 = round(v2, b.readBigUInt64LE(p + 8));
      v3 = round(v3, b.readBigUInt64LE(p + 16)); v4 = round(v4, b.readBigUInt64LE(p + 24));
      p += 32;
    }
    h = (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) & M;
    h = merge(h, v1); h = merge(h, v2); h = merge(h, v3); h = merge(h, v4);
  } else h = P5;
  h = (h + BigInt(len)) & M;
  for (; p + 8 <= len; p += 8) { h ^= round(0n, b.readBigUInt64LE(p)); h = (rotl(h, 27) * P1 + P4) & M; }
  if (p + 4 <= len) { h ^= (BigInt(b.readUInt32LE(p)) * P1) & M; h = (rotl(h, 23) * P2 + P3) & M; p += 4; }
  for (; p < len; p++) { h ^= (BigInt(b[p]) * P5) & M; h = (rotl(h, 11) * P1) & M; }
  h ^= h >> 33n; h = (h * P2) & M;
  h ^= h >> 29n; h = (h * P3) & M;
  h ^= h >> 32n;
  return h;
}

// Same rules as ODHash.Normalize (see ODHash.cs).
export function normalize(name) {
  let out = "", pendingSpace = false;
  for (const ch of String(name ?? "")) {
    let c = ch;
    if (c === " " || c === "\t") { if (out.length) pendingSpace = true; continue; }
    const code = c.charCodeAt(0);
    if (c.length === 1 && (code < 0x20 || code === 0x7f)) continue;
    if (c === "\\") c = "/";
    else if (c.length === 1 && code >= 65 && code <= 90) c = String.fromCharCode(code + 32);
    if (c === "/") { pendingSpace = false; if (!out.length || out.endsWith("/")) continue; out += "/"; continue; }
    if (pendingSpace) { pendingSpace = false; if (!out.endsWith("/")) out += "_"; }
    out += c;
  }
  return out.endsWith("/") ? out.slice(0, -1) : out;
}

/** The id of a name as 16 hex digits ("" for an empty name). */
export function generate(name) {
  const n = normalize(name);
  if (!n) return "";
  let h = xxh64(Buffer.from(n.toWellFormed ? n.toWellFormed() : n, "utf8"));
  if (h === 0n) h = 0x9e3779b97f4a7c15n;
  return h.toString(16).padStart(16, "0");
}

// ---------------- The registry ----------------

export function loadRegistry(file) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {
    if (e.code !== "ENOENT") console.error(`ODHash: ${file} can't be read: ${e.message}`);
    return null;
  }
  const entries = new Map(), aliases = new Map(), byLegacy = new Map();
  for (const e of raw.entries || []) {
    if (!HEX16.test(e.id)) continue;
    const entry = { id: e.id, name: e.name, category: e.category, flags: e.flags | 0, legacy: e.legacy | 0 };
    entries.set(e.id, entry);
    if (entry.legacy > 0) byLegacy.set(entry.legacy, entry);
  }
  for (const a of raw.aliases || []) if (HEX16.test(a.id) && entries.has(a.target)) aliases.set(a.id, a.target);
  return { contentVersion: raw.contentVersion | 0, minCompatible: raw.minCompatible | 0, hash: String(raw.hash || ""), entries, aliases, byLegacy };
}

const here = path.dirname(fileURLToPath(import.meta.url));
let registry = loadRegistry(process.env.ODHASH_REGISTRY || path.join(here, "odregistry.json"));

/** Tests and tools: replace the registry (null = none). */
export function useRegistry(r) { registry = r; }
export function current() { return registry; }

export function resolve(hex) {
  if (!registry || typeof hex !== "string" || !HEX16.test(hex)) return null;
  return registry.entries.get(hex) || registry.entries.get(registry.aliases.get(hex)) || null;
}

const minContent = () => Math.max(registry?.minCompatible || 0, Number(process.env.ODHASH_MIN_CONTENT) || 0);

/**
 * Hello check. The game sends reg (its registry hash) and rc (its content version).
 * Returns { outdated, compat, msg }: compat is "same", "compatible", "outdated" or "none" (no registry here).
 */
export function checkHello(m) {
  if (!registry) return { outdated: false, compat: "none" };
  const hash = typeof m?.reg === "string" ? m.reg : "";
  const version = Number.isInteger(m?.rc) ? m.rc : 0;
  if (hash && hash === registry.hash) return { outdated: false, compat: "same" };
  if (version >= minContent()) return { outdated: false, compat: "compatible" };
  return { outdated: true, compat: "outdated",
           msg: "This server needs newer game content (content version " + minContent() + ", you have " + version + "). Update the game to play online." };
}

/**
 * Item id from a ground item, chest slot or bag slot: the old integer id when
 * the item is valid, else 0. Accepts { h } (hash), { id } (old games) or both.
 * Without a registry the hash is ignored and the old id decides.
 */
export function itemId(raw) {
  const legacy = Number.isInteger(raw?.id) ? raw.id : 0;
  if (registry && typeof raw?.h === "string" && raw.h !== "") {
    const e = resolve(raw.h);
    if (!e || (e.flags & (FLAGS.Networked | FLAGS.ClientPlaceable)) !== (FLAGS.Networked | FLAGS.ClientPlaceable)) return 0;
    if (e.legacy < 1 || e.legacy > ITEM_MAX || GEAR.has(e.legacy)) return 0;
    if (legacy && legacy !== e.legacy) return 0;   // hash and old id disagree
    return e.legacy;
  }
  if (legacy < 1 || legacy > ITEM_MAX || GEAR.has(legacy)) return 0;
  if (registry) {
    const e = registry.byLegacy.get(legacy);
    if (!e || !(e.flags & FLAGS.ClientPlaceable)) return 0;
  }
  return legacy;
}

/** Canonical hash of an old item id ("" when unknown or no registry). */
export function wireOf(legacy) {
  return registry?.byLegacy.get(legacy)?.id || "";
}

/** Old id of any networked item hash in a save (worn clothes, carried items), 0 if unknown. */
export function savedItem(hex) {
  const e = resolve(hex);
  return e && (e.flags & FLAGS.Networked) && e.legacy > 0 ? e.legacy : 0;
}

export function info() {
  return registry ? { contentVersion: registry.contentVersion, minCompatible: minContent(), hash: registry.hash, entries: registry.entries.size } : null;
}
