#!/usr/bin/env node
// Local script: completes the Spotify Authorization Code flow and writes the resulting
// refresh token into .dev.vars and production D1 (spotify_auth, with authorized_at =
// now -- refresh tokens expire 180 days after that). Run with `npm run oauth:setup`.
// `--store-only --authorized-at YYYY-MM-DD` skips the browser step and copies the
// token already in .dev.vars into D1 (used once to seed the table, 2026-12-22).
//
// Prerequisites: SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET already set in .dev.vars,
// and a Spotify Developer app with redirect URI http://127.0.0.1:8888/callback.

const http = require("http");
const https = require("https");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { execSync, execFileSync } = require("child_process");
const os = require("os");

const DEV_VARS_PATH = path.join(__dirname, "..", ".dev.vars");
const REDIRECT_URI = "http://127.0.0.1:8888/callback";
const SCOPES = [
  "user-read-recently-played",
  "user-top-read",
  "playlist-modify-private",
  "playlist-read-private",
].join(" ");

function loadDevVars() {
  const vars = {};
  if (!fs.existsSync(DEV_VARS_PATH)) return vars;
  for (const line of fs.readFileSync(DEV_VARS_PATH, "utf8").split("\n")) {
    const match = line.match(/^([A-Z_]+)=(.*)$/);
    if (match) vars[match[1]] = match[2];
  }
  return vars;
}

function writeDevVar(key, value) {
  const vars = loadDevVars();
  vars[key] = value;
  const body = Object.entries(vars)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n") + "\n";
  fs.writeFileSync(DEV_VARS_PATH, body);
}

// Writes the token into production D1 via a temp SQL file (0600, deleted after) so it
// never appears on a command line or in shell history.
function storeInD1(refreshToken, authorizedAt) {
  const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
  const file = path.join(os.tmpdir(), `spotify-auth-${process.pid}.sql`);
  fs.writeFileSync(
    file,
    `INSERT INTO spotify_auth (id, refresh_token, authorized_at, updated_at) VALUES (1, ${q(refreshToken)}, ${q(authorizedAt)}, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET refresh_token = excluded.refresh_token, authorized_at = excluded.authorized_at, updated_at = excluded.updated_at;\n`,
    { mode: 0o600 }
  );
  try {
    execFileSync("npx", ["wrangler", "d1", "execute", "MUSIC_DB", "--remote", "--file", file, "--yes"], {
      cwd: path.join(__dirname, ".."),
      stdio: ["ignore", "ignore", "inherit"],
    });
  } finally {
    fs.unlinkSync(file);
  }
}

function tokenRequest(clientId, clientSecret, code) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
  }).toString();

  const auth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "accounts.spotify.com",
        path: "/api/token",
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(body),
          Authorization: `Basic ${auth}`,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            reject(new Error(`Token exchange failed (${res.statusCode}): ${data}`));
          } else {
            resolve(JSON.parse(data));
          }
        });
      }
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

async function main() {
  const vars = loadDevVars();
  const args = process.argv.slice(2);
  if (args.includes("--store-only")) {
    const at = args[args.indexOf("--authorized-at") + 1];
    if (!args.includes("--authorized-at") || !/^\d{4}-\d{2}-\d{2}/.test(at || "")) {
      throw new Error("--store-only needs --authorized-at YYYY-MM-DD (when you last approved the app)");
    }
    if (!vars.SPOTIFY_REFRESH_TOKEN) throw new Error("no SPOTIFY_REFRESH_TOKEN in .dev.vars");
    storeInD1(vars.SPOTIFY_REFRESH_TOKEN, at);
    console.log(`Stored the .dev.vars refresh token in D1 (authorized_at ${at}).`);
    return;
  }
  const clientId = vars.SPOTIFY_CLIENT_ID;
  const clientSecret = vars.SPOTIFY_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    console.error(
      "Missing SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET in .dev.vars.\n" +
        "Create a Spotify app at https://developer.spotify.com/dashboard, add redirect URI\n" +
        `${REDIRECT_URI}, and paste the Client ID/Secret into .dev.vars first.`
    );
    process.exit(1);
  }

  const state = crypto.randomBytes(8).toString("hex");
  const authorizeUrl =
    "https://accounts.spotify.com/authorize?" +
    new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      scope: SCOPES,
      redirect_uri: REDIRECT_URI,
      state,
    }).toString();

  console.log("\nOpen this URL and approve access (it should open automatically):\n");
  console.log(authorizeUrl + "\n");

  try {
    const opener =
      process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
    execSync(`${opener} "${authorizeUrl}"`);
  } catch {
    // fine if this fails — the user can click the printed URL manually
  }

  const code = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, REDIRECT_URI);
      if (url.pathname !== "/callback") {
        res.writeHead(404);
        res.end();
        return;
      }
      const returnedState = url.searchParams.get("state");
      const err = url.searchParams.get("error");
      const authCode = url.searchParams.get("code");

      res.writeHead(200, { "Content-Type": "text/html" });
      if (err || returnedState !== state || !authCode) {
        res.end("<h1>Auth failed</h1>You can close this tab and check the terminal.");
        server.close();
        reject(new Error(err || "state mismatch or missing code"));
        return;
      }
      res.end("<h1>Success</h1>You can close this tab and go back to the terminal.");
      server.close();
      resolve(authCode);
    });
    server.listen(8888);
  });

  console.log("Exchanging authorization code for tokens...");
  const tokens = await tokenRequest(clientId, clientSecret, code);

  writeDevVar("SPOTIFY_REFRESH_TOKEN", tokens.refresh_token);
  const authorizedAt = new Date().toISOString().replace("T", " ").slice(0, 19);
  try {
    storeInD1(tokens.refresh_token, authorizedAt);
  } catch {
    // First-time setup runs this before the D1 database exists (README step 4 vs 5).
    console.log(
      "\nCouldn't write D1 yet (database or spotify_auth table not created?). After it exists, run:\n" +
        `  node scripts/spotify-oauth-setup.js --store-only --authorized-at ${authorizedAt.slice(0, 10)}`
    );
  }
  const expires = new Date(Date.now() + 180 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  console.log(`\nDone. Refresh token written to .dev.vars (expires ~${expires}).`);
  console.log(
    "Production uses the D1 copy as soon as it is stored. Also update the fallback secret:\n" +
      `  wrangler pages secret put SPOTIFY_REFRESH_TOKEN --project-name music-dashboard && npm run deploy\n`
  );
}

main().catch((err) => {
  console.error("\nOAuth setup failed:", err.message);
  process.exit(1);
});
