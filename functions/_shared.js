// Shared helpers used by both the site-wide auth middleware and the API router.

const SESSION_PEPPER = "music-dashboard-session";
const COOKIE_NAME = "music_session";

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

export async function getSpotifyAccessToken(env) {
  const auth = btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`);
  const res = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${auth}`,
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: env.SPOTIFY_REFRESH_TOKEN,
    }).toString(),
  });
  if (!res.ok) {
    throw new Error(`Spotify token refresh failed (${res.status}): ${await res.text()}`);
  }
  return res.json();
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

// Given an artist's raw Last.fm tags (in relevance order) and the raw_genre ->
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
// simply absent now). Genre tags come from Last.fm's artist.gettoptags instead,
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

// Returns a tags array (possibly empty if Last.fm genuinely has nothing for this
// artist) on success, or null if the lookup itself failed -- network error, non-2xx
// response, or a Last.fm error code other than 6 ("artist not found", which is a
// legitimate empty result, not a failure). Callers must not cache a null result as
// "no tags": that would permanently hide what was really a transient failure (see
// [[collab_artist_resolution]]/project memory -- this exact bug poisoned ~1,500
// artists' genre data before being caught and fixed 2026-08-05).
export async function getLastFmTopTags(env, artistName) {
  const url =
    "https://ws.audioscrobbler.com/2.0/?" +
    new URLSearchParams({
      method: "artist.gettoptags",
      artist: artistName,
      api_key: env.LASTFM_API_KEY,
      format: "json",
    });
  let res;
  try {
    res = await fetch(url);
  } catch (err) {
    console.error(`[genre-debug] lastfm fetch threw for "${artistName}":`, err.message);
    return null;
  }
  if (!res.ok) {
    console.error(`[genre-debug] lastfm non-ok for "${artistName}": status ${res.status}`);
    return null;
  }
  let data;
  try {
    data = await res.json();
  } catch (err) {
    console.error(`[genre-debug] lastfm json parse failed for "${artistName}":`, err.message);
    return null;
  }
  if (data.error) {
    console.error(`[genre-debug] lastfm error for "${artistName}": ${data.error} ${data.message}`);
    return data.error === 6 ? [] : null;
  }
  const tags = (data?.toptags?.tag || []).map((t) => t.name.toLowerCase());
  return tags.slice(0, 8);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// MusicBrainz needs no API key, just a descriptive User-Agent per their usage policy,
// and asks for no more than ~1 request/sec unauthenticated -- fine here since this is
// only ever reached as a fallback for the minority of artists Last.fm has nothing on.
// Same null-means-failed / []-means-confirmed-empty contract as getLastFmTopTags.
export async function getMusicBrainzTags(env, artistName) {
  const userAgent = "MusicDashboard/1.0 (personal listening dashboard)";
  let searchRes;
  try {
    searchRes = await fetch(
      `https://musicbrainz.org/ws/2/artist/?${new URLSearchParams({
        query: artistName,
        fmt: "json",
        limit: "1",
      })}`,
      { headers: { "User-Agent": userAgent } }
    );
  } catch (err) {
    console.error(`[genre-debug] mb search fetch threw for "${artistName}":`, err.message);
    return null;
  }
  if (!searchRes.ok) {
    console.error(`[genre-debug] mb search non-ok for "${artistName}": status ${searchRes.status}`);
    return null;
  }
  let searchData;
  try {
    searchData = await searchRes.json();
  } catch (err) {
    console.error(`[genre-debug] mb search json parse failed for "${artistName}":`, err.message);
    return null;
  }
  const artist = searchData.artists?.[0];
  if (!artist) return []; // confirmed: MusicBrainz has no artist by this name at all

  await sleep(1100); // stay under MusicBrainz's ~1 req/sec unauthenticated limit
  let detailRes;
  try {
    detailRes = await fetch(
      `https://musicbrainz.org/ws/2/artist/${artist.id}?${new URLSearchParams({ inc: "tags+genres", fmt: "json" })}`,
      { headers: { "User-Agent": userAgent } }
    );
  } catch (err) {
    console.error(`[genre-debug] mb detail fetch threw for "${artistName}":`, err.message);
    return null;
  }
  if (!detailRes.ok) {
    console.error(`[genre-debug] mb detail non-ok for "${artistName}": status ${detailRes.status}`);
    return null;
  }
  let detail;
  try {
    detail = await detailRes.json();
  } catch (err) {
    console.error(`[genre-debug] mb detail json parse failed for "${artistName}":`, err.message);
    return null;
  }
  const genres = (detail.genres || []).map((g) => g.name.toLowerCase());
  const tags = (detail.tags || []).map((t) => t.name.toLowerCase());
  return [...new Set([...genres, ...tags])].slice(0, 8);
}

// Discogs' "style" field is well-curated genre data, but lives on releases, not
// artists -- a release-type search returns genre/style embedded directly in each
// result, so a handful of an artist's releases gives a decent aggregate without a
// second lookup per release. Returns [] (not null) when DISCOGS_TOKEN isn't set --
// that's an intentional "this source isn't configured" state, not a transient
// failure, so it shouldn't block caching an otherwise-confirmed empty result. Same
// null-means-failed contract as the other two sources once a token IS present.
export async function getDiscogsStyles(env, artistName) {
  if (!env.DISCOGS_TOKEN) return [];
  let res;
  try {
    res = await fetch(
      `https://api.discogs.com/database/search?${new URLSearchParams({
        artist: artistName,
        type: "release",
        per_page: "5",
        token: env.DISCOGS_TOKEN,
      })}`,
      { headers: { "User-Agent": "MusicDashboard/1.0" } }
    );
  } catch (err) {
    console.error(`[genre-debug] discogs fetch threw for "${artistName}":`, err.message);
    return null;
  }
  if (!res.ok) {
    console.error(`[genre-debug] discogs non-ok for "${artistName}": status ${res.status}`);
    return null;
  }
  let data;
  try {
    data = await res.json();
  } catch (err) {
    console.error(`[genre-debug] discogs json parse failed for "${artistName}":`, err.message);
    return null;
  }
  const counts = {};
  for (const r of data.results || []) {
    for (const g of [...(r.genre || []), ...(r.style || [])]) {
      const tag = g.toLowerCase();
      counts[tag] = (counts[tag] || 0) + 1;
    }
  }
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([tag]) => tag)
    .slice(0, 8);
}

