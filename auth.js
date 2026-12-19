// Sign-in helpers served over plain HTTPS next to the WebSocket.
//
// POST /auth/login  {"login": "name or email", "password": "..."}
//   Lets players sign in with their username. The server looks the email up
//   with a Supabase secret key (never shipped in the game), then asks Supabase
//   for a session exactly like the game does for an email sign-in. A success
//   passes Supabase's own JSON through unchanged. Errors are {"error": "..."}
//   with a message the game shows as is. An unknown name and a wrong password
//   get the same reply, so names can't be probed.
//
// GET /confirmed
//   Where Supabase email links land (Site URL and redirect_to). Shows "email
//   confirmed", or a new-password form for a password reset link.
//
// Nothing here logs passwords, emails or keys.

const WINDOW_MS = 10 * 60_000;   // rate-limit window
const MAX_TRIES = 10;            // sign-in attempts per address per window
const BODY_LIMIT = 4096;

const WRONG = "Wrong username or password.";
const tries = new Map();   // address -> { count, until }

setInterval(() => {
  const now = Date.now();
  for (const [ip, t] of tries) if (t.until < now) tries.delete(ip);
}, 60_000).unref();

function clientAddress(req) {
  const forwarded = req.headers["x-forwarded-for"];
  const first = typeof forwarded === "string" ? forwarded.split(",")[0].trim() : "";
  return first || req.socket.remoteAddress || "unknown";
}

function overLimit(ip) {
  const now = Date.now();
  let t = tries.get(ip);
  if (!t || t.until < now) { t = { count: 0, until: now + WINDOW_MS }; tries.set(ip, t); }
  t.count++;
  return t.count > MAX_TRIES;
}

function json(res, code, body) {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((ok, no) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > BODY_LIMIT) { no(new Error("too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
    req.on("error", no);
  });
}

async function lookUpEmail(cfg, login) {
  const r = await fetch(`${cfg.url}/rest/v1/rpc/login_email`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: cfg.secret, authorization: `Bearer ${cfg.secret}` },
    body: JSON.stringify({ p_login: login }),
  });
  if (!r.ok) throw new Error(`lookup ${r.status}`);
  const found = await r.json().catch(() => null);
  return typeof found === "string" && found.includes("@") ? found : null;
}

