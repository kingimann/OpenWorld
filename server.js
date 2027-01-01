// Courtyard multiplayer server.
//
// Players sign in with Supabase in the game. The game sends the Supabase
// access token as its first WebSocket message. This server checks it with
// Supabase Auth and the player arrives in the lobby: the server list.
//
// From the lobby a player can list servers, create one (name, player limit,
// optional password, listed or unlisted) or join one. A "server" is a world
// hosted by this process; movement is relayed to everyone in the same server.
// Leaving returns the player to the lobby on the same connection.
//
// It also tells players which friends are online (friends are stored in
// Supabase, see Supabase/friends.sql in the Unity project) and runs parties,
// which only exist while their members are online. A party leader who joins a
// server brings the rest of the party along. Players can block each other
// (Supabase/social.sql): blocked players cannot invite or befriend each other.
//
// Accounts have a role (owner, admin, moderator, player) stored in Supabase.
// Staff can kick, ban and close servers; admins can also send announcements
// and hand out roles. Supabase's functions decide who may ban or set roles;
// this server checks rank for kicks, closes and announcements.
// First: a dedicated server's saved settings go into process.env before the
// other modules read it (dedicated.js, changed from the dashboard in admin.js).
import path from "node:path";
import { HOSTING, createLocalStore, adminToken, saveSettings, DATA_DIR } from "./dedicated.js";
import http from "node:http";
import crypto from "node:crypto";
import { readEdit, sendText, fullFor, occupancy } from "./transfer.js";
import { WebSocketServer } from "ws";
import { handleAuthRoutes } from "./auth.js";
import { handleSteamRoutes } from "./steamauth.js";
import { openWorldIdentity } from "./eac-openworld.js";
import { createProtection, ownsLinkedPlaytest } from "./eac.js";
import { delegatedTrades } from "./apparel-rpc.js";
import { createPlay } from "./play.js";
import { createQuests } from "./quests.js";
import { recordPlay, createHub, supabaseRpc, delegatedRpc } from "./hub.js";
import { createScripts } from "./scripts.js";
import { createMotionStream,recordPose } from "./motion-stream.js";
import { createAnimalRoam } from "./animal-roam.js";
import { createPlaced } from "./placed.js";
import { createPerms, allows } from "./perms.js";
import { createWorldEdit } from "./worldedit.js";
import { createLooks } from "./looks.js";
import { createDrafts } from "./drafts.js";
import { createUI } from "./ui.js";
import { createPrefabs } from "./prefabs.js";
import { createImports } from "./imports.js";
import { createContent } from "./content.js";
import { createLoading, LOADING_CATS } from "./loading.js";
import { createBuild, BUILD_FEATURES } from "./build.js";
import { HOUSES } from "./house-plans.js";
import { createApartments } from "./apartments.js";
import { createLockpicks } from "./lockpicks.js";
import { createVehicles } from "./vehicles.js";
import { createModels } from "./models.js";
import { createFX } from "./fx.js";
import { createMaterials, checkMaterial, hasImage } from "./materials.js";
import { createTerrain } from "./terrain.js";
import { createVoxel } from "./voxel.js";
import { createHarvest } from "./harvest.js";
import { standingState, vaultPose, coverPose } from "./movement.js";
import { createComponents } from "./components.js";
import { createMedia } from "./media.js";
import { createCommunity } from "./community.js";
import { createAntiCheat } from "./anticheat.js";
import { createSky } from "./sky.js";
import { createMobile, linePrice } from "./mobile.js";
import { createFieldKit } from "./field-kit.js";
import { WALKIE } from "./weapon-table.js";
import { createVoice } from "./voice.js";
import { createProgress, TAPPED } from "./progress.js";
import { pcProof } from "./pc-proof.js";
import { vpnChecks,sourceIP } from "./vpn.js";
import { fileURLToPath } from "node:url";
const hosted=process.env.RENDER==="true" && process.env.EAC_MODE==="required";
const checks=hosted ? {
  ...process.env,
  OW_PROOF_DIR:process.env.OW_PROOF_DIR || fileURLToPath(new URL("./attestation/bin",import.meta.url)),
  OW_VPN_DIR:process.env.OW_VPN_DIR || fileURLToPath(new URL("./attestation/bin/vpn",import.meta.url)),
  OW_PROXY_HOPS:process.env.OW_PROXY_HOPS || "edge"
} : process.env;
const proof=pcProof((ws,msg)=>send(ws,msg),checks), networks=vpnChecks(checks);
function rules(input={},base={}){
  const selected={};
  for(const key of ["requireTpm","requireBoot","blockVM","blockVpn"]){
    const value=Object.hasOwn(input,key) ? input[key] : (base[key]??false);
    if(typeof value!=="boolean")return null;
    selected[key]=value;
  }
  return selected;
}
function deviceRules(c,w){
  const issue=networks.denied(c,w);
  if(issue)return issue;
  if(!w.blockVM&&!w.requireTpm&&!w.requireBoot)return null;
  if(proof.available(c)){
    if(!(c.hardware?.until>Date.now()))return "Open Servers and choose Verify PC before joining this server.";
    if(w.requireBoot&&!c.hardware.secureBoot)return "This server requires verified Secure Boot.";
    return null;
  }
  return "This server requires a verified hardware TPM. Use the updated protected Windows Playtest.";
}
import { GUEST_TEXT, isAnonymous, guestIdentity, guestsFull } from "./guest.js";
import { createUpdates, outdatedMessage } from "./updates.js";
import { createAdmin } from "./admin.js";
import * as odhash from "./odhash.js";
import { cleanDrops, defaultDrops, DROP_MODES, MIN_MINUTES, MAX_MINUTES } from "./drops.js";   // what happens to dropped items, per server
import { createBank, supabaseStore, memoryStore } from "./bank.js";

const PORT = Number(process.env.PORT) || 10000;
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SUPABASE_KEY = process.env.SUPABASE_KEY || "";
const SUPABASE_SECRET = process.env.SUPABASE_SECRET || "";   // only for username sign-in (auth.js); never in the game
const ALLOW_GUESTS = process.env.ALLOW_GUESTS === "1";
const ROOM_LIMIT = Math.max(2, Number(process.env.ROOM_LIMIT) || 24);        // most players in one server
const SERVER_LIMIT = Number(process.env.SERVER_LIMIT) || 100;                // most servers at once
const EMPTY_MS = (Number(process.env.EMPTY_MINUTES) || 5) * 60_000;          // empty player servers close after this
// A player-hosted server (MASTER_URL set) runs a single world called HOST_NAME.
const OFFICIAL = process.env.MASTER_URL ? [process.env.HOST_NAME || "Community server"]
  : (process.env.OFFICIAL_SERVERS ?? "Courtyard").split(",").map((x) => x.trim()).filter(Boolean);
const HELLO_TIMEOUT_MS = 10_000;
const PARTY_LIMIT = Number(process.env.PARTY_LIMIT) || 4;
const INVITE_MS = 60_000;          // an invite can be accepted for a minute
const PARTY_GRACE_MS = 60_000;     // a dropped member keeps their place for a minute
const MATCH_SIZE = Math.max(2, Math.min(ROOM_LIMIT, Number(process.env.MATCH_SIZE) || 12));   // matchmaking servers hold this many
const SERVER_INVITE_MS = 10 * 60_000;   // a server invite lets you in for ten minutes
const PROTOCOL = 2;                     // bumped when the game and server must update together
const MIN_CLIENT = Number(process.env.MIN_CLIENT) || 0;   // games older than this are asked to update
// UPDATE_MANIFEST: the published update list; its minBuild also counts (updates.js, GET /version).
const updates = createUpdates({ minClient: MIN_CLIENT, manifestUrl: process.env.UPDATE_MANIFEST || "", protocol: PROTOCOL }).start();
const ACCESS = ["public", "private", "invite"];
// Map types (the game's StudioMapType.cs): the Courtyard city, endless flat green ground, diggable voxel land.
const MAPS = ["city", "flat", "voxel"];
const cleanMap = (v) => (MAPS.includes(v) ? v : "city");
// World seed: the generated city (StudioCityGen) and voxel land (VoxelGen) are
// pure functions of it, so a seed IS the world. Every server has one: 1931 (the
// game's StudioWorld.DefaultSeed) unless its owner picked another when making
// it. It is saved with the world (placed meta "seed"), so the same world comes
// back every time, and its saves (world edits, placed objects) keep matching.
// HOST_SEED sets a player-hosted server's seed (dashboard, restart).
const DEFAULT_SEED = 1931;
const cleanSeed = (v) => {
  const n = typeof v === "string" && /^\s*\d{1,10}\s*$/.test(v) ? Number(v) : v;
  return Number.isInteger(n) && n >= 1 && n <= 2147483647 ? n : null;
};
// OFFICIAL_MAPS "Name=flat,Other=voxel" picks an official server's map; HOST_MAP a player-hosted one's. Default city.
const OFFICIAL_MAPS = new Map((process.env.OFFICIAL_MAPS || "").split(",").map((x) => x.split("=").map((y) => y.trim())).filter((p) => p.length === 2 && p[0]));
const REJOIN_GRACE_MS = Number(process.env.REJOIN_GRACE_MS) || PARTY_GRACE_MS;   // a dropped player's body stays this long
const RESPAWN_MS = 3_000;          // at most one respawn every 3 seconds
// Spawn points "x,y,z,h;x,y,z,h". Default: around the game's start position (0, 0, 0).
// SERVER_SPAWNS sets them per server: {"courtyard": "x,y,z,h;..."} keyed by server id.
const clampSpawn = (v) => Math.max(-5000, Math.min(5000, v));
const parseSpawns = (text) => String(text || "").split(";").map((p) => p.split(",").map(Number))
  .filter((p) => p.length >= 3 && p.slice(0, 3).every(Number.isFinite))
  .map(([x, y, z, h]) => ({ x: clampSpawn(x), y: clampSpawn(y), z: clampSpawn(z), h: Number.isFinite(h) ? h : 0 }));
const DEFAULT_SPAWNS = parseSpawns(process.env.SPAWN_POINTS).length ? parseSpawns(process.env.SPAWN_POINTS)
  : [{ x: 0, y: 0, z: 0, h: 0 }, ...Array.from({ length: 8 }, (_, i) => {
      const a = (i / 8) * Math.PI * 2;
      return { x: Math.round(Math.sin(a) * 4 * 100) / 100, y: 0, z: Math.round(Math.cos(a) * 4 * 100) / 100, h: Math.round((a * 180) / Math.PI) };
    })];
let SERVER_SPAWNS = {};
try { SERVER_SPAWNS = JSON.parse(process.env.SERVER_SPAWNS || "{}") || {}; } catch { console.warn("SERVER_SPAWNS is not valid JSON; using the default spawn points."); }

if (!ALLOW_GUESTS && (!SUPABASE_URL || !SUPABASE_KEY)) {
  console.error("Set SUPABASE_URL and SUPABASE_KEY (or ALLOW_GUESTS=1 for a local test).");
  process.exit(1);
}

// servers: id -> { id, name, max, official, owner, ownerName, secret, listed, access, pvp, created, emptySince,
//                  players: Map(client id -> client), banned: Set(user), invited: Map(user -> until), ... }
// access: "public" shows in the list; "private" is hidden and joined by code (password optional);
// "invite" only lets in players someone inside invited (plus the owner, party followers and staff).
const servers = new Map();
let listTimer = null;
const byUser = new Map();    // Supabase user id -> client (one live session per account)
const parties = new Map();   // party id -> { id, leader, members: Map(user -> { name, timer }), invites: Map(user -> { from, until }) }
const partyOf = new Map();   // user id -> party id, kept while a dropped member is in their grace minute

const itchIdentity = openWorldIdentity({allow:process.env.ITCH_EAC_ACCOUNTS ?? "confirmed"});
const server = http.createServer((req, res) => {
  if (itchIdentity.route(req,res)) return;
  if (!ADMIN_PORT && admin?.route(req, res)) return;   // /admin: the server dashboard (admin.js)
  if (handleAuthRoutes(req, res, { url: SUPABASE_URL, key: SUPABASE_KEY, secret: SUPABASE_SECRET })) return;   // /auth/login, /confirmed
  if (handleSteamRoutes(req, res, { url: SUPABASE_URL, key: SUPABASE_KEY, secret: SUPABASE_SECRET })) return;   // /auth/steam (steamauth.js)
  if (community.route(req, res)) return;   // /community/announce: player-hosted servers join the list
  if (content.route(req, res)) return;     // /content/<server>/<id>: server content downloaded before joining (content.js)
  if (hub.route(req, res)) return;         // /hub/...: published creations (hub.js, Supabase/community.sql)
  if (updates.route(req, res)) return;     // /version: oldest build allowed online, latest published
  if (req.url === "/health") {
    let players = 0;
    for (const s of servers.values()) players += s.players.size;
    const eac = protection.health();
    eac.openWorldIdentity = 1;
    const ok = eac.mode !== "required" || eac.ready;
    res.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok, eac, online: byUser.size, players, servers: servers.size, parties: parties.size, protocol: PROTOCOL,
                             content: odhash.info(), npcSearch: 1, phoneLines: 1, phoneChats: 1, campGear: 1, fieldKit: 1, walkieRequired: 1, phoneMedia: 1, fireworks: 2, phoneCalls: voice.enabled ? 1 : 0, radioChannels: voice.enabled ? 16 : 0, grenades: true, roadLayouts: 7, doorStyles: 8, doorMotions: 9, garageDoors: 1, ambientEffects: 1, shelvingStyles: 10, ...BUILD_FEATURES, createScaleMax: 1000, multiplayerRevision: 4, starterPiles: !!process.env.STARTER_ITEMS || process.env.DEMO_GUN_PARTS === "1", bedFixtures: 1, fieldGear: 1, animalRoam: 1, atomicTrades, motion:motion.metrics(), fairPlayRevision: 4, communityActivity: 1, officialSettings: 1, proofReady:proof.enabled, vpnReady:networks.available(), vpnPeerReady:!!sourceIP(req,checks), workshopStations: 2, workshopProps: 217, garageService: 3, natureVariants: 96, sharedHarvest: 1, houseBlueprints: HOUSES.length, vehicleSystems: 1, vehicleFleet: 4, vehicleStorage: 1, vehicleTowing: 1, fireSpread: 1, doorSensors: 1, movementEvents: 1, ...community.health() }));
    return;
  }
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("Courtyard multiplayer server. Connect with WebSocket at /ws\n");
});

