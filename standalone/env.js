// Defaults for the standalone dedicated server (the downloadable program, see
// standalone/README.md). Imported before server.js so every module sees them.
// Anything already set (environment, the dashboard's server.json) wins.
import os from "node:os";
import path from "node:path";

const defaults = {
  MASTER_URL: "https://character-multiplayer.onrender.com",       // the main server list
  SUPABASE_URL: "https://xvrcbtnnmjgdauldnqiq.supabase.co",        // sign-in (public values, the same the game ships with)
  SUPABASE_KEY: "sb_publishable_FY_psQ1rvUyylul5ukgfBA_CCBpw3-O",
  HOST_NAME: `${os.hostname().replace(/[^A-Za-z0-9 ]/g, " ").trim().slice(0, 20) || "My"} server`,
};
for (const [k, v] of Object.entries(defaults)) if (!process.env[k]) process.env[k] = v;

// Settings and saves: next to the program unless DATA_DIR says otherwise
// (the Windows tray app points it at %LOCALAPPDATA%\OpenWorld Server).
// Run with plain node (node standalone/main.js) it uses ./data like the normal server.
const packaged = !/^node(\.exe)?$/i.test(path.basename(process.execPath));
if (!process.env.DATA_DIR) process.env.DATA_DIR = packaged ? path.join(path.dirname(process.execPath), "data") : path.resolve("data");
