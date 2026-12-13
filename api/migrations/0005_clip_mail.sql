-- E-mail of the clip link: set once, just before the message is sent, so two callers never send twice.
ALTER TABLE consents ADD COLUMN clip_mail_at TEXT;
