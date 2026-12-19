// Builds the standalone dedicated server: one program per platform with Node
// built in (Node single executable applications), so hosts need neither Node
// nor the game.
//
//   node standalone/build.mjs [--version 1.0.0] [--only linux|windows] [--no-tray]
//
// Output in standalone/dist/:
//   openworld-server-<v>-linux-x64.tar.gz   openworld-server (the server) + README
//   openworld-server-<v>-windows-x64.zip    OpenWorld Server.exe (tray app) + openworld-server.exe + README
//   SHA256SUMS
//
// Needs: network (Node binaries from nodejs.org, npm packages esbuild and
// postject), and for the tray app the .NET SDK (dotnet build, works on Linux).
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const VERSION = opt("--version", JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version);
const ONLY = opt("--only", "");
const NODE = opt("--node", process.version);   // the blob must come from the same Node version as the binaries
const work = path.join(here, ".build");
const dist = path.join(here, "dist");
const sh = (cmd, a, o = {}) => execFileSync(cmd, a, { stdio: "inherit", ...o });
fs.mkdirSync(work, { recursive: true });
fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });
if (NODE !== process.version) throw new Error(`Build with Node ${NODE} (this is ${process.version}): the SEA blob must match the binaries.`);

// Tools, kept out of the server's own package.json.
const tools = path.join(work, "tools");
if (!fs.existsSync(path.join(tools, "node_modules", "esbuild")) || !fs.existsSync(path.join(tools, "node_modules", "postject"))) {
  fs.mkdirSync(tools, { recursive: true });
  fs.writeFileSync(path.join(tools, "package.json"), '{"private":true}');
  sh("npm", ["install", "--silent", "--no-audit", "--no-fund", "esbuild@0.25", "postject@1.0.0-alpha.6"], { cwd: tools });
}
const esbuild = (await import(path.join(tools, "node_modules", "esbuild", "lib", "main.js"))).default;

// ---- 1. One CommonJS file ----
// Data files the modules read next to themselves (new URL("./x.json", import.meta.url))
// travel as SEA assets and are written to a folder at start; import.meta.url points there.
const ASSETS = ["odregistry.json", "quests.json", "shops.json", "components-schema.json"].filter((f) => fs.existsSync(path.join(root, f)));
const buildId = crypto.createHash("sha256").update(VERSION + ASSETS.map((f) => fs.readFileSync(path.join(root, f))).join("")).digest("hex").slice(0, 12);
const banner = `
var __owRes = (function () {
  var path = require("path"), fs = require("fs"), os = require("os"), sea = null;
  try { sea = require("node:sea"); } catch (e) {}
  if (!sea || !sea.isSea()) return path.resolve(__dirname, "..", "..");
  var dir = path.join(os.tmpdir(), "openworld-server-${buildId}");
  fs.mkdirSync(dir, { recursive: true });
  ${JSON.stringify(ASSETS)}.forEach(function (n) {
    var f = path.join(dir, n);
    if (!fs.existsSync(f)) { var t = f + "." + process.pid; fs.writeFileSync(t, Buffer.from(sea.getAsset(n))); fs.renameSync(t, f); }
  });
  return dir;
})();
var __owMetaUrl = require("url").pathToFileURL(require("path").join(__owRes, "server.js")).href;
process.env.OPENWORLD_SERVER_VERSION = process.env.OPENWORLD_SERVER_VERSION || ${JSON.stringify(VERSION)};`;
await esbuild.build({
  entryPoints: [path.join(here, "main.js")], bundle: true, platform: "node", format: "cjs", target: "node22",
  outfile: path.join(work, "bundle.cjs"), external: ["bufferutil", "utf-8-validate"], define: { "import.meta.url": "__owMetaUrl" },
  banner: { js: banner }, logLevel: "warning", legalComments: "none",
});
console.log(`bundle.cjs ${(fs.statSync(path.join(work, "bundle.cjs")).size / 1024).toFixed(0)} KB`);

// ---- 2. SEA blob ----
const seaConfig = { main: path.join(work, "bundle.cjs"), output: path.join(work, "sea.blob"), disableExperimentalSEAWarning: true,
                    useSnapshot: false, useCodeCache: false, assets: Object.fromEntries(ASSETS.map((f) => [f, path.join(root, f)])) };
