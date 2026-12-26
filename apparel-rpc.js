// Only the game server has the gate. Supabase derives the proposer from their JWT.
export async function delegatedTrades(url, key, gate, request = fetch) {
  if (!url || !key || !gate || gate.length < 32 || gate.trim() !== gate)
    throw new Error("Missing server trade configuration");
  async function post(name, body, token) {
    const headers = { apikey: key, "content-type": "application/json", "x-openworld-community": gate };
    if (token) headers.authorization = "Bearer " + token;
    const res = await request(url + "/rest/v1/rpc/" + name, {
      method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) throw new Error("Trade service unavailable (" + res.status + ")");
    return res.json();
  }
  if (await post("apparel_ready", {}) !== true) throw new Error("Trade database is not ready");
  return (fn, {p_a, ...args}, token) => {
    if (fn !== "commit_apparel" || !token || token.startsWith("guest:"))
      throw new Error("Account required for trade");
    return post("apparel_trade", args, token);
  };
}
