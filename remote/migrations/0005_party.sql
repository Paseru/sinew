-- Friends (Xbox-style roster) and Party invitations (max 4 members, opaque repo fingerprints).
CREATE TABLE friendships (
  id TEXT PRIMARY KEY,
  requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  addressee_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'blocked')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(requester_id, addressee_id)
);
CREATE INDEX friendships_requester ON friendships(requester_id, status);
CREATE INDEX friendships_addressee ON friendships(addressee_id, status);

CREATE TABLE party_invites (
  id TEXT PRIMARY KEY,
  party_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  repo_fingerprint TEXT NOT NULL,
  from_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'declined', 'expired')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX party_invites_to ON party_invites(to_user_id, status, expires_at);
CREATE INDEX party_invites_party ON party_invites(party_id);