const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 16384 });
const protection = createProtection({
  mode: process.env.EAC_MODE || "off", send, fail, identity:itchIdentity,
  verify: (user, steamId) => ownsLinkedPlaytest({ url: SUPABASE_URL, key: SUPABASE_KEY, secret: SUPABASE_SECRET }, user, steamId)
});

const num = (v, limit) => (Number.isFinite(v) ? Math.max(-limit, Math.min(limit, v)) : 0);
const int = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
const round = (v) => Math.round(v * 1000) / 1000;
const hash = (text) => crypto.createHash("sha256").update("courtyard:" + text).digest();

function cleanName(raw, fallback) {
  const name = String(raw || "").replace(/[^A-Za-z0-9_]/g, "").slice(0, 20);
  return name.length >= 3 ? name : fallback;
}

// Roles, highest first. Nobody acts on someone of the same or higher rank.
const RANK = { owner: 3, admin: 2, moderator: 1, player: 0 };
const cleanRole = (r) => (Object.hasOwn(RANK, r) ? r : "player");
const rank = (c) => RANK[c?.role] || 0;
const outranks = (a, b) => rank(a) > rank(b);
const ROLE_NAME = { owner: "Owner", admin: "Admin", moderator: "Moderator", player: "Player" };

// Display names: what other players see. Up to 24 characters, spaces allowed,
// no control characters or angle brackets (the game renders names as rich text).
function cleanDisplay(raw, fallback) {
  const name = String(raw || "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 24).trim();
  return name.length >= 1 ? name : fallback;
}

// Server titles: letters, numbers, spaces and a little punctuation, 3–32 characters.
function cleanTitle(raw) {
  const title = String(raw || "").replace(/[^A-Za-z0-9 _'!?.,&()#-]/g, "").replace(/\s+/g, " ").trim().slice(0, 32);
  return title.length >= 3 ? title : null;
}

function slug(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "world";
}

// Keep the original preset IDs and the three-part wardrobe encoding in StudioOutfit.cs.
function outfit(id, previous = 0) {
  return Number.isInteger(id) && ((id >= 0 && id < 388) ||
    (id >= 1000 && id < 1000 + 388 * 228 * 132)) ? id : previous;
}
function cleanState(m, prev = {}) {
  return {
    x: round(num(m.x, 5000)), y: round(num(m.y, 5000)), z: round(num(m.z, 5000)),
    vx: round(num(m.vx, 20)), vz: round(num(m.vz, 20)),
    h: round(num(m.h, 100000)), yw: round(num(m.yw, 100000)),
    mx: round(num(m.mx, 1.5)), my: round(num(m.my, 1.5)),
    f: int(m.f, 0, 127, 0), r: int(m.r, -1, 9, -1), o: outfit(m.o, prev.o ?? 0),
  };
}

// ---- Faces ----
// Each player's saved face look (the game's FaceLook.json: about 50 sliders in
// -1..1 plus expression sliders). Kept per player, relayed to the world, and
// sent to everyone who enters. Rebuilt from known fields only, so the relay
// never carries anything else.
const FACE_FIELDS = ("noseWidth noseBridge noseTipDepth jawWidth chinHeight gazeX gazeY chinForward lipCenter lipUpper lipLower " +
  "cornerLeft cornerRight nostrilLeft nostrilRight noseTip browLeft browRight cheekLeft cheekRight lidLeft lidRight upperTeeth " +
  "lowerTeeth pupilSize faceHeight faceWidth bothEyes eyeOpenLeft eyeOpenRight eyeWidth eyeWidthLeft eyeWidthRight earSpread " +
  "earHeight earTilt earSize earLeft earRight jawDrop lipPurse lashLeft lashRight archLeft archRight").split(" ");
const MOOD_FIELDS = "blink smile concern anger surprise squint jawOpen smirk browUp browLeft browRight mouthRound mouthWide idleLife".split(" ");
const faceNum = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.round(Math.max(-1, Math.min(1, v)) * 1000) / 1000 : 0);

function cleanFace(text) {
  if (typeof text !== "string" || text.length > 8192) return null;
  let raw;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== "object" || raw.version !== 1 || !raw.expression || typeof raw.expression !== "object") return null;
  const look = { version: 1 };
  for (const k of FACE_FIELDS) look[k] = faceNum(raw[k]);
  const mood = { autoBlink: raw.expression.autoBlink !== false };
  for (const k of MOOD_FIELDS) mood[k] = faceNum(raw.expression[k]);
  look.expression = mood;
  return JSON.stringify(look);
}

function faceChanged(client, text) {
  const look = cleanFace(text);
  if (!look) return;
  const now = Date.now();
  if (client.faceAt && now - client.faceAt < 500) return;   // the game sends at most one a second
  client.faceAt = now;
  if (look === client.face) return;
  client.face = look;
  if (client.room) broadcast(servers.get(client.room), { t: "face", id: client.id, netId: client.netId, look }, client);
}

function sendFaces(client, world) {
  for (const c of world.players.values())
    if (c !== client && c.face) send(client.ws, { t: "face", id: c.id, netId: c.netId, look: c.face });
  if (client.face) broadcast(world, { t: "face", id: client.id, netId: client.netId, look: client.face }, client);
}

// ---- Emotes ----
// The game's procedural emotes (dance, sit, cheer...). Wave, hands up and
// point ride in the movement state instead. An emote id is a short lowercase
// word, so new emotes need no server change. A looping one is kept per player
// and sent to whoever enters later; "" means stopped.
const EMOTE_ID = /^[a-z0-9_]{1,16}$/;

function emoted(client, m) {
  if (!client.room) return;
  if (typeof m.e !== "string") return;
  const e = m.e;
  if (e !== "" && !EMOTE_ID.test(e)) return;
  const now = Date.now();
  if (client.emoteAt && now - client.emoteAt < 200) return;   // a wheel pick or a /command, never a stream
  client.emoteAt = now;
  client.emote = e && m.l === true ? e : "";
  broadcast(servers.get(client.room), { t: "emote", id: client.id, netId: client.netId, e }, client);
}

function sendEmotes(client, world) {
  for (const c of world.players.values())
    if (c !== client && c.emote) send(client.ws, { t: "emote", id: c.id, netId: c.netId, e: c.emote });
}

function send(ws, obj) {
  // A map resync (including a quick round trip through a private draft)
  // can clear client FX before the next simulation tick.
  if ((obj.t === "world_reload" || obj.t === "placed_world" || obj.t === "world_reset") && ws.client)
    ws.client.fireWire = null;
  if (ws.readyState === ws.OPEN) sendText(ws, JSON.stringify(obj));
  if (TAPPED.has(obj.t) && !ws.client?.survival) progress.sent(ws.client, obj);   // XP for what the server accepted (progress.js)
}

// A client that stops reading (stalled connection) would otherwise buffer every
// movement frame until the ping sweep drops it. Keep one latest pose per
// sender and receiver. Discrete actions go out immediately.
const STATE_BACKLOG = 256 * 1024;
const motion=createMotionStream(sendText,STATE_BACKLOG);
setInterval(motion.flush,250).unref();

function broadcast(world, obj, except) {
  if (!world) return;
  const text = JSON.stringify(obj);

  if (TAPPED.has(obj.t) && !world.creative) progress.seen(world, obj);   // XP for what the server accepted (progress.js)
  for (const c of world.players.values()) {
    if (c === except || c.ws.readyState !== c.ws.OPEN) continue;
    if (motion.relay(world,c,obj,text)) continue;
    sendText(c.ws, text);
  }
}

// The same message to many clients: stringified once.
function sendAll(clients, obj, filter) {
  let text = null;
  for (const c of clients) {
    if (!c || (filter && !filter(c)) || c.ws.readyState !== c.ws.OPEN) continue;
    sendText(c.ws, text ??= JSON.stringify(obj));
  }
}

// Ask Supabase who owns the token. Works with both the new asymmetric
// signing keys and legacy JWT secrets, with no secret on this server.
async function verify(token) {
  if (typeof token !== "string" || token.length < 6 || token.length > 4096) return null;
  if (token.startsWith("guest:")) {
    if (!ALLOW_GUESTS) return null;
    const name = cleanName(token.slice(6), null);
    return name ? { id: "guest-" + crypto.randomUUID(), name, username: name, role: "player" } : null;
  }
  if (!SUPABASE_URL) return null;
  try {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_KEY, authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const user = await res.json();
    if (!user?.id) return null;
    if (isAnonymous(user)) return guestIdentity(user, cleanName);   // guest.js
    const fallback = (user.email || "Player").split("@")[0];
    let username = cleanName(user.user_metadata?.username, cleanName(fallback, "Player"));
    let display = user.user_metadata?.display_name;
    // The profiles table holds the unique username friends search for, and the display name.
    let rows = await rest(token, `profiles?id=eq.${encodeURIComponent(user.id)}&select=username,display_name,role`);
    // Before the roles upgrade of friends.sql the role column is missing: ask without it.
    if (!Array.isArray(rows)) rows = await rest(token, `profiles?id=eq.${encodeURIComponent(user.id)}&select=username,display_name`);
    let role = "player";
    if (Array.isArray(rows) && rows[0]?.username) {
      username = cleanName(rows[0].username, username);
      display = rows[0].display_name ?? display;
      role = cleanRole(rows[0].role);
    }
    // name is what everyone sees (tags, lists, notices); username is the unique handle.
    return { id: user.id, confirmed:!!user.email_confirmed_at, name: cleanDisplay(display, username), username, role };
  } catch (err) {
    console.warn("Supabase check failed:", err.message);
    return null;
  }
}

// Supabase REST as the player, so row-level security applies. Returns the
// parsed reply, or null when the call fails (for example before friends.sql ran).
async function rest(token, path, body) {
  if (!SUPABASE_URL || typeof token !== "string" || token.startsWith("guest:")) return null;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { apikey: SUPABASE_KEY, authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (err) {
    console.warn("Supabase call failed:", err.message);
    return null;
  }
}

// Like rest, but keeps Supabase's error message (from a raise in a function).
async function call(token, fn, body, strict = false) {
  if (!SUPABASE_URL || typeof token !== "string" || token.startsWith("guest:")) return { error: "Staff tools need an account." };
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: { apikey: SUPABASE_KEY, authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(8000),
    });
    const data = strict && res.ok
      ? (res.status === 204 && fn === "save_player_state" ? null : await res.json())
      : await res.json().catch(() => null);
    if (!res.ok) return { error: (data && (data.message || data.msg)) || `Supabase said ${res.status}.` };
    return { data };
  } catch (err) {
    return { error: "Could not reach Supabase." };
  }
}

function fail(ws, msg) {
  send(ws, { t: "error", msg });
  ws.close(4001, msg.slice(0, 120));
}

// ---------------- Servers ----------------

const cleanAccess = (m) => (ACCESS.includes(m?.access) ? m.access : m?.listed === false ? "private" : "public");

function newServer({ name, max, official = false, owner = null, ownerName = "", password = "", access = "public", pvp = false, map = "city", seed = null, id = null, drops = null }) {
  let key = id || (official ? slug(name) : crypto.randomBytes(3).toString("hex"));
  while (servers.has(key)) key = (official ? slug(name) + "-" : "") + crypto.randomBytes(3).toString("hex");
  const world = { id: key, name, max: Math.max(2, Math.min(ROOM_LIMIT, max || ROOM_LIMIT)), official, owner, ownerName, creator: owner,
                  secret: password ? hash(password) : null, listed: access === "public", access, pvp: !!pvp, map: cleanMap(map), seed: cleanSeed(seed) ?? DEFAULT_SEED, drops: drops || defaultDrops(), invited: new Map(), created: Date.now(), emptySince: Date.now(),
                  players: new Map(), banned: new Set(),
                  nextNet: 1,             // network ids, never reused while the server runs
                  ghosts: new Map(),      // user -> entity kept after a drop, for REJOIN_GRACE_MS
                  spawns: parseSpawns(SERVER_SPAWNS[key]).length ? parseSpawns(SERVER_SPAWNS[key]) : DEFAULT_SPAWNS };
  servers.set(key, world);
  listChanged();
  return world;
}

