// Which game builds may play online.
//
// MIN_CLIENT (env) is the oldest build the server lets in. UPDATE_MANIFEST
// (env, optional) is the game's published update list, e.g.
//   https://github.com/kingimann/openworld/releases/latest/download/manifest.json
// When set, the server reads it every few minutes and also refuses builds
// below its minBuild, so publishing a required update needs no server change.
// GET /version reports both, for the game and for checks.

export function createUpdates({ minClient = 0, manifestUrl = "", protocol = 0, everyMs = 5 * 60_000, fetcher = globalThis.fetch } = {}) {
  let latest = 0, required = 0, version = "", checkedAt = 0, timer = null;

  async function refresh() {
    if (!manifestUrl || !fetcher) return;
    try {
      const res = await fetcher(manifestUrl + (manifestUrl.includes("?") ? "&" : "?") + "t=" + Date.now(), { redirect: "follow" });
      if (!res.ok) return;
      const m = await res.json();
      if (Number.isInteger(m?.build) && m.build > 0) latest = m.build;
      if (Number.isInteger(m?.minBuild) && m.minBuild >= 0 && m.minBuild <= latest) required = m.minBuild;
      if (typeof m?.version === "string") version = m.version.slice(0, 32);
      checkedAt = Date.now();
    } catch { /* keep the last known values */ }
  }

  const api = {
    get min() { return Math.max(minClient, required); },
    get latest() { return latest; },
    outdated(v) { return (Number.isInteger(v) ? v : 0) < api.min; },
    info() { return { protocol, minClient: api.min, latest, version, manifest: manifestUrl || null, checked: checkedAt || null }; },
    route(req, res) {
      if (req.url !== "/version" && !req.url.startsWith("/version?")) return false;
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(api.info()));
      return true;
    },
    refresh,
    start() {
      if (!manifestUrl || timer) return api;
      refresh();
      timer = setInterval(refresh, everyMs);
      timer.unref?.();
      return api;
    },
    stop() { clearInterval(timer); timer = null; },
  };
  return api;
}

// The error a too-old game gets. `update: true` makes it open its updater.
export function outdatedMessage(updates) {
  return { t: "error", update: true, minClient: updates.min, latest: updates.latest,
           msg: "This game is out of date. Update to the latest version to play online." };
}
