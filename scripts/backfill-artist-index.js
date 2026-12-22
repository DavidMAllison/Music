#!/usr/bin/env node
// One-time backfill for the 2026-12-21 artist index migration
// (scripts/migrations/2026-12-21-artist-index.sql must have run first):
//   1. artists.play_count from plays (one UPDATE: ~225k rows read, ~19k written)
//   2. artist_genres from artists.genres_json (one row written per tag)
//
// D1's free tier allows 100k rows written per day, so step 2 is capped per run with
// --max-rows and resumes from the last artist with --after. Every insert is INSERT OR
// IGNORE, so re-running a range is harmless.
//
//   node scripts/backfill-artist-index.js --dry-run            # counts only, writes nothing
//   node scripts/backfill-artist-index.js --max-rows 60000     # play counts + first 60k tag rows
//   node scripts/backfill-artist-index.js --skip-play-counts --after <artist_id>
//   node scripts/backfill-artist-index.js --play-counts-only   # step 1 only
//   add --local to run against the local D1 copy instead of production
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const dryRun = flag("--dry-run");
const target = flag("--local") ? "--local" : "--remote";
const maxRows = Number(option("--max-rows", "90000"));
const after = option("--after", "");

function d1(extra) {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", "MUSIC_DB", target, "--json", ...extra], {
    cwd: path.join(__dirname, ".."),
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  // --file prints upload progress lines before the JSON; parse from the JSON's first line.
  const start = out.search(/^[\[{]/m);
  const parsed = JSON.parse(start >= 0 ? out.slice(start) : out);
  return Array.isArray(parsed) ? parsed : [parsed];
}
const quote = (v) => `'${String(v).replace(/'/g, "''")}'`;

function main() {
  if (!flag("--skip-play-counts")) {
    if (dryRun) {
      console.log("play counts: would recompute artists.play_count from plays");
    } else {
      const [r] = d1([
        "--command",
        `UPDATE artists SET play_count = pc.c
           FROM (SELECT artist_id, COUNT(*) AS c FROM plays GROUP BY artist_id) AS pc
          WHERE artists.artist_id = pc.artist_id`,
      ]);
      console.log(`play counts: ${r.meta?.changes ?? "?"} artists updated (${r.meta?.rows_read ?? "?"} rows read)`);
    }
  }
  if (flag("--play-counts-only")) return;

  const [res] = d1([
    "--command",
    `SELECT artist_id, genres_json FROM artists
      WHERE genres_json IS NOT NULL AND genres_json != '[]' AND artist_id > ${quote(after)}
      ORDER BY artist_id`,
  ]);
  const rows = [];
  let lastArtist = null;
  let remainingArtists = 0;
  for (const r of res.results) {
    let tags;
    try {
      tags = [...new Set(JSON.parse(r.genres_json).map((t) => String(t).toLowerCase().trim()).filter(Boolean))];
    } catch {
      continue;
    }
    // Never split an artist across runs: stop before one that doesn't fit.
    if (rows.length + tags.length > maxRows) {
      remainingArtists++;
      continue;
    }
    if (remainingArtists) {
      remainingArtists++;
      continue;
    }
    for (const t of tags) rows.push([t, r.artist_id]);
    lastArtist = r.artist_id;
  }
  const totalTagRows = res.results.reduce((n, r) => {
    try {
      return n + new Set(JSON.parse(r.genres_json).map((t) => String(t).toLowerCase().trim()).filter(Boolean)).size;
    } catch {
      return n;
    }
  }, 0);
  console.log(
    `artist_genres: ${res.results.length} tagged artists after "${after}", ${totalTagRows} tag rows in all; ` +
      `this run: ${rows.length} rows (cap ${maxRows})`
  );
  if (dryRun || !rows.length) return;

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "artist-index-")), "backfill.sql");
  const chunks = [];
  for (let i = 0; i < rows.length; i += 500) {
    const values = rows.slice(i, i + 500).map(([g, a]) => `(${quote(g)}, ${quote(a)})`);
    chunks.push(`INSERT OR IGNORE INTO artist_genres (genre, artist_id) VALUES ${values.join(", ")};`);
  }
  fs.writeFileSync(file, chunks.join("\n"));
  d1(["--file", file, "--yes"]);
  fs.rmSync(path.dirname(file), { recursive: true });
  console.log(`artist_genres: wrote ${rows.length} rows through artist ${lastArtist}`);
  if (remainingArtists) {
    console.log(
      `${remainingArtists} artists left -- after the daily reset run:\n` +
        `  node scripts/backfill-artist-index.js --skip-play-counts --after ${lastArtist}`
    );
  }
}

main();
