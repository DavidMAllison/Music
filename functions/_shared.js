// Shared helpers used by both the site-wide auth middleware and the API router.

const SESSION_PEPPER = "music-dashboard-session";
const COOKIE_NAME = "music_session";

// One User-Agent for every third-party API (MusicBrainz, ListenBrainz, Discogs).
// MusicBrainz asks for "AppName/version ( contact-url-or-email )" so they can reach
// the app's owner instead of blocking it
// (https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting). The contact is the
// public GitHub repo, so nothing private goes out. The CommonJS scripts
// (import-extended-history.js, discogs-tag-gaps.js) keep their own copy -- change
// them together.
export const APP_USER_AGENT = "MusicDashboard/1.0 ( https://github.com/DavidMAllison/Music )";

export async function sha256Hex(input) {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function expectedSessionToken(env) {
  return sha256Hex(`${env.ADMIN_PASSWORD}::${SESSION_PEPPER}`);
}

export function readCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  const match = header.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return match ? match[1] : null;
}

export async function isAuthenticated(request, env) {
  const adminKey = request.headers.get("x-admin-key");
  if (adminKey && env.ADMIN_KEY && adminKey === env.ADMIN_KEY) return true;

  const cookie = readCookie(request, COOKIE_NAME);
  if (!cookie) return false;
  const expected = await expectedSessionToken(env);
  return cookie === expected;
}

export { COOKIE_NAME };

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Spotify refresh tokens expire 180 days after the user authorizes the app (refreshing
// doesn't extend it), and a refresh response may carry a replacement refresh_token,
// after which the old one stops working
// (https://developer.spotify.com/personal/documentation/web-api/concepts/refresh-tokens).
// So the live token is kept in D1 (spotify_auth, one row) where code can update it, with
// the SPOTIFY_REFRESH_TOKEN secret as the fallback: a replacement token is saved as soon
// as it arrives, and if the D1 token is rejected (invalid_grant) but the secret holds a
// different one (someone re-ran the OAuth setup and only updated the secret), the secret
// is tried and, if it works, copied into D1. authorized_at is set only by
// scripts/spotify-oauth-setup.js -- it's the start of the 180 days.
async function refreshSpotifyToken(env, refreshToken) {
  const auth = btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`);
  return fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${auth}`,
    },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }).toString(),
  });
}

async function saveSpotifyRefreshToken(env, refreshToken) {
  await env.MUSIC_DB.prepare(
    `INSERT INTO spotify_auth (id, refresh_token, updated_at) VALUES (1, ?, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET refresh_token = excluded.refresh_token, updated_at = excluded.updated_at`
  )
    .bind(refreshToken)
    .run();
}

export async function getSpotifyAccessToken(env) {
  const row = await env.MUSIC_DB.prepare("SELECT refresh_token FROM spotify_auth WHERE id = 1").first();
  const stored = row?.refresh_token || null;
  const secret = env.SPOTIFY_REFRESH_TOKEN || null;
  const candidates = [...new Set([stored, secret].filter(Boolean))];
  if (!candidates.length) throw new Error("Spotify token refresh failed: no refresh token configured");

  let lastError = "";
  for (const token of candidates) {
    const res = await refreshSpotifyToken(env, token);
    if (res.ok) {
      const data = await res.json();
      const next = data.refresh_token || token; // a rotated token replaces the old one
      if (next !== stored) await saveSpotifyRefreshToken(env, next);
      return data;
    }
    lastError = `(${res.status}): ${await res.text()}`;
    // Only a rejected token is worth retrying with the other one; anything else
    // (Spotify down, bad client credentials) would fail the same way again.
    if (!/invalid_grant/.test(lastError)) break;
  }
  throw new Error(`Spotify token refresh failed ${lastError}`);
}