// Anti-cheat (anticheat.js). Bans also go to Supabase when SUPABASE_SECRET is set (Supabase/gameplay.sql).
async function secretRpc(fn, body) {
  if (!SUPABASE_URL || !SUPABASE_SECRET) return null;
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: "POST", headers: { apikey: SUPABASE_SECRET, authorization: `Bearer ${SUPABASE_SECRET}`, "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  return res.ok;
}
const ac = createAntiCheat({ byUser, send, correct: c => send(c.ws, { t:"spawn", reason:"teleport", entity:entity(c) }), notice: (u, msg) => notice(u, msg), rank, leaveServer: (c, why, reason) => leaveServer(c, why, reason),
                             kickOut: (c, msg) => { fail(c.ws, msg); goOffline(c); }, secretRpc });
const atomicBlueprints = process.env.ATOMIC_BLUEPRINTS === "1" && !HOSTING;
if (atomicBlueprints && (!SUPABASE_URL || !SUPABASE_SECRET))
  throw new Error("ATOMIC_BLUEPRINTS requires SUPABASE_URL and SUPABASE_SECRET on the main service");
const tradeMode = process.env.ATOMIC_TRADES;
if (tradeMode === "1" && (!SUPABASE_URL || !SUPABASE_SECRET))
  throw new Error("ATOMIC_TRADES requires the database service configuration");
const useGateway = tradeMode === "delegated" && !HOSTING;
let gatewayTrade;
const tradeRpc = useGateway
  ? (...args) => gatewayTrade(...args)
  : tradeMode === "1" ? secretCall : null;
const atomicTrades = !!tradeRpc;
const play = createPlay({
                          tradeRpc,
                          blueprintRpc: atomicBlueprints ? secretCall : null,
                          playerRpc: (token, fn, body) => call(token, fn, body, true),
                          vehicleBlast: (...args) => vehicles.blast(...args), changeTire: (...args) => vehicles.changeTire(...args), repairFromKit: (c, id) => vehicles.repairFromKit(c, id), servers, byUser, parties, partyOf, send, broadcast, notice: (u, msg) => notice(u, msg), rank, outranks,
                          leaveServer: (c, why, reason) => leaveServer(c, why, reason), rest: (t, p, b) => rest(t, p, b), ROLE_NAME, ac,
                          loaded: (c, saved) => quests.loaded(c, saved),
                          skyOf: (world) => sky.stateOf(world),   // fishing rolls by time of day and weather (fishing.js)
                          mayOpenDoor: (c, w, id) => apartments.mayOpenDoor(c, w, id), homeSpot: (c, w) => apartments.homeSpot(c, w),   // rented flats (apartments.js)
                          placed: () => placed });   // saved dropped items (drops.js)
// Quest rewards (paid once, into the anti-cheat ledger) and party quest progress (quests.js).
const quests = createQuests({ byUser, parties, partyOf, send, ac });
// Player-made visual scripts: placed objects, graph checks, events, rewards (scripts.js).
// Secret-key RPC that returns the result (placed objects). Throws when Supabase answers with an error.
async function secretCall(fn, body) {
  if (!SUPABASE_URL || !SUPABASE_SECRET) return null;
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: "POST", headers: { apikey: SUPABASE_SECRET, authorization: `Bearer ${SUPABASE_SECRET}`, "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`${fn}: ${res.status}`);
  return res.status === 204 ? null : res.json();
}
// Everything players place in a server (scripts, base pieces), kept across restarts (placed.js, Supabase/placed.sql).
// A player-hosted server without the secret key saves to files in DATA_DIR instead (dedicated.js).
const localStore = HOSTING && !(SUPABASE_URL && SUPABASE_SECRET) ? createLocalStore() : null;
const placed = createPlaced({ secretCall: localStore ? localStore.call : SUPABASE_URL && SUPABASE_SECRET ? secretCall : null, send, broadcast: (...a) => editBroadcast(...a), gameState: ["script", "ui", "fx", "anim"], hidden: ["apt", "voxel", "drop", ...LOADING_CATS] });   // rented flats stay private; voxel digging goes out as vox_world; saved ground items go out with play's world message; loading pictures download before joining (loading.js)
// Private editing in Create mode (drafts.js): a player's own copy of the placed
// objects until they publish. The Create mode modules below get editServers and
// editBroadcast so their messages land in the draft and live edits stay out of it.
const drafts = createDrafts({ servers, placed, send, sendText, mayImport: (c,w,kind) => content.mayImport(c,w,kind), rank: (c) => rank(c) });
const editServers = drafts.view(servers);
const editBroadcast = drafts.quiet(broadcast);
// Who may build, edit, edit the generated world, import, kick and manage on each server (perms.js).
const perms = createPerms({ placed, send, broadcast, rank, outranks, notice: (u, msg) => notice(u, msg), servers,
                            leaveServer: (c, why, reason) => leaveServer(c, why, reason) });
// Owners' changes to the generated city: moved, deleted and added objects (worldedit.js), in the placed store.
const worldEdit = createWorldEdit({ servers: editServers, send, broadcast: editBroadcast, placed, allows });   // drafts see their own edits
// Per-object art style looks from Create mode's Inspector (looks.js), cat "look" in the placed store.
const looks = createLooks({ servers: editServers, send, broadcast: editBroadcast, placed, allows });
const scripts = createScripts({ servers: editServers, send, broadcast: editBroadcast, rank, ac, placed });
const ui = createUI({ servers: editServers, send, broadcast: editBroadcast, rank, placed });   // player-made interfaces (ui.js)
// Base building: pieces, claims, doors, storage boxes, damage (build.js), kept in the same placed store.
// A destroyed box leaves its contents in a bag (play.js spawnBag, with the death bags of PR 5).
const build = createBuild({ servers: editServers, serve: play.serve, placed, send, broadcast: editBroadcast, rank, ac, exchange: play.craft, blueprint: play.blueprint, spawnBag: (w, at, name, items) => play.spawnBag(w, at, name, items),
                            weaponHit: (c, m, metres, what) => play.weaponHit(c, m, metres, what) });   // weapon damage on pieces (weapons.js)
// Rentable apartments: rent with shop coins, door keys, locker, furniture, respawn at home (apartments.js), kept in the placed store as private cat "apt".
const apartments = createApartments({ servers, placed, send, ac, partyOf, notice: (u, msg) => notice(u, msg), charge: (c, coins) => play.charge(c, coins) });
// Banks: accounts per player, deposit/withdraw cash, transfers (bank.js, supabase/bank.sql with the secret key; else a file on player-hosted servers).
const bank = createBank({ servers, byUser, send, ac, notice: (u, msg) => notice(u, msg),
                          store: SUPABASE_URL && SUPABASE_SECRET ? supabaseStore(secretCall) : memoryStore(HOSTING ? path.join(DATA_DIR, "bank.json") : null) });
const vehicles = createVehicles({ servers, send, broadcast, ac, rank, placed, partyOf, transferCargo: play.transferCargo, npcImpact: play.npcImpact, damage: (...a) => play.damage(...a) });   // seats, driving, run-overs (damage through play.js), placed vehicles kept in the placed store (vehicles.js)
const lockpicks = createLockpicks({ servers, send, ac, build, vehicles });
const prefabs = createPrefabs({ servers: editServers, send, broadcast: editBroadcast, rank, placed });   // prefab instances (prefabs.js)
// Custom content (models, pictures, sounds): downloaded before joining, and who may import it (content.js).
// Each server's own loading screen: layout, text, colours, pictures, music (loading.js).
const loading = createLoading({ servers, send, rank, placed, token: (c, w) => content.tokenFor(c, w) });
const content = createContent({ servers, send, rank, placed, finish: (c, w, m) => finishJoin(c, w, m),
                                mayView: (c, w) => mayFollow(c, w), loadingOf: (w) => loading.forManifest(w) });
const importRules = { mayImport: content.mayImport, importRefusal: content.refusal };
const imports = createImports({ servers: editServers, send, broadcast: editBroadcast, rank, placed, ...importRules });   // imported sounds (imports.js)
const models = createModels({ servers: editServers, send, broadcast: editBroadcast, rank, placed, checkMaterial, hasImage: (world, id) => hasImage(placed, world, id), ...importRules });   // player-made 3D models (models.js)
const materials = createMaterials({ servers: editServers, send, broadcast: editBroadcast, rank, placed, ...importRules });   // player materials, paint and images (materials.js)
// XP, levels, perks, lifetime stats and achievements, saved with the secret key (progress.js, Supabase/progression.sql).
const progress = createProgress({ servers, byUser, send, secretCall: SUPABASE_URL && SUPABASE_SECRET ? secretCall : null });
const mobile = createMobile({servers,byUser,charge:play.charge,send,notice,ac,blocks:(a,b)=>blocks(a,b),muted:u=>play.isMuted(u)});
const voice = createVoice({ servers, byUser, send, notice: (u, msg) => notice(u, msg), isMuted: (u) => play.isMuted(u), ac });   // proximity voice (voice.js)
const fx = createFX({ serve: play.serve, servers: editServers, send, broadcast: editBroadcast, rank, placed });   // Create mode lights, emitters and empties (fx.js)
const animals = createAnimalRoam({ servers, placed, send, backlog: STATE_BACKLOG });
setInterval(animals.tick,100).unref();
const terrain = createTerrain({ servers: editServers, send, broadcast: editBroadcast, rank, placed });   // player-shaped ground (terrain.js)
const fieldKit=createFieldKit({servers,send,broadcast,ac});
setInterval(fieldKit.tick,250).unref();
const voxel = createVoxel({ ac, servers, send, broadcast, placed, canUse:vehicles.mayRide, earthworks:process.env.VOXEL_EARTHWORKS === "1" || (!!localStore && process.env.VOXEL_EARTHWORKS !== "0") });
const harvest = createHarvest({ servers, send, ac, placed, voxel });
setInterval(harvest.tick, 1000).unref();
const components = createComponents({ servers: editServers, send, broadcast: editBroadcast, rank, ac, placed });   // components, tags and layers on placed objects (components.js)
const media = createMedia({ servers: editServers, send, broadcast: editBroadcast, rank, placed });   // player-made sounds and animations (media.js)
const community = createCommunity({ servers, byUser, rank, notice: (u, msg) => notice(u, msg), cleanTitle, info: (w) => info(w),
                                    roomLimit: ROOM_LIMIT, protocol: PROTOCOL });
const sky = createSky({ servers, send, broadcast, notice: (u, msg) => notice(u, msg), rank });   // day, night and weather (sky.js)
// Community creations: publish, browse, like, report, moderate (hub.js). A
// player-hosted server has no list of its own, so it doesn't serve one either.
const hubRpc = process.env.MASTER_URL ? null :
  supabaseRpc(SUPABASE_URL, SUPABASE_SECRET) ?? delegatedRpc(SUPABASE_URL, SUPABASE_KEY, process.env.COMMUNITY_GATE);
const hub = createHub({ rpc: hubRpc, verify, worlds: () => servers.values() });

for (const name of OFFICIAL) {
  const title = cleanTitle(name);
  if (!title) continue;
  if (!HOSTING) {
    const world = newServer({ name: title, max: ROOM_LIMIT, official: true, map: cleanMap(OFFICIAL_MAPS.get(title) ?? OFFICIAL_MAPS.get(name)) });
    // Separate private storage key, never registered as a playable world.
    // No draft, template, backup of placed objects or client can rewrite it.
    world.options = { name: title + " settings", placedKey: "settings:" + placed.keyOf(world) };
    world.settingsPending = true;
    world.waiting = new Set();
    Promise.all([placed.ready(world), placed.ready(world.options)]).then(() => {
      if (stopping) return;
      restoreOfficial(world);
      settleSeed(world, null);
      if (!world.invalidSettings) play.restoreDrops(world);
      world.settingsPending = false;
      for (const client of world.waiting) {
        const pending = client.pendingEntry;
        cancelEntry(client);
        if (!pending || pending.world !== world || client.room !== pending.from ||
            client.ws.readyState !== 1 || byUser.get(client.user) !== client) continue;
        const problem = enter(client, world, pending.m, { password: pending.m.password });
        if (problem) send(client.ws, { t: "join_failed", server: world.id, msg: problem });
      }
      listChanged();
    });
    continue;
  }
  // A player-hosted server's one world keeps the id it got on its first start
  // (HOST_WORLD_ID), so renaming it in the dashboard keeps its saves.
  const savedId = /^[a-z0-9_-]{1,40}$/.test(process.env.HOST_WORLD_ID || "") ? process.env.HOST_WORLD_ID : null;
  const world = newServer({ name: title, max: Number(process.env.HOST_MAX) || ROOM_LIMIT, official: true, password: process.env.HOST_PASSWORD || "",
                            pvp: process.env.HOST_PVP === "1", id: savedId, map: cleanMap(process.env.HOST_MAP), seed: process.env.HOST_SEED });
  if (!savedId) { try { saveSettings({ HOST_WORLD_ID: world.id }); } catch (e) { console.warn(`Could not save settings: ${e.message}`); } }
  placed.ready(world).then(() => { settleSeed(world, cleanSeed(process.env.HOST_SEED), true); play.restoreDrops(world); });   // the seed, then saved dropped items (drops.js)
}

// The dashboard acts as this built-in account (owner rank) when it kicks, bans
// or changes the sky, through the same modules as staff in game. What those
// modules send it lands in outbox (admin.js reads it).
const CONSOLE = { id: "console", user: "server-console", name: "Server", username: "server", role: "owner", authed: false, room: null,
                  friends: new Set(), blocked: new Set(), outbox: [] };
CONSOLE.ws = { OPEN: 1, readyState: 1, bufferedAmount: 0, client: CONSOLE,
               send: (text) => { try { CONSOLE.outbox.push(JSON.parse(text)); } catch {} if (CONSOLE.outbox.length > 50) CONSOLE.outbox.shift(); } };

// The dashboard (admin.js): on for player-hosted servers, and on the main server only with ADMIN_TOKEN.
const ADMIN_PORT = Number(process.env.ADMIN_PORT) || 0;
const admin = HOSTING || process.env.ADMIN_TOKEN ? createAdmin({
  servers, byUser, perms, sky, placed, play, loading, progress, community, local: localStore, info: (w) => info(w), broadcast, notice: (u, msg) => notice(u, msg),
  leaveServer: (c, why, reason) => leaveServer(c, why, reason), hash, cleanTitle, roomLimit: ROOM_LIMIT, protocol: PROTOCOL,
  shutdown: (msg, code) => shutdown(msg, code), CONSOLE, token: adminToken(), hosting: HOSTING,
}) : null;

// May this player download a server's content without joining (subscriptions,
// content.js)? The same people who could walk in: not banned, and the server is
// open, or they own it, run it or are staff. Password and invite-only servers
// stay closed to everyone else.
function joinRule(c,world) {
  return deviceRules(c,world);
}
function mayFollow(c, world) {
  if (joinRule(c,world)) return false;
  if (world.settingsPending) return false;
  if (world.banned.has(c.user) || (perms.banned(world, c.user) && world.owner !== c.user && rank(c) < 1)) return false;
  if ((world.options ? managesOfficial(c, world) : rank(c) >= 1) || world.owner === c.user || perms.isOwner(c, world)) return true;
  return world.access !== "invite" && !world.secret;
}

// What the list shows. `friends` counts the viewer's friends inside.
function info(world, viewer) {
  let friends = 0;
  const friendNames = [];
  if (viewer && viewer.friends.size) for (const c of world.players.values()) if (viewer.friends.has(c.user)) { friends++; if (friendNames.length < 3) friendNames.push(c.name); }
  return { id: world.id, name: world.name, manageOfficial: managesOfficial(viewer, world),
           ...rules(world), ruleVersion:1,
           settingsRev: world.settingsRev || 0, players: world.players.size, reserved: world.ghosts.size, rejoin: !!viewer && world.ghosts.has(viewer.user), max: world.max, official: world.official,
           owner: world.owner || "", ownerName: world.ownerName || "", locked: !!world.secret, listed: world.listed, access: world.access, creative: !!world.creative, studio: !!world.studio, testing: !!world.testing, pvp: world.pvp, map: world.map || "city", seed: world.seed || DEFAULT_SEED, friends, friendNames,
           drops: (world.drops || defaultDrops()).mode, dropMinutes: (world.drops || defaultDrops()).minutes,   // dropped items (drops.js)
           template: world.template || "", templateName: world.templateName || "",
           key: placed.keyOf(world) };   // what subscriptions remember (content.js)
}

function hasFriendIn(world, client) {
  if (!client.friends.size) return false;
  for (const c of world.players.values()) if (client.friends.has(c.user)) return true;
  return false;
}

// hosted: community.list(), passed in when sending to many clients at once.
function sendList(client, hosted = community.list()) {
  const list = [...servers.values()]
    .filter((w) => !w.settingsPending && (w.listed || w.id === client.room || managesOfficial(client, w) ||
      (!w.options && hasFriendIn(w, client)) || w.ghosts.has(client.user)))
    .map((w) => info(w, client))
    .sort((a, b) => (b.official - a.official) || (b.friends - a.friends) || (b.players - a.players) || a.name.localeCompare(b.name));
  list.push(...hosted);   // player-hosted servers, after this server's own
  send(client.ws, { t: "servers", servers: list, limit: ROOM_LIMIT });
}

// Players looking at the list get a fresh copy at most once a second.
function listChanged() {
  if (listTimer) return;
  listTimer = setTimeout(() => {
    listTimer = null;
    let hosted = null;
    for (const c of byUser.values()) if (c.authed && !c.room) sendList(c, hosted ??= community.list());
  }, 1000);
}

function sameSecret(world, password) {
  if (!world.secret) return true;
  if (typeof password !== "string" || password.length === 0 || password.length > 64) return false;
  return crypto.timingSafeEqual(world.secret, hash(password));
}

// ---------------- Spawning and identity ----------------
// Every player in a world is an entity with a server-given netId. Clients key
// remote players by it; it never comes from a client.

function entity(c, extra = {}) {
  return { netId: c.netId, id: c.id, user: c.user, name: c.name, username: c.username, role: c.role,
           ...(c.guest && { guest: true }), party: partyOf.get(c.user) || "", ...standingState(c.state), ...extra };
}

function ghostEntity(g) {
  return { netId: g.netId, id: g.id, user: g.user, name: g.name, username: g.username, role: g.role,
           ...(g.guest && { guest: true }), party: partyOf.get(g.user) || "", ...g.state, away: true };
}

const distance2 = (a, b) => (a.x - b.x) ** 2 + (a.z - b.z) ** 2;

// The spawn point farthest from everyone already there, with a small random
// offset. Party members arriving with their leader spawn next to the leader.
function pickSpawn(world, client, { nearParty = true } = {}) {
  const others = [...world.players.values()].filter((c) => c !== client && c.state).map((c) => c.state)
    .concat([...world.ghosts.values()].map((g) => g.state));
  const party = nearParty ? parties.get(partyOf.get(client.user)) : null;
  const leader = party && party.leader !== client.user ? byUser.get(party.leader) : null;
  if (leader && leader.room === world.id && leader.state) {
    const a = Math.random() * Math.PI * 2;
    return { x: round(leader.state.x + Math.sin(a) * 1.5), y: leader.state.y, z: round(leader.state.z + Math.cos(a) * 1.5), h: leader.state.h, near: "leader" };
  }
  let best = world.spawns[0] || { x: 0, y: 0, z: 0, h: 0 }, bestGap = -1;
  for (const p of world.spawns) {
    const gap = others.length ? Math.min(...others.map((o) => distance2(p, o))) : Math.random();
    if (gap > bestGap) { best = p; bestGap = gap; }
  }
  const a = Math.random() * Math.PI * 2, r = Math.random() * 0.75;
  return { x: round(best.x + Math.sin(a) * r), y: best.y, z: round(best.z + Math.cos(a) * r), h: best.h };
}

function placeAt(client, spot, m = {}) {
  client.state = cleanState({ ...m, x: spot.x, y: spot.y, z: spot.z, h: spot.h, vx: 0, vz: 0, mx: 0, my: 0, f: 0, r: -1 }, client.state || {});
}

// A dropped player's body goes for good: grace over, or they went elsewhere.
function despawnGhost(world, user, reason) {
  const g = world?.ghosts.get(user);
  if (!g) return;
  clearTimeout(g.timer);
  world.ghosts.delete(user);
  broadcast(world, { t: "despawn", netId: g.netId, id: g.id, reason });
  broadcast(world, { t: "leave", id: g.id });   // older games
}

// m.at picks the place: "spawn" (default), "bed" (their sleeping bag) or
// "party" (next to a party member who is up). Too soon after a knockout, the
// respawn waits until the short death time is over.
function respawn(client, m = {}) {
  const world = servers.get(client.room);
  if (!world) return;
  const wait = play.respawnWait(client);
  if (wait > 0) {
    clearTimeout(client.respawnTimer);
    client.respawnTimer = setTimeout(() => { if (client.room === world.id) respawn(client, m); }, wait + 20);
    return;
  }
  const now = Date.now();
  if (now - (client.respawnAt || 0) < RESPAWN_MS) return;
  client.respawnAt = now;
  lockpicks.left(client);
  vehicles.left(client, world);   // out of any seat (vehicles.js)
  play.teleported(client);
  placeAt(client, play.respawnSpot(client, world, m) || pickSpawn(world, client, { nearParty: false }), { o: client.state?.o });
  broadcast(world, { t: "spawn", reason: "respawn", entity: entity(client) });   // the player too: everyone sees the same place
  play.respawned(client);
}

// A client may join immediately after the lobby handshake on a cold start.
// Hold one intent per connection until the real access policy has loaded.
function cancelEntry(client) {
  const pending = client.pendingEntry;
  if (!pending) return;
  pending.world.waiting.delete(client);
  clearTimeout(pending.timer);
  client.pendingEntry = null;
}

// Puts a signed-in player into a world. Returns an error message, or null.
function enter(client, world, m, { password, skipChecks = false, preloaded = false } = {}) {
  cancelEntry(client);
  if (!world) return "That server is no longer running.";
  if (client.room === world.id) return null;
  if (world.studio && (client.guest || !client.studioProtocol)) return "Sign in and update your game to join shared Create Mode.";
  if (world.creative && !client.creativeProtocol) return "Update your game to join a Creative server.";
  if ((world.creative || client.survival) && client.blueprintBusy) return "Wait for your house purchase to finish.";
  if (world.settingsPending) {
    client.contentPending = null;
    world.waiting.add(client);
    const timer = setTimeout(() => {
      cancelEntry(client);
      send(client.ws, { t: "join_failed", server: world.id, msg: "Server settings are still loading. Try again shortly." });
    }, 12000);
    client.pendingEntry = { world, from: client.room, m: { ...m }, timer };
    return null;
  }
  if (world.placedRetrying) return "This world's saved objects are still loading. Try again shortly.";
  // Recheck after content download and on all invitation, party and reconnect routes.
  const requirement=joinRule(client,world);
  if(requirement)return requirement;
  if (!skipChecks) {
    if (world.banned.has(client.user)) return "You were removed from that server.";
    if (perms.banned(world, client.user) && world.owner !== client.user && rank(client) < 1) return "You are banned from that server.";
    if (fullFor(world, client.user)) return "That server is full.";
    const until = world.invited.get(client.user);
    const invited = world.ghosts.has(client.user) || client.pass === world.id || (until && until > Date.now());   // following the party leader, or invited
    const free = invited || world.owner === client.user || (world.options ? managesOfficial(client, world) : rank(client) >= 1);
    if (world.access === "invite" && !free) return "That server is invite only. Ask someone inside to invite you.";
    if (!invited && world.owner !== client.user && !sameSecret(world, password)) return world.secret && password ? "Wrong password." : "That server needs a password.";
  }
  // Games that preload (hello cv) download the server's content first; finishJoin() comes back here (content.js).
  if (!preloaded && content.hold(client, world, m)) return null;
  world.invited.delete(client.user);
  leaveServer(client, null, "left");
  for (const w of servers.values()) if (w !== world) despawnGhost(w, client.user, "left");
  client.pass = null;
  client.room = world.id;
  // Back within the grace: same netId, same place. Otherwise a new netId at a spawn point.
  const ghost = world.ghosts.get(client.user);
  let reason = "join";
  if (ghost) {
    clearTimeout(ghost.timer);
    world.ghosts.delete(client.user);
    client.netId = ghost.netId;
    client.state = { ...ghost.state, o: outfit(m?.o, ghost.state.o) };
    reason = "rejoin";
  } else {
    client.netId = world.nextNet++;
    client.state = null;
    placeAt(client, pickSpawn(world, client), m || {});
  }
  client.radioChannel = 0;
  world.players.set(client.id, client);
  recordPlay(hubRpc, world, client, reason);
  client.enteredAt = Date.now();
  world.emptySince = 0;
  const snapshot = [...world.players.values()].filter((c) => c !== client).map((c) => entity(c))
    .concat([...world.ghosts.values()].map(ghostEntity));
  const spawn = { x: client.state.x, y: client.state.y, z: client.state.z, h: client.state.h };
  send(client.ws, { t: "welcome", fieldGear: client.fieldGear ? 1 : 0, animalRoam: client.fieldGear ? 1 : 0, garageService: 3, npcSearch: 1, linePrice, phoneNumber:client.phoneNumber, phoneChats:1, campGear:1, fieldKit:1, phoneMedia:1, fireworks:2, phoneCalls: voice.enabled ? 1 : 0, radioChannels: voice.enabled ? 16 : 0, vehicleSystems: 1, vehicleFleet: 4, vehicleStorage: 1, vehicleTowing: 1, id: client.id, yourNetId: client.netId, user: client.user, name: client.name, username: client.username, role: client.role,
                    guest: !!client.guest, map: world.map || "city", seed: world.seed || DEFAULT_SEED, spawn, snapshot, players: snapshot, partyLimit: PARTY_LIMIT, server: info(world, client) });
  vehicles.entered(client, world);   // veh_all (vehicles.js)
  play.entered(client, world);   // world items, chests, chat history, health (play.js)
  sky.entered(client, world);    // time of day and weather (sky.js)
  perms.entered(client, world);  // what this player may do here (perms.js)
  loading.entered(client, world);  // the server's loading screen, for respawns and teleports (loading.js)
  perms.roster(world);           // managers see who's online
  sendFaces(client, world);
  client.emote = "";   // a new world: standing
  sendEmotes(client, world);
  broadcast(world, { t: "spawn", reason, entity: entity(client) }, client);
  if (reason === "join") broadcast(world, { t: "join", id: client.id, user: client.user, name: client.name, username: client.username, role: client.role, ...client.state }, client);   // older games
  console.log(`${client.name} joined ${world.name} (${world.players.size})`);
  // A player-hosted server's message of the day (dashboard, HOST_MOTD).
  if (HOSTING && world.official && reason === "join" && process.env.HOST_MOTD) notice(client.user, process.env.HOST_MOTD);
  bringParty(client, world);
  listChanged();
  tellFriendsOf(client);
  sendPresence(client);
  updateParty(client.user);
  return null;
}

// The download before joining is done (content.js): the checks that can change
// while it ran are made again, then the player enters.
function finishJoin(client, world, m) {
  if (stopping || byUser.get(client.user) !== client || client.ws.readyState !== 1) return;
  let problem = !servers.has(world.id) ? "That server is no longer running."
    : world.banned.has(client.user) || (perms.banned(world, client.user) && world.owner !== client.user && rank(client) < 1) ? "You were removed from that server."
    : fullFor(world, client.user) && client.room !== world.id ? "That server is full." : null;
  if (!problem) problem = enter(client, world, m, { skipChecks: !world.options, preloaded: true });
  if (!problem) return;
  if (community.hosting) return fail(client.ws, problem);
  send(client.ws, { t: "join_failed", server: world.id, msg: problem });
}

// Takes a player out of their world. `why` (when given) is told to them and
// returns them to the list; null means they are moving or disconnecting.
// `reason` goes to the others in the despawn: left, kicked, closed, replaced,
// disconnected or timeout. A drop (disconnected, timeout) keeps the body for
// REJOIN_GRACE_MS so a reconnect comes back as the same entity.
function leaveServer(client, why, reason = why === null ? "disconnected" : "left") {
  fieldKit.leave(client,servers.get(client.room));
  voice.leave(client);
  lockpicks.left(client);
  cancelEntry(client);
  client.upload = null;
  drafts.detach(client);   // a private draft waits for them (drafts.js)
  const world = servers.get(client.room);
  client.room = null;
  if (world && world.players.get(client.id) === client) {
    motion.leave(client);
    world.players.delete(client.id);
    harvest.leave(client);
    play.left(client, world);
    vehicles.left(client, world);   // frees the seat, veh_exit (vehicles.js)
    if ((reason === "disconnected" || reason === "timeout") && client.user && client.state) {
      const g = { netId: client.netId, id: client.id, user: client.user, name: client.name, username: client.username, role: client.role, guest: !!client.guest, state: { ...client.state, vx: 0, vz: 0, mx: 0, my: 0, f: client.state.f & 96, r: -1 } };
      delete g.state.va;
      delete g.state.cover;
      g.timer = setTimeout(() => despawnGhost(world, g.user, reason), REJOIN_GRACE_MS);
      world.ghosts.set(client.user, g);
      broadcast(world, { t: "away", netId: client.netId, id: client.id });
    } else {
      broadcast(world, { t: "despawn", netId: client.netId, id: client.id, reason });
      broadcast(world, { t: "leave", id: client.id });   // older games
    }
    console.log(`${client.name} left ${world.name} (${world.players.size})`);
    perms.roster(world);
    if (world.players.size === 0) world.emptySince = Date.now();
    else if (world.owner === client.user) {
      // The longest-staying player looks after the server now.
      const next = world.players.values().next().value;
      world.owner = next.user;
      world.ownerName = next.name;
      refreshRoom(world);
      notice(next.user, "You now own this server.");
    }
    listChanged();
  }
  if (why !== null && client.ws.readyState === client.ws.OPEN) {
    send(client.ws, { t: "left", msg: why || "" });
    sendList(client);
    tellFriendsOf(client);
    sendPresence(client);
    updateParty(client.user);
  }
}

function closeServer(world, why) {
  for (const c of [...world.players.values()]) leaveServer(c, why, "closed");
  for (const g of world.ghosts.values()) clearTimeout(g.timer);
  world.ghosts.clear();
  servers.delete(world.id);
  drafts.closed(world);
  play.closed(world);
  vehicles.closed(world);
  listChanged();
  console.log(`Closed ${world.name}`);
}

// Once a world's saves are loaded: a world that already has a seed keeps it (its
// edits and objects belong to that city); a new world saves the one it was made
// with. force (the dashboard's HOST_SEED) replaces the saved seed on purpose.
function settleSeed(world, chosen, force = false) {
  const saved = cleanSeed(placed.meta(world, "seed"));
  const seed = force && chosen ? chosen : saved ?? world.seed;
  if (saved !== seed) placed.meta(world, "seed", seed);
  if (world.seed === seed) return;
  world.seed = seed;
  broadcast(world, { t: "world_seed", seed });   // anyone who got in before the saves loaded
  refreshRoom(world);
}

function createStudio(client, m) {
  const party = parties.get(partyOf.get(client.user));
  const reject = msg => send(client.ws, {t:"join_failed", server:"new", msg});
  if (!client.authed || client.guest || !client.studioProtocol || !client.creativeProtocol)
    return reject("Sign in with a current game to build together.");
  if (client.room || party && party.leader !== client.user) return reject("Have your party leader start the session from the menu.");
  const name = cleanTitle(m.name);
  if (!name) return reject("Choose a project name of 3 to 32 characters.");
  for (const w of servers.values())
    if (w.studio && w.creator === client.user && w.name.toLowerCase() === name.toLowerCase() && w.players.size)
      return reject("That project is already open. Join the existing session.");
  return createServer(client, {name, access:"invite", max:8, creative:true, pvp:false, map:"flat"}, true);
}

function setStudioPhase(client, m) {
  const w = servers.get(client.room);
  if (!w?.studio || m.server !== w.id || typeof m.testing !== "boolean" || !w.players.has(client.id)) return;
  if (w.owner !== client.user) return notice(client.user,"Only the host can switch between building and playtesting.");
  if (w.testing === m.testing) return;
  if (Date.now() - (w.phaseAt || 0) < 400) return notice(client.user,"Wait a moment before changing modes again.");
  w.phaseAt = Date.now();
  w.testing = m.testing;
  refreshRoom(w);
}

function createServer(client, m, studio = false) {
  cancelEntry(client);
  if (!client.authed) return;
  const selected=rules(m);
  if(!selected)return notice(client.user,"Check your server entry requirements.");
  const issue=deviceRules(client,selected);
  if(issue)return notice(client.user,issue);
  if (client.guest) return notice(client.user, GUEST_TEXT.host);
  const now = Date.now();
  if (now - (client.createdAt || 0) < 10_000) return notice(client.user, "Wait a few seconds before making another server.");
  const name = cleanTitle(m.name);
  if (!name) return notice(client.user, "Server names need 3–32 letters or numbers.");
  if (servers.size >= SERVER_LIMIT) return notice(client.user, "There are too many servers right now. Join one instead.");
  const password = typeof m.password === "string" ? m.password.slice(0, 64) : "";
  // One server per player: making a new one closes your old one.
  for (const w of servers.values()) if (!w.official && w.owner === client.user && w.players.size === 0) closeServer(w, "");
  client.createdAt = now;
  const world = newServer({ name, max: int(m.max, 2, ROOM_LIMIT, 8), owner: client.user, ownerName: client.name,
                            password, access: cleanAccess(m), pvp: m.pvp === true, map: cleanMap(m.map), seed: m.seed, drops: cleanDrops(m) });
  world.creative = client.creativeProtocol && m.creative === true;
  if (studio) {
    world.studio = true;
    world.testing = false;
    world.placedKey = "studio:" + client.user + ":" + name.toLowerCase();
  }
  Object.assign(world,selected);
  const chosen = cleanSeed(m.seed);
  // Made from a published server template (hub.js): the list shows which one. The owner's game builds it.
  if (typeof m.template === "string" && /^c[0-9a-f]{12}$/.test(m.template)) {
    world.template = m.template;
    world.templateName = cleanTitle(m.templateName) || "";
  }
  // Saved objects, world edits, permissions and the seed of a server made before
  // under this name load first, so the owner arrives in the right world.
  const previousRoom = client.room;
  placed.ready(world, client).then(() => {
    if (stopping || servers.get(world.id) !== world) return;
    settleSeed(world, chosen);
    play.restoreDrops(world);   // saved dropped items (drops.js)
    if (chosen && chosen !== world.seed) notice(client.user, `This world already has seed ${world.seed}, so it keeps it (its saves belong to that city). Use a new name for a new seed.`);
    if (byUser.get(client.user) !== client || client.room !== previousRoom || client.ws.readyState !== 1) return;
    const problem = enter(client, world, m, { skipChecks: true });
    if (problem) notice(client.user, problem);
  });
}

function joinServer(client, m) {
  if (!client.authed) return;
  const id = typeof m.server === "string" ? m.server.trim().toLowerCase().slice(0, 40) : "";
  if (id.startsWith("c-")) return send(client.ws, { t: "join_failed", server: id, msg: "Update your game to join player-hosted servers." });
  const problem = enter(client, servers.get(id), m, { password: m.password });
  if (problem) send(client.ws, { t: "join_failed", server: id, msg: problem });
}

// ---------------- Matchmaking ----------------
// "Find match" (and the older Quick join) puts the player, and their party when
// they lead one, into the best open public server: one with room for everyone,
// friends inside first, then the fullest. When none fits a new matchmaking
// server opens; when the server limit is reached the player waits in a queue
// that is retried every few seconds until they cancel.
const matchQueue = new Map();   // user -> { client, m, since }
let matchCount = 0;

function matchGroup(client) {
  const party = parties.get(partyOf.get(client.user));
  if (!party) return [client];
  return [...party.members.keys()].map((u) => byUser.get(u)).filter((c) => c?.authed);
}

function matchFor(client) {
  const group = matchGroup(client);
  const users = new Set(group.map((c) => c.user));
  const open = [...servers.values()].filter((w) => !w.settingsPending && w.access === "public" && !w.secret && occupancy(w) + group.filter((c) => c.room !== w.id && !w.ghosts.has(c.user)).length <= w.max
                                                  && !group.some((c) => w.banned.has(c.user) || joinRule(c,w)));
  const score = (w) => {
    let friends = 0;
    for (const c of w.players.values()) if (!users.has(c.user) && group.some((g) => g.friends.has(c.user))) friends++;
    return friends * 1000 + w.players.size;
  };
  open.sort((a, b) => score(b) - score(a));
  if (open[0]) return open[0];
  if (servers.size >= SERVER_LIMIT) return null;
  return newServer({ name: `Match ${++matchCount}`, max: Math.max(MATCH_SIZE, group.length), ownerName: "Matchmaking" });
}

function findMatch(client, m) {
  cancelEntry(client);
  if (!client.authed) return;
  const party = parties.get(partyOf.get(client.user));
  if (party && party.leader !== client.user) return notice(client.user, "Only your party leader can search for a match.");
  const world = matchFor(client);
  if (!world) {
    matchQueue.set(client.user, { client, m, since: matchQueue.get(client.user)?.since || Date.now() });
    return send(client.ws, { t: "match", state: "waiting", position: [...matchQueue.keys()].indexOf(client.user) + 1 });
  }
  matchQueue.delete(client.user);
  send(client.ws, { t: "match", state: "found", server: world.id, name: world.name });
  const problem = enter(client, world, m);
  if (problem) send(client.ws, { t: "join_failed", server: world.id, msg: problem });
}

function cancelMatch(client) {
  if (matchQueue.delete(client.user)) send(client.ws, { t: "match", state: "cancelled" });
}

setInterval(() => {
  for (const [user, q] of [...matchQueue]) {
    if (!q.client.authed || byUser.get(user) !== q.client || q.client.room) { matchQueue.delete(user); continue; }
    findMatch(q.client, q.m);
  }
}, 3000);

setInterval(() => {
  const now=Date.now();
  for(const world of servers.values()) vehicles.parkedLeaks(world,now);
},1000).unref();

// ---------------- Server invites and settings ----------------

// Anyone inside a server can invite a player who is online: an online friend,
// or someone from the same server's party. The invite skips the password and
// the invite-only rule for ten minutes.
function serverInvite(client, to) {
  const world = servers.get(client.room);
  if (!world) return notice(client.user, "Join a server first.");
  const target = typeof to === "string" ? byUser.get(to) : null;
  if (!target?.authed || target === client) return notice(client.user, "That player is not online.");
  if (world.players.has(target.id)) return notice(client.user, `${target.name} is already here.`);
  const partyMate = partyOf.get(client.user) && partyOf.get(client.user) === partyOf.get(target.user);
  const friends = client.friends.has(target.user) && target.friends.has(client.user);
  if (!friends && !partyMate && world.owner !== client.user && rank(client) < 1) return notice(client.user, "You can invite your friends and party.");
  if (world.banned.has(target.user)) return notice(client.user, `${target.name} was removed from this server.`);
  const now = Date.now();
  for (const [u, until] of world.invited) if (until < now) world.invited.delete(u);
  if (world.invited.size >= 50) return notice(client.user, "Too many invites are waiting. Try again later.");
  world.invited.set(target.user, now + SERVER_INVITE_MS);
  send(target.ws, { t: "server_invite", server: world.id, name: world.name, from: client.user, fromName: client.name,
                    access: world.access, seconds: SERVER_INVITE_MS / 1000 });
  notice(client.user, `Invited ${target.name} to ${world.name}.`);
}

// Only configured official worlds opt in. A player-hosted dedicated server
// continues to use its own dashboard. Never grant rights based on a display name.
function managesOfficial(client, world) {
  return !!(world.options && client?.authed && !client.guest && rank(client) >= 2);
}

function refreshRoom(world) {
  for (const peer of world.players.values()) send(peer.ws, { t: "server", server: info(world, peer) });
}

function validSettings(s) {
  return s && !!rules(s) && typeof s.name === "string" && cleanTitle(s.name) === s.name &&
    Number.isInteger(s.max) && s.max >= 2 && s.max <= 10000 &&
    ACCESS.includes(s.access) && typeof s.pvp === "boolean" &&
    DROP_MODES.includes(s.drops) && Number.isInteger(s.dropMinutes) &&
    s.dropMinutes >= MIN_MINUTES && s.dropMinutes <= MAX_MINUTES &&
    Number.isInteger(s.rev) && s.rev >= 0 && s.rev < 2147483647;
}

function applyOfficial(w, s, live) {
  Object.assign(w,rules(s));
  w.name = s.name;
  w.max = Math.min(s.max, ROOM_LIMIT);
  w.access = s.access;
  w.listed = s.access === "public";
  w.settingsRev = s.rev;
  const changed = s.pvp !== w.pvp;
  w.pvp = s.pvp;
  if (!live) { w.drops = cleanDrops(s); return; }
  if (changed) broadcast(w, { t: "pvp", pvp: s.pvp });
  const was = play.drops(w);
  if (was.mode !== s.drops || was.minutes !== s.dropMinutes) play.setDrops(w, cleanDrops(s));
}

function restoreOfficial(w) {
  w.settingsRev = 0;
  const row = placed.get(w.options, "m:official.settings");
  if (!row) return;
  let s;
  try { s = JSON.parse(row.data); } catch {}
  if (row.cat === "roomconfig" && row.kind === "official" && validSettings(s)) return applyOfficial(w, s, false);
  // Never make a previously private world public on a damaged read.
  w.access = "invite"; w.listed = false; w.invalidSettings = true;
  console.error("Invalid official settings for " + w.id + ". Restricted access pending review.");
}

async function editOfficial(c, w, m) {
  const reject = msg => {
    notice(c.user, msg);
    send(c.ws, { t: "server", server: info(w, c) });
  };
  if (!managesOfficial(c, w)) return reject("Only the game owner or an admin can change official server settings.");
  if (w.settingsPending || m.server !== w.id || m.rev !== w.settingsRev)
    return reject("The settings have changed. Reopen Server settings and try again.");
  if (m.password !== undefined) return reject("Use invite-only access for an official server.");
  const s = { name: m.name, max: m.max, access: m.access, pvp: m.pvp, drops: m.drops, dropMinutes: m.dropMinutes, rev: m.rev + 1 };
  const selected=rules(m,w);
  if(!selected)return reject("Check your entry requirements.");
  const issue=deviceRules(c,selected);
  if(issue)return reject(issue);
  Object.assign(s,selected);
  if (!validSettings(s) || s.max > ROOM_LIMIT) return reject("Check the name, player limit and drop settings.");
  if (s.max < occupancy(w)) return reject("Allow at least " + occupancy(w) + " slots for players and reconnects.");
  if (w.access !== s.access) {
    w.invited.clear();
    for (const peer of byUser.values()) {
      if (peer.pass === w.id) peer.pass = null;
      if (peer.contentPending?.target === w) {
        peer.contentPending = null;
        send(peer.ws, { t: "join_failed", server: w.id, msg: "Server access changed. Please join again." });
      }
    }
  }
  applyOfficial(w, s, true);
  const repair = w.invalidSettings;
  w.invalidSettings = false;
  if (repair) play.restoreDrops(w);
  placed.put(w.options, { id: "m:official.settings", cat: "roomconfig", kind: "official", data: JSON.stringify(s) });
  refreshRoom(w);
  listChanged();
  if (!SUPABASE_URL || !SUPABASE_SECRET) return notice(c.user, "Settings applied for this session. Persistent storage is offline.");
  const saved = await placed.flushWorld(w.options, 2);
  if (byUser.get(c.user) !== c || c.room !== w.id || w.settingsRev !== s.rev) return;
  notice(c.user, saved ? "Server settings saved." : "Settings applied. Storage is retrying the save.");
}

// The owner changes who can join, the password, the size, the name, PvP or what happens to dropped items.
function serverSettings(client, m) {
  const world = servers.get(client.room);
  if (!world) return;
  if (world.studio) return notice(client.user,"Shared projects stay invite only.");
  if (world.options) return editOfficial(client, world, m);
  if (m.server !== undefined && m.server !== world.id) return;
  if ((world.owner !== client.user && world.creator !== client.user && rank(client) < 2) || world.official) return;
  const selected=rules(m,world);
  if(!selected)return notice(client.user,"Check your entry requirements.");
  const issue=deviceRules(client,selected);
  if(issue)return notice(client.user,issue);
  Object.assign(world,selected);
  if (ACCESS.includes(m.access)) { world.access = m.access; world.listed = m.access === "public"; }
  if (typeof m.password === "string") world.secret = m.password ? hash(m.password.slice(0, 64)) : null;
  if (Number.isInteger(m.max)) world.max = Math.max(occupancy(world), 2, Math.min(ROOM_LIMIT, m.max));
  const title = m.name === undefined ? null : cleanTitle(m.name);
  if (title) world.name = title;
  if (typeof m.pvp === "boolean" && m.pvp !== world.pvp) { world.pvp = m.pvp; broadcast(world, { t: "pvp", pvp: world.pvp }); }   // combat (play.js)
  if (m.drops !== undefined || m.dropMinutes !== undefined) play.setDrops(world, cleanDrops(m, play.drops(world)));   // dropped items (drops.js)
  refreshRoom(world);
  listChanged();
}

// A server's owner can remove players who don't outrank them; staff can
// remove anyone they outrank, from any server.
function kickPlayer(client, targetId) {
  const world = servers.get(client.room);
  if (!world) return;
  const target = world.players.get(String(targetId || ""));
  if (!target || target === client) return;
  const owner = (world.owner === client.user || perms.has(client, world, "kick")) && !outranks(target, client) && target.user !== world.owner && target.user !== world.creator;
  const staff = rank(client) >= 1 && outranks(client, target);
  if (!owner && !staff) return notice(client.user, `You cannot remove ${target.name}.`);
  world.banned.add(target.user);
  leaveServer(target, `${client.name} removed you from ${world.name}.`, "kicked");
  notice(client.user, `Removed ${target.name}.`);
}

// The owner closes their own server; staff can close any player server, from
// inside it or from the list (m.server). Official servers stay up.
function shutServer(client, serverId) {
  const world = servers.get(typeof serverId === "string" && serverId ? serverId : client.room);
  if (!world) return;
  if (world.official) return notice(client.user, "Official servers cannot be closed.");
  if (world.owner !== client.user && rank(client) < 1) return;
  closeServer(world, `${client.name} closed ${world.name}.`);
  if (client.room !== null && client.room !== world.id) notice(client.user, `Closed ${world.name}.`);
}

// ---------------- Staff ----------------

function banText(reason, until) {
  const when = until ? ` until ${new Date(until).toUTCString().replace(" GMT", " UTC")}` : "";
  return `You are banned${when}.${reason ? " Reason: " + reason : ""}`;
}

const staffText = (raw, max) => String(raw || "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, max);

// Sends a player in any server back to the list.
function staffKick(client, to, reason) {
  if (rank(client) < 1) return;
  const target = typeof to === "string" ? byUser.get(to) : null;
  if (!target?.authed) return notice(client.user, "That player is not online.");
  if (!outranks(client, target)) return notice(client.user, `${target.name} has the same or a higher role than you.`);
  if (!target.room) return notice(client.user, `${target.name} is not in a server.`);
  const world = servers.get(target.room);
  world?.banned.add(target.user);
  const why = staffText(reason, 120);
  leaveServer(target, `${ROLE_NAME[client.role]} ${client.name} removed you from ${world?.name || "the server"}.${why ? " Reason: " + why : ""}`, "kicked");
  notice(client.user, `Removed ${target.name}.`);
}

// Moves a player in the staff member's server: themselves, or someone they
// outrank, to another player there (m.to) or to a point (m.x, m.y, m.z).
// Everyone, the moved player included, gets the new place in a "spawn".
function staffTp(client, m) {
  if (rank(client) < 1) return notice(client.user, "Only staff can teleport.");
  const world = servers.get(client.room);
  if (!world) return notice(client.user, "Join a server first.");
  const now = Date.now();
  if (now - (client.tpAt || 0) < 500) return;
  client.tpAt = now;
  const target = typeof m.who === "string" && m.who ? byUser.get(m.who) : client;
  if (!target?.authed || target.room !== world.id) return notice(client.user, "That player is not in this server.");
  if (target !== client && !outranks(client, target)) return notice(client.user, `${target.name} has the same or a higher role than you.`);
  let spot, where;
  if (typeof m.to === "string" && m.to) {
    const dest = byUser.get(m.to);
    if (!dest?.authed || dest.room !== world.id || !dest.state) return notice(client.user, "That player is not in this server.");
    if (dest === target) return;
    const h = Number.isFinite(dest.state.h) ? dest.state.h : 0;
    const a = (h * Math.PI) / 180;   // headings are in degrees
    spot = { x: round(dest.state.x - Math.sin(a) * 1.2), y: dest.state.y, z: round(dest.state.z - Math.cos(a) * 1.2), h };   // just behind them
    where = dest.name;
  } else if ([m.x, m.y, m.z].every(Number.isFinite)) {
    spot = { x: round(num(m.x, 100000)), y: round(num(m.y, 5000)), z: round(num(m.z, 100000)), h: target.state?.h ?? 0 };
    where = `${Math.round(spot.x)} ${Math.round(spot.y)} ${Math.round(spot.z)}`;
  } else return notice(client.user, "Say who or where to teleport to.");
  ac.teleported(target);
  placeAt(target, spot, { o: target.state?.o });
  broadcast(world, { t: "spawn", reason: "teleport", entity: entity(target) });
  if (target !== client) notice(target.user, `${ROLE_NAME[client.role]} ${client.name} moved you to ${where}.`);
  notice(client.user, target === client ? `Teleported to ${where}.` : `Moved ${target.name} to ${where}.`);
  console.log(`${client.name} moved ${target.name} to ${where} in ${world.name}`);
}

// Bans by username (or by the online player's id). Supabase checks the rank
// rules; an online player is disconnected straight away.
async function staffBan(client, m) {
  if (rank(client) < 1 || !allowLookup(client)) return;
  const online = typeof m.to === "string" ? byUser.get(m.to) : null;
  const name = online ? online.username : staffText(m.name, 20);
  if (!name) return notice(client.user, "Type a username to ban.");
  const minutes = Number.isInteger(m.minutes) ? m.minutes : 1440;
  const { data, error } = await call(client.token, "ban_player", { target_name: name, reason: staffText(m.reason, 200), minutes });
  if (error) return notice(client.user, error);
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) return;
  const target = byUser.get(row.user_id);
  if (target?.authed) { fail(target.ws, banText(staffText(m.reason, 200), row.until)); goOffline(target); }
  notice(client.user, `Banned ${row.display_name}${row.until ? "" : " with no end date"}.`);
}

async function staffUnban(client, m) {
  if (rank(client) < 1 || !allowLookup(client)) return;
  const name = staffText(m.name, 20);
  const { data, error } = await call(client.token, "unban_player", { target_name: name });
  if (error) return notice(client.user, error);
  notice(client.user, data === "unbanned" ? `Unbanned ${name}.` : `${name} was not banned.`);
}

// Supabase checks who may give which role. Online players see the change at once.
async function staffRole(client, m) {
  if (rank(client) < 2 || !allowLookup(client)) return;
  const role = cleanRole(m.role);
  const { data, error } = await call(client.token, "set_role", { target_name: staffText(m.name, 20), new_role: role });
  if (error) return notice(client.user, error);
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) return;
  const target = byUser.get(row.user_id);
  if (target) {
    target.role = row.role;
    const world = servers.get(target.room);
    if (world?.options) send(target.ws, { t: "server", server: info(world, target) });
    listChanged();
    notice(target.user, `${client.name} made you ${row.role === "player" ? "a player" : "a " + ROLE_NAME[row.role].toLowerCase()}.`);
  }
  sendAll(byUser.values(), { t: "role", user: row.user_id, role: row.role }, (c) => c.authed);
  notice(client.user, `${row.display_name} is now ${ROLE_NAME[row.role]}.`);
}

// A message for everyone online. Admins and owners, at most once every 10 seconds.
function announce(client, text) {
  if (rank(client) < 2) return notice(client.user, "Only admins can send announcements.");
  const msg = staffText(text, 200);
  if (!msg) return;
  const now = Date.now();
  if (now - (client.announcedAt || 0) < 10_000) return notice(client.user, "Wait a few seconds between announcements.");
  client.announcedAt = now;
  sendAll(byUser.values(), { t: "announce", from: client.name, role: client.role, msg }, (c) => c.authed);
  console.log(`Announcement from ${client.name}: ${msg}`);
}

// When the leader enters a world, the rest of the party is told to follow.
// They may enter without the password and above nothing else (bans and space still apply).
function bringParty(client, world) {
  const party = parties.get(partyOf.get(client.user));
  if (!party || party.leader !== client.user) return;
  for (const user of party.members.keys()) {
    const c = byUser.get(user);
    if (!c || c === client || !c.authed || c.room === world.id) continue;
    if (world.options && world.access === "invite" && !managesOfficial(client, world)) continue;
    c.pass = world.id;
    send(c.ws, { t: "follow", server: world.id, name: world.name, leader: client.name });
  }
}

// ---------------- Connections ----------------

wss.on("connection", (ws,req) => {
  const client = { ws, id: crypto.randomUUID().slice(0, 8), user: null, name: "", room: null, state: null,
                   authed: false, role: "player", alive: true, tokens: 90, last: Date.now(), joining: false, pass: null,
                   token: null, friends: new Set(), blocked: new Set(), lookups: 6, lookupAt: Date.now() };
  ws.client = client;
  Object.defineProperty(client,"sourceIP",{value:sourceIP(req,checks)});
  const helloTimer = setTimeout(() => { if (!client.authed) fail(ws, "Sign-in timed out"); }, HELLO_TIMEOUT_MS);
  ws.on("pong", data => {
    client.alive = true;
    if(client.pingAt && data.toString()===String(client.pingAt)){
      client.rtt=Math.min(1000,Math.max(0,Date.now()-client.pingAt));client.pingAt=0;
    }
  });

  ws.on("message", async (data, isBinary) => {
    // The Unity restart handler immediately submits its final pack. Keep only
    // that path open during the grace period, under the usual rate and ledger checks.
    if (stopping && (isBinary || !client.authed || data[0] === 126 || Date.now() >= finalSaveUntil)) return;
    if (isBinary) { if(client.authed) voice.handle(client, data); return; }
    let m;
    if (!stopping && protection.has(ws) && data[0] !== 126) {
      // SDK traffic has its own budget and never reaches gameplay handlers.
      try { m = JSON.parse(data.toString()); } catch { return fail(ws, "Unreadable protected session message."); }
      if (typeof m?.t === "string" && m.t.startsWith("eac_")) return protection.handle(ws, m);
      if (!client.authed) return;
    }
    if (!client.authed && data[0] === 126) return;
    const now = Date.now();
    const frame = data[0] === 126;
    // An ordinary message cancels any abandoned partial edit. Never lose
    // the next leave, save or input message to a previous upload.
    if (!frame) client.upload = null;
    if (frame) {
      try {
        m = readEdit(client, data, now);
        if (!m) return;
      } catch {
        client.upload = null;
        if (client.authed && now - (client.busyAt || 0) >= 1000) {
          client.busyAt = now;
          send(ws, { t: "notice", msg: "The edit did not finish uploading. Wait a moment and retry the save." });
        }
        return;
      }
    }
    // One charge per logical message. The transfer layer separately caps
    // fragment bandwidth, including malformed or abandoned edits.
    client.tokens = Math.min(90, client.tokens + ((now - client.last) / 1000) * 60);
    client.last = now;
    if (client.tokens < 1) {
      if (client.authed && frame) send(ws, { t: "notice", msg: "Too many edits at once. Wait a moment and retry the save." });
      else if (client.authed) ac.flood(client);
      return;
    }
    client.tokens -= 1;
    if (!frame && m === undefined) {
      try { m = JSON.parse(data.toString()); } catch { if (client.authed) ac.malformed(client, "unreadable message"); return; }
    }
    if (!m || typeof m !== "object") return;
    if (stopping) {
      if (m.t === "save" && client.playerLoad === "ready" && byUser.get(client.user) === client &&
          client.ws.readyState === 1 && Date.now() < finalSaveUntil) play.handle(client, m);
      return;
    }

    if (!client.authed) {
      if (m.t !== "hello" || client.joining) return;
      client.joining = true;
      if (updates.outdated(m.v)) {
        // The game opens its updater from this (update: true). updates.js
        send(ws, outdatedMessage(updates));
        return ws.close(4002, "Update required");
      }
      // Game content (ODHash registry) too old for this server: same update path. odhash.js
      const content = odhash.checkHello(m);
      if (content.outdated) {
        send(ws, { t: "error", msg: content.msg, update: true });
        return ws.close(4002, "Update required");
      }
      client.content = content.compat;
      client.fieldGear = content.compat === "same" || (Number.isInteger(m.rc) && m.rc >= 603);
      client.cv = m.cv === 1 ? 1 : 0;   // downloads server content before joining (content.js)
      const user = await verify(m.token);
      if (stopping || ws.readyState !== ws.OPEN) return;
      if (!user) return fail(ws, "Your sign-in was not accepted. Sign in again.");
      const acBan = ac.banned(user.id);
      if (acBan) return fail(ws, banText(acBan.reason, acBan.until));
      if (user.guest && !byUser.has(user.id) && guestsFull(byUser)) return fail(ws, GUEST_TEXT.full);
      const ban = await rest(m.token, "rpc/my_ban", {});
      if (stopping || ws.readyState !== ws.OPEN) return;
      if (Array.isArray(ban) && ban.length) return fail(ws, banText(ban[0].reason, ban[0].until));
      clearTimeout(helloTimer);
      if (!(await protection.start(ws,user,m.eac)) || stopping || ws.readyState !== ws.OPEN) return;
      const previous = byUser.get(user.id);
      // A reconnect can beat the old socket's close event. Keep its seat
      // for the same login, while a new sign-in still replaces the entity.
      if (previous) { previous.replaced = previous.token !== m.token; fail(previous.ws, "You signed in somewhere else."); goOffline(previous); }
      client.user = user.id;
      client.verifiedSteam=protection.verifiedSteam(ws);
      client.name = user.name;
      client.username = user.username;
      client.role = user.role;
      client.guest = !!user.guest;
      client.token = m.token;
      client.authed = true;
      client.gunParts = m.gunParts === 1; client.itemCamo = client.gunParts && m.itemCamo === 1;
      client.creativeProtocol = m.creativeVersion === 1;
      client.studioProtocol = m.studioVersion === 1;
      client.bulk = m.bulk === 1;
      if (client.bulk) send(ws, { t: "bulk_ready", v: 1 });
      byUser.set(user.id, client);
      console.log(`${client.name} signed in${client.guest ? " as a guest" : ""}`);
      send(ws, { t: "lobby", user: client.user, name: client.name, username: client.username, role: client.role, partyLimit: PARTY_LIMIT, limit: ROOM_LIMIT,
                 protocol: PROTOCOL, community: community.hosting, guest: client.guest, ruleVersion:1,
                 platformCheck:proof.available(client),
                 pcProof:proof.available(client),vpnReady:networks.available(),
                 voice: voice.enabled, voiceRange: voice.range });
      client.playerRestore = play.signedIn(client);   // loads saved progress
      progress.signedIn(client);
      rejoinParty(client);
      if (client.guest) sendPresence(client);   // guests have no friends or blocks
      else await Promise.all([loadFriends(client), loadBlocks(client)]);
      if (client.playerRestore && !(await client.playerRestore)) return;
      if (stopping || ws.readyState !== ws.OPEN || !client.authed || byUser.get(client.user) !== client) return;
      client.playerRestore = null;
      // Older games (and tests) name a room in the hello: go straight there,
      // starting it when it does not exist yet.
      const legacy = typeof m.room === "string" ? m.room.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) : "";
      const hosted = community.hosting ? [...servers.values()].find((w) => w.official) : null;
      if (hosted) {
        // A player-hosted server runs one world: go straight in (HOST_PASSWORD applies).
        if (community.isHostOwner(client)) { hosted.owner = client.user; hosted.ownerName = client.name; }
        const problem = enter(client, hosted, m, { password: m.password });
        if (problem) return fail(ws, problem);
      } else if (legacy) {
        const world = servers.get(slug(legacy)) ?? newServer({ name: legacy, max: ROOM_LIMIT, official: true, id: slug(legacy) });
        const problem = enter(client, world, m);
        if (problem) return fail(ws, problem);
      } else sendList(client);
      tellFriendsOf(client);
      return;
    }

    if (m.t === "save" && client.playerLoad !== "ready") return;
    if (client.playerRestore && !(await client.playerRestore)) return;
    if (ws.readyState !== ws.OPEN || !client.authed || byUser.get(client.user) !== client || stopping) return;
    if(fieldKit.handle(client,m) || fieldKit.blocks(client,m))return;
    switch (m.t) {
      case "pc_start": case "pc_part": case "pc_cancel": return proof.handle(client,m);
      case "lockpick": return lockpicks.handle(client, m);
      case "face": return faceChanged(client, m.look);
      case "emote": return emoted(client, m);
      case "s": {
        if (!client.room) return;
        if ([m.x,m.y,m.z].some(v => v !== undefined && !Number.isFinite(v))) return ac.malformed(client,"invalid position");
        const next = cleanState(m, client.state);
        if (!play.moved(client, next)) return;   // impossible speed: not relayed (play.js)
        // The normal movement checks run before accepting a vault pose.
        // Never keep it for the next ordinary sample or an absent player.
        if (m.va && !client.vehicle && (client.hp ?? 100) > 0 && !(next.f & 2)) {
          const pose = vaultPose(m.va);
          if (pose) next.va = pose;
        }
        // A held lean survives idle snapshots. An ordinary state without
        // cover releases it, including old clients and transitions into a vault.
        if (m.cover && !next.va && !client.vehicle && (client.hp ?? 100) > 0 &&
            !(next.f & 4) && next.r !== 9) {
          const pose = coverPose(m.cover);
          if (pose) next.cover = pose;
        }
        // Cosmetic only. No inventory is granted by a pose.
        if (client.fieldGear && (m.prop===65 || m.prop===92 || m.prop===577 || m.prop===WALKIE || m.prop===706 || m.prop===707) && !client.vehicle &&
            !(next.f & 64) && client.hp>0 && ac.holds(client,m.prop)) next.prop=m.prop;
        fieldKit.limit(client,next);
        progress.previewMovement(client,next);
        client.state = next;
        recordPose(client,next);
        broadcast(servers.get(client.room), { t: "s", id: client.id, netId: client.netId, ...client.state }, client);
        break;
      }
      case "respawn": return respawn(client, m);
      case "list": return sendList(client);
      case "create_studio": return createStudio(client, m);
      case "animal_blocked": return animals.blocked(client,m);
      case "studio_phase": return setStudioPhase(client, m);
      case "create": return createServer(client, m);
      case "join": return joinServer(client, m);
      case "quick":
      case "match": return findMatch(client, m);
      case "match_cancel": return cancelMatch(client);
      case "server_invite": return serverInvite(client, m.to);
      case "entry_rules": {
        const w=servers.get(client.room), selected=rules(m,w??{});
        if(!w || !selected || w.id!==m.server)return;
        const drops=w.drops || defaultDrops();
        return serverSettings(client,w.options ? {...selected,server:w.id,rev:m.rev,name:w.name,
          access:w.access,pvp:w.pvp,max:w.max,drops:drops.mode,dropMinutes:drops.minutes} : {...selected,server:w.id});
      }
      case "server_settings": return serverSettings(client, m);
      // Paid building always replies to the reserving pack, including in the
      // lobby and during draft transitions. It never runs on a draft view.
      case "build_house":
      case "build_craft": return build.handle(client, m);
      case "community_hide": return community.hide(client, m.id);
      case "mobile": return mobile.request(client,m);
      case "phone": return voice.phone(client,m);
      case "radio_tune":
        if(client.room && voice.enabled && Number.isInteger(m.channel) && m.channel>=0 && m.channel<=16) {
          client.radioChannel=m.channel && ac.holds(client,WALKIE) ? m.channel : 0;
          send(client.ws,{t:"radio_tune",channel:client.radioChannel});
        }
        return;
      case "leave_server": return leaveServer(client, "");
      case "kick": return kickPlayer(client, m.id);
      case "close_server": return shutServer(client, m.server);
      case "staff_kick": return staffKick(client, m.to, m.reason);
      case "staff_tp": return staffTp(client, m);
      case "ban": return staffBan(client, m);
      case "unban": return staffUnban(client, m);
      case "set_role": return staffRole(client, m);
      case "announce": return announce(client, m.text);
      case "token": return refreshToken(client, m.token);
      case "friends": return client.guest ? notice(client.user, GUEST_TEXT.friends) : friendsChanged(client, m.with);
      case "blocks": return client.guest ? notice(client.user, GUEST_TEXT.block) : blocksChanged(client, m.with);
      case "party_invite": return invite(client, m.to);
      case "party_accept": return accept(client, m.party);
      case "party_decline": return decline(client, m.party);
      case "party_leave": return leaveParty(client.user, "left");
      case "party_kick": return kick(client, m.to);
      case "party_lead": return promote(client, m.to);
      default:
        if (play.purchaseConflict(client, m)) return;
        if (progress.handle(client, m)) return;   // progress_get, perk_buy, perk_reset (progress.js)
        if (quests.handle(client, m)) return;   // quest rewards, party quests; stamps saves (quests.js)
        if (m.t === "draft_publish" && build.isReserved(servers.get(client.room)))
          return send(client.ws, { t: "draft_published", put: 0, removed: 0, skipped: [], error: "A house is being saved. Please retry." });
        if (client.room && drafts.handle(client, m)) return;   // draft_on, draft_off, draft_publish (drafts.js)
        if (client.room && drafts.refuse(client, m)) return;   // item gives and priced building stay live-only
        if (m.t === "placed_state" && client.room && components.controlsDoor?.(drafts.worldOf(client), m.id)) return;
        if (client.room && servers.has(client.room) && drafts.run(client, () => placed.handle(client, drafts.worldOf(client), m))) return;   // placed_hello, placed_state (placed.js)
        if (client.room && servers.has(client.room) && perms.handle(client, servers.get(client.room), m)) return;   // permissions, kick and ban (perms.js)
        if (client.room && drafts.run(client, () => worldEdit.handle(client, m))) return;   // moved, deleted and added city objects (worldedit.js)
        if (client.room && drafts.run(client, () => looks.handle(client, m))) return;   // per-object art style looks (looks.js)
        if (client.room && drafts.run(client, () => scripts.handle(client, m))) return;   // player-made scripts (scripts.js)
        if (client.room && drafts.run(client, () => ui.handle(client, m))) return;   // player-made interfaces (ui.js)
        if (client.room && drafts.run(client, () => build.handle(client, m))) return;   // base building (build.js)
        if (client.survival && /^(bank_|apt_)/.test(m.t)) return notice(client.user, "Banking and rentals require Survival.");
        if (apartments.handle(client, m)) return;
        if (bank.handle(client, m)) return;   // bank_* accounts, deposits, withdrawals, transfers (bank.js)   // apt_* rented flats (apartments.js)
        if (client.room && drafts.run(client, () => prefabs.handle(client, m))) return;   // prefab instances (prefabs.js)
        if (content.handle(client, m)) return;   // content_ready, import permissions (content.js)
        if (client.room && servers.has(client.room) && loading.handle(client, m)) return;   // load_* custom loading screen (loading.js)
        if (client.room && drafts.run(client, () => imports.handle(client, m))) return;   // imported sounds (imports.js)
        if (client.room && drafts.run(client, () => models.handle(client, m))) return;   // player-made 3D models (models.js)
        if (client.room && drafts.run(client, () => fx.handle(client, m))) return;   // lights, emitters and empties (fx.js)
        if (client.room && drafts.run(client, () => materials.handle(client, m))) return;   // player materials, paint and images (materials.js)
        if (client.room && drafts.run(client, () => terrain.handle(client, m))) return;   // player-shaped ground (terrain.js)
        if (harvest.handle(client, m)) return;
        if (voxel.handle(client, m)) return;   // vox_* Voxel land digging (voxel.js)
        if (client.room && drafts.run(client, () => components.handle(client, m))) return;   // components, tags, layers, shared physics (components.js)
        if (client.room && drafts.run(client, () => media.handle(client, m))) return;   // player-made sounds and animations (media.js)
        if (ac.handle(client, m)) return;   // integrity reports, staff log (anticheat.js)
        if (sky.handle(client, m)) return;   // sky_set, sky_get (sky.js)
        if (vehicles.handle(client, m)) return;   // veh_enter, veh_exit, veh (vehicles.js)
        return play.handle(client, m);   // chat, ping, world items, chests, health, saves (play.js)
      case "party_cancel": return cancelInvite(client, m.to);
    }
  });

  ws.on("close", () => { clearTimeout(helloTimer); proof.stop(client); protection.remove(ws); goOffline(client); });
  ws.on("error", () => {});
});