async function login(req, res, cfg) {
  if (overLimit(clientAddress(req))) return json(res, 429, { error: "Too many sign-in attempts. Wait a few minutes, then try again." });

  let body;
  try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: "Enter your username and password." }); }
  const name = typeof body?.login === "string" ? body.login.trim() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  if (!name || !password || name.length > 200 || password.length > 200) return json(res, 400, { error: "Enter your username and password." });

  try {
    let email = name;
    if (!name.includes("@")) {
      if (!cfg.secret) return json(res, 503, { error: "Username sign-in isn't set up yet. Use your email for now." });
      email = await lookUpEmail(cfg, name);
      if (!email) return json(res, 401, { error: WRONG });
    }
    const r = await fetch(`${cfg.url}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { "content-type": "application/json", apikey: cfg.key },
      body: JSON.stringify({ email, password }),
    });
    const text = await r.text();
    if (r.ok) return json(res, 200, text);
    let problem = {};
    try { problem = JSON.parse(text) || {}; } catch { /* not JSON */ }
    const detail = `${problem.error_code || ""} ${problem.msg || ""} ${problem.error_description || ""} ${problem.error || ""}`.toLowerCase();
    if (detail.includes("email_not_confirmed") || detail.includes("not confirmed"))
      return json(res, 403, { error: "Confirm your email first. Open the link we sent you, then sign in.", code: "email_not_confirmed" });
    if (r.status === 429) return json(res, 429, { error: "Too many sign-in attempts. Wait a few minutes, then try again." });
    if (r.status === 400 || r.status === 401 || detail.includes("invalid")) return json(res, 401, { error: WRONG });
    return json(res, 502, { error: "Sign-in isn't available right now. Try again in a moment." });
  } catch {
    return json(res, 502, { error: "Sign-in isn't available right now. Try again in a moment." });
  }
}

function confirmedPage(cfg) {
  // The publishable key is public by design; the secret key never goes here.
  const settings = JSON.stringify({ url: cfg.url, key: cfg.key }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Courtyard</title>
<style>
  html,body{margin:0;height:100%;background:#101214;color:#e6e8eb;font:15px/1.5 "Segoe UI",Arial,sans-serif}
  main{min-height:100%;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box}
  .card{width:100%;max-width:400px;background:#121315;border:1px solid rgba(255,255,255,.1);border-radius:3px;padding:32px}
  h1{font-weight:400;font-size:24px;margin:0 0 8px;letter-spacing:.3px}
  p{color:#9aa1a8;margin:0 0 16px}
  label{display:block;color:#9aa1a8;font-size:13px;margin:12px 0 4px}
  input{width:100%;box-sizing:border-box;background:rgba(0,0,0,.3);color:#e6e8eb;border:1px solid rgba(255,255,255,.1);border-radius:3px;padding:9px 10px;font:inherit}
  input:focus{outline:none;border-color:rgba(217,204,176,.6)}
  button{margin-top:20px;width:100%;padding:10px;border:0;border-radius:3px;background:rgba(217,204,176,.22);color:#e6e8eb;font:inherit;cursor:pointer}
  button:hover{background:rgba(217,204,176,.34)} button:disabled{opacity:.5;cursor:default}
  .line{width:48px;height:1px;background:rgba(217,204,176,.6);margin-bottom:20px}
  .bad{color:#eda091} .good{color:#b3dbc2}
</style></head>
<body><main><div class="card"><div class="line"></div><div id="view"><h1>Courtyard</h1><p>One moment…</p></div></div></main>
<script>
const cfg = ${settings};
const view = document.getElementById("view");
const params = new URLSearchParams(location.hash.slice(1) || location.search.slice(1));
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
history.replaceState(null, "", location.pathname);   // keep the token out of the address bar
const token = params.get("access_token");
if (params.get("error") || params.get("error_description")) {
  view.innerHTML = '<h1>This link has expired</h1><p>' + esc(params.get("error_description") || "The link is no longer valid.") +
    '</p><p>Go back to the game. Use <b style="font-weight:400;color:#e6e8eb">Resend confirmation email</b> or <b style="font-weight:400;color:#e6e8eb">Forgot password?</b> to get a new one.</p>';
} else if (params.get("type") === "recovery" && token) {
  view.innerHTML = '<h1>Choose a new password</h1><p>Use at least 8 characters.</p>' +
    '<form id="f"><label for="p1">New password</label><input id="p1" type="password" autocomplete="new-password" required>' +
    '<label for="p2">Confirm password</label><input id="p2" type="password" autocomplete="new-password" required>' +
    '<p id="msg" style="margin:12px 0 0"></p><button id="go">Save password</button></form>';
  const msg = document.getElementById("msg");
  document.getElementById("f").addEventListener("submit", async (e) => {
    e.preventDefault();
    const p1 = document.getElementById("p1").value, p2 = document.getElementById("p2").value;
    msg.className = "bad";
    if (p1.length < 8) { msg.textContent = "Use at least 8 characters."; return; }
    if (p1 !== p2) { msg.textContent = "The passwords don't match."; return; }
    const go = document.getElementById("go"); go.disabled = true; msg.textContent = "";
    try {
      const r = await fetch(cfg.url + "/auth/v1/user", { method: "PUT",
        headers: { "content-type": "application/json", apikey: cfg.key, authorization: "Bearer " + token },
        body: JSON.stringify({ password: p1 }) });
      if (r.ok) { view.innerHTML = '<h1>Password saved</h1><p class="good">Go back to the game and sign in with your new password.</p>'; return; }
      const j = await r.json().catch(() => ({}));
      msg.textContent = j.msg || j.error_description || j.message || "That didn't work. Request a new link from the game.";
    } catch { msg.textContent = "Couldn't reach the account service. Check your connection."; }
    go.disabled = false;
  });
} else {
  view.innerHTML = '<h1>Email confirmed</h1><p class="good">Your account is ready.</p><p>Go back to the game and sign in.</p>';
}
</script></body></html>`;
}

// Returns true when the request was one of these routes.
export function handleAuthRoutes(req, res, cfg) {
  const path = (req.url || "").split("?")[0];
  if (path === "/auth/login") {
    if (req.method !== "POST") { json(res, 405, { error: "Use POST." }); return true; }
    login(req, res, cfg);
    return true;
  }
  if (path === "/confirmed" && req.method === "GET") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" });
    res.end(confirmedPage(cfg));
    return true;
  }
  return false;
}
