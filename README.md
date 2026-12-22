# Music Dashboard

Genre-bubble dashboard for your real Spotify listening (not blended with recommendation
noise), plus a Sunday auto-generated discovery playlist built from whatever you've
seeded that week -- or an on-demand build triggered by text any day you've got a batch
of seeds ready. Hosted free on Cloudflare Pages + a small Cloudflare Worker + D1.

## How it works

- A Cloudflare Worker polls Spotify's `recently-played` endpoint every hour and logs
  every track play into a D1 database.
- Spotify no longer returns genre tags on artist objects for API apps (verified during
  build -- both `/me/top/artists` and `/artists/{id}` come back with `genres` and
  `popularity` simply absent). Genre tags come from a fallback chain instead: **MusicBrainz**
  (no API key needed) first -- matched to the exact artist through its Spotify link
  (strict exact-name fallback, cached in `artist_mbids`), top 8 tags by vote count. Artists MusicBrainz knows but has no tags for are stored
  with empty tags (`[]`) and filled in from **Discogs** by a local script,
  `scripts/discogs-tag-gaps.js` (see "Discogs gap-fill" below): from Cloudflare, Discogs
  answers 429 almost every time because its per-IP limit is shared with other Cloudflare
  traffic. Last.fm was the first source until 2026-12-22; it's no longer called because
  every Last.fm read method now needs a paid Pro subscription. Fetched a batch at a time
  (`/api/fetch-genre-tags`) so it never blows the per-request subrequest cap. The ingest
  worker tags a few untagged artists every poll; `admin.html` loops through the rest
  after a bootstrap pull or historical import. If both sources genuinely have
  nothing, the artist shows as "Unclassified" -- a real coverage gap, not a bug.
- Each artist's raw genre tags get classified into **specific subgenre** buckets (House,
  Techno, Punk, Industrial, Indie Rock, etc.) via a mapping table you build from your
  *real* listening data (Admin page) -- not a guessed starter list, and deliberately not
  broad umbrella genres either (bare "rock"/"electronic" tags are left unmapped on
  purpose, so a more specific tag elsewhere in an artist's tag list wins instead).
  Nothing hides behind a vague "Other" -- anything that doesn't match a mapped bucket is
  spelled out as the artist's own top tag. Individual artists can also be pinned to a
  bucket directly (per-artist override in Admin), which always wins over the tag-derived
  bucket and survives future re-tagging/mapping edits.
- The dashboard has two views -- **By Genre** (bubbles per bucket, drill into artists) and
  **By Artist** (every artist as its own bubble, sized by play count) -- plus a time-of-day
  and weekday/weekend filter, since the whole point is that *when* you're listening
  changes what you're listening to (work EDM vs. lunch-workout rock vs. evening
  wind-down, say).
- **Seeds accumulate all week.** Add tracks as you vibe with them from the Recent Plays
  page (or search for an artist directly on the Seed page, or click an artist bubble in
  By Artist view) -- there's no single "the seed," just a running list for the week.
- Every Sunday, a scheduled Claude Code agent reads that week's whole seed list, pulls
  similar artists from ListenBrainz for each, does its own research for newer/lesser-known
  artists inspired by the mix, and creates a new dated Spotify playlist (~50 tracks) --
  then clears the seed list so next week starts fresh. Past weeks' playlists are left
  alone as a browsable archive.
- The whole site is behind a single password (this is your personal listening data).

## One-time setup

### 1. Spotify Developer app