function goOffline(client) {
  if (!client.authed) return;
  leaveServer(client, null, client.replaced ? "replaced" : client.timedOut ? "timeout" : "disconnected");
  matchQueue.delete(client.user);
  play.offline(client);   // saves progress
  progress.offline(client);   // saves XP and stats (progress.js)
  client.authed = false;
  if (byUser.get(client.user) === client) {
    byUser.delete(client.user);
    dropFromParty(client.user);
    tellFriendsOf(client);
  }
}

// The party panel shows where each member is.
function updateParty(user) {
  const party = parties.get(partyOf.get(user));
  if (party) sendParty(party);
}

function where(c) {
  const world = c?.room ? servers.get(c.room) : null;
  return { room: world ? world.name : "", server: world ? world.id : "" };
}

// ---------------- Friends ----------------
// Friendships live in Supabase. The server only keeps each online player's
// friend ids, read with that player's own token, for presence and invites.

const uuid = (v) => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) ? v.toLowerCase() : null;

// At most 6 Supabase lookups in a burst, then one every 3 seconds.
function allowLookup(client) {
  const now = Date.now();
  client.lookups = Math.min(6, client.lookups + (now - client.lookupAt) / 3000);
  client.lookupAt = now;
  if (client.lookups < 1) return false;
  client.lookups -= 1;
  return true;
}

