-- Require readers to give an email address alongside their name when
-- unlocking the WhatsApp-distributed link, for stronger accountability
-- (a name alone is easy to type inaccurately or share). Existing sessions
-- created before this migration have no email on file; they are left
-- alone (not force-logged-out) but the column defaults to '' for them.

ALTER TABLE reader_sessions ADD COLUMN email TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_reader_sessions_email ON reader_sessions(email);
