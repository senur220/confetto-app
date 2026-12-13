-- 1 when the ticket had a holder and the typed name matched it; NULL when the ticket had no holder.
ALTER TABLE consents ADD COLUMN holder_matched INTEGER;
