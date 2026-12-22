-- 2026-12-22: keep the live Spotify refresh token in D1 so code can save a rotated one
-- (see getSpotifyAccessToken in functions/_shared.js). Run once, before deploying:
--   npx wrangler d1 execute MUSIC_DB --remote --file scripts/migrations/2026-12-22-spotify-auth.sql
-- then store the current token: node scripts/spotify-oauth-setup.js --store-only --authorized-at <YYYY-MM-DD>
CREATE TABLE IF NOT EXISTS spotify_auth (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  refresh_token  TEXT NOT NULL,
  authorized_at  TEXT,
  updated_at     TEXT DEFAULT (datetime('now'))
);
