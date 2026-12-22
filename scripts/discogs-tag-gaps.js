#!/usr/bin/env node
// Fills genre tags from Discogs for artists stored with no tags (genres_json = '[]'),
// meaning MusicBrainz answered but has no tags for them. Runs locally on purpose:
// from Cloudflare, Discogs answers 429 almost every time because its per-IP limit
// (60/min) is shared with other Cloudflare traffic (136-144 "used" on 2026-12-22),
// while the same token from a home connection gets its full allowance.
//
// For each artist: search Discogs releases by artist name, keep only releases whose
// credited artist exactly matches the name (normalized), group them by Discogs artist
// (same-named artists carry a number, "Lust (2)"), and use the top artist only if it
// has at least twice the releases of the next one. Its genres and styles are ranked by
// how many of its releases carry them. Artists with no exact match, or ambiguous ones,
// stay '[]'. Writes genres_json, macro_bucket (genre_mapping +
// artist_overrides, same computeMacroBucket as the site) and artist_genres rows.
//
//   node scripts/discogs-tag-gaps.js --dry-run --limit 20   # show matches, write nothing
//   node scripts/discogs-tag-gaps.js --limit 200            # tag the first 200
//   node scripts/discogs-tag-gaps.js --after <artist_id>    # resume after an artist
//   add --local to run against the local D1 copy instead of production
//
// Needs DISCOGS_TOKEN in .dev.vars. ~1 Discogs request per artist at <= 60/min.
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const dryRun = flag("--dry-run");
const target = flag("--local") ? "--local" : "--remote";
const limit = Number(option("--limit", "0")) || Infinity;
const after = option("--after", "");
const FLUSH_EVERY = 50; // artists per D1 write, so an interrupted run keeps its progress
// Discogs asks for a User-Agent that identifies the app; same contact as MusicBrainz.
const USER_AGENT = "MusicDashboard/1.0 ( https://github.com/DavidMAllison/Music )";

function readDevVar(name) {
  const text = fs.readFileSync(path.join(ROOT, ".dev.vars"), "utf8");
  const m = text.match(new RegExp(`^${name}\\s*=\\s*"?([^"\\n]*)"?`, "m"));
  return m ? m[1].trim() : "";
}

