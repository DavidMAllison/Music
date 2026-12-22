#!/usr/bin/env node
// One-time historical backfill from Spotify's "Extended Streaming History" export.
// Usage: node scripts/import-extended-history.js <path-to-export.zip-or-folder>
//
// Requires .dev.vars to have PAGES_API_BASE (your deployed Pages URL) and ADMIN_KEY,
// since it authenticates against the same /api/spotify-token and /api/import routes
// the rest of the app uses -- no separate copy of the Spotify refresh token needed here.

const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

const DEV_VARS_PATH = path.join(__dirname, "..", ".dev.vars");
const SHORT_PLAY_THRESHOLD_MS = 30000; // skip plays under 30s -- likely skips, not real listens
const IMPORT_BATCH_SIZE = 500; // rows per /api/import POST
const CACHE_PATH = path.join(__dirname, "..", "tmp-import", "artist-resolution-cache.json");
const REVIEW_LOG_PATH = path.join(__dirname, "..", "tmp-import", "artist-resolution-review.json");
const CHECKPOINT_EVERY = 25; // save the cache to disk every N artists processed

// MusicBrainz has no daily quota (their own policy is ~1 req/sec, sustainable
// indefinitely), so it's the primary artist-ID source. Spotify Development Mode
// apps appear to share one small app-wide daily request quota (confirmed
// empirically 2026-07-29: two structurally different endpoints both capped out
// at ~500 requests before the same ~23hr punitive cooldown) -- Spotify search is
// only used as a fallback for artists MusicBrainz can't resolve, and capped well
// under that ceiling so a single run never re-triggers the cooldown.
const MB_REQUEST_DELAY_MS = 1100;
// Same string as APP_USER_AGENT in functions/_shared.js -- change them together.
const MB_USER_AGENT = "MusicDashboard/1.0 ( https://github.com/DavidMAllison/Music )";
const SPOTIFY_REQUEST_DELAY_MS = 750;
const SPOTIFY_DAILY_BUDGET = 450;

// The export's master_metadata_track_name / _album_artist_name / _album_album_name
// fields are Spotify's own metadata captured at play-time -- no API call needed for
// those. The only field the import actually needs from the API is artist_id (the join
// key for genre classification), and that only needs to be resolved once per unique
// ARTIST, not once per unique track -- cutting API calls by ~70% for a typical library.
// Resolution is exact-match-or-review, never guessed: an artist name resolves only on
// a single confident exact-name match (case-insensitive); zero matches or multiple
// distinct artists sharing that name get logged instead, per the user's explicit
// request to review those together rather than risk mis-tagging.
//
// Resolution cache (tmp-import/artist-resolution-cache.json) persists per-artist
// progress across runs, since MusicBrainz coverage runs long (~12hrs first time) and
// the Spotify fallback is deliberately spread across multiple daily runs to stay
// under its quota -- re-running this script should never redo work already done.

function loadDevVars() {
  const vars = {};
  for (const line of fs.readFileSync(DEV_VARS_PATH, "utf8").split("\n")) {
    const match = line.match(/^([A-Z_]+)=(.*)$/);
    if (match) vars[match[1]] = match[2];
  }
  return vars;
}

function extractIfZip(inputPath) {
  if (!inputPath.endsWith(".zip")) return inputPath;
  const outDir = path.join(__dirname, "..", "tmp-import");
  fs.mkdirSync(outDir, { recursive: true });
  console.log(`Unzipping ${inputPath} -> ${outDir}`);
  execSync(`unzip -o "${inputPath}" -d "${outDir}"`, { stdio: "inherit" });
  return outDir;
}

function findHistoryFiles(dir) {
  const found = [];
  function walk(d) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/^Streaming_History_Audio_.*\.json$/.test(entry.name)) found.push(full);
    }
  }
  walk(dir);
  return found;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function loadCache() {
  if (!fs.existsSync(CACHE_PATH)) return {};
  return JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));
}

function saveCache(cache) {
  fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
  fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2));
}