1. Go to https://developer.spotify.com/dashboard -> Create app.
2. Redirect URI: `http://127.0.0.1:8888/callback` (only used once, locally, for the
   OAuth script below -- doesn't need to be a live URL).
3. Note the **Client ID** and **Client Secret**.

### 2. Last.fm API key (no longer needed)

Not used since 2026-12-22: since ~2026-12-01 every Last.fm read method returns error 33
"Pro Required" on a free key, so genre tags come from MusicBrainz/Discogs and similar
artists from ListenBrainz. Skip this step.

### 3. Install dependencies and fill in secrets

```bash
npm install
```

Edit `.dev.vars` and fill in:

```
SPOTIFY_CLIENT_ID=...
SPOTIFY_CLIENT_SECRET=...
ADMIN_PASSWORD=...      # what you type into the site's login page
ADMIN_KEY=...           # long random string -- used by the ingest Worker and weekly agent, not typed by a human
DISCOGS_TOKEN=...       # optional -- used by scripts/discogs-tag-gaps.js and genre seeds (get one at https://www.discogs.com/settings/developers), leave blank to skip
LISTENBRAINZ_TOKEN=...  # optional -- deep-cuts genre builds via LB Radio (free account, token at https://listenbrainz.org/settings/)
```

Leave `SPOTIFY_REFRESH_TOKEN` and `PAGES_API_BASE` for now.

### 4. Complete Spotify OAuth

```bash
npm run oauth:setup
```

Opens a browser, you approve access, and the script writes `SPOTIFY_REFRESH_TOKEN`
into `.dev.vars` automatically. It also tries to store the token in production D1
(`spotify_auth`); on first setup the database doesn't exist yet, so it prints a
`--store-only` command to run after step 6.

**Spotify refresh tokens expire 180 days after you approve the app** (since 2026-07-20,
[Spotify](https://developer.spotify.com/blog/2026-06-18-refresh-token-expiration));
refreshing doesn't extend that. Before then, re-run `npm run oauth:setup` (it updates
`.dev.vars` and D1, and prints the new expiry), then update the fallback secret:
`npx wrangler pages secret put SPOTIFY_REFRESH_TOKEN --project-name music-dashboard && npm run deploy`.
Current authorization: 2026-12-22, expires ~2027-06-20 (`SELECT authorized_at FROM spotify_auth`).
The live token is read from D1 so a replacement token Spotify sends back on refresh can
be saved; the secret is the fallback (see `getSpotifyAccessToken`).

### 5. Create the D1 database

```bash
npx wrangler login
npx wrangler d1 create MUSIC_DB
```

Paste the printed `database_id` into **both** `wrangler.toml` (Pages project) and
`worker/wrangler.toml` (ingestion Worker) -- they must share the same database.

```bash
npm run db:init
```

**D1 read budget (free tier: 5M rows read, 100k written per day).** Lookups that run
per request or per poll must use an index. Two indexed copies exist for this
(2026-12-21, after `json_each` scans of `artists` read ~107k rows per genre lookup and
ad-hoc test queries pushed a day to ~11.6M):

- `artist_genres (genre, artist_id)`: one row per lowercased genre tag, written
  alongside `artists.genres_json` by `fetchGenreTagsForArtists`. Library genre lookups
  and thin-genre suggestions read only matching rows. If you reset an artist's
  `genres_json` to NULL by hand, also `DELETE FROM artist_genres WHERE artist_id = '<id>'`.
- `artists.play_count`: plays per artist, bumped by `recordPlays` (every play insert
  goes through it) for rows actually inserted. Partial index `idx_artists_heavy`
  serves the "> 100 plays" check without counting `plays`.

Existing databases: run `scripts/migrations/2026-12-21-artist-index.sql`, then
`node scripts/backfill-artist-index.js --dry-run` to see the row count, then without
`--dry-run`. It writes at most `--max-rows` (default 90k) per run and prints the
`--after` value to resume after the daily reset (`--skip-play-counts` / `--play-counts-only`
split the two steps across days). Deploy the code after the backfill.

Existing databases, 2026-12-22: run `scripts/migrations/2026-12-22-spotify-auth.sql`, then
`node scripts/spotify-oauth-setup.js --store-only --authorized-at <date you last approved the app>`.

### 6. Deploy the Pages project

```bash
npm run deploy
```

Note the deployed URL (ours is `https://music-dashboard-bt8.pages.dev` -- the bare `music-dashboard.pages.dev` name belongs to someone else). Put it in `.dev.vars`
as `PAGES_API_BASE` (used by the import script), and set the real secrets in production:

```bash
npx wrangler pages secret put SPOTIFY_CLIENT_ID
npx wrangler pages secret put SPOTIFY_CLIENT_SECRET
npx wrangler pages secret put SPOTIFY_REFRESH_TOKEN
npx wrangler pages secret put ADMIN_PASSWORD
npx wrangler pages secret put ADMIN_KEY
npx wrangler pages secret put DISCOGS_TOKEN  # optional -- skip if you haven't gotten one
npx wrangler pages secret put LISTENBRAINZ_TOKEN  # optional -- deep-cuts genre builds; redeploy after setting
```

### 7. Deploy the ingestion Worker

Edit `worker/wrangler.toml`: paste the same `database_id`, and set `PAGES_API_BASE` to
your deployed Pages URL from step 6.

```bash
npx wrangler secret put ADMIN_KEY --config worker/wrangler.toml
npm run deploy:worker
```

The cron trigger (hourly) starts running automatically once deployed. To run it by hand:
`curl -X POST -H "x-admin-key: $ADMIN_KEY" https://music-ingest.<your-subdomain>.workers.dev/`
(requests without the admin key get a 401).

### 8. Request your Extended Streaming History

Do this **today**, in parallel with everything else -- it's the slowest step (1-3
weeks). Go to Spotify's account privacy settings and request "Extended streaming
history." When the email arrives with a zip file:

```bash
npm run import:history -- /path/to/my_spotify_data.zip
```

This backfills your deep listening history (the live API only exposes the last 50
plays) so the genre bubbles reflect years of listening, not just what's accumulated
since you turned ingestion on. Plays under 30 seconds are treated as skips and excluded.

### 9. Classify your genres

Open `https://music-dashboard-bt8.pages.dev/admin.html` (log in with `ADMIN_PASSWORD`), click
**"Pull top artists now"** -- it fetches your real top artists from Spotify, then tags
each one via MusicBrainz (looping automatically until done), then assign each unclassified
genre to a macro bucket. Anything you don't get to falls back to that artist's own top
tag, spelled out, until you do. Disagree with a specific artist's classification? Use
the per-artist override section further down the same page -- it pins that artist
permanently, regardless of tags or mapping changes.

### 10. Set up the weekly playlist agent

Set up a Sunday-scheduled Claude Code agent (via the `schedule` skill) that:
1. `GET {PAGES_API_BASE}/api/seeds` for the whole week's accumulated seed list (tracks
   and/or artists added from Recent Plays, the Seed page, or By Artist view)
