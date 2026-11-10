import { describe, expect, test } from 'vitest';
import {
  detachedOccurrenceTaxon,
  detachmentSummary,
} from './detachedOccurrences';
import type { DetachedOccurrence, Target } from './offline/db';

const TARGET_URI = 'at://did:test:a/bio.cuanto.protocolTarget/t1';

function target(scope: Record<string, unknown>): Target {
  return { atUri: TARGET_URI, record: { scope: [scope] } } as unknown as Target;
}

function detached(over: Partial<DetachedOccurrence> = {}): DetachedOccurrence {
  return {
    atUri: 'at://did:test:a/bio.lexicons.temp.v0-1.occurrence/o1',
    record: { $type: 'bio.lexicons.temp.v0-1.occurrence' },
    detachment: {
      reason: 'event_id_removed',
      eventID: 'at://did:test:a/bio.cuanto.survey/s1',
      detectedAt: '2026-11-09T00:00:00.000Z',
    },
    ...over,
  } as DetachedOccurrence;
}

describe('detachedOccurrenceTaxon', () => {
  test('names the taxon of the target it used to count toward', () => {
    const taxon = {
      $type: 'bio.cuanto.protocolTarget#taxonScope',
      scientificName: 'Quercus agrifolia',
    };
    expect(
      detachedOccurrenceTaxon(detached({ protocolTargetUri: TARGET_URI }), [
        target(taxon),
      ]),
    ).toEqual({ taxon });
  });

  test('names a verbatim target by its text', () => {
    const scope = {
      $type: 'bio.cuanto.protocolTarget#verbatimScope',
      verbatimTargetScope: 'Any oak',
    };
    expect(
      detachedOccurrenceTaxon(detached({ protocolTargetUri: TARGET_URI }), [
        target(scope),
      ]),
    ).toEqual({ verbatimTargetScope: 'Any oak' });
  });

  test('falls back to the identification for an incidental', () => {
    const identification = { scientificName: 'Lynx rufus' };
    expect(detachedOccurrenceTaxon(detached({ identification }), [])).toEqual({
      taxon: identification,
    });
  });

  test('returns nothing when there is nothing to name it by', () => {
    expect(detachedOccurrenceTaxon(detached(), [])).toEqual({});
  });
});

describe('detachmentSummary', () => {
  test('describes a removed eventID', () => {
    expect(detachmentSummary('event_id_removed')).toBe(
      'Removed from this survey outside cuanto',
    );
  });

  test("describes a move to another user's survey", () => {
    expect(detachmentSummary('foreign_survey')).toBe(
      "Moved to another user's survey outside cuanto",
    );
  });
});
