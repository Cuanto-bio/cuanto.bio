import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  deletePendingPhoto,
  deletePendingPhotos,
  deletePendingSurvey,
  deletePendingSurveyByRkey,
  getPendingPhoto,
  getPendingSurveys,
  savePendingPhoto,
  savePendingSurvey,
} from './db';
import {
  PdsScopeInsufficientError,
  PdsSessionExpiredError,
  uploadAllPending,
  uploadPendingSurvey,
} from './upload';

const baseSurvey: Omit<import('./db').PendingSurvey, 'id'> = {
  surveyRkey: 'bbbbbbbbbbbbb',
  protocolUri: 'at://did:test:1/bio.cuanto.surveyProtocol/p1',
  protocolRkey: 'p1',
  protocolTitle: 'Test Protocol',
  locationName: 'Test Field',
  latitude: '37.7',
  longitude: '-122.4',
  eventDate: '2026-04-22',
  eventDurationValue: 60,
  eventDurationUnit: 'minutes',
  occurrences: [],
  publishPoint: true,
  publishBbox: true,
  publishTrack: false,
  createdAt: Date.now(),
  complete: true,
};

const baseSurveyRaw = { ...baseSurvey, id: 1 } as import('./db').PendingSurvey;

describe('uploadPendingSurvey — track publishing', () => {
  test('does not POST /api/blobs/gpx when publishTrack is false', async () => {
    const urls: string[] = [];
    const fetchMock = vi.fn((url: string | URL | Request) => {
      urls.push(typeof url === 'string' ? url : url.toString());
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ surveyUri: 'at://x/y/z', handle: 'a' }),
      });
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    await uploadPendingSurvey({
      ...baseSurveyRaw,
      publishTrack: false,
      gpsTrack: [{ lat: 1, lng: 2, timestamp: 0 }],
    });
    expect(urls).not.toContain('/api/blobs/gpx');
    expect(urls).toContain('/api/surveys');
  });

  test('uploads GPX before survey POST when publishTrack && track has points', async () => {
    const calls: { url: string; body: string | undefined }[] = [];
    const fetchMock = vi.fn(
      (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = typeof url === 'string' ? url : url.toString();
        calls.push({ url: urlStr, body: init?.body as string | undefined });
        if (urlStr === '/api/blobs/gpx') {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                blob: {
                  $type: 'blob',
                  ref: { $link: 'bafyfake' },
                  mimeType: 'application/gpx+xml',
                  size: 42,
                },
              }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ surveyUri: 'at://x/y/z', handle: 'a' }),
        });
      },
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    await uploadPendingSurvey({
      ...baseSurveyRaw,
      publishTrack: true,
      gpsTrack: [
        { lat: 1, lng: 2, timestamp: 0 },
        { lat: 3, lng: 4, timestamp: 1000 },
      ],
    });
    expect(calls[0].url).toBe('/api/blobs/gpx');
    expect(calls[1].url).toBe('/api/surveys');
    const surveyBody = JSON.parse(calls[1].body ?? '') as {
      track?: { gpx: { ref: { $link: string } }; source: string };
    };
    expect(surveyBody.track?.gpx.ref.$link).toBe('bafyfake');
    expect(surveyBody.track?.source).toBe('device');
  });

  test('passes through trackSource "uploaded" to the survey POST', async () => {
    const calls: { url: string; body: string | undefined }[] = [];
    const fetchMock = vi.fn(
      (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = typeof url === 'string' ? url : url.toString();
        calls.push({ url: urlStr, body: init?.body as string | undefined });
        if (urlStr === '/api/blobs/gpx') {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                blob: {
                  $type: 'blob',
                  ref: { $link: 'bafyfake' },
                  mimeType: 'application/gpx+xml',
                  size: 42,
                },
              }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ surveyUri: 'at://x/y/z', handle: 'a' }),
        });
      },
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    await uploadPendingSurvey({
      ...baseSurveyRaw,
      publishTrack: true,
      trackSource: 'uploaded',
      gpsTrack: [{ lat: 1, lng: 2, timestamp: 0 }],
    });
    const surveyBody = JSON.parse(calls[1].body ?? '') as {
      track?: { source: string };
    };
    expect(surveyBody.track?.source).toBe('uploaded');
  });

  test('clears latitude/longitude when publishPoint is false', async () => {
    let body: string | undefined;
    const fetchMock = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) => {
        body = init?.body as string | undefined;
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ surveyUri: 'at://x/y/z', handle: 'a' }),
        });
      },
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    await uploadPendingSurvey({ ...baseSurveyRaw, publishPoint: false });
    const surveyBody = JSON.parse(body ?? '') as {
      latitude: string | null;
      longitude: string | null;
    };
    expect(surveyBody.latitude).toBeNull();
    expect(surveyBody.longitude).toBeNull();
  });

  test('clears gpsBbox when publishBbox is false', async () => {
    let body: string | undefined;
    const fetchMock = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) => {
        body = init?.body as string | undefined;
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ surveyUri: 'at://x/y/z', handle: 'a' }),
        });
      },
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    await uploadPendingSurvey({
      ...baseSurveyRaw,
      publishBbox: false,
      gpsBbox: { north: '1', south: '0', east: '1', west: '0' },
    });
    const surveyBody = JSON.parse(body ?? '') as { gpsBbox?: unknown };
    expect(surveyBody.gpsBbox).toBeUndefined();
  });

  test('throws PdsSessionExpiredError when /api/blobs/gpx returns it', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: () => Promise.resolve({ error: 'pds_session_expired' }),
    });
    global.fetch = fetchMock;
    await expect(
      uploadPendingSurvey({
        ...baseSurveyRaw,
        publishTrack: true,
        gpsTrack: [{ lat: 1, lng: 2, timestamp: 0 }],
      }),
    ).rejects.toBeInstanceOf(PdsSessionExpiredError);
  });
});

