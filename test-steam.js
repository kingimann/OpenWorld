// Local HTTP only. All upstream calls use deterministic fixtures.
import assert from "node:assert/strict";
import { handle } from "./supabase/steam-edge.js";
import { createHash } from "node:crypto";
import http from "node:http";
import { once } from "node:events";
import { handleSteamRoutes, steamConfig, steamReady } from "./steamauth.js";

const steam = steamConfig({ STEAM_WEB_API_KEY: "publisher-test", STEAM_APP_ID: "909740",
  STEAM_PLAYTEST_APP_ID: "5930730", STEAM_REFUSE_BANNED: "1" });
const cfg = { url: "https://auth.invalid", key: "pub", secret: "admin-test" };
const id = "33333333-3333-4333-8333-333333333333";
const other = "cccccccc-3333-4333-8333-333333333333";
const first = "76561198000000001", second = "76561198000000002";
const account = { id, email: "existing@example.invalid", email_confirmed_at: "2026-01-01", is_anonymous: false };
const sample = { appId: 5930730, ticket: "ABCDEF1234567890", steamId: second, userId: other, email: "ignored@example.invalid" };
const links = new Map(), seen = [];
const ok = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });
const edgeToken = "1".repeat(64), digest = createHash("sha256").update(edgeToken).digest("hex");
const env = { get: k => ({ SUPABASE_URL: cfg.url, SUPABASE_ANON_KEY: cfg.key, SUPABASE_SERVICE_ROLE_KEY: cfg.secret })[k] };
let fault = "", username = account.email;
async function mock(url, options) {
  const u = new URL(url), path = u.pathname;
  const data = JSON.parse(options.body || "{}");
  seen.push(path);
  assert.equal(options.redirect, "error");
  if (path === "/ISteamUserAuth/AuthenticateUserTicket/v1/") {
    assert.equal(u.host, "partner.steam-api.com");
    assert.equal(u.searchParams.get("key"), "publisher-test");
    assert.equal(u.searchParams.get("identity"), "openworld");
    assert.equal(u.searchParams.get("appid"), String(expectedApp));
    if (fault === "network") throw Error("publisher-test");
    if (fault === "rejected") return ok({ response: { error: "invalid" } });
    const steamid = u.searchParams.get("ticket") === sample.ticket ? first : second;
    return ok({ response: { params: { steamid, ownersteamid: second, result: "OK", vacbanned: fault === "banned" } } });
  }
  if (path === "/ISteamUser/CheckAppOwnership/v4/") {
    assert.equal(u.host, "partner.steam-api.com");
    assert.equal(u.searchParams.get("appid"), String(expectedApp));
    assert.equal(u.searchParams.get("key"), "publisher-test");
    assert(!u.searchParams.has("ticket"));
    if (fault === "service") return ok({}, 503);
    if (fault === "uncertain") return ok({ appownership: {} });
    if (fault === "checkPlayer") assert.equal(u.searchParams.get("steamid"), first);
    return ok({ appownership: { ownsapp: fault !== "noAccess", permanent: false } });
  }
  assert.equal(u.origin, cfg.url);
  if (path === "/functions/v1/openworld-steam") {
    assert.deepEqual(Object.keys(data).sort(), ["action","steamId","user"]);
    assert(!options.body.includes("publisher-test") && !options.body.includes(sample.ticket));
    return await handle(new Request(url, options), env, mock, digest);
  }
  if (path === "/auth/v1/user") {
    assert.equal(options.headers.apikey, "pub");
    switch (options.headers.authorization) {
      case "Bearer user": return ok({ ...account, email: username });
      case "Bearer other": return ok({ ...account, id: other });
      case "Bearer guest": return ok({ ...account, is_anonymous: true });
      case "Bearer pending": return ok({ ...account, email_confirmed_at: null });
      default: return ok({}, 401);
    }
  }
  if (path === "/auth/v1/verify") {
    assert.equal(options.headers.apikey, "pub");
    assert.deepEqual(data, { type: "recovery", token_hash: "private-code" });
    return ok({ access_token: "access", refresh_token: "refresh", expires_in: 3600,
      user: { ...account, id: fault === "sessionId" ? other : id, email: fault === "sessionEmail" ? "new" : username } });
  }
  assert.equal(options.headers.apikey, cfg.secret);
  if (path === "/rest/v1/rpc/steam_link_status")
    return fault === "schema" ? ok({}, 404) : ok(links.has(data.p_user_id));
  if (path === "/rest/v1/rpc/steam_link_account") {
    const { p_user_id: user, p_steam_id: sid } = data;
    if (links.get(user) === sid) return ok("linked");
    if (links.has(user) || [...links.values()].includes(sid)) return ok("conflict");
    links.set(user, sid);
    return ok("linked");
  }
  if (path === "/rest/v1/rpc/steam_link_owner")
    return ok(links.get(id) === data.p_steam_id ? [{ account_id: id, account_email: username, pending_code: fault === "pendingCode" }] : []);
  if (path === "/auth/v1/admin/generate_link") {
    assert.deepEqual(data, { type: "recovery", email: username });
    return ok({ ...account, email_confirmed_at: fault === "linkUnconfirmed" ? null : account.email_confirmed_at, id: fault === "linkId" ? other : id, email: fault === "linkEmail" ? "changed" : username,
      hashed_token: "private-code", verification_type: "recovery", action_link: "private-link" });
  }
  assert.fail("Unexpected upstream path " + path);
}