export async function spotifyFetch(env, token, path, options = {}) {
  const res = await fetch(`https://api.spotify.com/v1${path}`, {
    ...options,
    headers: {
      ...(options.headers || {}),
      Authorization: `Bearer ${token}`,
    },
  });
  if (!res.ok) {
    throw new Error(`Spotify API ${path} failed (${res.status}): ${await res.text()}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

// Given an artist's raw genre tags (in relevance order) and the raw_genre ->
// macro_bucket mapping, pick the first tag that's been classified into a specific
// subgenre bucket. Deliberately no generic "Other" fallback -- genuinely broad/
// umbrella tags (bare "rock", "electronic", "indie", ...) are left OUT of the
// mapping on purpose, so they're skipped here in favor of a more specific tag
// further down the same artist's list (e.g. "punk", "industrial", "deep house").
// If literally nothing in the tag list is mapped, spell out the artist's own most
// relevant tag as the bucket instead of hiding it behind a vague label.
export function computeMacroBucket(genres, mappingByRawGenre) {
  for (const genre of genres || []) {
    if (mappingByRawGenre[genre]) return mappingByRawGenre[genre];
  }
  const first = (genres || [])[0];
  if (!first) return null; // no tags at all yet -- caller treats this as "unclassified"
  return first.replace(/\b\w/g, (c) => c.toUpperCase());
}

export async function loadGenreMapping(env) {
  const { results } = await env.MUSIC_DB.prepare(
    "SELECT raw_genre, macro_bucket FROM genre_mapping"
  ).all();
  const map = {};
  for (const row of results) map[row.raw_genre] = row.macro_bucket;
  return map;
}

// Manual per-artist corrections always win over the tag-derived bucket.
export async function loadArtistOverrides(env) {
  const { results } = await env.MUSIC_DB.prepare(
    "SELECT artist_id, macro_bucket FROM artist_overrides"
  ).all();
  const map = {};
  for (const row of results) map[row.artist_id] = row.macro_bucket;
  return map;
}

// Spotify stopped returning `genres`/`popularity` on artist objects for this app
// (verified against both /me/top/artists and /artists/{id} -- both fields are
// simply absent now). Genre tags come from MusicBrainz instead,
// fetched separately via fetchGenreTagsForArtists so large batches (bootstrap,
// historical import) don't blow the ~50-subrequest-per-invocation cap.
//
// Registers/updates basic artist rows (id/name/image). Leaves genres_json and
// macro_bucket untouched if already set, so re-running this never wipes out
// tagging work already done.
export async function upsertArtistStubs(env, artists) {
  const stmt = env.MUSIC_DB.prepare(
    `INSERT INTO artists (artist_id, artist_name, image_url, last_fetched)
     VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(artist_id) DO UPDATE SET
       artist_name = excluded.artist_name,
       image_url = COALESCE(excluded.image_url, artists.image_url),
       last_fetched = excluded.last_fetched`
  );
  const batch = artists.map((a) => stmt.bind(a.id, a.name, a.image_url ?? null));
  if (batch.length) await env.MUSIC_DB.batch(batch);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// MusicBrainz needs no API key, just a descriptive User-Agent per their usage policy,
// and asks for no more than ~1 request/sec unauthenticated -- musicBrainzGet handles
// the spacing and one retry on 503/"busy". Optional `budget` ({ left }) caps total
// MusicBrainz subrequests across a batch. Returns a tags array (possibly empty if MusicBrainz
// genuinely has nothing for this artist) on success, or null if the lookup itself
// failed. Callers must not cache a null result as "no tags": that would permanently
// hide a transient failure (this exact bug poisoned ~1,500 artists' genre data before
// being caught and fixed 2026-08-05).
export async function getMusicBrainzTags(env, spotifyArtistId, artistName, budget) {
  // Exact artist via the Spotify-link relationship, then a strict exact-name match
  // (resolveArtistMbidStatus, cached in artist_mbids). Before 2026-12-22 this took the
  // top fuzzy name-search hit, which could hand a lesser-known artist the tags of a
  // more popular one with a similar name.
  const { mbid, confirmedNone } = await resolveArtistMbidStatus(env, spotifyArtistId, artistName, budget);
  if (!mbid) {
    if (confirmedNone) return []; // confirmed: MusicBrainz has no such artist
    console.error(`[genre-debug] mb resolve failed for "${artistName}"`);
    return null;
  }

  const detail = await musicBrainzGet(`artist/${mbid}?${new URLSearchParams({ inc: "tags+genres", fmt: "json" })}`, budget);
  if (!detail || detail.notFound) {
    console.error(`[genre-debug] mb detail failed for "${artistName}"`);
    return null;
  }
  // MusicBrainz lists genres/tags alphabetically; rank by vote count so the top 8
  // are the artist's main genres (Yes: "progressive rock" 31 votes, not "aor" first).
  // Genres (MusicBrainz's curated subset of tags) win ties over free-form tags.
  const ranked = [
    ...(detail.genres || []).map((g) => ({ name: g.name.toLowerCase(), count: g.count || 0, genre: 1 })),
    ...(detail.tags || []).map((t) => ({ name: t.name.toLowerCase(), count: t.count || 0, genre: 0 })),
  ].sort((a, b) => b.count - a.count || b.genre - a.genre);
  return [...new Set(ranked.map((t) => t.name))].slice(0, 8);
}

// ---------------------------------------------------------------------------
// Genre -> artists (reverse lookup), for genre-seeded playlist builds.
//
// Last.fm's tag.gettopartists is NOT used: since ~2026-12-01 Last.fm returns
// error 33 "Pro Required" for every read method on a free API key (verified live
// 2026-12-11), so these sources are Discogs + MusicBrainz + the local library only.
// Each returns { artists: [names in rank order], total } or null on a real failure
// (network/API error, MusicBrainz "server busy"), so callers can tell "source down"
// apart from "genre unknown to this source".
// ---------------------------------------------------------------------------

export function normalizeArtistName(name) {
  return name
    .toLowerCase()
    .replace(/^the\s+/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Spotify's free-text relevance ranking can surface a different, more popular
// artist ahead of an exact name match (confirmed: "The Chats" search returning
// "Amyl and The Sniffers" as the #1 result) -- require a loose name match before
// trusting a result, rather than accepting result #1 blind.
export function namesLooselyMatch(a, b) {
  const na = normalizeArtistName(a);
  const nb = normalizeArtistName(b);
  if (!na || !nb) return false;
  return na === nb || na.includes(nb) || nb.includes(na);
}

// Discogs credits carry disambiguation suffixes ("Pendulum (3)") and asterisks for
// name variations, anywhere in the credit ("Jimmie (Preacher) Ellis* & The Odd
// Fellows"); split credits use " / ".
export function cleanDiscogsArtists(credit) {
  return credit
    .split(" / ")
    .map((n) => n.replace(/\s*\(\d+\)/g, "").replace(/\*/g, "").trim())
    .filter((n) => n && n.toLowerCase() !== "various");
}

// Discogs matches style/genre names exactly (case-insensitive): "Soul", "Funk",
// "Drum n Bass" work; "drum and bass" or a typo like "Sould" return 0 items.
// NOTE: from Cloudflare Pages, Discogs mostly answers 429 even with an unused
// token (2026-12-11: same token showed 0/60 used from a home IP at the same moment),
// likely throttling Cloudflare's shared egress IPs. It succeeded seconds later in the
// same test, so it's treated as optional per call, like MusicBrainz.
// Tries the style field first (fine-grained, e.g. "Shoegaze"), then the top-level
// genre field (e.g. "Funk / Soul") only if style found nothing. Searches masters
// (one row per album, not per pressing) in Discogs' default relevance order --
// sort=have was tested and skews to cross-genre megasellers (Harry Styles for Soul).
export async function discogsArtistsForGenre(env, genre, perPage = 100) {
  if (!env.DISCOGS_TOKEN) return { artists: [], total: 0 };
  for (const field of ["style", "genre"]) {
    let data;
    try {
      const res = await fetch(
        `https://api.discogs.com/database/search?${new URLSearchParams({
          [field]: genre,
          type: "master",
          per_page: String(perPage),
          token: env.DISCOGS_TOKEN,
        })}`,
        { headers: { "User-Agent": APP_USER_AGENT } }
      );
      if (!res.ok) {
        console.error(`[genre-seed] discogs ${field}="${genre}" non-ok: ${res.status}`);
        return null;
      }
      data = await res.json();
    } catch (err) {
      console.error(`[genre-seed] discogs ${field}="${genre}" threw:`, err.message);
      return null;
    }
    const total = data?.pagination?.items || 0;
    if (!total) continue;
    const seen = new Set();
    const artists = [];
    for (const r of data.results || []) {
      const credit = (r.title || "").split(" - ")[0];
      for (const name of cleanDiscogsArtists(credit)) {
        const key = normalizeArtistName(name);
        if (seen.has(key)) continue;
        seen.add(key);
        artists.push(name);
      }
    }
    return { artists, total };
  }
  return { artists: [], total: 0 };
}

let lastMusicBrainzCall = 0;


// MusicBrainz's search relevance is poor for tags (tag:"shoegaze" ranks Oasis and
// Blur near the top), so results are re-ranked by how many users voted that exact
// tag on each artist; artists with zero votes for the exact tag (fuzzy Lucene
// matches) are dropped. MusicBrainz frequently answers "server busy" -- that's
// returned as null (source down), and callers treat this source as optional.
// One retry after 1.5s on 503/"busy": from Cloudflare, roughly 2 of 3 first attempts
// failed in the 2026-12-11 live test. Max 2 subrequests per call.
export async function musicBrainzArtistsForGenre(genre, limit = 100) {
  const tag = genre.toLowerCase().replace(/"/g, "");
  let data = null;
  for (let attempt = 0; attempt < 2 && !data; attempt++) {
    const wait = lastMusicBrainzCall + (attempt ? 1500 : 1100) - Date.now();
    if (wait > 0) await sleep(wait); // ~1 req/sec unauthenticated limit
    lastMusicBrainzCall = Date.now();
    try {
      const res = await fetch(
        `https://musicbrainz.org/ws/2/artist/?${new URLSearchParams({
          query: `tag:"${tag}"`,
          fmt: "json",
          limit: String(limit),
        })}`,
        { headers: { "User-Agent": APP_USER_AGENT } }
      );
      if (!res.ok) {
        console.error(`[genre-seed] mb tag="${tag}" non-ok: ${res.status} (attempt ${attempt + 1})`);
        if (res.status !== 503) return null;
        continue;
      }
      const body = await res.json();
      if (body?.artists) data = body; // else {"error": "...server is currently busy..."}
    } catch (err) {
      console.error(`[genre-seed] mb tag="${tag}" threw:`, err.message);
      return null;
    }
  }
  if (!data) return null;
  const ranked = data.artists
    .map((a) => ({
      name: a.name,
      votes: (a.tags || []).find((t) => t.name.toLowerCase() === tag)?.count || 0,
    }))
    .filter((a) => a.votes > 0)
    .sort((a, b) => b.votes - a.votes);
  return { artists: ranked.map((a) => a.name), total: data.count || 0 };
}

// ---------------------------------------------------------------------------
// Indexed copies of two facts that used to need full scans (refactor 2026-12-21):
// - artist_genres (genre, artist_id): one row per lowercased tag, kept in step with
//   artists.genres_json, whose only writer is fetchGenreTagsForArtists. "Which artists
//   carry tag X" reads only the matching rows; the json_each scan it replaces read
//   ~107k rows per call (2.0M on 2026-12-21, part of a 5M/day free-tier overage).
// - artists.play_count: plays per artist, bumped by recordPlays for rows actually
//   inserted. Replaces COUNT(*) over plays (213k rows per build).
// scripts/backfill-artist-index.js fills both for existing data.
// ---------------------------------------------------------------------------

export function normalizeGenreTags(tags) {
  return [...new Set((tags || []).map((t) => String(t).toLowerCase().trim()).filter(Boolean))];
}

// Statements that add one artist's tags to artist_genres (for a batch). Insert-only:
// the only caller tags artists whose genres_json is NULL, which have no rows yet, and
// "DELETE ... WHERE artist_id = ?" would scan the whole table (keyed by genre, ~125k
// rows) on every newly tagged artist. If genres_json is ever reset to NULL by hand,
// also run: DELETE FROM artist_genres WHERE artist_id = '<id>'
export function artistGenreStatements(env, artistId, tags) {
  const insert = env.MUSIC_DB.prepare("INSERT OR IGNORE INTO artist_genres (genre, artist_id) VALUES (?, ?)");
  return normalizeGenreTags(tags).map((t) => insert.bind(t, artistId));
}

// Runs a batch of INSERT OR IGNORE INTO plays statements (one per play, same order
// as `plays`), registers the artists, then adds the rows actually inserted to each
// artist's play_count -- duplicates the UNIQUE(played_at, track_id) ignored don't
// count. Every play insert goes through here (ingest poll and history import).
// Returns the number of plays inserted.
export async function recordPlays(env, statements, plays) {
  if (!statements.length) return 0;
  const results = await env.MUSIC_DB.batch(statements);
  const added = new Map();
  results.forEach((r, i) => {
    if (r?.meta?.changes > 0) added.set(plays[i].artist_id, (added.get(plays[i].artist_id) || 0) + 1);
  });
  const names = new Map(plays.map((p) => [p.artist_id, p.artist_name]));
  await upsertArtistStubs(env, [...names].map(([id, name]) => ({ id, name })));
  if (added.size) {
    const bump = env.MUSIC_DB.prepare("UPDATE artists SET play_count = play_count + ? WHERE artist_id = ?");
    await env.MUSIC_DB.batch([...added].map(([id, n]) => bump.bind(n, id)));
  }
  return [...added.values()].reduce((a, b) => a + b, 0);
}

// Artists already in your library carrying this exact genre tag, most-played first.
// Index lookups only (artist_genres primary key + artists primary key): reads about
// 2 rows per matching artist. Costs no subrequests (D1 binding calls don't count).
export async function libraryArtistsForGenre(env, genre, limit = 25) {
  try {
    const { results } = await env.MUSIC_DB.prepare(
      `SELECT a.artist_name
         FROM artist_genres g JOIN artists a ON a.artist_id = g.artist_id
        WHERE g.genre = ?
        ORDER BY a.play_count DESC
        LIMIT ?`
    )
      .bind(genre.toLowerCase().trim(), limit)
      .all();
    return { artists: results.map((r) => r.artist_name), total: results.length };
  } catch (err) {
    console.error(`[genre-seed] library lookup for "${genre}" failed:`, err.message);
    return null;
  }
}

// Blend several ranked artist lists into one: artists named by more sources rank
// first, then by summed rank position (1.0 for #1 down toward 0 at the list's end).
export function blendRankedArtists(lists) {
  const pool = new Map();
  for (const list of lists) {
    if (!list?.length) continue;
    const seenInList = new Set(); // MusicBrainz can list two same-named artists
    list.forEach((name, i) => {
      const key = normalizeArtistName(name);
      if (!key || seenInList.has(key)) return;
      seenInList.add(key);
      const score = 1 - i / list.length;
      const existing = pool.get(key);
      if (existing) {
        existing.sources += 1;
        existing.score += score;
      } else {
        pool.set(key, { name, sources: 1, score });
      }
    });
  }
  return [...pool.values()].sort((a, b) => b.sources - a.sources || b.score - a.score);
}

// ---------------------------------------------------------------------------
// Similar artists via ListenBrainz (replaces Last.fm artist.getsimilar, which went
// Pro-only ~2026-12-01). ListenBrainz keys artists by MusicBrainz ID (MBID), so each
// seed is first mapped Spotify ID -> MBID and cached in artist_mbids.
// ---------------------------------------------------------------------------

// Shared MusicBrainz GET with the ~1 req/sec spacing and one retry on "busy"/503.
// Returns parsed JSON, { notFound: true } on 404, or null when MB didn't answer.
// `budget` is a { left } counter so a caller can cap total MB subrequests.
async function musicBrainzGet(path, budget) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (budget && budget.left <= 0) return null;
    if (budget) budget.left--;
    const wait = lastMusicBrainzCall + (attempt ? 1500 : 1100) - Date.now();
    if (wait > 0) await sleep(wait);
    lastMusicBrainzCall = Date.now();
    try {
      const res = await fetch(`https://musicbrainz.org/ws/2/${path}`, {
        headers: { "User-Agent": APP_USER_AGENT },
        signal: AbortSignal.timeout(10000), // MusicBrainz sometimes stalls a connection
      });
      if (res.status === 404) return { notFound: true };
      if (res.status === 503) continue;
      if (!res.ok) return null;
      const body = await res.json();
      if (body?.error && /busy/i.test(body.error)) continue;
      return body;
    } catch {
      return null;
    }
  }
  return null;
}