async function loadFriends(client) {
  const ids = await rest(client.token, "rpc/friend_ids", {});
  if (Array.isArray(ids)) client.friends = new Set(ids.map((x) => uuid(typeof x === "string" ? x : x?.friend_ids)).filter(Boolean));
  sendPresence(client);
}

// Online friends with the server they are in ("" while on the server list).
function sendPresence(client) {
  if (!client.authed) return;
  const online = [];
  for (const id of client.friends) {
    const f = byUser.get(id);
    if (f?.authed && !f.guest && f.friends.has(client.user)) online.push({ user: id, name: f.name, username: f.username, role: f.role, ...where(f) });
  }
  send(client.ws, { t: "presence", online });
}

function tellFriendsOf(client) {
  for (const id of client.friends) {
    const f = byUser.get(id);
    if (f && f !== client) sendPresence(f);
  }
}

async function refreshToken(client, token) {
  if (typeof token !== "string" || token.length > 4096 || token === client.token || !allowLookup(client)) return;
  const user = await verify(token);
  if (user?.id !== client.user) return;
  client.token = token;
  if (client.guest && !user.guest) {
    // A guest finished making an account (same user id): friends open up.
    Object.assign(client, { guest: false, name: user.name, username: user.username, role: user.role });
    send(client.ws, { t: "account", guest: false, name: client.name, username: client.username, role: client.role });
    await Promise.all([loadFriends(client), loadBlocks(client)]);
  }
}