describe('uploadPendingSurvey — local-only fields', () => {
  test('omits the target filter view preference from the survey POST', async () => {
    let body: string | undefined;
    global.fetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      body = init?.body as string | undefined;
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ surveyUri: 'at://x/y/z', handle: 'a' }),
      });
    }) as unknown as typeof fetch;
    await uploadPendingSurvey({
      ...baseSurveyRaw,
      targetFilter: { targetSort: 'scientific', onlyCounted: true },
    });
    expect(JSON.parse(body ?? '{}')).not.toHaveProperty('targetFilter');
  });
});

describe('uploadPendingSurvey — PdsSessionExpiredError', () => {
  test('throws PdsSessionExpiredError when server returns 401 with pds_session_expired', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: () => Promise.resolve({ error: 'pds_session_expired' }),
    });
    await expect(uploadPendingSurvey(baseSurveyRaw)).rejects.toBeInstanceOf(
      PdsSessionExpiredError,
    );
  });

  // The hook's own 401: no live credential. The user has to sign in either way,
  // and reporting it as a connectivity failure would leave them to find out on
  // their own.
  test('throws PdsSessionExpiredError for a plain 401', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: () => Promise.resolve({ error: 'Unauthorized' }),
    });
    await expect(uploadPendingSurvey(baseSurveyRaw)).rejects.toBeInstanceOf(
      PdsSessionExpiredError,
    );
  });

  test('throws PdsScopeInsufficientError on 403 pds_permission_required', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: () => Promise.resolve({ error: 'pds_permission_required' }),
    });
    await expect(uploadPendingSurvey(baseSurveyRaw)).rejects.toBeInstanceOf(
      PdsScopeInsufficientError,
    );
  });

  test('PdsScopeInsufficientError still satisfies instanceof PdsSessionExpiredError', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: () => Promise.resolve({ error: 'pds_permission_required' }),
    });
    // uploadAllPending and the survey list page catch the parent class; the
    // subclass must keep flowing through those catches.
    await expect(uploadPendingSurvey(baseSurveyRaw)).rejects.toBeInstanceOf(
      PdsSessionExpiredError,
    );
  });
});

