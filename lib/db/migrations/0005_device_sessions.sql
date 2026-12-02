BEGIN;
CREATE TABLE IF NOT EXISTS anonymous_device_sessions (
  user_id text PRIMARY KEY REFERENCES anonymous_users(id) ON DELETE RESTRICT,
  credential_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL
);
COMMIT;