// Spotify artist -> MBID. Tries MusicBrainz's URL relationship for the Spotify
// artist link first (exact; verified 2026-12-14 for Fontaines D.C., The Chats, Pink
// Fuzz, Wye Oak -- no name-collision risk), then a strict name search (score >= 95
// and an exact normalized-name match). Cached in artist_mbids: mbid '' means MusicBrainz
// answered and has no such artist (re-checked after 30 days); a lookup MB didn't
// answer is not cached, so it's retried next build.
export async function resolveArtistMbid(env, spotifyArtistId, artistName, budget) {
  return (await resolveArtistMbidStatus(env, spotifyArtistId, artistName, budget)).mbid;
}

// Same lookup, but also says whether a null mbid is trustworthy: confirmedNone=true
// means MusicBrainz answered and has no such artist (or that was cached); false with
// a null mbid means MusicBrainz didn't answer, so the caller should retry later.
export async function resolveArtistMbidStatus(env, spotifyArtistId, artistName, budget) {
  const cached = await env.MUSIC_DB.prepare(
    `SELECT mbid FROM artist_mbids
      WHERE artist_id = ? AND (mbid != '' OR resolved_at > datetime('now', '-30 days'))`
  )
    .bind(spotifyArtistId)
    .first();
  if (cached) return { mbid: cached.mbid || null, confirmedNone: !cached.mbid };

  let mbid = null;
  let confirmedNone = false;
  const byUrl = await musicBrainzGet(
    `url?${new URLSearchParams({
      resource: `https://open.spotify.com/artist/${spotifyArtistId}`,
      inc: "artist-rels",
      fmt: "json",
    })}`,
    budget
  );
  if (byUrl) mbid = (byUrl.relations || []).find((r) => r.artist?.id)?.artist.id ?? null;
  if (!mbid) {
    const byName = await musicBrainzGet(
      `artist/?${new URLSearchParams({ query: `artist:"${artistName.replace(/"/g, "")}"`, fmt: "json", limit: "3" })}`,
      budget
    );
    if (byName?.artists) {
      // Exact normalized-name match only: a loose substring check would map
      // "THOMPSON AND HUNT garage rock band" onto any artist named "Thompson".
      const want = normalizeArtistName(artistName);
      const hit = byName.artists.find(
        (a) => (a.score ?? 0) >= 95 && normalizeArtistName(a.name) === want
      );
      mbid = hit?.id ?? null;
      // Cache "no such artist" only if both lookups actually answered.
      confirmedNone = !mbid && byUrl !== null;
    }
  }

  if (mbid || confirmedNone) {
    await env.MUSIC_DB.prepare(
      `INSERT OR REPLACE INTO artist_mbids (artist_id, artist_name, mbid, resolved_at)
       VALUES (?, ?, ?, datetime('now'))`
    )
      .bind(spotifyArtistId, artistName, mbid ?? "")
      .run();
  }
  return { mbid, confirmedNone };
}

const LB_SIMILAR_ALGORITHM =
  "session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30";

// One ListenBrainz call for any number of seeds (repeated artist_mbids params --
// a comma-joined list is rejected as an invalid UUID). Returns up to 100 rows per
// seed: { artist_mbid, name, score, reference_mbid }, or null on failure.
export async function listenBrainzSimilarArtists(mbids) {
  if (!mbids.length) return [];
  const params = new URLSearchParams();
  for (const id of mbids) params.append("artist_mbids", id);
  params.append("algorithm", LB_SIMILAR_ALGORITHM);
  try {
    const res = await fetch(`https://labs.api.listenbrainz.org/similar-artists/json?${params}`, {
      headers: { "User-Agent": APP_USER_AGENT },
      signal: AbortSignal.timeout(15000), // a stalled call returns null (source down)
    });
    if (!res.ok) {
      console.error(`[similar] listenbrainz non-ok: ${res.status}`);
      return null;
    }
    const data = await res.json();
    return Array.isArray(data) ? data : null;
  } catch (err) {
    console.error("[similar] listenbrainz threw:", err.message);
    return null;
  }
}

