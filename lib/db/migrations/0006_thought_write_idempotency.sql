BEGIN;
ALTER TABLE thoughts ADD COLUMN IF NOT EXISTS release_request_id text;
ALTER TABLE receives ADD COLUMN IF NOT EXISTS receive_request_id text;
CREATE UNIQUE INDEX IF NOT EXISTS thoughts_release_request_unique
  ON thoughts (user_id, release_request_id);
CREATE UNIQUE INDEX IF NOT EXISTS receives_request_unique
  ON receives (user_id, receive_request_id);
COMMIT;
