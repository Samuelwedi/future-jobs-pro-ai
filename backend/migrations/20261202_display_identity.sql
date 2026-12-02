-- Preview only. Not part of automatic startup migrations. Legal/account names
-- remain on users; the presentation alias is tenant-specific and nullable.
CREATE TABLE IF NOT EXISTS user_display_profiles (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  display_name text,
  revision uuid NOT NULL,
  PRIMARY KEY (user_id, company_id),
  CHECK (display_name IS NULL OR
    (char_length(display_name) BETWEEN 1 AND 60 AND octet_length(display_name) <= 240))
);
CREATE INDEX IF NOT EXISTS user_display_profiles_company_idx ON user_display_profiles(company_id);
