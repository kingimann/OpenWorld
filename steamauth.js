// One verified Steam identity per existing, confirmed OpenWorld account.
// No user creation, password changes, email sends or client-supplied account IDs.
// See Supabase/steam-links.sql. All service credentials stay on this server.
import { account, Problem, remote, steamAccount, unavailable } from "./steamaccounts.js";

const ROUTE = "/auth/steam";
const STATUS = ROUTE + "/status";
const VERIFY = ROUTE + "/verify";
const LINK = ROUTE + "/link";
const WINDOW_MS = 10 * 60_000;
const tries = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [ip, t] of tries) if (t.until < now) tries.delete(ip);
}, 60_000).unref();

function overLimit(req, status) {
  const forwarded = req.headers["x-forwarded-for"];
  const ip = (typeof forwarded === "string" && forwarded.split(",").pop().trim()) || req.socket.remoteAddress;
  const key = (status ? "status:" : "login:") + ip;
  const now = Date.now();
  let t = tries.get(key);
  if (!t || t.until < now) { t = { count: 0, until: now + WINDOW_MS }; tries.set(key, t); }
  return ++t.count > (status ? 120 : 20);
}

function json(res, code, body) {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", c => {
      size += c.length;
      if (size > 8192) { reject(new Problem(413, "Steam request too large.")); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(new Problem(400, "The Steam sign-in request was unreadable.")); }
    });
    req.on("error", reject);
  });
}

export function steamConfig(env = process.env) {
  return {
    edgeToken: (env.STEAM_ACCOUNT_TOKEN || "").trim(),
    apiKey: (env.STEAM_WEB_API_KEY || "").trim(),
    appId: (env.STEAM_APP_ID || "").trim(),
    playtestId: (env.STEAM_PLAYTEST_APP_ID || "").trim(),
    identity: env.STEAM_IDENTITY || "openworld",
    refuseBanned: env.STEAM_REFUSE_BANNED === "1",
  };
}

function allowed(steam, id) {
  return /^[1-9]\d{0,9}$/.test(id) && id !== "480" && Number(id) <= 4294967295 &&
    (id === steam.appId || id === steam.playtestId);
}

export function steamReady(steam, cfg) {
  return !!(steam.apiKey && (allowed(steam, steam.appId) || allowed(steam, steam.playtestId)) &&
    cfg.key && (cfg.secret || steam.edgeToken?.length === 64) && /^https:\/\//i.test(cfg.url));
}

async function checkTicket(steam, appId, ticket, fetchFn) {
  if (typeof ticket !== "string" || !/^(?:[0-9a-fA-F]{2}){8,2560}$/.test(ticket))
    throw new Problem(400, "The Steam sign-in ticket was unreadable.");
  const q = new URLSearchParams({ key: steam.apiKey, appid: appId, ticket, identity: steam.identity });
  const r = await remote(fetchFn, "https://partner.steam-api.com/ISteamUserAuth/AuthenticateUserTicket/v1/?" + q);
  if (r.status === 403 || r.status >= 500 || r.status === 429) unavailable();
  const p = (await r.json().catch(() => null))?.response?.params;
  if (!r.ok || p?.result !== "OK" || typeof p.steamid !== "string" || !/^\d{17}$/.test(p.steamid))
    throw new Problem(401, "Steam couldn't verify this ticket. Reopen the game through Steam.");
  if (steam.refuseBanned && (p.vacbanned || p.publisherbanned))
    throw new Problem(403, "This Steam account can't sign in.");
  // Check the active app, including a separate Playtest license. Never use
  // ownersteamid as the sign-in identity for a player borrowing a game.
  const query = new URLSearchParams({ key: steam.apiKey, appid: appId, steamid: p.steamid });
  const license = await remote(fetchFn, "https://partner.steam-api.com/ISteamUser/CheckAppOwnership/v4/?" + query);
  if (!license.ok) unavailable();
  const access = (await license.json())?.appownership?.ownsapp;
  if (access === false) throw new Problem(403, "This Steam account has no access to this edition. Check your Steam library.");
  if (access !== true) unavailable();
  return p.steamid; // Always the player. Family sharing can supply a different ownersteamid.
}

async function route(req, res, cfg, steam, fetchFn, path) {
  const status = path === STATUS;
  const disabled = { enabled: false, linking: false, linked: false };
  if (overLimit(req, status)) throw new Problem(429, "Too many Steam requests. Wait a few minutes before trying again.");
  if (!steamReady(steam, cfg)) {
    if (status) return json(res, 200, disabled);
    unavailable();
  }
  const body = status ? null : await readBody(req);
  // Legacy sign-in requests without appId can use only the configured primary app.
  const raw = status ? new URLSearchParams(req.url.slice(STATUS.length)).get("appId")
                    : path === ROUTE && body?.appId === undefined ? steam.appId : body?.appId;
  const appId = typeof raw === "string" || typeof raw === "number" ? String(raw) : "";
  if (!allowed(steam, appId)) {
    if (status) return json(res, 200, disabled);
    throw new Problem(403, "Launch OpenWorld from your Steam library to use this feature.");
  }

  const action = status ? "status" : path === VERIFY ? "verify" : path === LINK ? "link" : "signin";
  const user = path === LINK || path === VERIFY || (status && req.headers.authorization != null)
    ? await account(cfg, req.headers.authorization, fetchFn) : null;
  const steamId = status ? null : await checkTicket(steam, appId, body?.ticket, fetchFn);
  if (!steam.edgeToken) return json(res, 200, await steamAccount(cfg, fetchFn, action, user, steamId));

  // Only verified identities go to the private account service. This lets
  // Render operate without a general Supabase admin key.
  const reply = await remote(fetchFn, cfg.url + "/functions/v1/openworld-steam", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + steam.edgeToken },
    body: JSON.stringify({ action, user, steamId })
  });
  const result = await reply.json();
  if (!reply.ok) {
    if (result?.reason === "unlinked") throw new Problem(404, "Sign in to your OpenWorld account first, then link Steam.");
    if (result?.reason === "pending") throw new Problem(409, "Finish your email sign-in or password reset first.");
    if (result?.reason === "conflict") throw new Problem(409, "One of these accounts already has a different link. No changes were made.");
    unavailable();
  }
  if (status) {
    if (result?.linking !== true || typeof result.linked !== "boolean") unavailable();
    return json(res, 200, { enabled: true, linking: true, linked: !!user && result.linked });
  }
  if (path === VERIFY) return json(res, 200, { matches: result?.matches === true });
  if (path === LINK) {
    if (result?.linked !== true) unavailable();
    return json(res, 200, { linked: true });
  }
  if (!result?.access_token || !result.refresh_token || !result.user?.id) unavailable();
  return json(res, 200, result);
}

export function handleSteamRoutes(req, res, cfg, steam = steamConfig(), fetchFn = fetch) {
  const path = (req.url || "").split("?")[0];
  if (![ROUTE, STATUS, LINK, VERIFY].includes(path)) return false;
  const method = path === STATUS ? "GET" : "POST";
  if (req.method !== method) { json(res, 405, { error: "Use " + method + "." }); return true; }
  route(req, res, cfg, steam, fetchFn, path).catch(err => {
    if (err instanceof Problem) json(res, err.code, { error: err.message });
    else json(res, 502, { error: "Couldn't reach the account service. Try again in a moment." });
  });
  return true;
}