describe('uploadAllPending — PdsSessionExpiredError propagation', () => {
  afterEach(async () => {
    const all = await getPendingSurveys();
    await Promise.all(
      all.map((s) => s.id != null && deletePendingSurvey(s.id)),
    );
    vi.restoreAllMocks();
  });

  test('re-throws PdsSessionExpiredError instead of swallowing it', async () => {
    await savePendingSurvey({ ...baseSurvey, complete: true });
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: () => Promise.resolve({ error: 'pds_session_expired' }),
    });
    await expect(uploadAllPending()).rejects.toBeInstanceOf(
      PdsSessionExpiredError,
    );
  });

  test('keeps the survey queued after a plain 401', async () => {
    await savePendingSurvey({ ...baseSurvey, complete: true });
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: () => Promise.resolve({ error: 'Unauthorized' }),
    });
    await expect(uploadAllPending()).rejects.toBeInstanceOf(
      PdsSessionExpiredError,
    );
    await expect(getPendingSurveys()).resolves.toHaveLength(1);
  });

  test('swallows other errors', async () => {
    await savePendingSurvey({ ...baseSurvey, complete: true });
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 502,
      json: () => Promise.resolve({ error: 'server error' }),
    });
    await expect(uploadAllPending()).resolves.toBeUndefined();
  });
});

