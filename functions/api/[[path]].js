import {
  json,
  sha256Hex,
  expectedSessionToken,
  COOKIE_NAME,
  getSpotifyAccessToken,
  spotifyFetch,
  upsertArtistStubs,
  getGenreTags,
  normalizeArtistName,
  fetchGenreTagsForArtists,
  recomputeAllMacroBuckets,
  loadGenreMapping,
  computeMacroBucket,
  parseTimeFilter,
  timeFilteredPlaysCTE,
  namesLooselyMatch,
  discogsArtistsForGenre,
  musicBrainzArtistsForGenre,
  libraryArtistsForGenre,
  recordPlays,
  normalizeGenreTags,
  blendRankedArtists,
  resolveArtistMbid,
  listenBrainzSimilarArtists,
  rankSimilarArtists,
  APP_USER_AGENT,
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
    if (path === "/api/build-playlist" && method === "POST") return handleBuildPlaylist(request, env);
    if (path === "/api/genre-seeds" && method === "GET") return handleGetGenreSeeds(env);
    if (path === "/api/genre-seeds" && method === "DELETE") return handleDeleteGenreSeed(request, env);
    if (path === "/api/seed-genre" && method === "POST") return handleSeedGenre(request, env);
    if (path === "/api/build-genre-playlist" && method === "POST") return handleBuildGenrePlaylist(request, env);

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

// Query params: artist_id (Spotify ID, for context/caching) and artist_name.
// Similar artists for one artist name (used by the Sunday agent, README task 10).
// ListenBrainz-backed since 2026-12-14 (Last.fm went Pro-only). Looks the name up on
// Spotify first so the MBID can come from the exact Spotify-link mapping.
async function handleSimilarArtists(url, env) {
  const artistName = url.searchParams.get("artist_name");
  if (!artistName) return json({ error: "artist_name query param required" }, 400);

  const searchTokens = await getSpotifyAccessToken(env);
  const seed = await searchTopArtist(env, searchTokens.access_token, artistName);
  if (!seed) return json({ error: "artist not found on Spotify" }, 404);
  const mbid = await resolveArtistMbid(env, seed.id, seed.name, { left: 4 });
  if (!mbid) return json({ error: "artist not found on MusicBrainz" }, 404);
  const rows = await listenBrainzSimilarArtists([mbid]);
  if (rows === null) return json({ error: "ListenBrainz request failed" }, 502);
  const similar = rankSimilarArtists(rows, [mbid], [seed.name], 20).map((r) => ({
    name: r.name,
    match: r.score,
  }));

  // Field-scoped search + loose name check (searchTopArtist): a bare-name search
  // mapped several ListenBrainz names onto the seed itself in testing.
  const resolved = [];
  const seenIds = new Set([seed.id]);
  for (const s of similar) {
    const match = await searchTopArtist(env, searchTokens.access_token, s.name);
    if (match && !seenIds.has(match.id)) {
      seenIds.add(match.id);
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
// bucket regardless of what its genre tags say. Survives future genre_mapping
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
  // recordPlays also registers any artist not already cached (name comes straight
  // from the play data -- no Spotify call needed; genre tags are backfilled separately
  // in batches via /api/fetch-genre-tags so a big import can't blow the subrequest
  // cap) and adds only the rows actually inserted to artists.play_count.
  const inserted = await recordPlays(
    env,
    plays.map((p) =>
      stmt.bind(p.played_at, p.track_id, p.track_name, p.artist_id, p.artist_name, p.album_name ?? null, p.duration_ms ?? null)
    ),
    plays
  );
  const artistsRegistered = new Set(plays.map((p) => p.artist_id)).size;

  return json({ ok: true, inserted, artistsRegistered });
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
  // Bucket guess comes from what we've already stored for artists in the library --
  // one D1 query, no external calls per result. Artists never seen before get null.
  const items = data?.artists?.items || [];
  const known = new Map();
  if (items.length) {
    const { results } = await env.MUSIC_DB.prepare(
      `SELECT artist_id, macro_bucket FROM artists WHERE artist_id IN (${items.map(() => "?").join(",")})`
    )
      .bind(...items.map((a) => a.id))
      .all();
    for (const r of results) known.set(r.artist_id, r.macro_bucket);
  }
  const artists = items.map((a) => ({
    id: a.id,
    name: a.name,
    image_url: a.images?.[0]?.url ?? null,
    macro_bucket_guess: known.get(a.id) ?? null,
  }));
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

  // Stored bucket if the artist is already in the library, else one MusicBrainz
  // lookup (a failed lookup just leaves the seed unlabeled).
  const stored = await env.MUSIC_DB.prepare("SELECT macro_bucket FROM artists WHERE artist_id = ?")
    .bind(match.id)
    .first();
  let macroBucket = stored?.macro_bucket ?? null;
  if (!macroBucket) {
    const { tags } = await getGenreTags(env, match.id, match.name);
    macroBucket = computeMacroBucket(tags, await loadGenreMapping(env));
  }

  await env.MUSIC_DB.prepare(
    `INSERT OR IGNORE INTO seeds (track_id, track_name, artist_id, artist_name, macro_bucket, added_at)
     VALUES (NULL, NULL, ?, ?, ?, datetime('now'))`
  )
    .bind(match.id, match.name, macroBucket ?? null)
    .run();

  return json({ ok: true, artist: { id: match.id, name: match.name } });
}

// Stricter than namesLooselyMatch for turning a texted name into a seed: one name may
// contain the other, but only with at most one extra word. Before this, "Seed garage
// rock" (2026-12-14) was accepted as the artist "THOMPSON AND HUNT garage rock band"
// because the query was a substring of that name.
function seedNameMatches(resultName, query) {
  const a = normalizeArtistName(resultName);
  const b = normalizeArtistName(query);
  if (!a || !b) return false;
  if (a === b) return true;
  if (!a.includes(b) && !b.includes(a)) return false;
  return Math.abs(a.split(" ").length - b.split(" ").length) <= 1;
}

async function searchTopArtist(env, accessToken, q) {
  const data = await spotifyFetch(
    env,
    accessToken,
    `/search?${new URLSearchParams({ q: `artist:"${q}"`, type: "artist", limit: "1" })}`
  );
  const top = data?.artists?.items?.[0] ?? null;
  if (!top || !seedNameMatches(top.name, q)) return null;
  return top;
}

// Deterministic on-demand companion to the Sunday-scheduled playlist agent (README
// task 10), triggered from Keanu (the SMS assistant). Plain Worker code, no LLM.
// Similar artists come from ListenBrainz (Last.fm's artist.getsimilar went Pro-only
// ~2026-12-01 and returned 403 here from then on). Subrequest budget (Pages cap ~50):
// <= 16 MusicBrainz calls for MBID lookups (cached in artist_mbids, so repeat seeds
// cost nothing) + 1 ListenBrainz call for all seeds + 1 token + <= 20 track searches
// + <= 6 deep fallbacks + 2 playlist writes = ~46 worst case (cold cache + deep).
// Optional body { deep: true } uses deep-cut track picks.
async function handleBuildPlaylist(request, env) {
  const body = await request.json().catch(() => ({}));
  const deep = body.deep === true;
  const { results: seeds } = await env.MUSIC_DB.prepare(
    "SELECT * FROM seeds ORDER BY added_at DESC"
  ).all();
  if (!seeds.length) return json({ ok: false, error: "no seeds yet" }, 400);

  const seedArtists = [...new Map(seeds.map((s) => [s.artist_id, s.artist_name])).entries()].slice(0, 10);
  const budget = { left: 16 };
  const seedMbids = [];
  const unresolved = [];
  for (const [artistId, artistName] of seedArtists) {
    const mbid = await resolveArtistMbid(env, artistId, artistName, budget);
    if (mbid) seedMbids.push(mbid);
    else unresolved.push(artistName);
  }
  if (!seedMbids.length) {
    return json(
      { ok: false, error: `couldn't find these seed artists on MusicBrainz: ${unresolved.join(", ")}`, unresolved },
      502
    );
  }

  const rows = await listenBrainzSimilarArtists(seedMbids);
  if (rows === null) return json({ ok: false, error: "ListenBrainz similar-artists lookup failed" }, 502);
  // Leave out artists you already play a lot (> 100 plays) -- this is a discovery
  // build, and ListenBrainz's "listeners also played" lists lean toward big names
  // (2026-12-14 test: 14 of 20 picks were artists with 113-1,209 plays). Same cutoff
  // the 2026-11-16 manual build used. Each seed's top 50 (not 25) is considered so a
  // single seed still leaves enough candidates after filtering.
  const heavyKeys = await heavyArtistKeys(env);
  const ranked = rankSimilarArtists(rows, seedMbids, seedArtists.map(([, n]) => n), 50);
  const rankedCandidates = ranked.filter((c) => !heavyKeys.has(normalizeArtistName(c.name))).slice(0, 20);
  const skippedFamiliar = ranked.length - ranked.filter((c) => !heavyKeys.has(normalizeArtistName(c.name))).length;
  if (!rankedCandidates.length) {
    return json({ ok: false, error: "ListenBrainz has no similar artists for these seeds", unresolved }, 502);
  }

  const result = await createPlaylistFromArtists(env, rankedCandidates.map((c) => c.name), {
    playlistName: `On-Demand Discovery${deep ? " (Deep Cuts)" : ""} - ${new Date().toISOString().slice(0, 10)}`,
    description: `Built from ${seedMbids.length} seed artist(s) via SMS (ListenBrainz similar artists)`,
    seedsJson: JSON.stringify(seeds),
    notes: "on-demand SMS build",
    trackMode: deep ? "deep" : "normal",
  });
  if (!result.ok) return json({ ...result, unresolved }, 502);

  await env.MUSIC_DB.prepare("DELETE FROM seeds").run();
  return json({ ...result, deep, unresolved, skipped_familiar: skippedFamiliar });
}

// Shared second half of both on-demand builds: resolve each artist to up to 2 tracks
// via Spotify track search (1 subrequest per artist), create a private playlist, add
// the tracks, and log a playlist_runs row. Tracks are only kept if one of their
// credited artists loosely matches the requested name, so a field-scoped search that
// still drifts to a different artist doesn't sneak unrelated songs in. A 429 stops
// resolution early instead of burning the rest of the Dev Mode daily quota.
// trackMode:
//   "top"    -- first 2 matching results (artist build; unchanged behavior)
//   "normal" -- 2 random picks from the artist's first 10 results, not always the hits
//   "deep"   -- search from a random offset 10-60 to skip the artist's hits; if that
//               comes back empty (smaller catalog), one fallback search from the top
//               that skips the first 3 results -- fallbacks capped at 6 per build
// excludeTitles: normalized "artist|title" keys from recent genre playlists. Matched
// by title, not URI, because the same song recurs on compilations (verified: "The
// Boss" showed up again at search offset 150 on "The Greatest Samples").
// Spotify search caps limit at 10 (limit=20 -> 400 "Invalid limit", 2026-12-11).
async function createPlaylistFromArtists(
  env,
  artistNames,
  { playlistName, description, seedsJson, notes, trackMode = "top", excludeTitles = new Set() }
) {
  const tokens = await getSpotifyAccessToken(env);
  const picks = []; // { uri, artist, title }
  const usedKeys = new Set(excludeTitles);
  const usedArtists = [];
  let fallbacksLeft = 6;
  let rateLimited = false;

  const search = async (name, offset) => {
    try {
      const data = await spotifyFetch(
        env,
        tokens.access_token,
        `/search?${new URLSearchParams({
          q: `artist:"${name}"`,
          type: "track",
          limit: trackMode === "top" ? "5" : "10",
          offset: String(offset),
        })}`
      );
      // Main credit only (not "(with Iggy Pop)" guest spots), and no live/remix/demo
      // versions -- both showed up in the 2026-12-14 deep-cuts playlists.
      return (data?.tracks?.items || []).filter(
        (t) => t.artists?.[0] && namesLooselyMatch(t.artists[0].name, name) && !isAlternateVersion(t.name)
      );
    } catch (err) {
      if (err.message.includes("(429)")) rateLimited = true;
      return [];
    }
  };

  for (const name of artistNames) {
    if (picks.length >= 40 || rateLimited) break;
    let candidates;
    if (trackMode === "deep") {
      candidates = await search(name, 10 + Math.floor(Math.random() * 51));
      if (!candidates.length && fallbacksLeft > 0 && !rateLimited) {
        fallbacksLeft--;
        const top = await search(name, 0);
        candidates = top.length > 5 ? top.slice(3) : top;
      }
    } else {
      candidates = await search(name, 0);
    }
    if (trackMode !== "top") candidates = shuffle(candidates);

    let added = 0;
    for (const t of candidates) {
      if (added >= 2) break;
      const key = trackTitleKey(name, t.name);
      if (usedKeys.has(key)) continue;
      usedKeys.add(key);
      picks.push({ uri: t.uri, artist: name, title: t.name });
      added++;
    }
    if (added) usedArtists.push(name);
  }

  if (!picks.length) return { ok: false, error: "couldn't resolve any tracks" };
  return writePlaylist(env, tokens.access_token, picks, usedArtists, { playlistName, description, seedsJson, notes });
}

// Create the private playlist, add the picks, log a playlist_runs row. Shared by the
// artist build, the genre build and the ListenBrainz-radio deep-cuts build.
async function writePlaylist(env, accessToken, picks, usedArtists, { playlistName, description, seedsJson, notes }) {
  const tokens = { access_token: accessToken };

  // If creating or filling the playlist fails, don't leave an empty playlist behind
  // and don't fail silently: unfollow (= delete for the owner) what was created and
  // record a FAILED playlist_runs row with Spotify's error text. Added 2026-12-14
  // after an SMS artist build left an empty "On-Demand Discovery" playlist and no
  // trace of why.
  let playlist = null;
  try {
    playlist = await spotifyFetch(env, tokens.access_token, "/me/playlists", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: playlistName, description, public: false }),
    });
    await spotifyFetch(env, tokens.access_token, `/playlists/${playlist.id}/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uris: picks.map((p) => p.uri) }),
    });
  } catch (err) {
    console.error(`[build] playlist write failed for "${playlistName}":`, err.message);
    let cleanup = "none created";
    if (playlist?.id) {
      try {
        await spotifyFetch(env, tokens.access_token, `/playlists/${playlist.id}/followers`, { method: "DELETE" });
        cleanup = "empty playlist removed";
      } catch (cleanupErr) {
        cleanup = `empty playlist left behind (${cleanupErr.message.slice(0, 80)})`;
      }
    }
    await env.MUSIC_DB.prepare(
      `INSERT INTO playlist_runs
         (seeds_json, playlist_id, playlist_name, playlist_url, track_count, notes, tracks_json)
       VALUES (?, ?, ?, NULL, 0, ?, ?)`
    )
      .bind(
        seedsJson,
        playlist?.id ?? null,
        playlistName,
        `FAILED (${notes}; ${picks.length} tracks picked; ${cleanup}): ${err.message.slice(0, 400)}`,
        JSON.stringify(picks)
      )
      .run()
      .catch(() => {});
    return { ok: false, error: `Spotify playlist write failed: ${err.message.slice(0, 200)}` };
  }

  await env.MUSIC_DB.prepare(
    `INSERT INTO playlist_runs
       (seeds_json, playlist_id, playlist_name, playlist_url, track_count, notes, tracks_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      seedsJson,
      playlist.id,
      playlistName,
      playlist.external_urls?.spotify ?? null,
      picks.length,
      notes,
      JSON.stringify(picks)
    )
    .run();

  return {
    ok: true,
    playlist_name: playlistName,
    playlist_url: playlist.external_urls?.spotify ?? null,
    track_count: picks.length,
    artists: usedArtists,
    tracks: picks.map((p) => `${p.artist} - ${p.title}`),
  };
}

// True for live/remix/demo/etc. versions. Only the " - ..." suffix and bracketed
// parts are checked, so real titles like "Live Forever" or "Radio Free Europe" pass.
const ALTERNATE_VERSION =
  /\b(live|remix(es)?|mix|demo|karaoke|instrumental|acoustic|radio|edit|version|sessions?|commentary|rehearsal|outtake|take \d+)\b/i;
function isAlternateVersion(title) {
  const parts = [];
  const dash = title.indexOf(" - ");
  if (dash >= 0) parts.push(title.slice(dash + 3));
  for (const m of title.matchAll(/[([]([^)\]]*)[)\]]/g)) parts.push(m[1]);
  return parts.some((p) => ALTERNATE_VERSION.test(p));
}

