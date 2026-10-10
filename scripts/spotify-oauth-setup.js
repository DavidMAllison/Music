#!/usr/bin/env node
// One-time local script: completes the Spotify Authorization Code flow and
// writes the resulting refresh token into .dev.vars. Run with `npm run oauth:setup`.
//
// Prerequisites: SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET already set in .dev.vars,
// and a Spotify Developer app with redirect URI http://127.0.0.1:8888/callback.

const http = require("http");
const https = require("https");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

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
  console.log("\nDone. SPOTIFY_REFRESH_TOKEN written to .dev.vars.");
  console.log(
    "Remember to also set it in production with:\n" +
      `  wrangler pages secret put SPOTIFY_REFRESH_TOKEN\n`
  );
}

main().catch((err) => {
  console.error("\nOAuth setup failed:", err.message);
  process.exit(1);
});