describe('uploadAllPending', () => {
  beforeEach(() => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          surveyUri: 'at://did:test:1/bio.cuanto.survey/s1',
          handle: 'alice',
        }),
    });
  });

  afterEach(async () => {
    const all = await getPendingSurveys();
    await Promise.all(
      all.map((s) => s.id != null && deletePendingSurvey(s.id)),
    );
    vi.restoreAllMocks();
  });

  test('skips surveys where complete is false', async () => {
    await savePendingSurvey({ ...baseSurvey, complete: false });
    await uploadAllPending();
    expect(fetch).not.toHaveBeenCalled();
  });

  test('uploads surveys where complete is true', async () => {
    await savePendingSurvey({ ...baseSurvey, complete: true });
    await uploadAllPending();
    expect(fetch).toHaveBeenCalledOnce();
  });

  test('skips incomplete and uploads complete when both present', async () => {
    // Distinct surveyRkeys: saves sharing one land in the same row.
    await savePendingSurvey({
      ...baseSurvey,
      surveyRkey: 'ccccccccccccc',
      complete: false,
    });
    await savePendingSurvey({ ...baseSurvey, complete: true });
    expect(await getPendingSurveys()).toHaveLength(2);
    await uploadAllPending();
    expect(fetch).toHaveBeenCalledOnce();
  });

  test('skips surveys with unresolved incidentals', async () => {
    await savePendingSurvey({
      ...baseSurvey,
      complete: true,
      incidentals: [{ localId: 'i1', placeholder: 'mystery bird' }],
    });
    await uploadAllPending();
    expect(fetch).not.toHaveBeenCalled();
  });

  test('uploads complete surveys with no incidentals', async () => {
    await savePendingSurvey({
      ...baseSurvey,
      complete: true,
      incidentals: [],
    });
    await uploadAllPending();
    expect(fetch).toHaveBeenCalledOnce();
  });

  test('uploads complete surveys with only resolved incidentals', async () => {
    await savePendingSurvey({
      ...baseSurvey,
      complete: true,
      incidentals: [
        {
          localId: 'i1',
          taxonID: 'https://www.inaturalist.org/taxa/12345',
          scientificName: 'Quercus agrifolia',
          taxonRank: 'species',
        },
      ],
    });
    await uploadAllPending();
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe('uploadPendingSurvey — photos', () => {
  const blob = {
    $type: 'blob',
    ref: { $link: 'bafkblob' },
    mimeType: 'image/jpeg',
    size: 3,
  };
  const photo = {
    localId: 'photo-1',
    mimeType: 'image/jpeg',
    alt: 'A bee',
    aspectRatio: { width: 4, height: 3 },
  };
  const survey = {
    ...baseSurveyRaw,
    surveyRkey: 'ccccccccccccc',
    occurrences: [
      { surveyTargetUri: 'at://t', organismQuantity: '9' },
      {
        surveyTargetUri: 'at://t',
        localId: 'occ-1',
        organismQuantity: '1',
        photos: [photo],
      },
    ],
  };
  let calls: { url: string; body: unknown; contentType: string | null }[];

  function mockFetch(imageStatus = 200) {
    calls = [];
    global.fetch = vi.fn((url: string, init: RequestInit) => {
      calls.push({
        url,
        body: init.body,
        contentType: new Headers(init.headers).get('Content-Type'),
      });
      if (url === '/api/blobs/image') {
        return Promise.resolve({
          ok: imageStatus === 200,
          status: imageStatus,
          json: () => Promise.resolve({ blob }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ surveyUri: 'at://x/y/z', handle: 'a' }),
      });
    }) as unknown as typeof fetch;
  }

  beforeEach(async () => {
    await savePendingPhoto({
      localId: 'photo-1',
      surveyRkey: survey.surveyRkey,
      bytes: new Uint8Array([1, 2, 3]).buffer,
      mimeType: 'image/jpeg',
    });
    mockFetch();
  });

  test('uploads the blob before posting the survey', async () => {
    await uploadPendingSurvey(survey);
    expect(calls.map((c) => c.url)).toEqual([
      '/api/blobs/image',
      '/api/surveys',
    ]);
    expect(calls[0].contentType).toBe('image/jpeg');
    expect(new Uint8Array(calls[0].body as ArrayBuffer)).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });

  test('posts media inputs in place of local photos', async () => {
    await uploadPendingSurvey(survey);
    const body = JSON.parse(calls[1].body as string);
    expect(body.occurrences[0]).not.toHaveProperty('media');
    expect(body.occurrences[1].photos).toBeUndefined();
    expect(body.occurrences[1].localId).toBe('occ-1');
    expect(body.occurrences[1].media).toEqual([
      {
        localId: 'photo-1',
        image: blob,
        alt: 'A bee',
        aspectRatio: { width: 4, height: 3 },
      },
    ]);
  });

  test('a failed image upload stops before the survey is posted', async () => {
    mockFetch(500);
    await expect(uploadPendingSurvey(survey)).rejects.toThrow();
    expect(calls.map((c) => c.url)).toEqual(['/api/blobs/image']);
  });

  test('photos are kept until the draft is deleted, so a retry still has them', async () => {
    await uploadPendingSurvey(survey);
    expect(await getPendingPhoto('photo-1')).toBeDefined();
  });

  test('a photo whose bytes are gone does not strand the survey', async () => {
    await deletePendingPhoto('photo-1');
    await uploadPendingSurvey(survey);
    expect(calls.map((c) => c.url)).toEqual(['/api/surveys']);
  });
});

describe('pending photos', () => {
  const photoFor = (localId: string, surveyRkey: string) => ({
    localId,
    surveyRkey,
    bytes: new Uint8Array([1]).buffer,
    mimeType: 'image/png',
  });

  test('round-trip their bytes', async () => {
    await savePendingPhoto(photoFor('rt', 'ddddddddddddd'));
    const stored = await getPendingPhoto('rt');
    expect(new Uint8Array(stored?.bytes as ArrayBuffer)).toEqual(
      new Uint8Array([1]),
    );
  });

  test('deletePendingSurvey removes only that survey’s photos', async () => {
    const id = await savePendingSurvey({
      ...baseSurvey,
      surveyRkey: 'eeeeeeeeeeeee',
    });
    await savePendingPhoto(photoFor('mine', 'eeeeeeeeeeeee'));
    await savePendingPhoto(photoFor('theirs', 'fffffffffffff'));
    await deletePendingSurvey(id);
    expect(await getPendingPhoto('mine')).toBeUndefined();
    expect(await getPendingPhoto('theirs')).toBeDefined();
  });

  test('deletePendingSurveyByRkey removes the photos too', async () => {
    await savePendingSurvey({ ...baseSurvey, surveyRkey: 'ggggggggggggg' });
    await savePendingPhoto(photoFor('gone', 'ggggggggggggg'));
    await deletePendingSurveyByRkey('ggggggggggggg');
    expect(await getPendingPhoto('gone')).toBeUndefined();
  });

  test('deletePendingPhotos clears a survey with no draft row (editing)', async () => {
    await savePendingPhoto(photoFor('edit', 'hhhhhhhhhhhhh'));
    await deletePendingPhotos('hhhhhhhhhhhhh');
    expect(await getPendingPhoto('edit')).toBeUndefined();
  });
});