fs.writeFileSync(path.join(work, "sea.json"), JSON.stringify(seaConfig, null, 2));
sh(process.execPath, ["--experimental-sea-config", path.join(work, "sea.json")]);

// ---- 3. Node binaries with the blob inside ----
async function download(url, file) {
  if (fs.existsSync(file)) return file;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  fs.writeFileSync(file + ".part", Buffer.from(await r.arrayBuffer()));
  fs.renameSync(file + ".part", file);
  return file;
}
const sums = await (await fetch(`https://nodejs.org/dist/${NODE}/SHASUMS256.txt`)).text();
function checkSum(file, name) {
  const want = sums.split("\n").find((l) => l.endsWith("  " + name))?.split(/\s+/)[0];
  const got = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  if (!want || want !== got) throw new Error(`${name}: checksum does not match nodejs.org`);
}
function inject(binary, macho = false) {
  sh(process.execPath, [path.join(tools, "node_modules", "postject", "dist", "cli.js"), binary, "NODE_SEA_BLOB", path.join(work, "sea.blob"),
                        "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2", ...(macho ? ["--macho-segment-name", "NODE_SEA"] : [])]);
}
const readme = fs.readFileSync(path.join(here, "README.txt"), "utf8").replaceAll("{VERSION}", VERSION);
const outputs = [];

if (ONLY !== "windows") {
  const name = `node-${NODE}-linux-x64`;
  const tgz = await download(`https://nodejs.org/dist/${NODE}/${name}.tar.xz`, path.join(work, `${name}.tar.xz`));
  checkSum(tgz, `${name}.tar.xz`);
  const stage = path.join(work, "linux");
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  sh("tar", ["-xJf", tgz, "-C", work, `${name}/bin/node`]);
  const bin = path.join(stage, "openworld-server");
  fs.copyFileSync(path.join(work, name, "bin", "node"), bin);
  fs.chmodSync(bin, 0o755);
  inject(bin);
  fs.writeFileSync(path.join(stage, "README.txt"), readme);
  fs.copyFileSync(path.join(root, "deploy", "install.sh"), path.join(stage, "install.sh"));
  fs.chmodSync(path.join(stage, "install.sh"), 0o755);
  const out = path.join(dist, `openworld-server-${VERSION}-linux-x64.tar.gz`);
  sh("tar", ["-czf", out, "-C", stage, "openworld-server", "install.sh", "README.txt"]);
  outputs.push(out);
}

if (ONLY !== "linux") {
  const name = `node-${NODE}-win-x64`;
  const zip = await download(`https://nodejs.org/dist/${NODE}/${name}.zip`, path.join(work, `${name}.zip`));
  checkSum(zip, `${name}.zip`);
  const stage = path.join(work, "windows");
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  sh("unzip", ["-o", "-q", zip, `${name}/node.exe`, "-d", work]);
  const exe = path.join(stage, "openworld-server.exe");
  fs.copyFileSync(path.join(work, name, "node.exe"), exe);
  inject(exe);
  if (!args.includes("--no-tray")) {
    const trayOut = path.join(work, "tray-out");
    sh("dotnet", ["build", path.join(here, "tray", "OpenWorldServer.csproj"), "-c", "Release", "-nologo", "-v:q", `-p:Version=${VERSION}`, "-o", trayOut]);
    fs.copyFileSync(path.join(trayOut, "OpenWorld Server.exe"), path.join(stage, "OpenWorld Server.exe"));
  }
  fs.writeFileSync(path.join(stage, "README.txt"), readme.replace(/\n/g, "\r\n"));
  const out = path.join(dist, `openworld-server-${VERSION}-windows-x64.zip`);
  sh("zip", ["-q", "-j", out, ...fs.readdirSync(stage).map((f) => path.join(stage, f))]);
  outputs.push(out);
}

const lines = outputs.map((f) => `${crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex")}  ${path.basename(f)}`);
fs.writeFileSync(path.join(dist, "SHA256SUMS"), lines.join("\n") + "\n");
for (const f of outputs) console.log(`${path.basename(f)}  ${(fs.statSync(f).size / 1048576).toFixed(1)} MB`);
