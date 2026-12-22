// Cron Trigger Worker (hourly): polls recently-played, dedupes into D1,
// and registers/tags any newly-seen artists.
//
// Gets its Spotify access token from the Pages project's /api/spotify-token
// endpoint rather than holding its own copy of the refresh token, so the
// refresh token lives in exactly one place.
//
// Spotify no longer returns genre tags on artist objects for this app, so genre
// data comes from MusicBrainz instead (fetchGenreTagsForArtists) -- capped at 10 per
// poll: each artist costs 2-3 MusicBrainz calls, which keeps a run under Cloudflare's
// 50-subrequest cap. Artists MusicBrainz has no tags for are filled in from Discogs
// by the local scripts/discogs-tag-gaps.js. Hourly polling is
// safe because recently-played returns the last 50 tracks (~3 hours of listening).
import { spotifyFetch, fetchGenreTagsForArtists, recordPlays } from "../functions/_shared.js";

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runIngest(env));
  },
  // Manual trigger: `curl -X POST -H "x-admin-key: $ADMIN_KEY" <worker URL>`. Needs the
  // admin key -- otherwise anyone who finds the workers.dev URL can make it spend
  // Spotify calls.
  async fetch(request, env) {
    if (request.method !== "POST") {
      return new Response("POST to manually trigger ingestion", { status: 405 });
    }
    if (!env.ADMIN_KEY || request.headers.get("x-admin-key") !== env.ADMIN_KEY) {
      return new Response("unauthorized", { status: 401 });
    }
    const result = await runIngest(env);
    return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
  },
};

async function runIngest(env) {
  const tokenRes = await fetch(`${env.PAGES_API_BASE}/api/spotify-token`, {
    headers: { "x-admin-key": env.ADMIN_KEY },
  });
  if (!tokenRes.ok) {
    throw new Error(`Failed to get Spotify token from Pages API (${tokenRes.status})`);
  }
  const { access_token } = await tokenRes.json();

  const lastRow = await env.MUSIC_DB.prepare(
    "SELECT MAX(played_at) AS max_played_at FROM plays WHERE source = 'poll'"
  ).first();
  const after = lastRow?.max_played_at ? new Date(lastRow.max_played_at).getTime() : 0;

  const data = await spotifyFetch(
    env,
    access_token,
    `/me/player/recently-played?limit=50${after ? `&after=${after}` : ""}`
  );
  const items = data.items || [];
  if (!items.length) {
    // Still worth tagging anything left over from a previous run (e.g. import backlog).
    const tagResult = await fetchGenreTagsForArtists(env, 10);
    return { inserted: 0, ...tagResult };
  }

  const insertStmt = env.MUSIC_DB.prepare(
    `INSERT OR IGNORE INTO plays
       (played_at, track_id, track_name, artist_id, artist_name, album_name, duration_ms, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'poll')`
  );
  const plays = items.map((item) => ({ artist_id: item.track.artists[0].id, artist_name: item.track.artists[0].name }));
  const insertBatch = items.map((item) => {
    const track = item.track;
    const artist = track.artists[0];
    return insertStmt.bind(
      item.played_at,
      track.id,
      track.name,
      artist.id,
      artist.name,
      track.album?.name ?? null,
      track.duration_ms ?? null
    );
  });
  // Inserts, registers artists and bumps artists.play_count for new rows only.
  const inserted = await recordPlays(env, insertBatch, plays);

  const tagResult = await fetchGenreTagsForArtists(env, 10);
  return { inserted, ...tagResult };
}