function d1(extra) {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", "MUSIC_DB", target, "--json", ...extra], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  // --file prints upload progress lines before the JSON; parse from the JSON's first line.
  const start = out.search(/^[\[{]/m);
  const parsed = JSON.parse(start >= 0 ? out.slice(start) : out);
  return Array.isArray(parsed) ? parsed : [parsed];
}
const query = (sql) => d1(["--command", sql])[0].results;
const quote = (v) => `'${String(v).replace(/'/g, "''")}'`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let nextCallAt = 0;
// Returns the parsed search result, or null if Discogs kept failing.
async function discogsSearch(token, artistName) {
  const url = `https://api.discogs.com/database/search?${new URLSearchParams({
    artist: artistName,
    type: "release",
    per_page: "25",
  })}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const wait = nextCallAt - Date.now();
    if (wait > 0) await sleep(wait);
    nextCallAt = Date.now() + 1050;
    let res;
    try {
      res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, Authorization: `Discogs token=${token}` },
        signal: AbortSignal.timeout(15000),
      });
    } catch (err) {
      console.error(`  discogs threw for "${artistName}": ${err.message}`);
      await sleep(5000);
      continue;
    }
    if (res.status === 429) {
      console.error("  discogs 429 -- waiting 60s for the rate window to reset");
      await sleep(60000);
      continue;
    }
    if (!res.ok) {
      console.error(`  discogs ${res.status} for "${artistName}"`);
      return null;
    }
    // Stay inside the 60/min window instead of running into 429s.
    const remaining = Number(res.headers.get("x-discogs-ratelimit-remaining"));
    if (Number.isFinite(remaining) && remaining <= 2) nextCallAt = Date.now() + 60000;
    return res.json();
  }
  return null;
}

async function main() {
  const shared = await import(path.join(ROOT, "functions", "_shared.js"));
  const { computeMacroBucket, normalizeArtistName, normalizeGenreTags, cleanDiscogsArtists } = shared;

  const token = readDevVar("DISCOGS_TOKEN");
  if (!token) throw new Error("DISCOGS_TOKEN missing from .dev.vars");

  const mapping = {};
  for (const r of query("SELECT raw_genre, macro_bucket FROM genre_mapping")) mapping[r.raw_genre] = r.macro_bucket;
  const overrides = {};
  for (const r of query("SELECT artist_id, macro_bucket FROM artist_overrides")) overrides[r.artist_id] = r.macro_bucket;

  const artists = query(
    `SELECT artist_id, artist_name FROM artists
      WHERE genres_json = '[]' AND artist_id > ${quote(after)}
      ORDER BY artist_id`
  ).slice(0, limit);
  console.log(`${artists.length} artists with no tags to check${dryRun ? " (dry run)" : ""}`);

  let pending = [];
  let tagged = 0;
  let noMatch = 0;
  let skippedAmbiguous = 0;
  let failed = 0;
  let lastDone = after;

  const flush = () => {
    if (!pending.length) return;
    if (!dryRun) {
      const file = path.join(os.tmpdir(), `discogs-tag-gaps-${process.pid}.sql`);
      fs.writeFileSync(file, pending.join("\n") + "\n");
      try {
        d1(["--file", file, "--yes"]);
      } finally {
        fs.unlinkSync(file);
      }
    }
    pending = [];
    console.log(`  -- ${dryRun ? "checked" : "saved"} through ${lastDone} (tagged ${tagged}, no match ${noMatch}, ambiguous ${skippedAmbiguous}, failed ${failed})`);
  };

  for (let i = 0; i < artists.length; i++) {
    const { artist_id, artist_name } = artists[i];
    const data = await discogsSearch(token, artist_name);
    if (!data) {
      failed++;
      continue; // leave as '[]'; a later run retries it
    }
    const want = normalizeArtistName(artist_name);
    // Discogs tells same-named artists apart with a number ("Lust (2)", "Lust (3)"), and
    // cleanDiscogsArtists strips it -- so group exact-name releases by the credit with
    // its number kept (asterisk name variations still count as the same artist).
    const groups = new Map();
    for (const r of data.results || []) {
      const credit = (r.title || "").split(" - ")[0];
      for (const raw of credit.split(" / ")) {
        const [clean] = cleanDiscogsArtists(raw);
        if (!clean || normalizeArtistName(clean) !== want) continue;
        const key = raw.replace(/\*/g, "").trim().toLowerCase();
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(r);
        break;
      }
    }
    // Use one Discogs artist only, and only if it clearly dominates: at least twice the
    // releases of the next same-named artist. Otherwise it's ambiguous -- skip it.
    const ranked = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
    const [best, second] = ranked;
    const ambiguous = best && second && best[1].length < 2 * second[1].length;
    const counts = {};
    const matched = best && !ambiguous ? best[1].length : 0;
    if (matched) {
      for (const r of best[1]) {
        for (const g of new Set([...(r.genre || []), ...(r.style || [])].map((t) => t.toLowerCase()))) {
          counts[g] = (counts[g] || 0) + 1;
        }
      }
    }
    const tags = normalizeGenreTags(
      Object.entries(counts)
        .sort((a, b) => b[1] - a[1])
        .map(([t]) => t)
    ).slice(0, 8);
    lastDone = artist_id;

    if (ambiguous) {
      skippedAmbiguous++;
      if (dryRun) console.log(`  ${artist_name}: ambiguous, skipped (${ranked.map(([k, v]) => `${k}: ${v.length}`).join(", ")})`);
    } else if (!tags.length) {
      noMatch++;
      if (dryRun) console.log(`  ${artist_name}: no exact-match releases (${(data.results || []).length} results)`);
    } else {
      tagged++;
      const bucket = overrides[artist_id] || computeMacroBucket(tags, mapping);
      if (dryRun) console.log(`  ${artist_name}: ${tags.join(", ")} -> ${bucket} (${matched} releases)`);
      // genres_json = '[]' guard: never overwrite tags something else wrote meanwhile.
      pending.push(
        `UPDATE artists SET genres_json = ${quote(JSON.stringify(tags))}, macro_bucket = ${quote(bucket)} WHERE artist_id = ${quote(artist_id)} AND genres_json = '[]';`
      );
      for (const t of tags) {
        pending.push(`INSERT OR IGNORE INTO artist_genres (genre, artist_id) VALUES (${quote(t)}, ${quote(artist_id)});`);
      }
    }
    if ((i + 1) % FLUSH_EVERY === 0) flush();
  }
  flush();
  console.log(
    `done: ${tagged} tagged, ${noMatch} with no Discogs match, ${skippedAmbiguous} ambiguous (several same-named Discogs artists), ${failed} failed (retry later). Last artist: ${lastDone || "-"}`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
