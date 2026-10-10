import {
  json,
  sha256Hex,
  expectedSessionToken,
  COOKIE_NAME,
  getSpotifyAccessToken,
  spotifyFetch,
  upsertArtistStubs,
  getLastFmTopTags,
  fetchGenreTagsForArtists,
  recomputeAllMacroBuckets,
  loadGenreMapping,
  computeMacroBucket,
  parseTimeFilter,
  timeFilteredPlaysCTE,
} from "../_shared.js";

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  try {
    if (path === "/api/login" && method === "POST") return handleLogin(request, env);
    if (path === "/api/spotify-token" && method === "GET") return handleSpotifyToken(env);
    if (path === "/api/genres" && method === "GET") return handleGenres(url, env);
    if (path === "/api/genre-artists" && method === "GET") return handleGenreArtists(url, env);
    if (path === "/api/genre-mapping" && method === "GET") return handleGetGenreMapping(env);
    if (path === "/api/genre-mapping" && method === "POST") return handlePostGenreMapping(request, env);
    if (path === "/api/genre-mapping" && method === "DELETE") return handleDeleteGenreMapping(request, env);
    if (path === "/api/unmapped-genres" && method === "GET") return handleUnmappedGenres(env);
    if (path === "/api/seeds" && method === "GET") return handleGetSeeds(env);
    if (path === "/api/seeds" && method === "POST") return handlePostSeed(request, env);
    if (path === "/api/seeds" && method === "DELETE") return handleDeleteSeed(request, env);
    if (path === "/api/recent-plays" && method === "GET") return handleRecentPlays(url, env);
    if (path === "/api/all-artists" && method === "GET") return handleAllArtists(url, env);
    if (path === "/api/artist-tracks" && method === "GET") return handleArtistTracks(url, env);
    if (path === "/api/artist-overrides" && method === "GET") return handleGetArtistOverrides(env);
    if (path === "/api/artist-override" && method === "POST") return handlePostArtistOverride(request, env);
    if (path === "/api/artist-override" && method === "DELETE") return handleDeleteArtistOverride(request, env);
    if (path === "/api/similar-artists" && method === "GET") return handleSimilarArtists(url, env);
    if (path === "/api/playlist-runs" && method === "GET") return handleGetPlaylistRuns(env);
    if (path === "/api/playlist-runs" && method === "POST") return handlePostPlaylistRun(request, env);
    if (path === "/api/import" && method === "POST") return handleImport(request, env);
    if (path === "/api/bootstrap-genres" && method === "POST") return handleBootstrapGenres(env);
    if (path === "/api/fetch-genre-tags" && method === "POST") return handleFetchGenreTags(request, env);
    if (path === "/api/search-artist" && method === "GET") return handleSearchArtist(url, env);
    if (path === "/api/seed-from-text" && method === "POST") return handleSeedFromText(request, env);
    if (path === "/api/build-playlist" && method === "POST") return handleBuildPlaylist(env);

    return json({ error: "not found" }, 404);
  } catch (err) {
    return json({ error: err.message }, 500);
  }
}

async function handleLogin(request, env) {
  const { password } = await request.json();
  if (password !== env.ADMIN_PASSWORD) return json({ error: "invalid password" }, 401);

  const token = await expectedSessionToken(env);
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Set-Cookie": `${COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000`,
    },
  });
}

async function handleSpotifyToken(env) {
  const tokens = await getSpotifyAccessToken(env);
  return json({ access_token: tokens.access_token, expires_in: tokens.expires_in });
}

// Aggregated play counts per macro genre bucket -- the bubble sizes. Accepts optional
// hour_start/hour_end/day_type/tz_offset query params (see parseTimeFilter) so the
// dashboard can answer "what am I listening to during work hours vs. evenings."
async function handleGenres(url, env) {
  const filter = parseTimeFilter(url);
  const { cte, bindings, fromClause } = timeFilteredPlaysCTE(filter);

  const sql = `${cte}SELECT COALESCE(a.macro_bucket, 'Unclassified') AS bucket,
            COUNT(*) AS play_count,
            COUNT(DISTINCT p.artist_id) AS artist_count
     FROM ${fromClause}
     WHERE 1=1 ${filter.dateClause || ""} ${filter.hourClause || ""} ${filter.dayClause || ""}
     GROUP BY bucket
     ORDER BY play_count DESC`;

  const { results } = await env.MUSIC_DB
    .prepare(sql)
    .bind(...bindings, ...(filter.dateBindings || []), ...(filter.hourBindings || []))
    .all();
  return json({ buckets: results });
}