2. For each distinct artist among the seeds, blend similar-artist results from multiple
   sources rather than relying on just one (validated 2026-07-30, see
   [[spotify_dev_mode_rate_limits]] memory for the test results):
   - `GET {PAGES_API_BASE}/api/similar-artists?artist_name=...` -- ListenBrainz-backed
     since 2026-12-14 (Last.fm went Pro-only); returns Spotify-verified artists
   - ListenBrainz's `https://labs.api.listenbrainz.org/similar-artists/json?artist_mbids=...&algorithm=session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30`
     (real collaborative-filtering data from actual listening sessions -- needs the
     artist's MusicBrainz ID first, e.g. via `GET https://musicbrainz.org/ws/2/artist/?query=artist:"Name"&fmt=json`)
   - MusicBrainz artist relationships (`GET https://musicbrainz.org/ws/2/artist/{mbid}?inc=artist-rels&fmt=json`,
     filter `type` for `member of band`/`collaboration`) -- not similarity, but a
     complementary discovery angle: side projects and bandmates' other bands
   - Note: Spotify's own `/v1/artists/{id}/related-artists` is a permanent dead end --
     confirmed 403 for Development Mode apps (same Nov 2024 Extended Quota Mode
     restriction as other blocked catalog endpoints)
3. Web-searches for newer/lesser-known artists similar to the mix as a whole
4. `GET {PAGES_API_BASE}/api/spotify-token` (with `x-admin-key: <ADMIN_KEY>`) for a
   Spotify access token, resolves everything to track URIs via the Spotify Search API
5. Creates a new dated playlist via the Spotify Playlists API -- use `POST /me/playlists`
   (not `/users/{id}/playlists`, removed for Development Mode apps in Spotify's Feb 2026
   migration) and `POST /playlists/{id}/items` (not `/tracks`, renamed in the same
   migration). See https://developer.spotify.com/personal/documentation/web-api/references/changes/february-2026
6. `POST {PAGES_API_BASE}/api/playlist-runs` with `{ seeds, playlist_id, playlist_name, playlist_url, track_count, notes }`
   to record what it built and why
7. `DELETE {PAGES_API_BASE}/api/seeds` with `{ clear: true }` so next week starts fresh

### 11. On-demand playlist build (SMS)

`POST /api/build-playlist` is a deterministic companion to task 10's agent, meant to be
triggered from Keanu (the SMS assistant, see `sms-seed-bridge` project memory for the
matching "text a song to seed it" direction) so a playlist can be built whenever you've
got a batch of seeds ready, not just Sunday. It runs entirely as Worker code -- no LLM
in the loop -- so it's deliberately narrower than the Sunday agent:

- Similarity comes from ListenBrainz (since 2026-12-14; Last.fm's `artist.getsimilar`
  went Pro-only ~2026-12-01 and returned 403). Each seed is mapped Spotify artist ID ->
  MusicBrainz ID via MusicBrainz's URL relationship for the Spotify link (exact), falling
  back to a strict name search; results are cached in `artist_mbids`. One ListenBrainz
  call covers all seeds (repeated `artist_mbids` params). Each seed's top 25 similar
  artists are scored relative to that seed, then ranked by how many seeds recommended
  them. Artists you've played more than 100 times are left out (each seed's top 50 is
  considered so enough remain), then the top 20 are used; the response reports
  `skipped_familiar`. No web research for newer artists -- that's the Sunday agent's job.
