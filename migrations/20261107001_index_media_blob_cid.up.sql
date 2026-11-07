-- The image proxy serves only blobs an indexed media record holds, and looks
-- them up by owner and blob CID on every request.
CREATE INDEX media_did_blob_cid_idx
  ON media (did, (record->'image'->'ref'->>'$link'));