// Normalized names of artists with > 100 plays -- left out of discovery builds.
// Reads idx_artists_play_count (only the heavy rows), not a GROUP BY over plays.
async function heavyArtistKeys(env) {
  const { results } = await env.MUSIC_DB.prepare(
    "SELECT artist_name FROM artists WHERE play_count > 100"
  ).all();
  return new Set(results.map((r) => normalizeArtistName(r.artist_name)));
}

function shuffle(items) {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// "Get Up I Feel Like Being A Sex Machine - Pt. 1 / Single Version" and the album
// cut should count as the same song: drop " - ..." suffixes and (...)/[...] parts.
function trackTitleKey(artist, title) {
  const t = title
    .toLowerCase()
    .replace(/\s+-\s+.*$/, "")
    .replace(/[([].*?[)\]]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return `${normalizeArtistName(artist)}|${t}`;
}

// Song keys from the last N genre playlists, so a repeat build of the same genre
// doesn't hand back the same songs. Runs from before tracks_json existed are skipped.
async function recentGenreTrackKeys(env, runs = 5) {
  const { results } = await env.MUSIC_DB.prepare(
    `SELECT tracks_json FROM playlist_runs
      WHERE notes LIKE 'on-demand genre build%' AND tracks_json IS NOT NULL
      ORDER BY run_at DESC LIMIT ?`
  )
    .bind(runs)
    .all();
  const keys = new Set();
  for (const r of results) {
    try {
      for (const p of JSON.parse(r.tracks_json)) keys.add(trackTitleKey(p.artist, p.title));
    } catch {
      // malformed row -- ignore, it only weakens de-duplication
    }
  }
  return keys;
}

// ---------------------------------------------------------------------------
// Genre seeds: "seed Soul and Funk" -> genre_seeds rows; "create playlist" ->
// a genre-only build from Discogs + MusicBrainz + your library. Deliberately
// separate from the artist seed list: a genre build never reads or clears `seeds`,
// and the artist build never touches `genre_seeds`.
// ---------------------------------------------------------------------------

const MAX_GENRES_PER_BUILD = 4;

function normalizeGenreText(text) {
  return text
    .toLowerCase()
    .replace(/["'\u201c\u201d\u2018\u2019]/g, "") // seed genre "garage rock"
    .replace(/^\s*(?:(?:seed|genre|genres)\s*:?\s+)+/, "") // "seed genre ..." -> "..."
    .replace(/\s+(?:music|genre)\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

// A genre counts as real if Discogs knows it as a style/genre, or at least 3
// MusicBrainz artists carry that exact tag. Typos ("Sould") fail both. Returns
// { status: "yes" | "no" | "unknown" (both sources errored), discogs, mb } -- the
// full artist lists are fetched here so a build can reuse them instead of asking
// the same sources twice (keeps retries inside the ~50-subrequest cap).
async function verifyGenre(env, genre) {
  const discogs = await discogsArtistsForGenre(env, genre);
  if (discogs?.total) return { status: "yes", discogs, mb: undefined };
  const mb = await musicBrainzArtistsForGenre(genre);
  if (mb && mb.artists.length >= 3) return { status: "yes", discogs, mb };
  if (discogs === null && mb === null) return { status: "unknown", discogs, mb };
  return { status: "no", discogs, mb };
}

// Try the whole phrase first so multi-word genres stay intact ("drum and bass" is a
// MusicBrainz tag), and only split on and/&/,/+ if the whole phrase isn't a genre
// ("Soul and Funk" -> soul, funk).
async function resolveGenreQuery(env, query) {
  const result = { accepted: [], rejected: [], unverified: [], fetched: {} };
  const whole = normalizeGenreText(query);
  if (!whole) return result;
  const wholeCheck = await verifyGenre(env, whole);
  if (wholeCheck.status === "yes") {
    result.accepted.push(whole);
    result.fetched[whole] = wholeCheck;
    return result;
  }

  const parts = [...new Set(whole.split(/\s*(?:,|&|\+|\band\b)\s*/).map((p) => p.trim()).filter(Boolean))];
  if (parts.length < 2) {
    result.fetched[whole] = wholeCheck; // reused by the thin check, no second lookup
    (wholeCheck.status === "unknown" ? result.unverified : result.rejected).push(whole);
    return result;
  }
  for (const part of parts.slice(0, MAX_GENRES_PER_BUILD)) {
    const check = await verifyGenre(env, part);
    result.fetched[part] = check;
    if (check.status === "yes") result.accepted.push(part);
    else if (check.status === "unknown") result.unverified.push(part);
    else result.rejected.push(part);
  }
  return result;
}

// A genre with fewer distinct artists than this (across Discogs + MusicBrainz +
// library) is "thin": the build would come out short, e.g. "new orleans jazz" on
// 2026-12-21 found 3 artists (Discogs has no such style, MB ~7, library 3) and built
// a 6-song playlist. Same number as the build's fixed core of top artists.
const MIN_GENRE_ARTISTS = 12;

// Broader genres to offer instead of a thin one, derived from your own library: the
// tags most of the thin genre's artists also carry, most specific first (fewest
// artists) among those with enough artists. For "new orleans jazz" that's dixieland
// (12), then new orleans (65). Returns [{ genre, artists }], empty when the genre has
// no library artists to learn from. D1 only, no subrequests. Index lookups only: the
// genre's artists' rows, then the candidate tags' artist_genres rows (~3k for
// "new orleans jazz" vs 32k for the LIKE scan and 2.2M for the first json_each draft).
async function suggestBroaderGenres(env, genre, limit = 2) {
  const tag = genre.toLowerCase().trim();
  try {
    const { results: seed } = await env.MUSIC_DB.prepare(
      `SELECT genres_json FROM artists
        WHERE artist_id IN (SELECT artist_id FROM artist_genres WHERE genre = ? LIMIT 200)`
    )
      .bind(tag)
      .all();
    const overlap = new Map();
    for (const r of seed) {
      let tags;
      try {
        tags = normalizeGenreTags(JSON.parse(r.genres_json));
      } catch {
        continue;
      }
      for (const t of tags) if (t !== tag) overlap.set(t, (overlap.get(t) || 0) + 1);
    }
    // Tags on at least half the genre's artists, most shared first, max 10 to count.
    const candidates = [...overlap]
      .filter(([, n]) => n * 2 >= seed.length)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([t]) => t);
    if (!candidates.length) return [];
    const { results: counts } = await env.MUSIC_DB.prepare(
      `SELECT genre, COUNT(*) AS artists FROM artist_genres
        WHERE genre IN (${candidates.map(() => "?").join(", ")}) GROUP BY genre`
    )
      .bind(...candidates)
      .all();
    return counts
      .filter((c) => c.artists >= MIN_GENRE_ARTISTS)
      .sort((a, b) => a.artists - b.artists)
      .slice(0, limit)
      .map((c) => ({ genre: c.genre, artists: c.artists }));
  } catch (err) {
    console.error(`[genre-seed] suggestions for "${genre}" failed:`, err.message);
    return [];
  }
}

// Distinct artists a genre build would have to pick from. Reuses source lists already
// fetched during verification; asks MusicBrainz only when Discogs alone is short.
async function countGenreArtists(env, genre, cached = {}) {
  const discogs = cached.discogs ?? (await discogsArtistsForGenre(env, genre));
  if ((discogs?.artists.length || 0) >= MIN_GENRE_ARTISTS) return discogs.artists.length;
  const mb = cached.mb ?? (await musicBrainzArtistsForGenre(genre));
  const library = await libraryArtistsForGenre(env, genre);
  return blendRankedArtists([discogs?.artists, mb?.artists, library?.artists]).length;
}

async function handleGetGenreSeeds(env) {
  const { results } = await env.MUSIC_DB.prepare(
    "SELECT * FROM genre_seeds ORDER BY added_at DESC"
  ).all();
  return json({ genre_seeds: results });
}

async function handleDeleteGenreSeed(request, env) {
  const body = await request.json().catch(() => ({}));
  if (body.clear) {
    await env.MUSIC_DB.prepare("DELETE FROM genre_seeds").run();
  } else if (body.id) {
    await env.MUSIC_DB.prepare("DELETE FROM genre_seeds WHERE id = ?").bind(body.id).run();
  } else {
    return json({ error: "id or clear required" }, 400);
  }
  return json({ ok: true });
}

// POST /api/seed-genre { query: "Soul and Funk" } -- body shape matches
// /api/seed-from-text so the Keanu tool is a near copy of the artist one.
// Optional `replace`: a seeded genre to swap out, for taking a thin-genre suggestion
// ({ query: "dixieland", replace: "new orleans jazz" }). Each saved genre that's thin
// comes back in `thin` with suggested broader genres to offer -- it's still saved, so
// the caller can keep it, swap it, or build anyway. `dry_run: true` resolves and reports
// (incl. per-source `checks`) without saving or swapping anything.
async function handleSeedGenre(request, env) {
  const { query, replace, dry_run } = await request.json().catch(() => ({}));
  if (!query || !query.trim()) return json({ error: "query required" }, 400);

  // Save "unverified" genres too: from Cloudflare, Discogs (429) and MusicBrainz (503)
  // are often both down at once -- on 2026-12-14 "seed Soul and Funk" by SMS saved
  // nothing because soul couldn't be checked. Only genres a source actually rejected
  // (typos like "Sould") are refused; an unverifiable typo just yields no artists.
  const { accepted, rejected, unverified, fetched } = await resolveGenreQuery(env, query);
  const genres = [...accepted, ...unverified];
  // Per-source result of the verification lookups, for diagnosing "unverified".
  const status = (r) => (r === undefined ? "not asked" : r === null ? "failed" : `${r.artists.length} artists`);
  const checks = Object.fromEntries(
    Object.entries(fetched).map(([g, c]) => [g, { discogs: status(c.discogs), musicbrainz: status(c.mb) }])
  );

  if (!genres.length) {
    return json({ ok: false, error: "no matching genre found", rejected, unverified, checks }, 404);
  }
  if (dry_run !== true) {
    // Swap only once the new genre resolved, in one batch: a failed lookup used to
    // leave the replaced seed deleted with nothing in its place.
    const replaceKey = replace && replace.trim() ? normalizeGenreText(replace) : "";
    const stmts = [];
    if (replaceKey && !genres.includes(replaceKey)) {
      stmts.push(env.MUSIC_DB.prepare("DELETE FROM genre_seeds WHERE genre = ?").bind(replaceKey));
    }
    for (const genre of genres) {
      stmts.push(
        env.MUSIC_DB.prepare("INSERT OR IGNORE INTO genre_seeds (genre, added_at) VALUES (?, datetime('now'))").bind(genre)
      );
    }
    await env.MUSIC_DB.batch(stmts);
  }

  const thin = [];
  for (const genre of genres) {
    const artists = await countGenreArtists(env, genre, fetched[genre]);
    if (artists < MIN_GENRE_ARTISTS) thin.push({ genre, artists, try: await suggestBroaderGenres(env, genre) });
  }
  return json({ ok: true, ...(dry_run === true && { dry_run: true }), genres, rejected, unverified, thin, checks });
}

// ListenBrainz LB Radio for one tag in "hard" mode (lesser-known artists and
// recordings carrying that tag). Needs a ListenBrainz user token (free account): the
// endpoint answers 401 "you need to provide an Auth token" without one (2026-12-14).
// Returns [{ artist, title }] or null on failure.
async function listenBrainzTagRadio(env, genre) {
  const tag = genre.replace(/[(),]/g, " ").replace(/\s+/g, " ").trim();
  try {
    const res = await fetch(
      `https://api.listenbrainz.org/1/explore/lb-radio?${new URLSearchParams({ prompt: `tag:(${tag})`, mode: "hard" })}`,
      {
        headers: {
          Authorization: `Token ${env.LISTENBRAINZ_TOKEN}`,
          "User-Agent": APP_USER_AGENT,
        },
        // Radio generation is slower than a plain lookup; on timeout this returns null
        // and the deep build falls back to the artist-based path.
        signal: AbortSignal.timeout(25000),
      }
    );
    if (!res.ok) {
      console.error(`[radio] lb-radio tag="${tag}" non-ok: ${res.status} ${(await res.text()).slice(0, 200)}`);
      return null;
    }
    const data = await res.json();
    return (data?.payload?.jspf?.playlist?.track || [])
      .map((t) => ({ artist: t.creator, title: t.title }))
      .filter((t) => t.artist && t.title);
  } catch (err) {
    console.error(`[radio] lb-radio tag="${tag}" threw:`, err.message);
    return null;
  }
}

// Deep-cuts genre build from LB Radio (added 2026-12-14 after the random-offset deep
// cuts came out poor: wrong same-name artists, live/remix versions, hits on
// compilations). One radio call per genre (the whole phrase first, then its
// and/&/,/+ parts, max 4), filtered: no artists with > 100 plays, no songs from the
// last 5 genre playlists, no alternate versions, max 2 songs per artist, genres
// interleaved. Each song is then matched on Spotify by title + main artist (1 search
// each, capped at 38). Budget: <= 5 radio + 1 token + <= 38 searches + <= 3 writes = 47.
// Returns a Response, or null to fall back to the artist-based deep build.
async function buildDeepCutsFromRadio(env, body) {
  let genres = [];
  const lists = [];
  let fromSeeds = false;
  if (body.query && body.query.trim()) {
    const whole = normalizeGenreText(body.query);
    if (!whole) return null;
    const wholeList = await listenBrainzTagRadio(env, whole);
    if (wholeList?.length) {
      genres = [whole];
      lists.push(wholeList);
    } else {
      const parts = [...new Set(whole.split(/\s*(?:,|&|\+|\band\b)\s*/).map((p) => p.trim()).filter(Boolean))];
      for (const part of parts.slice(0, MAX_GENRES_PER_BUILD)) {
        const list = await listenBrainzTagRadio(env, part);
        if (list?.length) {
          genres.push(part);
          lists.push(list);
        }
      }
    }
  } else {
    const { results } = await env.MUSIC_DB.prepare("SELECT genre FROM genre_seeds ORDER BY added_at ASC").all();
    if (!results.length) return json({ ok: false, error: "no genre seeds yet" }, 400);
    fromSeeds = true;
    for (const { genre } of results.slice(0, MAX_GENRES_PER_BUILD)) {
      const list = await listenBrainzTagRadio(env, genre);
      if (list?.length) {
        genres.push(genre);
        lists.push(list);
      }
    }
  }
  if (!lists.length) return null;

  const heavy = await heavyArtistKeys(env);
  const recent = await recentGenreTrackKeys(env);
  const perArtist = new Map();
  let skippedFamiliar = 0;
  const filtered = lists.map((list) =>
    list.filter((t) => {
      const artistKey = normalizeArtistName(t.artist);
      if (heavy.has(artistKey)) {
        skippedFamiliar++;
        return false;
      }
      if (recent.has(trackTitleKey(t.artist, t.title)) || isAlternateVersion(t.title)) return false;
      return true;
    })
  );
  const candidates = [];
  for (let i = 0; candidates.length < 38 && filtered.some((l) => i < l.length); i++) {
    for (const list of filtered) {
      const t = list[i];
      if (!t || candidates.length >= 38) continue;
      const artistKey = normalizeArtistName(t.artist);
      const n = perArtist.get(artistKey) || 0;
      if (n >= 2) continue;
      perArtist.set(artistKey, n + 1);
      candidates.push(t);
    }
  }
  if (!candidates.length) return null;

  const tokens = await getSpotifyAccessToken(env);
  const picks = [];
  const usedKeys = new Set();
  const usedArtists = new Set();
  for (const c of candidates) {
    const clean = (x) => x.replace(/"/g, "");
    let data;
    try {
      data = await spotifyFetch(
        env,
        tokens.access_token,
        `/search?${new URLSearchParams({ q: `track:"${clean(c.title)}" artist:"${clean(c.artist)}"`, type: "track", limit: "3" })}`
      );
    } catch (err) {
      if (err.message.includes("(429)")) break;
      continue;
    }
    const wantKey = trackTitleKey(c.artist, c.title);
    const hit = (data?.tracks?.items || []).find(
      (t) =>
        t.artists?.[0] &&
        namesLooselyMatch(t.artists[0].name, c.artist) &&
        !isAlternateVersion(t.name) &&
        trackTitleKey(c.artist, t.name) === wantKey
    );
    if (!hit || usedKeys.has(wantKey)) continue;
    usedKeys.add(wantKey);
    usedArtists.add(c.artist);
    picks.push({ uri: hit.uri, artist: c.artist, title: hit.name });
  }
  if (!picks.length) return json({ ok: false, error: "couldn't match any radio tracks on Spotify" }, 502);
  if (body.dry_run === true) {
    // Test hook: report what would be built, write nothing, clear nothing.
    return json({
      ok: true,
      dry_run: true,
      genres,
      radio_tracks: lists.map((l) => l.length),
      skipped_familiar: skippedFamiliar,
      candidates: candidates.length,
      tracks: picks.map((p) => `${p.artist} - ${p.title}`),
    });
  }

  const label = genres.map((g) => g.replace(/\b\w/g, (ch) => ch.toUpperCase())).join(" + ");
  const result = await writePlaylist(env, tokens.access_token, picks, [...usedArtists], {
    playlistName: `Genre Mix (Deep Cuts) - ${label} - ${new Date().toISOString().slice(0, 10)}`,
    description: `Deep cuts (${genres.join(", ")}) from ListenBrainz radio, hard mode`,
    seedsJson: JSON.stringify({ genres, source: "lb-radio" }),
    notes: fromSeeds ? "on-demand genre build (seeds, radio)" : "on-demand genre build (query, radio)",
  });
  if (!result.ok) return json(result, 502);
  if (fromSeeds) await env.MUSIC_DB.prepare("DELETE FROM genre_seeds").run();
  return json({ ...result, genres, deep: true, source: "listenbrainz-radio", skipped_familiar: skippedFamiliar });
}

// POST /api/build-genre-playlist -- optional body { query } builds straight from a
// genre phrase without seeding; otherwise builds from genre_seeds and clears them on
// success. Fewer than MIN_GENRE_ARTISTS artists -> 409 { needs_choice, thin } with
// suggested genres and nothing written, unless { force: true }.
// Subrequest budget (Pages Functions cap ~50): per genre <= 2 Discogs + <= 2
// MusicBrainz (one retry) -> <= 16 for 4 genres, then the shared builder's 1 token +
// <= 20 track searches + <= 6 deep-mode fallbacks + 2 playlist writes = ~45 worst case. With { query }, the
// verification lookups are reused, so a 2-genre phrase stays in the same range.
async function handleBuildGenrePlaylist(request, env) {
  const body = await request.json().catch(() => ({}));
  const deep = body.deep === true;
  if (deep && env.LISTENBRAINZ_TOKEN) {
    const radio = await buildDeepCutsFromRadio(env, body);
    if (radio) return radio; // null -> radio unavailable, use the artist-based path
  }
  let genres;
  let fromSeeds = false;
  let fetched = {};
  if (body.query && body.query.trim()) {
    const resolved = await resolveGenreQuery(env, body.query);
    // Keep "unverified" genres (sources were down, not proven fake) -- dropping them
    // is how "Soul and Funk" silently built as Soul-only in the first live test.
    genres = [...resolved.accepted, ...resolved.unverified];
    fetched = resolved.fetched;
    if (!genres.length) {
      return json({ ok: false, error: "no matching genre found", rejected: resolved.rejected }, 404);
    }
  } else {
    const { results } = await env.MUSIC_DB.prepare(
      "SELECT genre FROM genre_seeds ORDER BY added_at ASC"
    ).all();
    genres = results.map((r) => r.genre);
    fromSeeds = true;
    if (!genres.length) return json({ ok: false, error: "no genre seeds yet" }, 400);
  }
  genres = genres.slice(0, MAX_GENRES_PER_BUILD);

  // One blended, ranked list per genre, then round-robin across genres so a
  // two-genre build is roughly half each instead of dominated by the bigger one.
  const perGenre = [];
  const sourceCounts = {};
  for (const genre of genres) {
    // Reuse lists fetched during verification; re-ask only sources that weren't
    // asked yet (mb undefined) or that failed then (null).
    const cached = fetched[genre] || {};
    const discogs = cached.discogs ?? (await discogsArtistsForGenre(env, genre));
    const mb = cached.mb ?? (await musicBrainzArtistsForGenre(genre));
    const library = await libraryArtistsForGenre(env, genre);
    sourceCounts[genre] = {
      discogs: discogs ? discogs.artists.length : "failed",
      musicbrainz: mb ? mb.artists.length : "failed",
      library: library ? library.artists.length : "failed",
    };
    perGenre.push(blendRankedArtists([discogs?.artists, mb?.artists, library?.artists]).map((c) => c.name));
  }

  // Round-robin merge across genres into one ranked pool of up to 40 artists, then
  // keep the top 12 every time (the genre's core -- James Brown stays) and fill 8
  // more at random from ranks 13-40 so repeat builds don't list the same artists.
  const pool = [];
  const poolKeys = new Set();
  for (let i = 0; pool.length < 40 && perGenre.some((list) => i < list.length); i++) {
    for (const list of perGenre) {
      const name = list[i];
      if (!name || pool.length >= 40) continue;
      const key = normalizeArtistName(name);
      if (poolKeys.has(key)) continue;
      poolKeys.add(key);
      pool.push(name);
    }
  }
  // Deep builds are for discovery: leave out artists you've played > 100 times.
  if (deep) {
    const heavy = await heavyArtistKeys(env);
    for (let i = pool.length - 1; i >= 0; i--) if (heavy.has(normalizeArtistName(pool[i]))) pool.splice(i, 1);
  }
  const picked = [...pool.slice(0, 12), ...shuffle(pool.slice(12)).slice(0, 8)];
  if (!picked.length) return json({ ok: false, error: "no artists found for these genres", sources: sourceCounts }, 502);
  // Thin pool: don't build a short playlist (or clear the seeds) without asking. The
  // caller offers the suggested genres, or resends with { force: true } to build
  // anyway -- a short playlist is still fine since Spotify autoplay keeps going.
  if (picked.length < MIN_GENRE_ARTISTS && body.force !== true) {
    const thin = [];
    for (let i = 0; i < genres.length; i++) {
      if (perGenre[i].length < MIN_GENRE_ARTISTS) {
        thin.push({ genre: genres[i], artists: perGenre[i].length, try: await suggestBroaderGenres(env, genres[i]) });
      }
    }
    return json(
      {
        ok: false,
        needs_choice: true,
        error: `only ${picked.length} artists found -- pick a broader genre or build anyway`,
        artists: picked.length,
        thin,
        sources: sourceCounts,
      },
      409
    );
  }

  const label = genres.map((g) => g.replace(/\b\w/g, (c) => c.toUpperCase())).join(" + ");
  const result = await createPlaylistFromArtists(env, picked, {
    trackMode: deep ? "deep" : "normal",
    excludeTitles: await recentGenreTrackKeys(env),
    playlistName: `Genre Mix${deep ? " (Deep Cuts)" : ""} - ${label} - ${new Date().toISOString().slice(0, 10)}`,
    description: `Genre build (${genres.join(", ")}) from Discogs, MusicBrainz and library tags`,
    seedsJson: JSON.stringify({ genres }),
    notes: fromSeeds ? "on-demand genre build (seeds)" : "on-demand genre build (query)",
  });
  if (!result.ok) return json({ ...result, sources: sourceCounts }, 502);

  if (fromSeeds) await env.MUSIC_DB.prepare("DELETE FROM genre_seeds").run();
  return json({ ...result, genres, deep, sources: sourceCounts });
}

// Pulls your real top artists (long + medium term) straight from Spotify so the
// one-time genre classification pass has real data to work from, rather than a
// guessed starter list. Genre tags aren't fetched here -- call /api/fetch-genre-tags
// (repeatedly, it's paged) afterward to tag them (MusicBrainz).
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

// Tags up to `limit` (default 10) artists that don't have genre data yet, via
// MusicBrainz. Call repeatedly (admin.html loops this) until remaining reaches 0.
async function handleFetchGenreTags(request, env) {
  let limit = 10;
  try {
    const body = await request.json();
    if (body?.limit) limit = body.limit;
  } catch {
    // no body provided -- use the default
  }
  const result = await fetchGenreTagsForArtists(env, limit);
  return json(result);
}