- Seeds that aren't on MusicBrainz can't be used and are returned in `unresolved`; if
  none resolve, the build fails with a 502 naming them and leaves the seeds in place.
- Track picks use the same helper as the genre build: 2 random songs from each artist's
  first 10 results, or `{ deep: true }` for deep cuts.
- Budgeted under Cloudflare Pages Functions' ~50-subrequest cap: at most 10 seed
  artists, <= 16 MusicBrainz calls (0 for cached seeds), 1 ListenBrainz call, <= 20
  Spotify track searches, <= 6 deep fallbacks, 3 fixed calls = ~46 worst case.
- Same Spotify write path as task 10 (`POST /me/playlists` + `POST /playlists/{id}/items`),
  same `playlist_runs` bookkeeping, and clears the seed list on success.
- Returns `{ ok: false, error: "no seeds yet" }` (400) if the seed list is empty, and a
  502 with `error` instead of creating an empty playlist if any step comes back empty.

> **Last.fm note:** since ~2026-12-01 Last.fm returns error 33 "Pro Required" for every
> read method on a free key. As of 2026-12-22 nothing calls Last.fm: genre tagging is
> MusicBrainz (Discogs gaps filled locally), `search-artist` uses the bucket already stored in D1, and
> `seed-from-text` uses the stored bucket or one MusicBrainz lookup.

### 12. Genre seeds and genre-only playlist build (SMS)

Seed a genre by text ("seed Soul and Funk"), then build a playlist from it. Fully
separate from the artist seed list: the genre build never reads or clears `seeds`, and
the artist build never touches `genre_seeds`.

- `POST /api/seed-genre` `{ query }` -- tries the whole phrase as one genre first (so
  "drum and bass" stays intact), otherwise splits on and/&/,/+ ("Soul and Funk" ->
  `soul`, `funk`). Each genre is verified before it's stored: Discogs knows it as a
  style/genre, or at least 3 MusicBrainz artists carry that exact tag. Typos are
  returned in `rejected` ("Sould") and not saved. Genres that couldn't be checked
  because both sources were down are saved anyway and listed in both `genres` and
  `unverified` (both sources are often down at once from Cloudflare).
- Thin genres: a genre with fewer than 12 distinct artists across the three sources
  (e.g. "new orleans jazz": Discogs has no such style, MusicBrainz ~7, library 3) is
  still saved, but comes back in `thin: [{ genre, artists, try: [{ genre, artists }] }]`.
  `try` is derived from your library: the tags at least half of that genre's artists
  also carry, most specific first among those with >= 12 artists ("dixieland" 12, then
  "new orleans" 65). Take a suggestion with `{ query: "dixieland", replace: "new orleans
  jazz" }`, which swaps the seed (the old seed is removed only after the new genre
  resolves). `{ dry_run: true }` resolves and reports per-source `checks` without saving.
