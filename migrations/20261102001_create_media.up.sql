-- Photos (bio.lexicons.temp.v0-1.media) that document occurrences. An occurrence
-- names them with strong refs, which carry no blob CID, alt text or license, so
-- reads need the records themselves.
--
-- Like remarks, deliberately has no foreign key to occurrences: tap can deliver
-- a media record before the occurrence naming it, and the forward reference
-- (occurrence.media) is what makes a media record count.
CREATE TABLE media (
  id           BIGSERIAL    PRIMARY KEY,
  at_uri       TEXT         NOT NULL UNIQUE,
  did          TEXT         NOT NULL,
  rkey         TEXT         NOT NULL,
  cid          TEXT,
  record       JSONB        NOT NULL,
  indexed_at   TIMESTAMPTZ  NOT NULL DEFAULT now()
);
