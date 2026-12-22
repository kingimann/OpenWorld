// Deploy as openworld-steam with steamaccounts.js one directory above this entrypoint.
// Pin the SHA-256 digest of the dedicated random server token at deployment.
// No Steam publisher key, player session or service-role key in source.
import { steamAccount, Problem } from "../steamaccounts.js";

const expected = "__SERVER_TOKEN_SHA256__";
function reply(data, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

export async function handle(req, env, fetchFn, digest = expected) {
  const bearer = req.headers.get("authorization") || "";
  if (req.method !== "POST" || !/^Bearer [a-f0-9]{64}$/.test(bearer)) return reply({}, 401);
  const token = new TextEncoder().encode(bearer.slice(7));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", token));
  if (Array.from(hash, n => n.toString(16).padStart(2, "0")).join("") !== digest) return reply({}, 401);
  let action;
  try {
    const body = await req.json();
    action = body.action;
    const cfg = { url: env.get("SUPABASE_URL"), key: env.get("SUPABASE_ANON_KEY"), secret: env.get("SUPABASE_SERVICE_ROLE_KEY") };
    if (!cfg.secret || !cfg.key || !cfg.url) return reply({}, 503);
    return reply(await steamAccount(cfg, fetchFn, action, body.user, body.steamId));
  } catch (e) {
    if (e instanceof Problem && e.code === 404) return reply({ reason: "unlinked" }, 404);
    if (e instanceof Problem && e.code === 409)
      return reply({ reason: action === "link" ? "conflict" : "pending" }, 409);
    return reply({}, 503);
  }
}

if (typeof Deno !== "undefined") Deno.serve(req => handle(req, Deno.env, fetch));
