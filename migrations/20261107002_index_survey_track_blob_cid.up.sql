-- The GPX proxy serves only blobs an indexed survey's track holds, and looks
-- them up by owner and blob CID on every request.
CREATE INDEX surveys_did_track_cid_idx
  ON surveys (did, (record->'track'->'gpx'->'ref'->>'$link'));