// Drill-down: artists within a bucket + their play counts. Same optional time filter
// as /api/genres, so a drill-down stays consistent with whatever filter is applied.
async function handleGenreArtists(url, env) {
  const bucket = url.searchParams.get("bucket");
  if (!bucket) return json({ error: "bucket query param required" }, 400);

  const filter = parseTimeFilter(url);
  const { cte, bindings, fromClause } = timeFilteredPlaysCTE(filter);

  const sql = `${cte}SELECT a.artist_id, a.artist_name, a.image_url, COUNT(*) AS play_count
     FROM ${fromClause}
     WHERE COALESCE(a.macro_bucket, 'Unclassified') = ? ${filter.dateClause || ""} ${filter.hourClause || ""} ${filter.dayClause || ""}
     GROUP BY a.artist_id
     ORDER BY play_count DESC`;

  const { results } = await env.MUSIC_DB
    .prepare(sql)
    .bind(...bindings, bucket, ...(filter.dateBindings || []), ...(filter.hourBindings || []))
    .all();
  return json({ bucket, artists: results });
}

async function handleGetGenreMapping(env) {
  const { results } = await env.MUSIC_DB.prepare(
    "SELECT raw_genre, macro_bucket, updated_at FROM genre_mapping ORDER BY macro_bucket, raw_genre"
  ).all();
  return json({ mappings: results });
}

// Body: { mappings: [{ raw_genre, macro_bucket }, ...] }
async function handlePostGenreMapping(request, env) {
  const { mappings } = await request.json();
  if (!Array.isArray(mappings) || !mappings.length) {
    return json({ error: "mappings array required" }, 400);
  }

  const stmt = env.MUSIC_DB.prepare(
    `INSERT INTO genre_mapping (raw_genre, macro_bucket, updated_at)
     VALUES (?, ?, datetime('now'))
     ON CONFLICT(raw_genre) DO UPDATE SET
       macro_bucket = excluded.macro_bucket,
       updated_at = excluded.updated_at`
  );
  await env.MUSIC_DB.batch(mappings.map((m) => stmt.bind(m.raw_genre, m.macro_bucket)));
  await recomputeAllMacroBuckets(env);

  return json({ ok: true, count: mappings.length });
}

// Body: { raw_genres: [...] } -- un-maps tags entirely (e.g. generic umbrella tags
// like bare "rock"/"electronic" that would otherwise win over a more specific
// subgenre tag further down an artist's list). Triggers a recompute so affected
// artists immediately fall through to their next-most-specific mapped tag.
async function handleDeleteGenreMapping(request, env) {
  const { raw_genres } = await request.json();
  if (!Array.isArray(raw_genres) || !raw_genres.length) {
    return json({ error: "raw_genres array required" }, 400);
  }
  await env.MUSIC_DB.prepare(
    `DELETE FROM genre_mapping WHERE raw_genre IN (${raw_genres.map(() => "?").join(",")})`
  )
    .bind(...raw_genres)
    .run();
  await recomputeAllMacroBuckets(env);

  return json({ ok: true, count: raw_genres.length });
}

// Raw genres attached to artists with real plays, that don't yet have a bucket --
// surfaced so they can be classified via the admin UI.
async function handleUnmappedGenres(env) {
  const mapping = await loadGenreMapping(env);
  const { results } = await env.MUSIC_DB.prepare(
    `SELECT a.genres_json, COUNT(*) AS play_count
     FROM plays p
     JOIN artists a ON a.artist_id = p.artist_id
     GROUP BY a.artist_id`
  ).all();

  const counts = {};
  for (const row of results) {
    const genres = row.genres_json ? JSON.parse(row.genres_json) : [];
    for (const genre of genres) {
      if (mapping[genre]) continue;
      counts[genre] = (counts[genre] || 0) + row.play_count;
    }
  }

  const unmapped = Object.entries(counts)
    .map(([raw_genre, play_count]) => ({ raw_genre, play_count }))
    .sort((a, b) => b.play_count - a.play_count);

  return json({ unmapped });
}

