-- Raw play events, deduped on (played_at, track_id)
CREATE TABLE IF NOT EXISTS plays (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  played_at     TEXT NOT NULL,
  track_id      TEXT NOT NULL,
  track_name    TEXT NOT NULL,
  artist_id     TEXT NOT NULL,
  artist_name   TEXT NOT NULL,
  album_name    TEXT,
  duration_ms   INTEGER,
  source        TEXT NOT NULL CHECK (source IN ('poll', 'import')),
  created_at    TEXT DEFAULT (datetime('now')),
  UNIQUE(played_at, track_id)
);
CREATE INDEX IF NOT EXISTS idx_plays_artist ON plays(artist_id);
CREATE INDEX IF NOT EXISTS idx_plays_played_at ON plays(played_at);

-- Cached artist metadata (genres come from MusicBrainz -> Discogs, see getGenreTags in _shared.js)
-- macro_bucket is denormalized/precomputed from genres_json + genre_mapping (or from
-- artist_overrides, which wins if present) so dashboard queries stay simple SQL.
CREATE TABLE IF NOT EXISTS artists (
  artist_id     TEXT PRIMARY KEY,
  artist_name   TEXT NOT NULL,
  genres_json   TEXT,
  macro_bucket  TEXT,
  popularity    INTEGER,
  image_url     TEXT,
  last_fetched  TEXT,
  play_count    INTEGER NOT NULL DEFAULT 0  -- plays per artist, bumped by recordPlays
);
CREATE INDEX IF NOT EXISTS idx_artists_macro_bucket ON artists(macro_bucket);
-- Partial index for the genre-tagging queue, which the ingest cron checks every 15 min.
-- Without it both "genres_json IS NULL" queries full-scan artists (~3M rows read/day,
-- most of D1's 5M/day free limit). With it they read only the untagged rows.
CREATE INDEX IF NOT EXISTS idx_artists_untagged ON artists(artist_id) WHERE genres_json IS NULL;
-- Heavy artists (> 100 plays) for discovery builds; partial so most play_count bumps
-- write no index row.
CREATE INDEX IF NOT EXISTS idx_artists_heavy ON artists(play_count) WHERE play_count > 100;

-- One row per lowercased genre tag per artist, kept in step with artists.genres_json
-- (only writer: fetchGenreTagsForArtists). "Artists tagged X" reads just the matching
-- rows instead of unpacking every artist's genres_json with json_each (~107k rows).
CREATE TABLE IF NOT EXISTS artist_genres (
  genre      TEXT NOT NULL,
  artist_id  TEXT NOT NULL,
  PRIMARY KEY (genre, artist_id)
) WITHOUT ROWID;

-- Mapping layer: raw genre tag string -> macro bucket
CREATE TABLE IF NOT EXISTS genre_mapping (
  raw_genre     TEXT PRIMARY KEY,
  macro_bucket  TEXT NOT NULL,
  updated_at    TEXT DEFAULT (datetime('now'))
);

-- Manual per-artist corrections (e.g. "Pink Fuzz should be Punk, not Indie Rock")
-- that survive genre_mapping edits and re-tagging -- these always win over
-- the tag-derived bucket.
CREATE TABLE IF NOT EXISTS artist_overrides (
  artist_id     TEXT PRIMARY KEY,
  macro_bucket  TEXT NOT NULL,
  set_at        TEXT DEFAULT (datetime('now'))
);

-- Accumulated seed tracks/artists for the upcoming Sunday playlist. Add to this list
-- all week as you vibe with something; the weekly agent draws on all of them together
-- and the list is expected to be cleared out after each run.
CREATE TABLE IF NOT EXISTS seeds (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  track_id      TEXT,               -- null for an artist-level seed (no specific track)
  track_name    TEXT,
  artist_id     TEXT NOT NULL,
  artist_name   TEXT NOT NULL,
  macro_bucket  TEXT,
  added_at      TEXT DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_seeds_track_id ON seeds(track_id) WHERE track_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_seeds_artist_id ON seeds(artist_id) WHERE track_id IS NULL;

-- Genre seeds ("seed Soul and Funk" by SMS -> rows 'soul', 'funk'), consumed and
-- cleared by POST /api/build-genre-playlist. Kept separate from `seeds` on purpose:
-- the genre build and the artist build never read or clear each other's list.
CREATE TABLE IF NOT EXISTS genre_seeds (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  genre         TEXT NOT NULL UNIQUE,   -- normalized lowercase, e.g. 'soul'
  added_at      TEXT DEFAULT (datetime('now'))
);

-- Spotify artist -> MusicBrainz ID cache for ListenBrainz similar-artist lookups.
-- mbid '' = MusicBrainz answered and has no such artist (re-checked after 30 days).
CREATE TABLE IF NOT EXISTS artist_mbids (
  artist_id     TEXT PRIMARY KEY,     -- Spotify artist id
  artist_name   TEXT,
  mbid          TEXT NOT NULL,
  resolved_at   TEXT DEFAULT (datetime('now'))
);

-- History of weekly playlist runs
CREATE TABLE IF NOT EXISTS playlist_runs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  run_at          TEXT DEFAULT (datetime('now')),
  seeds_json      TEXT,             -- the seed tracks/artists this run was built from
  playlist_id     TEXT,
  playlist_name   TEXT,
  playlist_url    TEXT,
  track_count     INTEGER,
  notes           TEXT,
  tracks_json     TEXT              -- [{uri, artist, title}]; genre builds skip songs from recent runs
);
-- Existing databases (added 2026-12-11): ALTER TABLE playlist_runs ADD COLUMN tracks_json TEXT;

-- Live Spotify refresh token (one row). Code can update it when Spotify rotates the
-- token; SPOTIFY_REFRESH_TOKEN (secret) is the fallback. authorized_at = when the user
-- last approved the app: refresh tokens expire 180 days after that. Written by
-- scripts/spotify-oauth-setup.js. Existing databases: scripts/migrations/2026-12-22-spotify-auth.sql
CREATE TABLE IF NOT EXISTS spotify_auth (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  refresh_token  TEXT NOT NULL,
  authorized_at  TEXT,
  updated_at     TEXT DEFAULT (datetime('now'))
);
