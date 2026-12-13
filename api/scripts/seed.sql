-- Ten tickets for local work (no holder, so any name is accepted). Safe to run twice.
INSERT OR IGNORE INTO tickets (code, holder, kind, status, created_at) VALUES
  ('STD-1', NULL, 'standard', 'free', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('STD-2', NULL, 'standard', 'free', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('STD-3', NULL, 'standard', 'free', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('STD-4', NULL, 'standard', 'free', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('STD-5', NULL, 'standard', 'free', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('STD-6', NULL, 'standard', 'free', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('STD-7', NULL, 'standard', 'free', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('STD-8', NULL, 'standard', 'free', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('STD-9', NULL, 'standard', 'free', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('STD-10', NULL, 'standard', 'free', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
