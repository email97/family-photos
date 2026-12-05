CREATE TABLE IF NOT EXISTS photos (
  id TEXT PRIMARY KEY,
  year INTEGER,
  year_source TEXT NOT NULL DEFAULT 'unknown', -- exif | ai | manual | unknown
  taken_at TEXT,
  uploaded_at TEXT NOT NULL,
  filename TEXT,
  content_type TEXT,
  size INTEGER,
  has_thumb INTEGER NOT NULL DEFAULT 0,
  ai_note TEXT
);
CREATE INDEX IF NOT EXISTS photos_year_idx ON photos (year DESC, taken_at DESC, uploaded_at DESC);
