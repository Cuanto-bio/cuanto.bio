-- Surveys are single-user: an occurrence only belongs to a survey in its own
-- author's repo (https://tangled.org/cuanto.bio/cuanto.bio/issues/119). Purge
-- any occurrence indexed before ingestion started rejecting the others. The
-- survey URI's DID is its third '/'-separated part (at://<did>/...).
-- identifications.occurrence_uri has no ON DELETE CASCADE, so clear those first.
DELETE FROM identifications
WHERE occurrence_uri IN (
  SELECT at_uri FROM occurrences WHERE split_part(survey_uri, '/', 3) <> did
);
DELETE FROM occurrences WHERE split_part(survey_uri, '/', 3) <> did;
