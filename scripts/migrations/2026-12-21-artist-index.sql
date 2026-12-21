-- 2026-12-21: indexed genre tags + per-artist play counts (see _shared.js, "Indexed
-- copies of two facts"). Run once, before deploying the code that reads them:
--   npx wrangler d1 execute MUSIC_DB --remote --file scripts/migrations/2026-12-21-artist-index.sql
-- then fill them: node scripts/backfill-artist-index.js
CREATE TABLE IF NOT EXISTS artist_genres (
  genre      TEXT NOT NULL,  -- lowercased tag from artists.genres_json
  artist_id  TEXT NOT NULL,
  PRIMARY KEY (genre, artist_id)
) WITHOUT ROWID;
ALTER TABLE artists ADD COLUMN play_count INTEGER NOT NULL DEFAULT 0;
-- Partial: only heavy artists are indexed, so most play_count bumps write no index row.
CREATE INDEX IF NOT EXISTS idx_artists_heavy ON artists(play_count) WHERE play_count > 100;
