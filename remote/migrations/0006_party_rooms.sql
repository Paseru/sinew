-- One row per Party room: the owner registers it, and invites take their slug and repo fingerprint from it.
CREATE TABLE parties (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  repo_fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX parties_owner ON parties(owner_id);
