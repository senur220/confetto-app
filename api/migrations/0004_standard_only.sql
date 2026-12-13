-- Demo mode is gone: every ticket is standard. The kind column stays (no destructive migration).
UPDATE tickets SET kind = 'standard' WHERE kind <> 'standard';