async function getAccessToken(pagesBase, adminKey) {
  const res = await fetch(`${pagesBase}/api/spotify-token`, {
    headers: { "x-admin-key": adminKey },
  });
  if (!res.ok) throw new Error(`Failed to get access token (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return data.access_token;
}

// ---------- MusicBrainz resolution ----------

async function mbSearchArtist(name) {
  const url = `https://musicbrainz.org/ws/2/artist/?${new URLSearchParams({
    query: `artist:"${name}"`,
    fmt: "json",
  })}`;
  const res = await fetch(url, { headers: { "User-Agent": MB_USER_AGENT } });
  if (res.status === 503) {
    await sleep(2000);
    return mbSearchArtist(name);
  }
  if (!res.ok) throw new Error(`MusicBrainz search failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return data.artists || [];
}

async function mbGetSpotifyId(mbid) {
  const url = `https://musicbrainz.org/ws/2/artist/${mbid}?inc=url-rels&fmt=json`;
  const res = await fetch(url, { headers: { "User-Agent": MB_USER_AGENT } });
  if (res.status === 503) {
    await sleep(2000);
    return mbGetSpotifyId(mbid);
  }
  if (!res.ok) throw new Error(`MusicBrainz lookup failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  const rel = (data.relations || []).find((r) => r.url?.resource?.includes("open.spotify.com/artist"));
  return rel ? rel.url.resource.split("/").pop() : null;
}

// Returns { status: "resolved", artist_id, artist_name } | { status: "not_found" } |
// { status: "ambiguous", candidates }
async function resolveViaMusicBrainz(name) {
  const items = await mbSearchArtist(name);
  const exact = items.filter((a) => a.name.trim().toLowerCase() === name.trim().toLowerCase());
  const distinct = [...new Map(exact.map((a) => [a.id, a])).values()];
  if (distinct.length === 0) return { status: "not_found" };
  if (distinct.length > 1) {
    return {
      status: "ambiguous",
      candidates: distinct.map((a) => ({ mbid: a.id, name: a.name, score: a.score })),
    };
  }
  const spotifyId = await mbGetSpotifyId(distinct[0].id);
  if (!spotifyId) return { status: "not_found" };
  return { status: "resolved", artist_id: spotifyId, artist_name: name };
}

// ---------- Spotify fallback resolution ----------

async function spotifySearchArtist(token, name) {
  const url = `https://api.spotify.com/v1/search?${new URLSearchParams({
    q: `artist:"${name}"`,
    type: "artist",
    limit: "10",
  })}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 429) {
    const retryAfter = Number(res.headers.get("Retry-After") || "1");
    const err = new Error("spotify_rate_limited");
    err.retryAfter = retryAfter;
    throw err;
  }
  if (!res.ok) throw new Error(`Spotify /search failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return data.artists?.items || [];
}

async function resolveViaSpotify(token, name) {
  const items = await spotifySearchArtist(token, name);
  const exact = items.filter((a) => a.name.trim().toLowerCase() === name.trim().toLowerCase());
  const distinctIds = [...new Map(exact.map((a) => [a.id, a])).values()];
  if (distinctIds.length === 1) {
    return { status: "resolved", artist_id: distinctIds[0].id, artist_name: distinctIds[0].name };
  }
  if (distinctIds.length === 0) return { status: "not_found" };
  return {
    status: "ambiguous",
    candidates: distinctIds.map((a) => ({ id: a.id, name: a.name, popularity: a.popularity, genres: a.genres })),
  };
}

// ---------- Main ----------

async function main() {
  const inputArg = process.argv[2];
  if (!inputArg) {
    console.error("Usage: node scripts/import-extended-history.js <path-to-export.zip-or-folder>");
    process.exit(1);
  }

  const vars = loadDevVars();
  const pagesBase = vars.PAGES_API_BASE;
  const adminKey = vars.ADMIN_KEY;
  if (!pagesBase || !adminKey) {
    console.error("PAGES_API_BASE and ADMIN_KEY must be set in .dev.vars first.");
    process.exit(1);
  }

  const dir = extractIfZip(inputArg);
  const files = findHistoryFiles(dir);
  if (!files.length) {
    console.error(`No Streaming_History_Audio_*.json files found under ${dir}`);
    process.exit(1);
  }
  console.log(`Found ${files.length} history file(s).`);

  const rawEntries = [];
  for (const file of files) {
    const entries = JSON.parse(fs.readFileSync(file, "utf8"));
    rawEntries.push(...entries);
  }
  console.log(`${rawEntries.length} total streaming events.`);

  const filtered = rawEntries.filter(
    (e) =>
      e.spotify_track_uri &&
      e.master_metadata_track_name &&
      e.master_metadata_album_artist_name &&
      e.ms_played >= SHORT_PLAY_THRESHOLD_MS
  );
  console.log(
    `${filtered.length} events kept after dropping non-track plays and plays under ${SHORT_PLAY_THRESHOLD_MS / 1000}s.`
  );

  const artistNames = [...new Set(filtered.map((e) => e.master_metadata_album_artist_name))];
  console.log(`${artistNames.length} unique artists in export.`);

  const cache = loadCache();
  const alreadyCached = artistNames.filter((n) => cache[n]).length;
  console.log(`${alreadyCached} already have a cached resolution result from a prior run.`);

  // --- Phase 1: MusicBrainz, for any artist never checked before ---
  const needsMb = artistNames.filter((n) => !cache[n]);
  if (needsMb.length) {
    console.log(`\nResolving ${needsMb.length} artists via MusicBrainz...`);
    let checked = 0;
    for (const name of needsMb) {
      let result;
      try {
        result = await resolveViaMusicBrainz(name);
      } catch (err) {
        console.log(`  "${name}" MusicBrainz lookup failed (${err.message}) -- treating as not_found.`);
        result = { status: "not_found" };
      }
      cache[name] = { mb: result };
      checked++;
      if (checked % CHECKPOINT_EVERY === 0) {
        saveCache(cache);
        console.log(`  MusicBrainz: ${checked}/${needsMb.length} checked, saved checkpoint.`);
      }
      await sleep(MB_REQUEST_DELAY_MS);
    }
    saveCache(cache);
    const mbResolved = needsMb.filter((n) => cache[n].mb.status === "resolved").length;
    console.log(`MusicBrainz phase done: ${mbResolved}/${needsMb.length} newly resolved.`);
  } else {
    console.log("All artists already checked against MusicBrainz in a prior run.");
  }

  // --- Phase 2: Spotify fallback, budget-limited, for artists MB couldn't resolve ---
  const needsSpotify = artistNames.filter((n) => cache[n].mb.status !== "resolved" && !cache[n].spotify);
  console.log(`\n${needsSpotify.length} artists still need Spotify fallback (MusicBrainz had no linked Spotify ID).`);

  if (needsSpotify.length) {
    const batch = needsSpotify.slice(0, SPOTIFY_DAILY_BUDGET);
    console.log(
      `Attempting ${batch.length} via Spotify search this run` +
        (needsSpotify.length > batch.length ? ` (${needsSpotify.length - batch.length} deferred to a future run, daily budget).` : ".")
    );
    let token = await getAccessToken(pagesBase, adminKey);
    let checked = 0;
    for (const name of batch) {
      let result;
      try {
        result = await resolveViaSpotify(token, name);
      } catch (err) {
        if (err.message === "spotify_rate_limited") {
          if (err.retryAfter > 60) {
            console.log(
              `\nHit Spotify's quota (Retry-After ${err.retryAfter}s, ~${(err.retryAfter / 3600).toFixed(1)}hrs) ` +
                `after ${checked}/${batch.length} this run. Stopping here -- re-run tomorrow to continue, ` +
                `progress is saved.`
            );
            saveCache(cache);
            break;
          }
          console.log(`  transient 429, sleeping ${err.retryAfter}s...`);
          await sleep((err.retryAfter + 0.5) * 1000);
          try {
            token = await getAccessToken(pagesBase, adminKey);
            result = await resolveViaSpotify(token, name);
          } catch {
            result = { status: "not_found" };
          }
        } else {
          console.log(`  "${name}" failed (${err.message}) -- refreshing token and retrying...`);
          token = await getAccessToken(pagesBase, adminKey);
          try {
            result = await resolveViaSpotify(token, name);
          } catch {
            result = { status: "not_found" };
          }
        }
      }
      cache[name].spotify = result;
      checked++;
      if (checked % CHECKPOINT_EVERY === 0) {
        saveCache(cache);
        console.log(`  Spotify: ${checked}/${batch.length} checked, saved checkpoint.`);
      }
      if (checked < batch.length) await sleep(SPOTIFY_REQUEST_DELAY_MS);
    }
    saveCache(cache);
  }

  // --- Build final artist_id map + review lists from the cache ---
  const artistInfo = new Map();
  const needsReview = { not_found: [], ambiguous: [] };
  let pendingNextRun = 0;
  for (const name of artistNames) {
    const entry = cache[name];
    if (entry.mb.status === "resolved") {
      artistInfo.set(name, { artist_id: entry.mb.artist_id, artist_name: entry.mb.artist_name });
      continue;
    }
    if (entry.spotify?.status === "resolved") {
      artistInfo.set(name, { artist_id: entry.spotify.artist_id, artist_name: entry.spotify.artist_name });
      continue;
    }
    if (!entry.spotify) {
      pendingNextRun++;
      continue;
    }
    if (entry.mb.status === "ambiguous" || entry.spotify.status === "ambiguous") {
      needsReview.ambiguous.push({
        export_name: name,
        mb_candidates: entry.mb.candidates || [],
        spotify_candidates: entry.spotify.candidates || [],
      });
    } else {
      needsReview.not_found.push(name);
    }
  }

  console.log(
    `\nResolved ${artistInfo.size}/${artistNames.length} artists ` +
      `(${needsReview.not_found.length} not found, ${needsReview.ambiguous.length} ambiguous, ` +
      `${pendingNextRun} pending a future run's Spotify budget).`
  );

  fs.mkdirSync(path.dirname(REVIEW_LOG_PATH), { recursive: true });
  fs.writeFileSync(REVIEW_LOG_PATH, JSON.stringify({ ...needsReview, pending_next_run_count: pendingNextRun }, null, 2));
  console.log(`Wrote review/status summary to ${REVIEW_LOG_PATH}.`);

  const plays = [];
  let skipped = 0;
  for (const e of filtered) {
    const info = artistInfo.get(e.master_metadata_album_artist_name);
    if (!info) {
      skipped++;
      continue;
    }
    plays.push({
      played_at: e.ts,
      track_id: e.spotify_track_uri.split(":")[2],
      track_name: e.master_metadata_track_name,
      artist_id: info.artist_id,
      artist_name: info.artist_name,
      album_name: e.master_metadata_album_album_name,
      duration_ms: null,
    });
  }
  console.log(`${plays.length} plays ready to import (${skipped} skipped -- artist not yet resolved).`);

  let imported = 0;
  for (let i = 0; i < plays.length; i += IMPORT_BATCH_SIZE) {
    const batch = plays.slice(i, i + IMPORT_BATCH_SIZE);
    const res = await fetch(`${pagesBase}/api/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-admin-key": adminKey },
      body: JSON.stringify({ plays: batch }),
    });
    if (!res.ok) throw new Error(`/api/import failed (${res.status}): ${await res.text()}`);
    imported += batch.length;
    console.log(`  imported ${imported}/${plays.length}`);
  }

  if (pendingNextRun > 0) {
    console.log(
      `\n${pendingNextRun} artists are still pending Spotify's daily budget -- re-run this same command ` +
        `again (any time after the quota resets) to pick up where it left off and import their plays too.`
    );
  }
  console.log(
    "\nDone. Genre tags aren't fetched during import -- open /admin.html and click " +
      '"Pull top artists now" (or just wait for the ingest worker, which tags a few ' +
      "untagged artists every hour) to classify these artists via MusicBrainz/Discogs."
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error("\nImport failed:", err.message);
    process.exit(1);
  });
}

module.exports = { resolveViaMusicBrainz, resolveViaSpotify, mbGetSpotifyId, loadCache, saveCache };