// The game changed a friendship in Supabase. Reload both sides, and tell the
// other player to refresh their list (a new request, an accept or a removal).
async function friendsChanged(client, withUser, counted = false) {
  if (!counted && !allowLookup(client)) return;
  const before = new Set(client.friends);
  await loadFriends(client);
  const otherId = uuid(withUser);
  const other = otherId ? byUser.get(otherId) : null;
  if (other && other.authed) {
    await loadFriends(other);
    send(other.ws, { t: "friends", from: client.user, name: client.name });
    sendPresence(client);   // now that both sides know each other
  }
  for (const id of new Set([...before, ...client.friends])) {
    const f = byUser.get(id);
    if (f && f !== other) sendPresence(f);
  }
}

// ---------------- Blocking ----------------
// Blocks live in Supabase (Supabase/social.sql). Each online player's own block
// list is kept here; a block in either direction stops invites between them.

async function loadBlocks(client) {
  const ids = await rest(client.token, "rpc/blocked_ids", {});
  if (Array.isArray(ids)) client.blocked = new Set(ids.map((x) => uuid(typeof x === "string" ? x : x?.blocked_ids)).filter(Boolean));
}

const blocks = (a, b) => !!a && !!b && (a.blocked.has(b.user) || b.blocked.has(a.user));

