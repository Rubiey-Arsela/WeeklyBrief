-- "Sign in with Arsela" (the Arsela App Hub) for staff, alongside the reader code.
--
-- An Arsela sign-in creates a reader_sessions row like the code does, so the
-- Reader Access dashboard lists, tracks and can revoke it the same way. Such
-- sessions are not tied to the shared code (rotating it does not sign Arsela
-- staff out). They are view-only unless the person's email is listed in
-- app_settings.arsela_editor_emails (comma-separated), which gives editor and
-- dashboard access while it stays listed.
ALTER TABLE reader_sessions ADD COLUMN source TEXT NOT NULL DEFAULT 'code';
ALTER TABLE reader_sessions ADD COLUMN email TEXT NOT NULL DEFAULT '';
INSERT OR IGNORE INTO app_settings (key, value) VALUES ('arsela_editor_emails', '');