// Blend ListenBrainz rows across seeds: use each seed's top `perSeed`, scale scores
// within each seed (raw scores vary a lot by seed popularity), then rank by how many
// seeds recommended an artist, then summed scaled score. Seeds themselves excluded.
export function rankSimilarArtists(rows, seedMbids, seedNames, perSeed = 25) {
  const bySeed = new Map();
  for (const r of rows) {
    if (!bySeed.has(r.reference_mbid)) bySeed.set(r.reference_mbid, []);
    bySeed.get(r.reference_mbid).push(r);
  }
  const seedIds = new Set(seedMbids);
  const seedKeys = new Set(seedNames.map(normalizeArtistName));
  const pool = new Map();
  for (const list of bySeed.values()) {
    const top = list.sort((a, b) => b.score - a.score).slice(0, perSeed);
    const max = top[0]?.score || 1;
    for (const r of top) {
      const key = normalizeArtistName(r.name);
      if (seedIds.has(r.artist_mbid) || seedKeys.has(key)) continue;
      const existing = pool.get(key);
      if (existing) {
        existing.count += 1;
        existing.score += r.score / max;
      } else {
        pool.set(key, { name: r.name, mbid: r.artist_mbid, count: 1, score: r.score / max });
      }
    }
  }
  return [...pool.values()].sort((a, b) => b.count - a.count || b.score - a.score);
}

