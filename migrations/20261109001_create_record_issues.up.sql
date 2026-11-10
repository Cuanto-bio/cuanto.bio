-- Integrity problems found in indexed records, for showing to their owners
-- (https://tangled.org/cuanto.bio/cuanto.bio/issues/121). One row per record
-- and kind, set and cleared at ingest so page views do no extra work.
--
-- Kinds:
--   occurrence_detached  an occurrence edited outside cuanto so it no longer
--                        names the survey it's indexed under (eventID removed,
--                        or pointing at another user's survey). details holds
--                        the reason and the eventID / surveyTargetID it had
--                        before, so the owner can re-link it.
--
-- No foreign key, since at_uri can name any kind of record. Instead a trigger
-- on each table whose records can have issues clears them when the record's
-- row is deleted, however it's deleted.
CREATE TABLE record_issues (
  at_uri       TEXT         NOT NULL,
  kind         TEXT         NOT NULL,
  detected_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  details      JSONB        NOT NULL DEFAULT '{}',
  PRIMARY KEY (at_uri, kind)
);

-- Occurrences that still belong to the survey they're indexed under. Counts,
-- stats and exports read this instead of occurrences, so a detached occurrence
-- drops out of them everywhere at once.
--
-- o.* is expanded when the view is created: a column added to occurrences
-- later needs this view recreated before queries through it can see it.
CREATE VIEW survey_occurrences AS
  SELECT o.*
  FROM occurrences o
  WHERE NOT EXISTS (
    SELECT 1 FROM record_issues ri
    WHERE ri.at_uri = o.at_uri AND ri.kind = 'occurrence_detached'
  );

CREATE FUNCTION delete_record_issues() RETURNS trigger AS $$
BEGIN
  DELETE FROM record_issues WHERE at_uri = OLD.at_uri;
  RETURN OLD;
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER occurrences_delete_record_issues
  AFTER DELETE ON occurrences
  FOR EACH ROW EXECUTE FUNCTION delete_record_issues();