- `GET /api/genre-seeds`, `DELETE /api/genre-seeds` `{ id }` or `{ clear: true }`.
- `POST /api/build-genre-playlist` -- builds from all genre seeds (max 4) and clears
  them on success; or pass `{ query }` to build straight from a phrase without seeding.
  Pass `{ deep: true }` for a "Deep Cuts" build.
  Artist sources per genre: Discogs style/genre search (masters, relevance order),
  MusicBrainz tag search re-ranked by tag votes (often "server busy" -- treated as
  optional), and library artists whose stored tags include the genre. Artists named by
  more sources rank first; multiple genres are interleaved round-robin into a pool of
  40. The top 12 are always used (the genre's core artists) plus 8 random picks from
  ranks 13-40. Private playlist `Genre Mix - Soul + Funk - YYYY-MM-DD`, logged to
  `playlist_runs` with its tracks in `tracks_json`. Fewer than 12 artists -> `409
  { needs_choice: true, thin, sources }`, nothing written and seeds kept; resend with
  `{ force: true }` to build the short playlist anyway (Spotify autoplay continues
  with related artists after it ends).
- Deep cuts (`{ deep: true }`), when the `LISTENBRAINZ_TOKEN` secret is set: ListenBrainz
  LB Radio in "hard" mode, one call per genre (`/1/explore/lb-radio`, prompt
  `tag:(garage rock)`; needs a free ListenBrainz user token since late 2026). Songs by
  artists you've played > 100 times, songs from the last 5 genre playlists, and
  live/remix/demo versions are dropped; max 2 songs per artist; each song is matched on
  Spotify by title + main artist (<= 38 searches). Falls back to the artist-based path
  below if the token is missing or the radio fails. `{ dry_run: true }` returns the
  picks without writing a playlist or clearing seeds.
- All builds skip live/remix/demo/session versions (only the " - ..." suffix and
  bracketed parts are checked) and require the requested artist to be the main credit.
- Track variety: Spotify search returns an artist's hits first (max 10 per call, no
  popularity field in Dev Mode). Normal builds pick 2 random songs from the first 10;
  deep builds search from a random offset 10-60 to skip the hits (one fallback search
  from the top, skipping 3, for small catalogs; max 6 per build). Both skip songs used
  in the last 5 genre playlists, matched by artist + normalized title so compilation
  and "Single Version" copies count as the same song.
- Subrequest budget: <= 16 source calls (4 genres, MusicBrainz retry) + 1 token + <= 20
  track searches + <= 6 deep fallbacks + 2 playlist writes = ~45, under the ~50 cap.
- The Seed page has a "Genre seeds" card with the same add / remove / build actions, and
  both seed lists have a "Clear all" link (`DELETE /api/seeds` or `/api/genre-seeds`
  with `{ clear: true }`).
- SMS phrasing (Keanu): "seed genre garage rock" seeds a genre; plain "seed X" is always
  an artist. `/api/seed-genre` strips leading seed/genre words and quotes, so
  `seed genre "Soul and Funk"` works as sent. `/api/seed-from-text` (artists) accepts a
  Spotify result only if its name differs from the text by at most one word, so a genre
  phrase like "garage rock" no longer matches "THOMPSON AND HUNT garage rock band".

### 13. Discogs gap-fill (local)

Artists MusicBrainz knows but has no tags for are stored with `genres_json = '[]'`.
`scripts/discogs-tag-gaps.js` fills those in from Discogs, from your own machine: from
Cloudflare, Discogs reported 136-144 of its 60-per-minute per-IP limit already used
(2026-12-22), so it answers 429 almost every time.

```bash
node scripts/discogs-tag-gaps.js --dry-run --limit 20   # show matches, write nothing
node scripts/discogs-tag-gaps.js                        # all of them (~1 request/sec)
node scripts/discogs-tag-gaps.js --after <artist_id>    # resume after an interruption
```

- Needs `DISCOGS_TOKEN` in `.dev.vars`; paces itself by Discogs' rate-limit headers.
- Only uses releases whose credited artist exactly matches the name. Discogs numbers
  same-named artists ("Lust (2)"); the top one is used only if it has at least twice
  the releases of the next, otherwise the artist is skipped as ambiguous.
- Writes `genres_json`, `macro_bucket` (your genre mapping and overrides) and
  `artist_genres`, 50 artists per D1 write. Unmatched artists stay `[]`.

## Local development

```bash
npm run dev            # Pages + Functions, http://127.0.0.1:8788
npx wrangler dev --config worker/wrangler.toml   # ingestion Worker, standalone
```

## Files

```
├── public/                      # dashboard (index/genre/recent/seed/playlist/admin/login)
├── functions/
│   ├── _middleware.js            # site-wide password gate
│   ├── _shared.js                  # Spotify/D1/genre-mapping helpers
│   └── api/[[path]].js               # all API routes
├── worker/
│   ├── ingest.js                       # cron poller (hourly)
│   └── wrangler.toml
├── scripts/
│   ├── schema.sql                        # D1 schema
│   ├── migrations/                       # one-off schema changes for existing DBs
│   ├── backfill-artist-index.js          # fills artist_genres + play_count (2026-12-21)
│   ├── discogs-tag-gaps.js               # local: Discogs tags for artists MusicBrainz has none for
│   ├── spotify-oauth-setup.js              # one-time OAuth helper
│   └── import-extended-history.js            # one-time historical backfill
└── wrangler.toml                               # Pages project config
```