// Genre tags from MusicBrainz. Returns { tags, failed }: failed=true means the API
// call itself errored, so "no tags" is not a trustworthy conclusion -- callers must
// not cache that result permanently (see fetchGenreTagsForArtists). A confirmed-empty
// MusicBrainz answer is final here ([]): scripts/discogs-tag-gaps.js fills those gaps
// from Discogs locally, because from Cloudflare Discogs answers 429 almost every time
// (its per-IP limit is shared with other Cloudflare traffic: 136-144 of 60/min "used"
// on 2026-12-22), which made every untagged-on-MusicBrainz artist retry hourly forever.
// Last.fm (artist.gettoptags) was the first source until 2026-12-22: every Last.fm
// read method now needs a paid Pro subscription (error 33), and this project only uses
// the free tier, so it is no longer called at all.
export async function getGenreTags(env, spotifyArtistId, artistName, budget) {
  const musicBrainz = await getMusicBrainzTags(env, spotifyArtistId, artistName, budget);
  if (musicBrainz === null) return { tags: [], failed: true };
  return { tags: musicBrainz, failed: false };
}

// Tags up to `limit` artists that don't have genre data yet (MusicBrainz), so bootstrap/import can page through large batches
// across multiple requests instead of hitting the subrequest cap in one invocation.
// Called automatically (small limit) after every ingest poll, and repeatedly from
// admin.html after a bootstrap pull or historical import.
//
// Artists whose lookup chain hit a real failure (network/API error, not a confirmed
// "no tags" result) are deliberately left with genres_json still NULL rather than
// having "[]" written for them -- they stay in the WHERE genres_json IS NULL queue
// and get retried on a future call. Without this, a transient failure gets cached as
// a permanent "no tags" verdict with no way to tell it apart from a genuine one; this
// exact bug silently poisoned ~1,500 artists' genre data before being caught and
// fixed 2026-08-05 (see project memory). Tradeoff: an artist whose name triggers a
// *persistent* failure (not just transient) will occupy a slot in every future batch
// forever since there's no ordering/backoff -- acceptable for this personal-scale
// project since it'd be immediately visible as stalled progress, but worth knowing.
export async function fetchGenreTagsForArtists(env, limit = 10) {
  const mapping = await loadGenreMapping(env);
  const overrides = await loadArtistOverrides(env);
  const { results } = await env.MUSIC_DB.prepare(
    "SELECT artist_id, artist_name FROM artists WHERE genres_json IS NULL LIMIT ?"
  )
    .bind(limit)
    .all();

  // Cap MusicBrainz at 30 subrequests per batch (2 per artist, 3 when the Spotify-link
  // lookup misses and the name search runs, more with retries) so
  // a batch stays well under Cloudflare's 50-subrequest cap. Once
  // the budget runs out, remaining artists count as failed and are retried next run.
  const mbBudget = { left: 30 };
  let skipped = 0;
  for (const row of results) {
    const { tags, failed } = await getGenreTags(env, row.artist_id, row.artist_name, mbBudget);
    if (failed) {
      skipped++;
      continue;
    }
    const bucket = overrides[row.artist_id] || computeMacroBucket(tags, mapping);
    await env.MUSIC_DB.batch([
      env.MUSIC_DB.prepare("UPDATE artists SET genres_json = ?, macro_bucket = ? WHERE artist_id = ?").bind(
        JSON.stringify(tags),
        bucket,
        row.artist_id
      ),
      ...artistGenreStatements(env, row.artist_id, tags),
    ]);
  }

  const remainingRow = await env.MUSIC_DB.prepare(
    "SELECT COUNT(*) AS c FROM artists WHERE genres_json IS NULL"
  ).first();
  return { processed: results.length - skipped, skipped, remaining: remainingRow.c };
}

