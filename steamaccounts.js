// Only messages defined here are safe to return. Never log fetch errors, links or tickets.
class Problem extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
function unavailable() { throw new Problem(503, "Steam sign-in is unavailable. Use your OpenWorld account for now."); }

async function remote(fetchFn, url, options) {
  return fetchFn(url, { ...options, redirect: "error", signal: AbortSignal.timeout(12000) });
}

async function post(cfg, fetchFn, path, body, admin = true) {
  const key = admin ? cfg.secret : cfg.key;
  const headers = { "content-type": "application/json", apikey: key };
  if (admin && !key.startsWith("sb_secret_")) headers.authorization = "Bearer " + key;
  const r = await remote(fetchFn, cfg.url + path, { method: "POST", headers, body: JSON.stringify(body) });
  if (!r.ok) unavailable();
  return r.json();
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function eligible(user) {
  return uuid.test(user?.id) && !user.is_anonymous && user.email_confirmed_at &&
    typeof user.email === "string" && user.email.includes("@") && !/@steam\.openworld\.invalid$/i.test(user.email);
}

async function account(cfg, authorization, fetchFn) {
  const invalid = new Problem(401, "Sign in to your OpenWorld account again before linking Steam.");
  if (!/^Bearer [^\s,]+$/i.test(authorization)) throw invalid;
  const r = await remote(fetchFn, cfg.url + "/auth/v1/user", { headers: { apikey: cfg.key, authorization } });
  if (r.status >= 500 || r.status === 429) unavailable();
  if (!r.ok) throw invalid;
  const user = await r.json();
  if (!eligible(user)) throw new Problem(403, "Sign in with a confirmed OpenWorld email before linking Steam.");
  return user.id;
}

async function signIn(cfg, steamId, fetchFn) {
  const owners = await post(cfg, fetchFn, "/rest/v1/rpc/steam_link_owner", { p_steam_id: steamId });
  if (!Array.isArray(owners)) unavailable();
  if (!owners.length)
    throw new Problem(404, "Create or sign in to an OpenWorld account first, then link Steam.");
  const { account_id: id, account_email: email } = owners[0];
  if (owners.length !== 1 || !uuid.test(id) || typeof email !== "string" || !email.includes("@")) unavailable();

  // Recovery is existing-user-only. A magiclink can instead create a new user if the
  // original email changes between the lookup and generation. Consume the code here.
  if (owners[0].pending_code !== false)
    throw new Problem(409, "Finish your email sign-in or password reset first, or sign in with your OpenWorld password.");
  const type = "recovery";
  const link = await post(cfg, fetchFn, "/auth/v1/admin/generate_link", { type, email });
  if (!eligible(link) || link.id !== id || link.email !== email || link.verification_type !== type ||
      typeof link.hashed_token !== "string" || !link.hashed_token) unavailable();
  const session = await post(cfg, fetchFn, "/auth/v1/verify", { type, token_hash: link.hashed_token }, false);
  if (!eligible(session.user) || session.user.id !== id || session.user.email !== email ||
      !session.access_token || !session.refresh_token || !(session.expires_in > 0)) unavailable();
  return session;
}

// This module also runs in Supabase. All identities are established by the server.
export async function steamAccount(cfg, fetchFn, action, user, steamId) {
  if (action === "status") {
    if (user !== null && !uuid.test(user)) unavailable();
    const linked = await post(cfg, fetchFn, "/rest/v1/rpc/steam_link_status", { p_user_id: user });
    if (typeof linked !== "boolean") unavailable();
    return { enabled: true, linking: true, linked: user !== null && linked };
  }
  if (typeof steamId !== "string" || !/^\d{17}$/.test(steamId)) unavailable();
  if (action === "signin") return signIn(cfg, steamId, fetchFn);
  if (action === "verify" && uuid.test(user)) {
    const rows = await post(cfg, fetchFn, "/rest/v1/rpc/steam_link_owner", { p_steam_id: steamId });
    if (!Array.isArray(rows)) unavailable();
    return { matches: rows.length === 1 && rows[0].account_id === user };
  }
  if (action !== "link" || !uuid.test(user)) unavailable();
  const result = await post(cfg, fetchFn, "/rest/v1/rpc/steam_link_account", { p_user_id: user, p_steam_id: steamId });
  if (result === "conflict")
    throw new Problem(409, "One of these accounts already has a different link. No changes were made.");
  if (result !== "linked") unavailable();
  return { linked: true };
}

export { account, Problem, remote, unavailable };