let expectedApp = sample.appId, active = steam;
let service = cfg;
const server = http.createServer((req, res) => {
  if (!handleSteamRoutes(req, res, service, active, mock)) { res.writeHead(404); res.end(); }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const login = "/auth/steam", link = login + "/link", status = login + "/status?appId=5930730";
let n = 0;
async function call(path, code, data = undefined, token = null) {
  const headers = { "x-forwarded-for": "192.0.2." + (++n) };
  if (token) headers.authorization = "Bearer " + token;
  const r = await fetch("http://127.0.0.1:" + server.address().port + path,
    { method: data === undefined ? "GET" : "POST", headers, body: JSON.stringify(data) });
  const text = await r.text();
  assert.equal(r.status, code, path + " expected " + code + ", received " + r.status);
  if (!text) return;
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.doesNotMatch(text, /publisher-test|admin-test|private-code|private-link|ABCDEF123/);
  if (code >= 400) { assert.equal(typeof JSON.parse(text).error, "string"); assert.doesNotMatch(text, /access_token|refresh_token/); }
  return JSON.parse(text);
}

try {
  assert(!steamReady(steamConfig({}), cfg));
  assert(steamReady(steam, cfg));
  await call("/unrelated", 404);
  await call(login, 405);
  active = steamConfig({});
  assert.deepEqual(await call(status, 200), { enabled: false, linking: false, linked: false });
  await call(login, 503, sample);
  active = steam;
  assert.equal((await call(login + "/status?appId=480", 200)).enabled, false);
  await call(link, 403, { ...sample, appId: 999 }, "user");
  await call(login, 403, { ...sample, appId: ["909740"] });
  await call(login, 400, { ...sample, ticket: "invalid" });
  await call(login, 413, { ...sample, ticket: "AA".repeat(5000) });
  assert.equal(seen.length, 0);
  fault = "schema";
  await call(status, 503);
  fault = "";
  assert.deepEqual(await call(status, 200), { enabled: true, linking: true, linked: false });
  await call(link, 401, sample);
  await call(link, 401, sample, "expired");
  await call(link, 403, sample, "guest");
  await call(link, 403, sample, "pending");
  await call(status, 401, undefined, "expired");
  assert(!seen.includes("/ISteamUserAuth/AuthenticateUserTicket/v1/"));
  for (const [err, code] of [["network", 502], ["rejected", 401], ["banned", 403], ["noAccess", 403], ["service", 503], ["uncertain", 503]]) {
    fault = err;
    await call(link, code, sample, "user");
  }
  fault = "";
  await call(login, 404, sample);
  assert(!seen.includes("/auth/v1/admin/generate_link"));
  assert.equal(links.size, 0);
  assert.deepEqual(await call(link, 200, sample, "user"), { linked: true });
  await call(link, 200, sample, "user");
  await call(link, 409, sample, "other");
  await call(link, 409, { ...sample, ticket: "DDDDDDDDDDDDDDDD" }, "user");
  assert.deepEqual([...links], [[id, first]]);
  assert.equal((await call(status, 200, undefined, "user")).linked, true);
  assert.equal((await call(status, 200, undefined, "other")).linked, false);
  assert.equal((await call(status, 200)).linked, false);
  fault = "pendingCode";
  await call(login, 409, sample);
  assert(!seen.includes("/auth/v1/admin/generate_link"));
  fault = "";
  assert.equal((await call(login, 200, sample)).user.id, id);
  expectedApp = 909740;
  username = "renamed@example.invalid";
  assert.equal((await call(login, 200, { ...sample, appId: expectedApp })).user.email, username);
  assert.equal((await call(login, 200, { ticket: sample.ticket })).access_token, "access");
  expectedApp = sample.appId;
  for (fault of ["linkId", "linkEmail", "linkUnconfirmed", "sessionId", "sessionEmail"]) {
    await call(login, 503, sample);
    if (fault.startsWith("link")) assert.equal(seen.at(-1), "/auth/v1/admin/generate_link");
  }
  service = { ...cfg, secret: "" };
  assert(!steamReady(steam, service));
  active = { ...steam, edgeToken: "0".repeat(64) };
  await call(status, 503);
  active = { ...steam, edgeToken };
  assert(steamReady(active, service));
  assert.equal((await call(status, 200)).linked, false);
  assert.equal((await call(status, 200, undefined, "user")).linked, true);
  fault = "noAccess";
  await call(login, 403, sample);
  fault = "checkPlayer";
  await call(link, 401, sample);
  await call(link, 409, sample, "other");
  assert.equal((await call(link, 200, sample, "user")).linked, true);
  assert.equal((await call(login, 200, sample)).user.id, id);
  fault = "pendingCode";
  await call(login, 409, sample);
  fault = "";
  await call(login, 404, { ...sample, ticket: "1234567890123456" });
  assert.equal((await handle(new Request("https://auth.invalid"), env, mock, digest)).status, 401);
  const verify = login + "/verify";
  seen.length = 0;
  await call(verify, 401, sample);
  await call(verify, 403, sample, "guest");
  assert.deepEqual(await call(verify, 200, sample, "user"), { matches: true });
  assert.deepEqual(await call(verify, 200, sample, "other"), { matches: false });
  assert.deepEqual(await call(verify, 200, { ...sample, ticket: "1234567890123456" }, "user"), { matches: false });
  assert(!seen.includes("/rest/v1/rpc/steam_link_account") && !seen.includes("/auth/v1/admin/generate_link"));
  console.log("Steam linking and sign-in passed (" + n + " HTTP requests with local mocks)");
} finally {
  server.close();
}