// Parses optional time-of-day/day-type filter query params (hour_start, hour_end,
// day_type, tz_offset) into a reusable SQL fragment. played_at is stored in UTC, so
// filtering by "local hour" requires converting per-row via the browser's timezone
// offset (sent as tz_offset = the same minutes value as JS's getTimezoneOffset()) --
// a fixed offset rather than a real IANA timezone, so it can drift by an hour across
// a DST boundary, which is an acceptable simplification for a personal dashboard.
// hour_start/hour_end are a half-open [start, end) local-hour range; hour_start >
// hour_end means the range wraps past midnight (e.g. a "night" window of 22-5).
export function parseTimeFilter(url) {
  const hourStart = url.searchParams.get("hour_start");
  const hourEnd = url.searchParams.get("hour_end");
  const dayType = url.searchParams.get("day_type");
  const tzOffsetRaw = url.searchParams.get("tz_offset");
  const since = url.searchParams.get("since");

  const hasHourRange = hourStart !== null && hourEnd !== null;
  const hasDayType = dayType === "weekday" || dayType === "weekend";
  const hasSince = since !== null && since !== "";
  if (!hasHourRange && !hasDayType && !hasSince) return { active: false };

  const offsetMinutes = tzOffsetRaw !== null ? parseInt(tzOffsetRaw, 10) : 0;
  const modifier = `${-offsetMinutes} minutes`;

  let hourClause = "";
  let hourBindings = [];
  if (hasHourRange) {
    const hs = parseInt(hourStart, 10);
    const he = parseInt(hourEnd, 10);
    hourClause = hs <= he ? "AND local_hour >= ? AND local_hour < ?" : "AND (local_hour >= ? OR local_hour < ?)";
    hourBindings = [hs, he];
  }

  const dayClause =
    dayType === "weekday" ? "AND local_dow BETWEEN 1 AND 5" : dayType === "weekend" ? "AND local_dow IN (0, 6)" : "";

  const dateClause = hasSince ? "AND p.played_at >= ?" : "";
  const dateBindings = hasSince ? [since] : [];

  return { active: true, modifier, hourClause, hourBindings, dayClause, dateClause, dateBindings };
}