// The accumulated list of tracks/artists you've added as seeds this week.
async function handleGetSeeds(env) {
  const { results } = await env.MUSIC_DB.prepare(
    "SELECT * FROM seeds ORDER BY added_at DESC"
  ).all();
  return json({ seeds: results });
}

// Body: { track_id?, track_name?, artist_id, artist_name, macro_bucket? }. track_id is
// omitted for an artist-level seed (e.g. added via the search box on seed.html rather
// than a specific track on recent.html). Adding the same track twice is a no-op.
async function handlePostSeed(request, env) {
  const { track_id, track_name, artist_id, artist_name, macro_bucket } = await request.json();
  if (!artist_id || !artist_name) {
    return json({ error: "artist_id, artist_name required" }, 400);
  }
  await env.MUSIC_DB.prepare(
    `INSERT OR IGNORE INTO seeds (track_id, track_name, artist_id, artist_name, macro_bucket, added_at)
     VALUES (?, ?, ?, ?, ?, datetime('now'))`
  )
    .bind(track_id ?? null, track_name ?? null, artist_id, artist_name, macro_bucket ?? null)
    .run();
  return json({ ok: true });
}

// Body: { id } to remove one seed, or { clear: true } to empty the whole list (the
// weekly agent calls this after building a playlist so next week starts fresh).
async function handleDeleteSeed(request, env) {
  const { id, clear } = await request.json();
  if (clear) {
    await env.MUSIC_DB.prepare("DELETE FROM seeds").run();
    return json({ ok: true, cleared: true });
  }
  if (!id) return json({ error: "id or clear required" }, 400);
  await env.MUSIC_DB.prepare("DELETE FROM seeds WHERE id = ?").bind(id).run();
  return json({ ok: true });
}

// Last.fm artist.getsimilar, resolved to Spotify artist IDs. Query params:
// artist_id (Spotify ID, for context/caching) and artist_name (used to query Last.fm).
async function handleSimilarArtists(url, env) {
  const artistName = url.searchParams.get("artist_name");
  if (!artistName) return json({ error: "artist_name query param required" }, 400);

  const lastFmUrl =
    "https://ws.audioscrobbler.com/2.0/?" +
    new URLSearchParams({
      method: "artist.getsimilar",
      artist: artistName,
      api_key: env.LASTFM_API_KEY,
      format: "json",
      limit: "20",
    });
  const lastFmRes = await fetch(lastFmUrl);
  if (!lastFmRes.ok) return json({ error: `Last.fm request failed (${lastFmRes.status})` }, 502);
  const lastFmData = await lastFmRes.json();
  const similar = lastFmData?.similarartists?.artist || [];

  const tokens = await getSpotifyAccessToken(env);
  const resolved = [];
  for (const s of similar) {
    const search = await spotifyFetch(
      env,
      tokens.access_token,
      `/search?${new URLSearchParams({ q: s.name, type: "artist", limit: "1" })}`
    );
    const match = search?.artists?.items?.[0];
    if (match) {
      resolved.push({
        name: match.name,
        spotify_id: match.id,
        genres: match.genres,
        popularity: match.popularity,
        match_score: s.match,
      });
    }
  }

  return json({ artist_name: artistName, similar: resolved });
}

async function handleGetPlaylistRuns(env) {
  const { results } = await env.MUSIC_DB.prepare(
    "SELECT * FROM playlist_runs ORDER BY run_at DESC LIMIT 50"
  ).all();
  return json({ runs: results });
}