// The game blocked or unblocked someone in Supabase. Blocking also ends the
// friendship there, so friends reload too. Invites between the two are dropped,
// and a shared party splits: a leader removes the blocked player, anyone else leaves.
async function blocksChanged(client, withUser) {
  if (!allowLookup(client)) return;
  await loadBlocks(client);
  const otherId = uuid(withUser);
  if (!otherId) return;
  await friendsChanged(client, otherId, true);
  if (!client.blocked.has(otherId)) return;
  const call = client.phoneCall;
  if (call && (call.a.user === otherId || call.b.user === otherId)) voice.end(client);
  for (const party of [...parties.values()]) {
    const a = party.invites.get(otherId), b = party.invites.get(client.user);
    if (a?.from === client.user) party.invites.delete(otherId);
    if (b?.from === otherId) { party.invites.delete(client.user); send(client.ws, { t: "uninvite", party: party.id }); }
    if (a || b) { if (party.members.size <= 1 && party.invites.size === 0) disband(party); else sendParty(party); }
  }
  const mine = partyOf.get(client.user);
  if (mine && mine === partyOf.get(otherId)) {
    const party = parties.get(mine);
    if (party.leader === client.user) leaveParty(otherId, "removed");
    else { leaveParty(client.user, "left"); notice(client.user, "You left the party."); }
  } else updateParty(client.user);
}