// Last.fm first (best coverage for mainstream/community-tagged artists), then
// MusicBrainz, then Discogs -- each only tried if the previous one came back
// confirmed-empty (not failed). Returns { tags, failed }: failed=true means at least
// one source's API call itself errored, so "no tags" is not a trustworthy conclusion
// -- callers must not cache that result permanently (see fetchGenreTagsForArtists).
export async function getGenreTags(env, artistName) {
  const lastFm = await getLastFmTopTags(env, artistName);
  if (lastFm === null) return { tags: [], failed: true };
  if (lastFm.length) return { tags: lastFm, failed: false };

  const musicBrainz = await getMusicBrainzTags(env, artistName);
  if (musicBrainz === null) return { tags: [], failed: true };
  if (musicBrainz.length) return { tags: musicBrainz, failed: false };

  const discogs = await getDiscogsStyles(env, artistName);
  if (discogs === null) return { tags: [], failed: true };
  return { tags: discogs, failed: false };
}

// Tags up to `limit` artists that don't have genre data yet (Last.fm -> MusicBrainz
// -> Discogs fallback chain), so bootstrap/import can page through large batches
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
export async function fetchGenreTagsForArtists(env, limit = 20) {
  const mapping = await loadGenreMapping(env);
  const overrides = await loadArtistOverrides(env);
  const { results } = await env.MUSIC_DB.prepare(
    "SELECT artist_id, artist_name FROM artists WHERE genres_json IS NULL LIMIT ?"
  )
    .bind(limit)
    .all();

  let skipped = 0;
  for (const row of results) {
    const { tags, failed } = await getGenreTags(env, row.artist_name);
    if (failed) {
      skipped++;
      continue;
    }
    const bucket = overrides[row.artist_id] || computeMacroBucket(tags, mapping);
    await env.MUSIC_DB.prepare(
      "UPDATE artists SET genres_json = ?, macro_bucket = ? WHERE artist_id = ?"
    )
      .bind(JSON.stringify(tags), bucket, row.artist_id)
      .run();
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