// Body: { seeds: [...], playlist_id, playlist_name, playlist_url, track_count, notes }
// `seeds` is whatever was read from /api/seeds at generation time, stored verbatim so
// the run history shows exactly what inspired that week's playlist.
async function handlePostPlaylistRun(request, env) {
  const body = await request.json();
  await env.MUSIC_DB.prepare(
    `INSERT INTO playlist_runs
       (seeds_json, playlist_id, playlist_name, playlist_url, track_count, notes)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(
      JSON.stringify(body.seeds ?? []),
      body.playlist_id ?? null,
      body.playlist_name ?? null,
      body.playlist_url ?? null,
      body.track_count ?? null,
      body.notes ?? null
    )
    .run();
  return json({ ok: true });
}

// Recently played tracks (most recent occurrence per track), for the "Recent Plays"
// page where you tag things you're vibing with as seeds during the week.
async function handleRecentPlays(url, env) {
  const limit = Math.min(parseInt(url.searchParams.get("limit") || "100", 10), 500);
  const { results } = await env.MUSIC_DB.prepare(
    `SELECT p.track_id, p.track_name, p.artist_id, p.artist_name, a.macro_bucket,
            MAX(p.played_at) AS last_played_at, COUNT(*) AS play_count
     FROM plays p
     JOIN artists a ON a.artist_id = p.artist_id
     GROUP BY p.track_id
     ORDER BY last_played_at DESC
     LIMIT ?`
  )
    .bind(limit)
    .all();
  return json({ tracks: results });
}

// Flat artist-level view (the "By Artist" toggle on the dashboard) -- every artist
// with real plays, sized by their own play count rather than grouped into a bucket.
// Same optional time filter as /api/genres.
async function handleAllArtists(url, env) {
  const filter = parseTimeFilter(url);
  const { cte, bindings, fromClause } = timeFilteredPlaysCTE(filter);

  const sql = `${cte}SELECT a.artist_id, a.artist_name, a.image_url,
            COALESCE(a.macro_bucket, 'Unclassified') AS macro_bucket,
            COUNT(*) AS play_count
     FROM ${fromClause}
     WHERE 1=1 ${filter.dateClause || ""} ${filter.hourClause || ""} ${filter.dayClause || ""}
     GROUP BY a.artist_id
     ORDER BY play_count DESC`;

  const { results } = await env.MUSIC_DB
    .prepare(sql)
    .bind(...bindings, ...(filter.dateBindings || []), ...(filter.hourBindings || []))
    .all();
  return json({ artists: results });
}

// Drill-down for a single artist (from the By Artist view) -- their tracks and how
// often each was played, same shape as the genre drill-down but scoped to one artist.
async function handleArtistTracks(url, env) {
  const artistId = url.searchParams.get("artist_id");
  if (!artistId) return json({ error: "artist_id query param required" }, 400);

  const artist = await env.MUSIC_DB.prepare(
    "SELECT artist_name, macro_bucket FROM artists WHERE artist_id = ?"
  )
    .bind(artistId)
    .first();

  const { results } = await env.MUSIC_DB.prepare(
    `SELECT track_id, track_name, COUNT(*) AS play_count, MAX(played_at) AS last_played_at
     FROM plays
     WHERE artist_id = ?
     GROUP BY track_id
     ORDER BY play_count DESC`
  )
    .bind(artistId)
    .all();

  return json({
    artist_id: artistId,
    artist_name: artist?.artist_name ?? null,
    macro_bucket: artist?.macro_bucket ?? "Unclassified",
    tracks: results,
  });
}

async function handleGetArtistOverrides(env) {
  const { results } = await env.MUSIC_DB.prepare(
    "SELECT artist_id, macro_bucket, set_at FROM artist_overrides ORDER BY set_at DESC"
  ).all();
  return json({ overrides: results });
}

// Body: { artist_id, artist_name, macro_bucket } -- pins an artist to a specific
// bucket regardless of what its Last.fm tags say. Survives future genre_mapping
// edits and re-tagging.
async function handlePostArtistOverride(request, env) {
  const { artist_id, macro_bucket } = await request.json();
  if (!artist_id || !macro_bucket) return json({ error: "artist_id, macro_bucket required" }, 400);

  await env.MUSIC_DB.prepare(
    `INSERT INTO artist_overrides (artist_id, macro_bucket, set_at)
     VALUES (?, ?, datetime('now'))
     ON CONFLICT(artist_id) DO UPDATE SET macro_bucket = excluded.macro_bucket, set_at = excluded.set_at`
  )
    .bind(artist_id, macro_bucket)
    .run();
  await env.MUSIC_DB.prepare("UPDATE artists SET macro_bucket = ? WHERE artist_id = ?")
    .bind(macro_bucket, artist_id)
    .run();

  return json({ ok: true });
}

// Body: { artist_id } -- removes the override and falls back to the normal
// tag-derived bucket for that artist.
async function handleDeleteArtistOverride(request, env) {
  const { artist_id } = await request.json();
  if (!artist_id) return json({ error: "artist_id required" }, 400);

  await env.MUSIC_DB.prepare("DELETE FROM artist_overrides WHERE artist_id = ?").bind(artist_id).run();
  const mapping = await loadGenreMapping(env);
  const row = await env.MUSIC_DB.prepare("SELECT genres_json FROM artists WHERE artist_id = ?")
    .bind(artist_id)
    .first();
  const genres = row?.genres_json ? JSON.parse(row.genres_json) : [];
  await env.MUSIC_DB.prepare("UPDATE artists SET macro_bucket = ? WHERE artist_id = ?")
    .bind(computeMacroBucket(genres, mapping), artist_id)
    .run();

  return json({ ok: true });
}

// Body: { plays: [{ played_at, track_id, track_name, artist_id, artist_name, album_name, duration_ms }, ...] }
// Used once to backfill from the Spotify Extended Streaming History export.
async function handleImport(request, env) {
  const { plays } = await request.json();
  if (!Array.isArray(plays) || !plays.length) return json({ error: "plays array required" }, 400);

  const stmt = env.MUSIC_DB.prepare(
    `INSERT OR IGNORE INTO plays
       (played_at, track_id, track_name, artist_id, artist_name, album_name, duration_ms, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'import')`
  );
  await env.MUSIC_DB.batch(
    plays.map((p) =>
      stmt.bind(
        p.played_at,
        p.track_id,
        p.track_name,
        p.artist_id,
        p.artist_name,
        p.album_name ?? null,
        p.duration_ms ?? null
      )
    )
  );

  // Register any artist not already cached (name comes straight from the play data --
  // no Spotify call needed for this; genre tags are backfilled separately in batches
  // via /api/fetch-genre-tags so a big import can't blow the subrequest cap).
  const artistsById = new Map(plays.map((p) => [p.artist_id, p.artist_name]));
  const stubs = [...artistsById.entries()].map(([id, name]) => ({ id, name }));
  await upsertArtistStubs(env, stubs);

  return json({ ok: true, inserted: plays.length, artistsRegistered: stubs.length });
}

// Manual seed override: search Spotify directly by artist name (used by seed.html
// when you want to seed from an artist that hasn't shown up in your bubbles yet).
async function handleSearchArtist(url, env) {
  const q = url.searchParams.get("q");
  if (!q) return json({ error: "q query param required" }, 400);

  const tokens = await getSpotifyAccessToken(env);
  const data = await spotifyFetch(
    env,
    tokens.access_token,
    `/search?${new URLSearchParams({ q, type: "artist", limit: "8" })}`
  );
  const mapping = await loadGenreMapping(env);
  const artists = [];
  for (const a of data?.artists?.items || []) {
    const tags = await getLastFmTopTags(env, a.name);
    artists.push({
      id: a.id,
      name: a.name,
      image_url: a.images?.[0]?.url ?? null,
      macro_bucket_guess: computeMacroBucket(tags, mapping),
    });
  }
  return json({ artists });
}

// Body: { query }. Resolves free text -- meant for the SMS "text a song to seed it"
// bridge -- to a Spotify artist via top-1 search match, then adds it as an
// artist-level seed (same shape as the manual seed.html search-box add). Seeding is
// artist-level throughout the weekly playlist workflow (/api/similar-artists only
// takes artist_name), so there's no track-level resolution to attempt here.
async function handleSeedFromText(request, env) {
  const { query } = await request.json();
  if (!query || !query.trim()) return json({ error: "query required" }, 400);
  const q = query.trim();

  const tokens = await getSpotifyAccessToken(env);
  let match = await searchTopArtist(env, tokens.access_token, q);

  // "Song by Artist" / "Song - Artist" texts: if the full string didn't match,
  // retry on just the artist-side substring.
  if (!match) {
    const split = q.match(/^(.+?)\s+(?:by|-)\s+(.+)$/i);
    if (split) match = await searchTopArtist(env, tokens.access_token, split[2].trim());
  }

  if (!match) return json({ ok: false, error: "no artist match found" }, 404);

  const mapping = await loadGenreMapping(env);
  const tags = await getLastFmTopTags(env, match.name);
  const macroBucket = computeMacroBucket(tags, mapping);

  await env.MUSIC_DB.prepare(
    `INSERT OR IGNORE INTO seeds (track_id, track_name, artist_id, artist_name, macro_bucket, added_at)
     VALUES (NULL, NULL, ?, ?, ?, datetime('now'))`
  )
    .bind(match.id, match.name, macroBucket ?? null)
    .run();

  return json({ ok: true, artist: { id: match.id, name: match.name } });
}

function normalizeArtistName(name) {
  return name
    .toLowerCase()
    .replace(/^the\s+/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Spotify's free-text relevance ranking can surface a different, more popular
// artist ahead of an exact name match (confirmed: "The Chats" search returning
// "Amyl and The Sniffers" as the #1 result) -- require the top result to loosely
// match the query text before trusting it, rather than accepting result #1 blind.
function namesLooselyMatch(a, b) {
  const na = normalizeArtistName(a);
  const nb = normalizeArtistName(b);
  return na === nb || na.includes(nb) || nb.includes(na);
}

async function searchTopArtist(env, accessToken, q) {
  const data = await spotifyFetch(
    env,
    accessToken,
    `/search?${new URLSearchParams({ q: `artist:"${q}"`, type: "artist", limit: "1" })}`
  );
  const top = data?.artists?.items?.[0] ?? null;
  if (!top || !namesLooselyMatch(top.name, q)) return null;
  return top;
}

// Deterministic on-demand companion to the Sunday-scheduled playlist agent (README
// task 10) -- meant to be triggered from Keanu (the SMS assistant) so a playlist can
// be built on whatever day you've accumulated seeds, not just Sunday. Unlike the
// Sunday agent (a Claude Code cloud agent that also does its own web research for
// newer/lesser-known artists before writing to Spotify), this is plain Worker code
// with no LLM in the loop, so it's Last.fm-similarity-only -- a deliberate quality
// tradeoff, not an oversight (see project memory). Also budgeted to stay well under
// Cloudflare Pages Functions' ~50-subrequest-per-invocation cap: at most 15 Last.fm
// calls (1 per distinct seed artist, regardless of the per-call `limit`) + at most 20
// Spotify track-search calls (1 per candidate artist, chosen over a separate
// search-then-top-tracks pair specifically to halve this cost) + 4 fixed calls
// (token, playlist create, add-items) = ~39 worst case.
async function handleBuildPlaylist(env) {
  const { results: seeds } = await env.MUSIC_DB.prepare(
    "SELECT * FROM seeds ORDER BY added_at DESC"
  ).all();
  if (!seeds.length) return json({ ok: false, error: "no seeds yet" }, 400);

  const seedArtists = [...new Map(seeds.map((s) => [s.artist_id, s.artist_name])).values()].slice(0, 15);
  const seedNamesLower = new Set(seedArtists.map((n) => n.toLowerCase()));

  // Blend similar-artist results across every seed artist into one ranked candidate
  // pool -- an artist recommended by multiple seeds ranks above one recommended by
  // just one, with Last.fm's own match score as the tiebreaker.
  const candidates = new Map(); // name(lower) -> { name, count, score }
  for (const artistName of seedArtists) {
    const lastFmUrl =
      "https://ws.audioscrobbler.com/2.0/?" +
      new URLSearchParams({
        method: "artist.getsimilar",
        artist: artistName,
        api_key: env.LASTFM_API_KEY,
        format: "json",
        limit: "10",
      });
    const res = await fetch(lastFmUrl);
    if (!res.ok) continue;
    const data = await res.json();
    for (const s of data?.similarartists?.artist || []) {
      const key = s.name.toLowerCase();
      if (seedNamesLower.has(key)) continue;
      const score = parseFloat(s.match) || 0;
      const existing = candidates.get(key);
      if (existing) {
        existing.count += 1;
        existing.score = Math.max(existing.score, score);
      } else {
        candidates.set(key, { name: s.name, count: 1, score });
      }
    }
  }

  const rankedCandidates = [...candidates.values()]
    .sort((a, b) => b.count - a.count || b.score - a.score)
    .slice(0, 20);

  const tokens = await getSpotifyAccessToken(env);
  const trackUris = [];
  for (const candidate of rankedCandidates) {
    if (trackUris.length >= 40) break;
    const data = await spotifyFetch(
      env,
      tokens.access_token,
      `/search?${new URLSearchParams({ q: `artist:"${candidate.name}"`, type: "track", limit: "3" })}`
    );
    const tracks = data?.tracks?.items || [];
    for (const t of tracks.slice(0, 2)) trackUris.push(t.uri);
  }

  if (!trackUris.length) return json({ ok: false, error: "couldn't resolve any tracks" }, 502);

  const dateLabel = new Date().toISOString().slice(0, 10);
  const playlistName = `On-Demand Discovery - ${dateLabel}`;
  const playlist = await spotifyFetch(env, tokens.access_token, "/me/playlists", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: playlistName,
      description: `Built from ${seedArtists.length} seed artist(s) via SMS`,
      public: false,
    }),
  });
  await spotifyFetch(env, tokens.access_token, `/playlists/${playlist.id}/items`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uris: trackUris }),
  });

  await env.MUSIC_DB.prepare(
    `INSERT INTO playlist_runs
       (seeds_json, playlist_id, playlist_name, playlist_url, track_count, notes)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(
      JSON.stringify(seeds),
      playlist.id,
      playlistName,
      playlist.external_urls?.spotify ?? null,
      trackUris.length,
      "on-demand SMS build"
    )
    .run();

  await env.MUSIC_DB.prepare("DELETE FROM seeds").run();

  return json({
    ok: true,
    playlist_name: playlistName,
    playlist_url: playlist.external_urls?.spotify ?? null,
    track_count: trackUris.length,
  });
}

// Pulls your real top artists (long + medium term) straight from Spotify so the
// one-time genre classification pass has real data to work from, rather than a
// guessed starter list. Genre tags aren't fetched here -- call /api/fetch-genre-tags
// (repeatedly, it's paged) afterward to tag them via Last.fm.
async function handleBootstrapGenres(env) {
  const tokens = await getSpotifyAccessToken(env);
  const ranges = ["long_term", "medium_term"];
  const allArtists = [];

  for (const range of ranges) {
    const data = await spotifyFetch(
      env,
      tokens.access_token,
      `/me/top/artists?time_range=${range}&limit=50`
    );
    allArtists.push(...(data.items || []));
  }

  const uniqueArtists = [...new Map(allArtists.map((a) => [a.id, a])).values()];
  await upsertArtistStubs(
    env,
    uniqueArtists.map((a) => ({ id: a.id, name: a.name, image_url: a.images?.[0]?.url ?? null }))
  );

  return json({ artistsPulled: uniqueArtists.length });
}

// Tags up to `limit` (default 20) artists that don't have genre data yet, via
// Last.fm. Call repeatedly (admin.html loops this) until remaining reaches 0.
async function handleFetchGenreTags(request, env) {
  let limit = 20;
  try {
    const body = await request.json();
    if (body?.limit) limit = body.limit;
  } catch {
    // no body provided -- use the default
  }
  const result = await fetchGenreTagsForArtists(env, limit);
  return json(result);
}