// ---------------- Parties ----------------
// Up to PARTY_LIMIT players. Invite an online friend or anyone in your room.
// Parties live in memory only, so a server restart ends them.

function partyView(party) {
  const members = [...party.members.entries()].map(([user, m]) => {
    const c = byUser.get(user);
    return { user, name: c?.name || m.name, username: c?.username || m.username || "", role: c?.role || "player", online: !!c?.authed, ...where(c) };
  });
  const now = Date.now();
  const invited = [...party.invites.entries()].filter(([, inv]) => inv.until >= now)
    .map(([user, inv]) => ({ user, name: inv.name || "", username: inv.username || "", online: !!byUser.get(user)?.authed, seconds: Math.ceil((inv.until - now) / 1000) }));
  return { t: "party", id: party.id, leader: party.leader, limit: PARTY_LIMIT, members, invited };
}

function sendParty(party) {
  const view = partyView(party);
  sendAll(Array.from(party.members.keys(), (user) => byUser.get(user)), view);
}

function notice(user, msg) {
  if (user === CONSOLE.user) return CONSOLE.ws.send(JSON.stringify({ t: "notice", msg }));
  const c = byUser.get(user);
  if (c) send(c.ws, { t: "notice", msg });
}

function invite(client, to) {
  const target = typeof to === "string" ? byUser.get(to) : null;
  if (!target?.authed || target === client) return notice(client.user, "That player is not online.");
  const sameRoom = !!target.room && target.room === client.room;
  if (client.blocked.has(target.user)) return notice(client.user, `Unblock ${target.name} to invite them.`);
  if (target.blocked.has(client.user)) return notice(client.user, "You can't invite that player.");
  if (!sameRoom && !(client.friends.has(target.user) && target.friends.has(client.user)))
    return notice(client.user, "You can invite friends, or players in the same place as you.");
  let party = parties.get(partyOf.get(client.user));
  if (party?.members.has(target.user)) return notice(client.user, `${target.name} is already in your party.`);
  if (party && party.members.size >= PARTY_LIMIT) return notice(client.user, "Your party is full.");
  if (party?.invites.get(target.user)?.until >= Date.now()) return notice(client.user, `${target.name} already has an invite.`);
  if (!party) {
    party = { id: crypto.randomUUID().slice(0, 8), leader: client.user, members: new Map(), invites: new Map() };
    party.members.set(client.user, { name: client.name, username: client.username, timer: null });
    parties.set(party.id, party);
    partyOf.set(client.user, party.id);
  }
  const now = Date.now();
  for (const [u, inv] of party.invites) if (inv.until < now) party.invites.delete(u);
  if (party.invites.size >= 8) return notice(client.user, "Wait for your invites to be answered first.");
  party.invites.set(target.user, { from: client.user, until: now + INVITE_MS, name: target.name, username: target.username });
  send(target.ws, { t: "invite", party: party.id, from: client.user, name: client.name, seconds: INVITE_MS / 1000 });
  notice(client.user, `Invited ${target.name}.`);
  sendParty(party);
}

function accept(client, partyId) {
  const party = parties.get(partyId);
  const inv = party?.invites.get(client.user);
  if (!party || !inv || inv.until < Date.now()) {
    party?.invites.delete(client.user);
    return notice(client.user, "That invite has expired.");
  }
  party.invites.delete(client.user);
  if (party.members.size >= PARTY_LIMIT) return notice(client.user, "That party is full.");
  for (const user of party.members.keys()) {
    const m = byUser.get(user);
    if (m && blocks(client, m)) return notice(client.user, "You can't join that party.");
  }
  if (partyOf.get(client.user) === party.id) return;
  leaveParty(client.user, "left");
  party.members.set(client.user, { name: client.name, username: client.username, timer: null });
  partyOf.set(client.user, party.id);
  sendParty(party);
}

function decline(client, partyId) {
  const party = parties.get(partyId);
  const inv = party?.invites.get(client.user);
  if (!inv) return;
  party.invites.delete(client.user);
  notice(inv.from, `${client.name} declined your invite.`);
  if (party.members.size <= 1 && party.invites.size === 0) disband(party);
  else sendParty(party);
}

function kick(client, to) {
  const party = parties.get(partyOf.get(client.user));
  if (!party || party.leader !== client.user || to === client.user || !party.members.has(to)) return;
  notice(to, "You were removed from the party.");
  leaveParty(to, "removed");
}

function promote(client, to) {
  const party = parties.get(partyOf.get(client.user));
  if (!party || party.leader !== client.user || !party.members.has(to)) return;
  party.leader = to;
  sendParty(party);
}

// Whoever sent an invite, or the leader, can take it back.
function cancelInvite(client, to) {
  const party = parties.get(partyOf.get(client.user));
  const inv = party?.invites.get(to);
  if (!inv || (inv.from !== client.user && party.leader !== client.user)) return;
  party.invites.delete(to);
  const target = byUser.get(to);
  if (target) send(target.ws, { t: "uninvite", party: party.id });
  if (party.members.size <= 1 && party.invites.size === 0) disband(party);
  else sendParty(party);
}

function leaveParty(user, why) {
  const party = parties.get(partyOf.get(user));
  if (!party) return;
  const member = party.members.get(user);
  if (member?.timer) clearTimeout(member.timer);
  party.members.delete(user);
  partyOf.delete(user);
  const c = byUser.get(user);
  if (c) send(c.ws, { t: "party", id: null });
  if (party.members.size <= 1) {
    for (const other of party.members.keys()) notice(other, "Your party ended.");
    return disband(party);
  }
  if (party.leader === user) {
    // The next member who is online leads.
    const next = [...party.members.keys()].find((u) => byUser.get(u)?.authed) || party.members.keys().next().value;
    party.leader = next;
  }
  const name = member?.name || "A player";
  for (const other of party.members.keys()) notice(other, `${name} ${why === "removed" ? "was removed from" : "left"} the party.`);
  sendParty(party);
}

function disband(party) {
  for (const [user, m] of party.members) {
    if (m.timer) clearTimeout(m.timer);
    partyOf.delete(user);
    const c = byUser.get(user);
    if (c) send(c.ws, { t: "party", id: null });
  }
  parties.delete(party.id);
}

// A disconnect keeps the place for PARTY_GRACE_MS so a reconnect rejoins.
function dropFromParty(user) {
  const party = parties.get(partyOf.get(user));
  if (!party) return;
  party.invites.delete(user);
  const member = party.members.get(user);
  if (!member) return;
  if (member.timer) clearTimeout(member.timer);
  member.timer = setTimeout(() => { member.timer = null; leaveParty(user, "left"); }, PARTY_GRACE_MS);
  if (party.leader === user) {
    const next = [...party.members.keys()].find((u) => u !== user && byUser.get(u)?.authed);
    if (next) party.leader = next;
  }
  sendParty(party);
}

function rejoinParty(client) {
  const party = parties.get(partyOf.get(client.user));
  if (!party) return;
  const member = party.members.get(client.user);
  if (member?.timer) { clearTimeout(member.timer); member.timer = null; }
  if (member) member.name = client.name;
  sendParty(party);
}

// Drop connections that stop answering pings, parties of one whose invites ran out
// and player servers that stayed empty.
setInterval(() => {
  const now = Date.now();
  for (const party of parties.values()) {
    let expired = false;
    for (const [u, inv] of party.invites) if (inv.until < now) { party.invites.delete(u); expired = true; }
    if (party.members.size <= 1 && party.invites.size === 0) disband(party);
    else if (expired) sendParty(party);
  }
  for (const world of [...servers.values()])
    if (!world.official && world.players.size === 0 && world.emptySince && now - world.emptySince > EMPTY_MS) closeServer(world, "");
  for (const ws of wss.clients) {
    const client = ws.client;
    if (!client.alive) { client.timedOut = true; ws.terminate(); continue; }
    client.alive = false;
    client.pingAt=now;ws.ping(String(now));
  }
}, 25_000);

// Render sends SIGTERM before a deploy or restart. Warn everyone, save progress,
// then close so the game reconnects to the new copy.
let stopping = false, finalSaveUntil = 0;
// exitCode 3 = stopped on purpose from the dashboard: the Windows tray app quits
// and systemd (RestartPreventExitStatus=3) leaves it stopped. 0 = restart.
async function shutdown(msg, exitCode = 0) {
  if (stopping) return;
  stopping = true;
  finalSaveUntil = Date.now() + 1500;
  console.log("Shutting down");
  sendAll(byUser.values(), { t: "restart", seconds: 5, msg: typeof msg === "string" && msg ? msg : "The server is restarting. You will be reconnected in a moment." }, (c) => c.authed);
  if (byUser.size) await new Promise(resolve => setTimeout(resolve, 1500));
  finalSaveUntil = 0;
  if (!(await play.saveAll().catch(() => false)))
    console.error("Shutdown completed with unconfirmed player writes.");
  await progress.saveAll().catch(() => {});
  if (!(await placed.flushAll({ attempts: 3 }).catch(() => false)))
    console.error("Shutdown completed with unconfirmed world writes.");
  community.stop();
  sky.stop();
  setTimeout(() => {
    for (const ws of wss.clients) { protection.remove(ws); ws.close(1012, "Server restarting"); }
    protection.stop();
    process.exit(exitCode);
  }, 3000).unref?.();
}
process.on("SIGTERM", () => shutdown());
process.on("SIGINT", () => shutdown());

// The Unity test room only accepts local peers. Ask the OS for an unused
// port and report it privately to the parent, which owns this process.
const localLab = process.send && process.argv.includes("--local-room");
if (localLab) process.once("disconnect", () => process.exit(0));
// Keep the standalone CommonJS entry synchronous. Open the listener only after verification.
if (useGateway) {
  delegatedTrades(SUPABASE_URL, SUPABASE_KEY, process.env.COMMUNITY_GATE).then(rpc => {
    gatewayTrade = rpc;
    startListener();
  }).catch(() => {
    console.error("Cannot verify delegated clothing trades. Check the migration and server gateway.");
    process.exit(1);
  });
} else startListener();
function startListener() {
  server.listen(localLab ? { port: 0, host: "127.0.0.1" } : PORT, () => {
    if (localLab) {
      process.send({ t: "listening", port: server.address().port });
      return;
    }
    console.log(`Listening on ${PORT}${ALLOW_GUESTS ? " (guests allowed)" : ""}${community.hosting ? " (player-hosted)" : ""}`);
    community.start();
    if (admin && !ADMIN_PORT) dashboardHello(PORT);
  });
}
// ADMIN_PORT: the dashboard on its own port, by default only on this machine (open it through an SSH tunnel).
if (admin && ADMIN_PORT) {
  const host = process.env.ADMIN_HOST || "127.0.0.1";
  http.createServer((req, res) => { if (!admin.route(req, res)) { res.writeHead(302, { location: "/admin" }); res.end(); } })
    .listen(ADMIN_PORT, host, () => dashboardHello(ADMIN_PORT, host));
}
function dashboardHello(port, host = "") {
  let machine = "<this machine's address>";
  try { if (process.env.PUBLIC_URL) machine = new URL(process.env.PUBLIC_URL).hostname; } catch { /* keep the placeholder */ }
  const where = `http://${host && host !== "0.0.0.0" ? host : machine}:${port}/admin`;
  console.log(`Dashboard: ${where}`);
  if (!process.env.ADMIN_TOKEN) console.log(`Dashboard key: ${adminToken()}  (kept in ${process.env.DATA_DIR || "data"}/admin-token; set ADMIN_TOKEN to choose your own)`);
}