// Wraps the plays table with a CTE (aliased "p", same as the unfiltered case) that
// computes each play's local hour/day-of-week, so callers can write one query shape
// -- "FROM ${fromClause} ... WHERE 1=1 ${filter.dateClause} ${filter.hourClause} ${filter.dayClause}" --
// regardless of whether a filter is active. Returns the bindings that must come
// before the caller's own filter bindings (the tz modifier is used twice in the CTE).
export function timeFilteredPlaysCTE(filter) {
  if (!filter.active) {
    return { cte: "", bindings: [], fromClause: "plays p JOIN artists a ON a.artist_id = p.artist_id" };
  }
  const cte = `WITH p AS (
    SELECT pl.artist_id, pl.played_at AS played_at,
           CAST(strftime('%H', datetime(pl.played_at, ?)) AS INTEGER) AS local_hour,
           CAST(strftime('%w', datetime(pl.played_at, ?)) AS INTEGER) AS local_dow
    FROM plays pl
  ) `;
  return {
    cte,
    bindings: [filter.modifier, filter.modifier],
    fromClause: "p JOIN artists a ON a.artist_id = p.artist_id",
  };
}

// Recomputes macro_bucket for every cached artist against the current genre_mapping,
// preserving any manual artist_overrides. Called whenever genre_mapping is edited.
export async function recomputeAllMacroBuckets(env) {
  const mapping = await loadGenreMapping(env);
  const overrides = await loadArtistOverrides(env);
  const { results } = await env.MUSIC_DB.prepare(
    "SELECT artist_id, genres_json FROM artists"
  ).all();
  const stmt = env.MUSIC_DB.prepare(
    "UPDATE artists SET macro_bucket = ? WHERE artist_id = ?"
  );
  const batch = results.map((row) => {
    if (overrides[row.artist_id]) return stmt.bind(overrides[row.artist_id], row.artist_id);
    const genres = row.genres_json ? JSON.parse(row.genres_json) : [];
    return stmt.bind(computeMacroBucket(genres, mapping), row.artist_id);
  });
  if (batch.length) await env.MUSIC_DB.batch(batch);
}
