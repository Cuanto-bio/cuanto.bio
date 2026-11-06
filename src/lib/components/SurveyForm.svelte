<script lang="ts">
import ChevronsUpDown from '@lucide/svelte/icons/chevrons-up-down';
import MessageSquareText from '@lucide/svelte/icons/message-square-text';
import { onMount, tick } from 'svelte';
import { toast } from 'svelte-sonner';
import { beforeNavigate, goto, replaceState } from '$app/navigation';
import { signInHref } from '$lib/auth/signin';
import * as Alert from '$lib/components/alert';
import Button from '$lib/components/Button.svelte';
import LocationPicker from '$lib/components/LocationPicker.svelte';
import SurveyLocationEditor, {
  type LocationEditPayload,
  type TrackChange,
} from '$lib/components/SurveyLocationEditor.svelte';
import TargetFilterControls from '$lib/components/TargetFilterControls.svelte';
import TargetGroupHeading from '$lib/components/TargetGroupHeading.svelte';
import Taxon from '$lib/components/Taxon.svelte';
import TaxonAutocomplete, {
  type TaxonResult,
} from '$lib/components/TaxonAutocomplete.svelte';
import TrackDistance from '$lib/components/TrackDistance.svelte';
import * as AlertDialog from '$lib/components/ui/alert-dialog';
import { Checkbox } from '$lib/components/ui/checkbox';
import * as Command from '$lib/components/ui/command';
import * as Dialog from '$lib/components/ui/dialog';
import * as Field from '$lib/components/ui/field';
import { Input } from '$lib/components/ui/input';
import { Label } from '$lib/components/ui/label';
import * as Popover from '$lib/components/ui/popover';
import * as RadioGroup from '$lib/components/ui/radio-group';
import * as Select from '$lib/components/ui/select';
import * as Sheet from '$lib/components/ui/sheet';
import { Textarea } from '$lib/components/ui/textarea';
import { useGpsTrack } from '$lib/composables/gpsTrack.svelte';
import {
  checkConnectivity,
  recheckConnectivity,
  useOnline,
} from '$lib/composables/online.svelte';
import { type GpsBbox, type GpsTrackPoint, generateGpx } from '$lib/gpx';
import type { Main as AtgeoPlaceMain } from '$lib/lexicons/org/atgeo/place.defs';
import {
  fetchDefaultRemarkLicense,
  isKnownLicense,
  licenseLabel,
  REMARK_LICENSES,
} from '$lib/licenses';
import {
  type CachedProtocol,
  deletePendingSurvey,
  deletePendingSurveyByRkey,
  flushDraftWal,
  type PendingSurvey,
  type Survey,
  saveGpsTrack,
  savePendingSurvey,
  type Target,
  type TaxonScope,
  updatePendingSurvey,
  type VerbatimScope,
} from '$lib/offline/db';
import { clearDraftWal, writeDraftWal } from '$lib/offline/draftWal';
import { loadSurveyTrack } from '$lib/offline/track';
import {
  authIssueFromError,
  pdsAuthErrorFromResponse,
  uploadGpxBlob,
  uploadPendingSurvey,
} from '$lib/offline/upload';
import { LOCATION_COMBOBOX_THRESHOLD } from '$lib/places';
import {
  REMARK_MAX_BYTES,
  type RemarkInput,
  remarkByteLength,
} from '$lib/remarks';
import {
  buildDraftTiming,
  buildSurveyTiming,
  calcElapsed,
  formatElapsed,
  type GpsMode,
  hasUnresolvedIncidentals,
  type IncidentalOccurrence,
  shouldResumeTrackRecording,
  surveyGeometry,
  validatePastTiming,
  validateSurveyorCount,
} from '$lib/surveys';
import {
  createTargetFilter,
  targetLabel,
  targetTaxonID,
} from '$lib/targets.svelte';
import { generateTid } from '$lib/tid';

interface Props {
  protocol: CachedProtocol;
  survey?: Survey; // when provided: edit mode
  defaultMode?: 'now' | 'past'; // new mode only; ignored in edit
  initialPendingSurveyId?: number | null;
  initialResumeState?: PendingSurvey; // resume from IDB draft (new mode)
}

let {
  protocol,
  survey,
  defaultMode = 'now',
  initialPendingSurveyId = null,
  initialResumeState,
}: Props = $props();

// svelte-ignore state_referenced_locally -- intentional: survey prop won't change
const isEdit = !!survey;
// svelte-ignore state_referenced_locally -- safe cast: sv only used in isEdit-guarded branches
const sv = survey as Survey;
const online = useOnline();

// ─── helpers ────────────────────────────────────────────────────────────────

function toDatetimeLocal(isoString: string | null | undefined): string {
  if (!isoString) return '';
  const dt = new Date(isoString);
  if (Number.isNaN(dt.getTime())) return '';
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

// Build initial organism quantities from existing survey occurrences (edit).
// Keyed by protocolTargetUri, the shared canonical target identity the form uses.
function buildQuantitiesFromSurvey(s: Survey): Record<string, string> {
  const map: Record<string, string> = {};
  for (const occ of s.occurrences) {
    if (occ.protocolTargetUri && occ.record.organismQuantity) {
      map[occ.protocolTargetUri] = String(occ.record.organismQuantity);
    }
  }
  return map;
}

// Build initial occurrence remarks from existing survey occurrences (edit),
// keyed like buildQuantitiesFromSurvey. The license comes along, even one we
// do not offer, so an edit that only touches the text keeps it rather than
// restamping the default; the server accepts a license the remark already has.
function buildRemarkInputsFromSurvey(s: Survey): Record<string, RemarkInput> {
  const map: Record<string, RemarkInput> = {};
  for (const occ of s.occurrences) {
    if (occ.protocolTargetUri && occ.remark) {
      map[occ.protocolTargetUri] = {
        body: occ.remark.body,
        ...(occ.remark.license ? { license: occ.remark.license } : {}),
      };
    }
  }
  return map;
}

// Build incidentals from existing incidental occurrences (edit)
function buildIncidentalsFromSurvey(s: Survey): IncidentalOccurrence[] {
  return s.occurrences
    .filter((o) => !o.record.surveyTargetID)
    .map((o) => ({
      localId: o.atUri,
      taxonID: o.record.taxonID as string | undefined,
      scientificName: o.identification?.scientificName,
      vernacularName: o.identification?.vernacularName,
      organismQuantity: o.record.organismQuantity as string | undefined,
    }));
}

// Maps protocolTargetUri → existing occurrence atUri (edit only)
// svelte-ignore state_referenced_locally -- intentional: initialize from props
const existingOccurrenceUris: Record<string, string> = isEdit
  ? Object.fromEntries(
      (sv.occurrences ?? [])
        .filter((o) => o.protocolTargetUri)
        .map((o) => [String(o.protocolTargetUri), o.atUri]),
    )
  : {};

// Maps incidental localId (= atUri) → atUri (edit only)
// svelte-ignore state_referenced_locally -- intentional: initialize from props
const existingIncidentalUris: Record<string, string> = isEdit
  ? Object.fromEntries(
      (sv.occurrences ?? [])
        .filter((o) => !o.record.surveyTargetID)
        .map((o) => [o.atUri, o.atUri]),
    )
  : {};

// ─── form state ─────────────────────────────────────────────────────────────

// A finished survey, or a draft started with "Add" rather than "Start" (#87),
// resumes with its date and duration fields instead of a running timer.
// svelte-ignore state_referenced_locally -- intentional: initialize from props
const resumeAsPast =
  !!initialResumeState?.complete || initialResumeState?.mode === 'past';

// svelte-ignore state_referenced_locally -- intentional: initialize from props
let modeOverride = $state<'now' | 'past' | null>(
  isEdit
    ? 'past'
    : resumeAsPast
      ? 'past'
      : defaultMode !== 'now'
        ? defaultMode
        : null,
);

// In edit mode the mode is always 'past'; in new mode it follows modeOverride or the URL param.
const mode = $derived(modeOverride ?? defaultMode);
// "now" surveys record a live track; "past"/edit surveys draw or upload geometry.
const isLive = $derived(mode === 'now');

// svelte-ignore state_referenced_locally -- intentional: initialize from props
let resumingComplete = $state(!!initialResumeState?.complete && !isEdit);

// svelte-ignore state_referenced_locally -- intentional: initialize from props
let startedAt = $state(
  // A past draft's eventDate is the date the surveyor entered, not when the
  // timer started, so only a live draft picks its start time back up.
  initialResumeState?.eventDate && !isEdit && !resumeAsPast
    ? new Date(initialResumeState.eventDate).getTime()
    : Date.now(),
);
let elapsedSeconds = $state(0);

// svelte-ignore state_referenced_locally -- intentional: initialize from props
let pastDate = $state(
  isEdit
    ? toDatetimeLocal(sv.record.eventDate)
    : resumeAsPast
      ? toDatetimeLocal(initialResumeState?.eventDate)
      : '',
);

// svelte-ignore state_referenced_locally -- intentional: initialize from props
let pastDurationMinutes = $state(
  isEdit
    ? sv.record.eventDurationValue != null
      ? String(sv.record.eventDurationValue)
      : ''
    : resumeAsPast && initialResumeState?.eventDurationValue != null
      ? String(initialResumeState.eventDurationValue)
      : '',
);

// svelte-ignore state_referenced_locally -- intentional: initialize from props
let surveyorCountStr = $state(
  isEdit
    ? sv.record.surveyorCount != null
      ? String(sv.record.surveyorCount)
      : ''
    : initialResumeState?.surveyorCount != null
      ? String(initialResumeState.surveyorCount)
      : '',
);

// svelte-ignore state_referenced_locally -- intentional: initialize from props
let locationName = $state(
  isEdit
    ? (sv.record.location?.name ?? '')
    : (initialResumeState?.locationName ?? ''),
);

function extractGeoFromSurvey(s: Survey): {
  lat: string | null;
  lon: string | null;
} {
  const entry = s.record.location?.locations?.find(
    (l) => (l as { $type?: string }).$type === 'community.lexicon.location.geo',
  ) as { latitude?: string; longitude?: string } | undefined;
  return {
    lat: entry?.latitude ? String(entry.latitude) || null : null,
    lon: entry?.longitude ? String(entry.longitude) || null : null,
  };
}

function extractBboxFromSurvey(s: Survey): GpsBbox | null {
  const entry = s.record.location?.locations?.find(
    (l) =>
      (l as { $type?: string }).$type === 'community.lexicon.location.bbox',
  ) as
    | { north?: string; south?: string; east?: string; west?: string }
    | undefined;
  if (!entry?.north || !entry.south || !entry.east || !entry.west) return null;
  return {
    north: String(entry.north),
    south: String(entry.south),
    east: String(entry.east),
    west: String(entry.west),
  };
}

// svelte-ignore state_referenced_locally -- intentional: initialize from props
let latitude = $state<string | null>(
  isEdit
    ? extractGeoFromSurvey(sv).lat
    : (initialResumeState?.latitude ?? null),
);
// svelte-ignore state_referenced_locally -- intentional: initialize from props
let longitude = $state<string | null>(
  isEdit
    ? extractGeoFromSurvey(sv).lon
    : (initialResumeState?.longitude ?? null),
);

// svelte-ignore state_referenced_locally -- intentional: initialize from props
let organismQuantities = $state<Record<string, string>>(
  isEdit
    ? buildQuantitiesFromSurvey(sv)
    : (() => {
        const m: Record<string, string> = {};
        for (const occ of initialResumeState?.occurrences ?? []) {
          if (occ.organismQuantity && occ.organismQuantity !== '0') {
            m[occ.surveyTargetUri] = occ.organismQuantity;
          }
        }
        return m;
      })(),
);

// Per-target remarks (dwc:occurrenceRemarks), keyed by protocolTargetUri like
// organismQuantities. Each is published as its own remark record. No license
// picker here: a new remark gets the account default at upload, and an
// existing one keeps the license it already has.
// svelte-ignore state_referenced_locally -- intentional: initialize from props
const initialRemarkInputs: Record<string, RemarkInput> = isEdit
  ? buildRemarkInputsFromSurvey(sv)
  : Object.fromEntries(
      (initialResumeState?.occurrences ?? [])
        .filter((occ) => occ.remark)
        .map((occ) => [occ.surveyTargetUri, occ.remark as RemarkInput]),
    );
let occurrenceRemarks = $state<Record<string, RemarkInput>>({
  ...initialRemarkInputs,
});

// svelte-ignore state_referenced_locally -- intentional: initialize from props
let incidentals = $state<IncidentalOccurrence[]>(
  isEdit
    ? buildIncidentalsFromSurvey(sv)
    : (initialResumeState?.incidentals ?? []),
);

// svelte-ignore state_referenced_locally -- intentional: initialize from props
const track = isEdit
  ? null
  : useGpsTrack(initialResumeState?.gpsTrack ?? [], {
      startedAt: () => startedAt,
    });

// svelte-ignore state_referenced_locally -- intentional: initialize from props
let pendingSurveyId = $state<number | null>(initialPendingSurveyId ?? null);
// Stable record key for this survey's PDS write. Preserved when resuming a draft
// so a retried upload reuses the same rkey and stays idempotent (#13).
// svelte-ignore state_referenced_locally -- intentional: initialize from props
const surveyRkey = initialResumeState?.surveyRkey ?? generateTid();
let navigatingAway = $state(false);
// null until a PDS write fails on auth: 'expired' means the session is dead,
// 'permission' means it is live but missing a scope this write needs.
let authIssue = $state<'expired' | 'permission' | null>(null);
let saving = false;
let submitting = $state(false);

let pastDateError = $state<string | null>(null);
let pastDurationError = $state<string | null>(null);
let surveyorCountError = $state<string | null>(null);

// The survey's remark (dwc:eventRemarks). Published as its own remark record
// with its own license, so the text stays attributable and licensable
// separately from the counts.
// svelte-ignore state_referenced_locally -- intentional: initialize from props
const initialRemarkBody = sv
  ? (sv.eventRemark?.body ?? '')
  : (initialResumeState?.eventRemark?.body ?? '');
let eventRemarkBody = $state(initialRemarkBody);
// Sends no license, so the server stamps the account default at upload (see
// PendingSurvey.eventRemark).
const ACCOUNT_DEFAULT_LICENSE = 'account-default';
// svelte-ignore state_referenced_locally -- intentional: initialize from props
const initialRemarkLicense =
  (sv ? sv.eventRemark?.license : initialResumeState?.eventRemark?.license) ??
  ACCOUNT_DEFAULT_LICENSE;
// A license the remark already has but we do not offer, e.g. one another
// client published it under. It gets its own option so editing the text keeps
// it; the server accepts it only because the remark already has it.
const existingOtherLicense =
  initialRemarkLicense !== ACCOUNT_DEFAULT_LICENSE &&
  !isKnownLicense(initialRemarkLicense)
    ? initialRemarkLicense
    : undefined;
let eventRemarkLicense = $state<string>(initialRemarkLicense);
// What the account default currently is, so the picker can name it instead of
// just saying "Account default". Fetched in the background rather than in a
// load function so an offline or slow connection never holds up the form; the
// server still stamps whatever default is in force at upload.
let accountDefaultLicense = $state<string | undefined>();
onMount(() => {
  fetchDefaultRemarkLicense().then((license) => {
    accountDefaultLicense = license;
  });
});
const accountDefaultLabel = $derived(
  accountDefaultLicense
    ? licenseLabel(accountDefaultLicense)
    : 'Account default',
);

function eventRemarkPayload(body: string): { body: string; license?: string } {
  return eventRemarkLicense === ACCOUNT_DEFAULT_LICENSE
    ? { body }
    : { body, license: eventRemarkLicense };
}
let remarkError = $state<string | null>(null);
let locationError = $state<string | null>(null);
let locationFieldEl = $state<HTMLElement | null>(null);
let gpsLoading = $state(false);
// svelte-ignore state_referenced_locally -- intentional: initialize from props
let gpsMode = $state<GpsMode>(
  !isEdit
    ? (initialResumeState?.gpsMode ??
        ((initialResumeState?.gpsTrack?.length ?? 0) > 0
          ? 'track'
          : initialResumeState?.gpsBbox
            ? 'bbox'
            : initialResumeState?.latitude
              ? 'point'
              : 'none'))
    : extractBboxFromSurvey(sv)
      ? 'bbox'
      : extractGeoFromSurvey(sv).lat
        ? 'point'
        : 'none',
);
// Map-drawn bounding box and uploaded GPX track (past/edit modes). The live
// `track` composable above is only used for "now" mode recording.
// svelte-ignore state_referenced_locally -- intentional: initialize from props
let gpsBbox = $state<GpsBbox | null>(
  !isEdit ? (initialResumeState?.gpsBbox ?? null) : extractBboxFromSurvey(sv),
);
// svelte-ignore state_referenced_locally -- intentional: initialize from props
let pickerTrack = $state<GpsTrackPoint[] | null>(
  !isEdit ? (initialResumeState?.gpsTrack ?? null) : null,
);
// svelte-ignore state_referenced_locally -- intentional: initialize from props
let trackSource = $state<'device' | 'uploaded' | null>(
  !isEdit ? (initialResumeState?.trackSource ?? null) : null,
);

// Edit mode only: independent point/bbox/track via SurveyLocationEditor. The
// editor's point + bbox flow back into latitude/longitude/gpsBbox; the track is a
// preserve/remove/replace change applied at save time.
let editTrack = $state<TrackChange>({ action: 'preserve' });
// Existing track points loaded for display in the editor (edit mode).
let editTrackPoints = $state<GpsTrackPoint[] | null>(null);
// Defer rendering the editor until any existing track has loaded, so its initial
// props are complete (the editor reads them once at mount).
// svelte-ignore state_referenced_locally -- intentional: initialize from props
let editTrackLoaded = $state(!isEdit || !sv.record.track);

// The track a save would leave behind, so the distance readout tracks a pending
// replace/remove rather than the points that happened to load.
const editDistanceTrack = $derived.by(() => {
  if (editTrack.action === 'replace' || editTrack.action === 'trim') {
    return editTrack.points;
  }
  if (editTrack.action === 'remove') return null;
  return editTrackPoints;
});

let locationPickerOpen = $state(false);

let sheetOpen = $state(false);
let selectedTarget = $state<Target | null>(null);
let editingQuantity = $state('');
let editingRemark = $state('');
// A target without a count gets no occurrence, so there is nothing for a
// remark to describe. The field is disabled rather than letting the surveyor
// write text that would be silently dropped.
const editingHasCount = $derived(Number(editingQuantity) > 0);
let occurrenceRemarkError = $state<string | null>(null);
let isWide = $state(false);
let flashingTargets = $state<Record<string, number>>({});
let flashingIncidentals = $state<Record<string, number>>({});

let cancelDialogOpen = $state(false);
let finishDialogOpen = $state(false);
// svelte-ignore state_referenced_locally -- intentional: initialize from props
let publishPoint = $state(initialResumeState?.publishPoint ?? true);
// svelte-ignore state_referenced_locally -- intentional: initialize from props
let publishBbox = $state(initialResumeState?.publishBbox ?? true);
// svelte-ignore state_referenced_locally -- intentional: initialize from props
let publishTrack = $state(initialResumeState?.publishTrack ?? false);

const hasLocationOptions = $derived(
  (protocol.record.locationOptions?.length ?? 0) > 0,
);

// Which publish checkboxes the finish dialog offers, mirroring the geometry the
// payload will carry. Not snapshotted: this only reads the state.
const finishGeometry = $derived(
  surveyGeometry({
    isLive,
    gpsMode,
    latitude,
    longitude,
    bbox: gpsBbox,
    trackPoints: isLive ? (track?.points ?? null) : pickerTrack,
  }),
);

// A predetermined place's coordinates are the place's, not a point the surveyor
// took, so name it rather than calling it "the point".
const publishPointLabel = $derived(
  hasLocationOptions
    ? `Publish ${locationName} coordinates`
    : gpsMode === 'track'
      ? 'Publish point (centroid of track)'
      : 'Publish point',
);

let incidentals_sheetOpen = $state(false);
let editingIncidentalId = $state<string | null>(null);
let selectedTaxon = $state<TaxonResult | null>(null);
let incidentalOrganismQty = $state('');
let incidentalPlaceholder = $state('');
let incidentalDialogContentRef = $state<HTMLElement | null>(null);
let incidentalSheetContentRef = $state<HTMLElement | null>(null);
const incidentalPortalTarget = $derived(
  (isWide ? incidentalDialogContentRef : incidentalSheetContentRef) ??
    undefined,
);

// ─── derived ────────────────────────────────────────────────────────────────

// svelte-ignore state_referenced_locally -- intentional: a resumed draft seeds
// the filter once; later prop changes shouldn't yank the view out from the user
const restoredTargetFilter = isEdit
  ? undefined
  : initialResumeState?.targetFilter;

const targetFilter = createTargetFilter(
  () => protocol?.targets ?? [],
  (t) => {
    const qty = parseInt(organismQuantities[t.atUri] ?? '0', 10);
    return !Number.isNaN(qty) && qty > 0;
  },
  { restoredState: restoredTargetFilter },
);

const nonZeroOccurrences = $derived(
  Object.values(organismQuantities).filter((q) => q && q !== '0').length,
);

// ─── lifecycle (new mode only) ───────────────────────────────────────────────

onMount(() => {
  const mq = window.matchMedia('(min-width: 768px)');
  isWide = mq.matches;
  const onMqChange = (e: MediaQueryListEvent) => {
    isWide = e.matches;
  };
  mq.addEventListener('change', onMqChange);

  if (isEdit) {
    // Load any existing track so the editor can show it; then allow it to render.
    if (sv.record.track) {
      loadSurveyTrack(sv).then((t) => {
        editTrackPoints = t?.points ?? null;
        editTrackLoaded = true;
      });
    }
    return () => {
      mq.removeEventListener('change', onMqChange);
    };
  }

  // If we weren't given a startedAt from resume state, reset to now
  if (!initialResumeState?.eventDate || resumeAsPast) startedAt = Date.now();

  // Pick GPS track recording back up when the draft was still recording as the
  // user navigated away, so resuming doesn't silently leave the track stopped.
  if (shouldResumeTrackRecording(initialResumeState)) track?.start();

  const tick = () => {
    elapsedSeconds = calcElapsed(startedAt);
  };
  const id = setInterval(tick, 1000);

  const onVisibilityChange = () => {
    if (isPageHidden()) {
      // Backgrounded: persist synchronously to localStorage before the webview
      // can suspend. An IndexedDB write opened now can hang forever on iOS and
      // wedge every later write (#68, #69).
      stashDraftToWal();
      return;
    }
    tick();
    void foldStashedDraft();
  };
  document.addEventListener('visibilitychange', onVisibilityChange);

  const saveInterval = setInterval(() => autoSave(), 10_000);

  const onUnload = () => {
    // A full document unload (tab close, reload, iOS backgrounding): stash
    // synchronously. An IndexedDB write here may not finish before the page is
    // gone, and on iOS can hang (#69); flushDraftWal folds the WAL back in on
    // the next launch.
    stashDraftToWal();
  };
  window.addEventListener('beforeunload', onUnload);
  window.addEventListener('pagehide', onUnload);

  return () => {
    clearInterval(id);
    clearInterval(saveInterval);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('beforeunload', onUnload);
    window.removeEventListener('pagehide', onUnload);
    mq.removeEventListener('change', onMqChange);
    track?.stop();
  };
});

// Only register beforeNavigate in new mode
beforeNavigate(() => {
  if (isEdit) return;
  if (navigatingAway || !startedAt) return;
  autoSave().then(
    () => toast.info('Survey saved. Resume from Surveys'),
    () => toast.error('Could not save survey draft'),
  );
});

// ─── auto-save (new mode only) ───────────────────────────────────────────────

function buildNewSurveyPayload(complete: boolean): PendingSurvey {
  const occurrences = protocol.targets
    .filter((t) => Number(organismQuantities[t.atUri]) > 0)
    .map((t) => ({
      surveyTargetUri: t.atUri,
      taxonID: targetTaxonID(t.record.scope),
      organismQuantity: organismQuantities[t.atUri],
      ...(occurrenceRemarks[t.atUri]
        ? { remark: $state.snapshot(occurrenceRemarks[t.atUri]) }
        : {}),
    }));
  const { eventDate, eventDurationValue } = complete
    ? buildSurveyTiming(
        mode,
        startedAt,
        elapsedSeconds,
        pastDate,
        pastDurationMinutes,
      )
    : buildDraftTiming(mode, startedAt, pastDate, pastDurationMinutes);
  // "now" mode records into the live GPS composable; "past" mode draws/uploads
  // geometry through the map picker (pickerTrack / gpsBbox).
  // snapshot: these are $state proxies and go to IndexedDB, which
  // structured-clones them (a raw proxy throws "could not be cloned")
  const {
    latitude: effectiveLat,
    longitude: effectiveLon,
    bbox: derivedBbox,
    track: trackSnapshot,
  } = surveyGeometry({
    isLive,
    gpsMode,
    latitude,
    longitude,
    bbox: gpsBbox ? $state.snapshot(gpsBbox) : null,
    trackPoints: isLive
      ? track
        ? $state.snapshot(track.points)
        : null
      : pickerTrack
        ? $state.snapshot(pickerTrack)
        : null,
  });
  return {
    surveyRkey,
    protocolUri: protocol.atUri,
    protocolRkey: protocol.rkey,
    protocolTitle: protocol.record.title,
    locationName: locationName.trim(),
    latitude: effectiveLat,
    longitude: effectiveLon,
    eventDate,
    eventDurationValue,
    eventDurationUnit: eventDurationValue != null ? 'minutes' : null,
    surveyorCount: surveyorCountStr ? parseInt(surveyorCountStr, 10) : null,
    ...(eventRemarkBody.trim()
      ? { eventRemark: eventRemarkPayload(eventRemarkBody.trim()) }
      : {}),
    occurrences,
    incidentals: $state.snapshot(incidentals),
    gpsTrack: trackSnapshot,
    gpsBbox: derivedBbox,
    gpsMode,
    trackSource: trackSnapshot?.length
      ? isLive
        ? 'device'
        : (trackSource ?? 'uploaded')
      : undefined,
    // A finished survey never resumes recording, even though the composable is
    // still running at this point (it stops when the form unmounts).
    trackRecording: isLive && !complete && !!track?.isRecording,
    publishPoint,
    publishBbox,
    publishTrack,
    targetFilter: {
      targetSort: targetFilter.targetSort,
      onlyCounted: targetFilter.onlyCounted,
    },
    createdAt: Date.now(),
    complete,
    mode,
  };
}

// True when the page is backgrounded. On iOS a readwrite IndexedDB transaction
// opened while hidden can hang forever and wedge every later write (#68), so
// autosave diverts to a synchronous localStorage write-ahead log instead (#69).
const isPageHidden = () =>
  typeof document !== 'undefined' && document.visibilityState === 'hidden';

// Serializes a draft payload into the write-ahead log. Shared by the
// visibilitychange/pagehide handlers and autoSave's hidden branch so the entry
// shape (id coalescing, payload builder) stays in one place.
function stashPayloadToWal(payload: PendingSurvey) {
  writeDraftWal({ id: pendingSurveyId ?? undefined, payload });
}

// Stashes the current draft to the localStorage write-ahead log. Unconditional
// (no `saving` guard): the point is to capture state the instant the page goes
// away, even if an IndexedDB autosave is mid-flight. flushDraftWal() in
// $lib/offline/db folds it back into pending-surveys on the next read.
function stashDraftToWal() {
  if (submitting || navigatingAway) return;
  stashPayloadToWal(buildNewSurveyPayload(resumingComplete));
}

// On returning to the foreground: writes are safe again, so fold any draft
// stashed while hidden into IndexedDB. Adopt the row id it landed in so the
// next autosave updates that row rather than creating a second one.
async function foldStashedDraft() {
  if (submitting || navigatingAway) return;
  let foldedId: number | undefined;
  try {
    foldedId = await flushDraftWal();
  } catch {
    // flushDraftWal logs its own failures and leaves the WAL for the next
    // attempt; fall through so a still-unsaved draft still gets an autosave.
  }
  // finish() or confirmCancel() may have started while we awaited the flush;
  // don't adopt an id or kick another write once the survey is being finalised.
  if (submitting || navigatingAway) return;
  if (pendingSurveyId == null && foldedId != null) {
    pendingSurveyId = foldedId;
    replaceState(`?resumeId=${pendingSurveyId}`, {});
  }
  // A successful fold already wrote the current state to IndexedDB, and the 10s
  // interval covers anything since. Only autosave here when the flush persisted
  // nothing (no entry, or the stash hit a full localStorage), so a foreground
  // is not a full-payload write every time.
  if (foldedId == null) void autoSave();
}

async function autoSave() {
  // `submitting` matters as much as `navigatingAway`: finish() writes
  // complete: true and then awaits checkConnectivity(), which offline runs to
  // its 5s abort rather than failing fast. A tick landing in that window used
  // to rewrite the row with complete: resumingComplete (false) and a null
  // duration, stranding a finished survey under "In progress" for good.
  // `submitting` is set synchronously before that first await, so checking it
  // closes the window; `navigatingAway` only closes it once the upload
  // decision is already made.
  if (saving || submitting || navigatingAway) return;
  saving = true;
  try {
    const payload = buildNewSurveyPayload(resumingComplete);
    if (isPageHidden()) {
      // Backgrounded: stash to localStorage rather than open an IndexedDB
      // write that can hang. flushDraftWal() folds it back in on the next
      // foreground or read of the pending list.
      stashPayloadToWal(payload);
      return;
    }
    if (pendingSurveyId != null) {
      await updatePendingSurvey({ ...payload, id: pendingSurveyId });
    } else {
      pendingSurveyId = await savePendingSurvey(payload);
      // confirmCancel() may have started while the save was in flight; don't
      // stamp a resumeId onto the page it is navigating to.
      if (!navigatingAway) replaceState(`?resumeId=${pendingSurveyId}`, {});
    }
  } finally {
    saving = false;
  }
}

// ─── edit payload builder ────────────────────────────────────────────────────

// The PUT treats eventRemark as a tri-state, like track: omitted preserves the
// existing remark, null deletes it, an object replaces it. Sending it only when it
// actually changed keeps an untouched survey from re-writing (or newly
// requiring scope for) a remark record the surveyor never opened.
function eventRemarkEdit():
  | { eventRemark: { body: string; license?: string } | null }
  | Record<string, never> {
  const next = eventRemarkBody.trim();
  if (
    next === initialRemarkBody.trim() &&
    eventRemarkLicense === initialRemarkLicense
  ) {
    return {};
  }
  return { eventRemark: next ? eventRemarkPayload(next) : null };
}

// The same tri-state as eventRemarkEdit, per target occurrence.
function occurrenceRemarkEdit(
  targetUri: string,
): { remark: RemarkInput | null } | Record<string, never> {
  const next = occurrenceRemarks[targetUri];
  const initial = initialRemarkInputs[targetUri];
  if (next?.body === initial?.body && next?.license === initial?.license) {
    return {};
  }
  return { remark: next ? $state.snapshot(next) : null };
}

async function buildEditPayload() {
  const { eventDate, eventDurationValue } = buildSurveyTiming(
    'past',
    startedAt,
    elapsedSeconds,
    pastDate,
    pastDurationMinutes,
  );

  // Point and bbox come straight from the editor (each independent and optional).
  const latOut = latitude;
  const lonOut = longitude;
  const bboxOut = gpsBbox ?? null;

  // Omit the track key to preserve the existing track, send null to remove it,
  // or upload a replacement and send the blob ref. A trimmed track is still the
  // one the surveyor recorded or uploaded, so it keeps its source.
  let track: { gpx: unknown; source: string } | null | undefined;
  if (editTrack.action === 'remove') {
    track = null;
  } else if (editTrack.action === 'replace' || editTrack.action === 'trim') {
    const gpxText = generateGpx(
      locationName.trim() || 'Survey track',
      editTrack.points,
    );
    const blob = await uploadGpxBlob(gpxText);
    track = {
      gpx: blob,
      source:
        editTrack.action === 'trim'
          ? (sv.record.track?.source ?? 'uploaded')
          : 'uploaded',
    };
  }

  // Explicit deletions (#24): the server only deletes what we name here, so
  // compute the removals ourselves instead of relying on zero-count / absence.
  // A protocol-target occurrence that existed but is now at zero count:
  const deletedOccurrenceUris = protocol.targets
    .map((t) => existingOccurrenceUris[t.atUri])
    .filter((atUri, i): atUri is string => {
      const t = protocol.targets[i];
      return !!atUri && !(Number(organismQuantities[t.atUri]) > 0);
    });
  // An existing incidental that is no longer in the list:
  const keptIncidentalUris = new Set(
    incidentals
      .map((inc) => existingIncidentalUris[inc.localId])
      .filter((u): u is string => !!u),
  );
  const deletedIncidentalUris = Object.values(existingIncidentalUris).filter(
    (atUri): atUri is string => !!atUri && !keptIncidentalUris.has(atUri),
  );

  return {
    eventDate,
    eventDurationValue,
    surveyorCount: surveyorCountStr ? parseInt(surveyorCountStr, 10) : null,
    locationName: locationName.trim(),
    latitude: latOut,
    longitude: lonOut,
    gpsBbox: bboxOut,
    ...(track !== undefined ? { track } : {}),
    ...eventRemarkEdit(),
    occurrences: protocol.targets.map((t) => ({
      atUri: existingOccurrenceUris[t.atUri],
      surveyTargetUri: t.atUri,
      taxonID: targetTaxonID(t.record.scope),
      organismQuantity: organismQuantities[t.atUri] || '0',
      ...occurrenceRemarkEdit(t.atUri),
    })),
    incidentals: incidentals.map((inc) => ({
      ...inc,
      atUri: existingIncidentalUris[inc.localId],
    })),
    deletedOccurrenceUris,
    deletedIncidentalUris,
  };
}

// ─── actions ────────────────────────────────────────────────────────────────

async function finish() {
  if (!locationName.trim()) {
    locationError = 'Location name is required';
    finishDialogOpen = false;
    await tick();
    locationFieldEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
  if (mode === 'past') {
    const { dateError, durationError } = validatePastTiming(
      pastDate,
      pastDurationMinutes,
    );
    if (dateError || durationError) {
      pastDateError = dateError;
      pastDurationError = durationError;
      finishDialogOpen = false;
      return;
    }
  }
  // The lexicon limit is in UTF-8 bytes, which the textarea's maxlength cannot
  // enforce, so check it before the API rejects it with a 422.
  if (remarkByteLength(eventRemarkBody) > REMARK_MAX_BYTES) {
    remarkError = 'Remarks are too long. Please shorten them.';
    finishDialogOpen = false;
    return;
  }
  const surveyorCountErr = validateSurveyorCount(
    protocol.record.requiredFields,
    surveyorCountStr,
  );
  if (surveyorCountErr) {
    surveyorCountError = surveyorCountErr;
    finishDialogOpen = false;
    return;
  }

  submitting = true;
  locationError = null;
  finishDialogOpen = false;
  pastDateError = null;
  pastDurationError = null;
  surveyorCountError = null;
  remarkError = null;
  // Past validation: this survey is being finished, so any backgrounded draft
  // in the write-ahead log is stale. `submitting` now also blocks a fresh one.
  if (!isEdit) clearDraftWal();

  if (isEdit) {
    try {
      const payload = await buildEditPayload();
      const res = await fetch(`/api/surveys/${sv.handle}/${sv.rkey}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw (
          pdsAuthErrorFromResponse(res.status, body) ??
          new Error(body.message ?? `Error ${res.status}`)
        );
      }
      navigatingAway = true;
      await goto(`/app/surveys/${sv.handle}/${sv.rkey}?updated=1`);
    } catch (err) {
      const issue = authIssueFromError(err);
      if (issue) {
        authIssue = issue;
        submitting = false;
        return;
      }
      toast.error(String(err));
      submitting = false;
    }
    return;
  }

  // New mode: save to IDB then upload
  const payload = buildNewSurveyPayload(true);

  if (pendingSurveyId != null) {
    await updatePendingSurvey({ ...payload, id: pendingSurveyId });
  } else {
    pendingSurveyId = await savePendingSurvey(payload);
  }

  // Refresh connectivity state before deciding whether to upload, so a stale
  // offline reading from the poll doesn't prevent an immediate upload.
  const canUpload = await checkConnectivity();
  if (canUpload && !hasUnresolvedIncidentals(payload.incidentals ?? [])) {
    try {
      const { surveyUri, handle } = await uploadPendingSurvey(payload);
      if (pendingSurveyId != null) await deletePendingSurvey(pendingSurveyId);
      if (track && track.points.length > 0) {
        await saveGpsTrack(surveyUri, $state.snapshot(track.points));
      }
      track?.stop();
      const rkey = surveyUri.split('/').at(-1) ?? '';
      navigatingAway = true;
      await goto(`/app/surveys/${handle}/${rkey}`);
      return;
    } catch (err) {
      const issue = authIssueFromError(err);
      if (issue) {
        authIssue = issue;
        return;
      }
      // Upload failed — recheck connectivity so UI reflects offline state quickly.
      recheckConnectivity();
      // fall through — survey is saved in IDB as complete
    }
  }

  navigatingAway = true;
  await goto('/app/surveys');
}

function cancel() {
  cancelDialogOpen = true;
}

async function confirmCancel() {
  track?.stop();
  if (isEdit) {
    navigatingAway = true;
    await goto(`/app/surveys/${sv.handle}/${sv.rkey}`);
    return;
  }
  clearDraftWal();
  // Set before the delete is awaited, so an autosave tick landing in that
  // window can't write the draft straight back.
  navigatingAway = true;
  // By surveyRkey rather than pendingSurveyId: a first save (or the fold of a
  // backgrounded draft) still in flight has no id to delete by yet, and would
  // otherwise land after this and strand a cancelled survey under "In progress".
  await deletePendingSurveyByRkey(surveyRkey);
  await goto(`/app/protocols/${protocol.handle}/${protocol.rkey}`);
}

// ─── location helpers ────────────────────────────────────────────────────────

function selectLocation(option: AtgeoPlaceMain) {
  locationError = null;
  locationName = option.name;
  latitude = null;
  longitude = null;
  const geo = option.locations?.find(
    (
      l,
    ): l is {
      $type: 'community.lexicon.location.geo';
      latitude: string;
      longitude: string;
    } => (l as { $type?: string }).$type === 'community.lexicon.location.geo',
  );
  if (geo) {
    latitude = geo.latitude;
    longitude = geo.longitude;
  }
  // A selected location option carries (at most) a point; reflect that in
  // gpsMode and clear any picker-drawn bbox/track so the payload stays coherent.
  gpsMode = geo ? 'point' : 'none';
  gpsBbox = null;
  pickerTrack = null;
  trackSource = null;
}

function setGpsMode(mode: GpsMode) {
  if (mode === gpsMode) return;
  if (mode !== 'track') {
    track?.stop();
  }
  if (mode !== 'point') {
    latitude = null;
    longitude = null;
  }
  gpsMode = mode;
  // Auto-start recording when switching into track mode, but only if no points
  // have been collected yet — resuming a previous session keeps prior points
  // and lets the user opt in to continue with the explicit button.
  if (
    mode === 'track' &&
    track &&
    !track.isRecording &&
    track.points.length === 0
  ) {
    track.start();
  }
}

function requestGps() {
  if (!('geolocation' in navigator)) return;
  gpsLoading = true;
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      latitude = String(pos.coords.latitude);
      longitude = String(pos.coords.longitude);
      gpsLoading = false;
    },
    () => {
      gpsLoading = false;
    },
  );
}

// Map-based location entry for past surveys and editing (LocationPicker).
function onLocationChange(p: {
  mode: GpsMode;
  latitude: string | null;
  longitude: string | null;
  bbox: GpsBbox | null;
  track: GpsTrackPoint[] | null;
  trackSource: 'uploaded' | null;
}) {
  gpsMode = p.mode;
  latitude = p.latitude;
  longitude = p.longitude;
  gpsBbox = p.bbox;
  pickerTrack = p.track;
  trackSource = p.trackSource;
}

// The survey date and duration from before a track trim started driving them,
// restored if the trim is undone or stops syncing the survey time.
let timingBeforeTrim: { date: string; duration: string } | null = null;

// Edit mode: independent point/bbox/track from SurveyLocationEditor.
function onLocationEditChange(p: LocationEditPayload) {
  latitude = p.latitude;
  longitude = p.longitude;
  gpsBbox = p.bbox;
  editTrack = p.track;
  if (p.surveyTiming) {
    timingBeforeTrim ??= { date: pastDate, duration: pastDurationMinutes };
    pastDate = toDatetimeLocal(new Date(p.surveyTiming.start).toISOString());
    pastDurationMinutes = String(p.surveyTiming.durationMinutes);
    pastDateError = null;
    pastDurationError = null;
  } else if (timingBeforeTrim) {
    pastDate = timingBeforeTrim.date;
    pastDurationMinutes = timingBeforeTrim.duration;
    timingBeforeTrim = null;
  }
}

// ─── target sheet helpers ────────────────────────────────────────────────────

function liFlash(node: HTMLElement, count: number) {
  function restart() {
    if (count === 0) return;
    node.classList.remove('li-flash');
    void node.offsetWidth;
    node.classList.add('li-flash');
  }
  return {
    update(newCount: number) {
      count = newCount;
      restart();
    },
  };
}

function haptic() {
  if ('vibrate' in navigator) navigator.vibrate(10);
}

function flashItem(record: Record<string, number>, key: string) {
  record[key] = (record[key] ?? 0) + 1;
}

function increment(uri: string) {
  haptic();
  flashItem(flashingTargets, uri);
  const current = parseInt(organismQuantities[uri] ?? '0', 10);
  organismQuantities[uri] = String(Number.isNaN(current) ? 1 : current + 1);
}

function openTargetSheet(target: Target) {
  selectedTarget = target;
  editingQuantity = organismQuantities[target.atUri] ?? '';
  editingRemark = occurrenceRemarks[target.atUri]?.body ?? '';
  occurrenceRemarkError = null;
  sheetOpen = true;
}

function saveSheet() {
  if (!selectedTarget) return;
  // Without a count the remark is dropped below, so its length is moot, and
  // an error on the disabled field would be one the surveyor cannot fix.
  if (editingHasCount && remarkByteLength(editingRemark) > REMARK_MAX_BYTES) {
    occurrenceRemarkError = 'Remarks are too long. Please shorten them.';
    return;
  }
  const trimmed = editingQuantity.trim();
  if (trimmed) {
    organismQuantities[selectedTarget.atUri] = trimmed;
  } else {
    delete organismQuantities[selectedTarget.atUri];
  }
  const remarkBody = editingHasCount ? editingRemark.trim() : '';
  const existing = occurrenceRemarks[selectedTarget.atUri];
  if (!remarkBody) {
    delete occurrenceRemarks[selectedTarget.atUri];
  } else if (remarkBody !== existing?.body) {
    // Keep the license an existing remark already has.
    occurrenceRemarks[selectedTarget.atUri] = { ...existing, body: remarkBody };
  }
  sheetOpen = false;
}

// Reset removes the target's occurrence, and a remark has nothing to describe
// without one, so it goes too.
function resetTarget() {
  if (!selectedTarget) return;
  delete organismQuantities[selectedTarget.atUri];
  delete occurrenceRemarks[selectedTarget.atUri];
  editingQuantity = '';
  editingRemark = '';
  sheetOpen = false;
}

// ─── incidental sheet helpers ────────────────────────────────────────────────

function openAddIncidentalSheet() {
  editingIncidentalId = null;
  selectedTaxon = null;
  incidentalOrganismQty = '';
  incidentalPlaceholder = '';
  incidentals_sheetOpen = true;
}

function openEditIncidentalSheet(incidental: IncidentalOccurrence) {
  editingIncidentalId = incidental.localId;
  incidentalOrganismQty = incidental.organismQuantity ?? '';
  incidentalPlaceholder = incidental.placeholder ?? '';
  selectedTaxon =
    incidental.taxonID && incidental.scientificName
      ? {
          inatId: 0,
          scientificName: incidental.scientificName,
          taxonRank: incidental.taxonRank ?? '',
          commonName: incidental.vernacularName ?? null,
          kingdom: incidental.kingdom ?? null,
          taxonID: incidental.taxonID,
        }
      : null;
  incidentals_sheetOpen = true;
}

function saveIncidentalSheet() {
  const localId = editingIncidentalId ?? crypto.randomUUID();
  const base: IncidentalOccurrence = { localId };
  let saved: IncidentalOccurrence;
  if (selectedTaxon) {
    saved = {
      ...base,
      taxonID: selectedTaxon.taxonID,
      scientificName: selectedTaxon.scientificName,
      taxonRank: selectedTaxon.taxonRank,
      vernacularName: selectedTaxon.commonName ?? undefined,
      kingdom: selectedTaxon.kingdom ?? undefined,
      organismQuantity: incidentalOrganismQty.trim() || undefined,
    };
  } else {
    saved = {
      ...base,
      placeholder: incidentalPlaceholder.trim() || undefined,
      organismQuantity: incidentalOrganismQty.trim() || undefined,
    };
  }

  if (editingIncidentalId != null) {
    const idx = incidentals.findIndex((i) => i.localId === editingIncidentalId);
    if (idx >= 0) incidentals[idx] = saved;
  } else {
    incidentals.push(saved);
  }
  incidentals_sheetOpen = false;
}

function deleteIncidental() {
  if (editingIncidentalId == null) return;
  incidentals = incidentals.filter((i) => i.localId !== editingIncidentalId);
  incidentals_sheetOpen = false;
}

function incrementIncidental(localId: string) {
  haptic();
  flashItem(flashingIncidentals, localId);
  const idx = incidentals.findIndex((i) => i.localId === localId);
  if (idx < 0) return;
  const current = parseInt(incidentals[idx].organismQuantity ?? '0', 10);
  incidentals[idx] = {
    ...incidentals[idx],
    organismQuantity: String(Number.isNaN(current) ? 1 : current + 1),
  };
}

function displayCount(qty: undefined | string | number) {
  if (qty === undefined) return 0;
  if (typeof qty === 'number') return qty.toLocaleString();
  const num = parseInt(qty, 10);
  const val = Number.isNaN(num) ? qty : num;
  return val.toLocaleString();
}
</script>

<!-- A lone fix has no distance to report; only show the readout once there's a leg. -->
{#snippet trackDistance(points: GpsTrackPoint[])}
  {#if points.length > 1}
    <TrackDistance {points} class="text-muted-foreground text-xs" />
  {/if}
{/snippet}

<main>
  <div class="flex min-h-dvh flex-col pt-8">

  {#if authIssue}
    <Alert.Root class="mb-6 border-yellow-500 bg-yellow-50 dark:bg-yellow-950">
      <Alert.Title>
        {authIssue === 'permission'
          ? 'Additional permission needed'
          : 'Session expired'}
      </Alert.Title>
      <Alert.Description>
        {#if authIssue === 'permission'}
          Cuanto needs an additional permission to save surveys. Your survey is
          saved here. Sign in again to grant it.
        {:else}
          Your session has expired. Your survey is saved here. Sign in again to
          upload it.
        {/if}
        <a href={signInHref('/app/surveys')} class="underline font-medium ml-1">
          Sign in
        </a>
      </Alert.Description>
    </Alert.Root>
  {/if}

  <div class="mb-6 flex items-start justify-between">
    <div>
      <h1 class="text-xl font-semibold">{protocol.record.title}</h1>
      {#if isEdit}
        <p class="text-muted-foreground text-sm">Edit survey</p>
      {/if}
    </div>
    {#if mode === 'now' && !isEdit}
      <div class="font-mono text-3xl tabular-nums">{formatElapsed(elapsedSeconds)}</div>
    {/if}
  </div>

  {#if mode === 'past' || isEdit}
    <div class="mb-6 flex flex-col gap-4">
      <div class="flex flex-col gap-2">
        <Label for="pastDate">Survey date &amp; time</Label>
        <Input
          id="pastDate"
          type="datetime-local"
          bind:value={pastDate}
          max={new Date().toISOString().slice(0, 16)}
          oninput={() => (pastDateError = null)}
          aria-invalid={pastDateError ? 'true' : undefined}
          aria-describedby={pastDateError ? 'past-date-error' : undefined}
        />
        {#if pastDateError}
          <p id="past-date-error" class="text-destructive text-sm">{pastDateError}</p>
        {/if}
      </div>
    </div>
  {/if}

  <div class="flex gap-4">
    {#if mode === 'past' || isEdit}
      <Field.Field data-invalid={pastDurationError ? true : undefined}>
        <Field.Label for="pastDuration">Duration (minutes)</Field.Label>
        <Input
          id="pastDuration"
          type="text"
          inputmode="numeric"
          placeholder="e.g. 45"
          bind:value={pastDurationMinutes}
          oninput={() => {
            if (pastDurationMinutes) {
              const dur = parseInt(pastDurationMinutes, 10);
              pastDurationError =
                Number.isNaN(dur) || dur < 1
                  ? 'Duration must be at least 1 minute'
                  : null;
            } else {
              pastDurationError = null;
            }
          }}
          aria-invalid={pastDurationError ? 'true' : undefined}
          aria-describedby="past-duration-description"
        />
        <Field.Description
          id="past-duration-description"
          aria-live="polite"
          class={pastDurationError ? 'text-destructive! min-h-5' : 'min-h-5'}
        >
          {pastDurationError ?? 'Duration of the survey in minutes'}
        </Field.Description>
      </Field.Field>
    {/if}
    <Field.Field class="mb-6" data-invalid={surveyorCountError ? true : undefined}>
      <Field.Label for="surveyorCount" class="line-clamp-1">
        <span class="sr-only md:not-sr-only">Number of surveyors</span>
        <span class="md:hidden" aria-hidden="true"># surveyors</span>
        {#if !protocol.record.requiredFields?.includes('surveyorCount')}
          <span class="text-muted-foreground font-normal">(optional)</span>
        {/if}
      </Field.Label>
      <Input
        id="surveyorCount"
        type="text"
        inputmode="numeric"
        placeholder="e.g. 3"
        required={protocol.record.requiredFields?.includes('surveyorCount')}
        bind:value={surveyorCountStr}
        oninput={() => {
          surveyorCountError = validateSurveyorCount(undefined, surveyorCountStr);
        }}
        aria-invalid={surveyorCountError ? 'true' : undefined}
        aria-describedby="surveyor-count-description"
      />
      <Field.Description
        id="surveyor-count-description"
        aria-live="polite"
        class={surveyorCountError ? 'text-destructive! min-h-5' : 'min-h-5'}
      >
        {surveyorCountError ?? 'Total number of people conducting the survey'}
      </Field.Description>
    </Field.Field>
  </div>

  <div class="mb-6 flex flex-col gap-2" bind:this={locationFieldEl}>
    {#if (protocol.record.locationOptions?.length ?? 0) > LOCATION_COMBOBOX_THRESHOLD}
      <div class="flex flex-col gap-2">
        <Label>Location</Label>
        <Popover.Root bind:open={locationPickerOpen}>
          <Popover.Trigger>
            {#snippet child({ props })}
              <Button
                variant="outline"
                class="w-full justify-between font-normal"
                {...props}
              >
                {locationName || 'Select a location…'}
                <ChevronsUpDown class="ml-2 size-4 shrink-0 opacity-50" />
              </Button>
            {/snippet}
          </Popover.Trigger>
          <Popover.Content class="w-full p-0">
            <Command.Root>
              <Command.Input placeholder="Search locations…" />
              <Command.List>
                <Command.Empty>No locations found.</Command.Empty>
                <Command.Group>
                  {#each protocol.record.locationOptions ?? [] as option}
                    <Command.Item
                      value={option.name}
                      onSelect={() => {
                        selectLocation(option);
                        locationPickerOpen = false;
                      }}
                    >
                      {option.name}
                    </Command.Item>
                  {/each}
                </Command.Group>
              </Command.List>
            </Command.Root>
          </Popover.Content>
        </Popover.Root>
      </div>
    {:else if protocol.record.locationOptions?.length}
      <fieldset class="flex flex-col gap-2">
        <legend class="text-sm font-medium leading-none">Location</legend>
        {#each protocol.record.locationOptions as option}
          <label class="flex items-center gap-2 text-sm">
            <input
              type="radio"
              name="locationOption"
              value={option.name}
              checked={locationName === option.name}
              onchange={() => selectLocation(option)}
              required
            />
            {option.name}
          </label>
        {/each}
      </fieldset>
    {:else}
      <Label for="locationName">Location</Label>
      <Input
        id="locationName"
        bind:value={locationName}
        required
        placeholder="e.g. Mission Dolores Park"
        oninput={() => (locationError = null)}
        aria-invalid={locationError ? 'true' : undefined}
        aria-describedby={locationError ? 'location-error' : undefined}
      />
      {#if isEdit}
        {#if editTrackLoaded}
          <SurveyLocationEditor
            latitude={latitude}
            longitude={longitude}
            bbox={gpsBbox}
            track={editTrackPoints}
            trackPresent={!!sv.record.track}
            onchange={onLocationEditChange}
          />
          {#if editDistanceTrack}
            {@render trackDistance(editDistanceTrack)}
          {/if}
        {/if}
      {:else if mode === 'past'}
        <LocationPicker
          mode={gpsMode}
          latitude={latitude}
          longitude={longitude}
          bbox={gpsBbox}
          track={pickerTrack}
          onchange={onLocationChange}
        />
        {#if pickerTrack}
          {@render trackDistance(pickerTrack)}
        {/if}
      {:else}
        <Field.Set>
          <Field.Legend variant="label">Coordinates</Field.Legend>
          <RadioGroup.Root
            bind:value={() => gpsMode, (v) => setGpsMode(v as GpsMode)}
            class="flex flex-row gap-4"
          >
            <div class="flex items-center gap-2">
              <RadioGroup.Item value="none" id="gps-none" />
              <Label for="gps-none" class="font-normal">None</Label>
            </div>
            <div class="flex items-center gap-2">
              <RadioGroup.Item value="point" id="gps-point" />
              <Label for="gps-point" class="font-normal">Single point</Label>
            </div>
            <div class="flex items-center gap-2">
              <RadioGroup.Item value="track" id="gps-track" />
              <Label for="gps-track" class="font-normal">Track</Label>
            </div>
          </RadioGroup.Root>
          {#if gpsMode === 'point'}
            <div class="flex items-center gap-2">
              <Button type="button" variant="outline" size="sm" onclick={requestGps} disabled={gpsLoading}>
                {gpsLoading ? 'Getting GPS…' : 'Get GPS location'}
              </Button>
              {#if latitude && longitude}
                <span class="text-muted-foreground text-xs">{latitude}, {longitude}</span>
              {/if}
            </div>
          {:else if gpsMode === 'track'}
            <div class="flex flex-wrap items-center gap-3">
              {#if track?.isRecording}
                <Button type="button" variant="outline" size="sm" onclick={track.stop}>
                  Stop recording
                </Button>
                <span class="flex items-center gap-1.5 text-xs text-green-600 dark:text-green-400">
                  <span class="size-2 animate-pulse rounded-full bg-green-500"></span>
                  Recording: {track.points.length}
                  {track.points.length === 1 ? 'point' : 'points'}
                </span>
                {@render trackDistance(track.points)}
              {:else}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onclick={track?.start}
                  disabled={!('geolocation' in navigator)}
                >
                  Record GPS track
                </Button>
                {#if track && track.points.length > 0}
                  <span class="text-muted-foreground text-xs">
                    {track.points.length}
                    {track.points.length === 1 ? 'point' : 'points'} saved
                  </span>
                  {@render trackDistance(track.points)}
                {/if}
              {/if}
            </div>
          {/if}
        </Field.Set>
      {/if}
    {/if}
    {#if locationError}
      <p id="location-error" class="text-destructive text-sm">{locationError}</p>
    {/if}
  </div>

  <!-- Live recording only makes sense for a survey happening now; a past
       survey's geometry comes from the picker, which buildNewSurveyPayload
       reads instead of the live recorder. -->
  {#if track && mode === 'now' && hasLocationOptions}
    <div class="mb-6 flex flex-wrap items-center gap-3">
      {#if track.isRecording}
        <Button type="button" variant="outline" size="sm" onclick={track.stop}>
          Stop GPS track
        </Button>
        <span class="flex items-center gap-1.5 text-xs text-green-600 dark:text-green-400">
          <span class="size-2 animate-pulse rounded-full bg-green-500"></span>
          Recording: {track.points.length}
          {track.points.length === 1 ? 'point' : 'points'}
        </span>
        {@render trackDistance(track.points)}
      {:else}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onclick={track.start}
          disabled={!('geolocation' in navigator)}
        >
          Record GPS track
        </Button>
        {#if track.points.length > 0}
          <span class="text-muted-foreground text-xs">
            {track.points.length}
            {track.points.length === 1 ? 'point' : 'points'} saved
          </span>
          {@render trackDistance(track.points)}
        {/if}
      {/if}
    </div>
  {/if}

  <div>
    {#if protocol.targets.length === 0}
      <p class="text-muted-foreground mb-6 text-sm">No targets defined for this protocol.</p>
    {:else}
      <div class="sticky top-0 z-10 -mx-4 bg-background px-4 py-2 sm:mx-0">
        <TargetFilterControls filter={targetFilter} />
      </div>
      {#if targetFilter.filtered.length === 0}
        <p class="text-muted-foreground mb-6 mt-2 text-sm">No targets match "{targetFilter.filterQuery}".</p>
      {:else}
        {#each targetFilter.groups as group, groupIndex (group.key)}
          {#if group.header}
            <TargetGroupHeading header={group.header} class="mb-2 mt-4" />
          {/if}
          <ul
            class="-mx-4 divide-y border-y sm:mx-0 sm:rounded-lg sm:border
              {groupIndex === targetFilter.groups.length - 1 ? 'mb-6' : 'mb-2'}"
          >
            {#each group.targets as target (target.atUri)}
              {@const qty = organismQuantities[target.atUri]}
              {@const hasCount = qty !== undefined && qty !== '' && qty !== '0'}
              {@const first = target.record.scope[0]}
              <li use:liFlash={flashingTargets[target.atUri] ?? 0} class="flex items-center p-2">
                <button
                  type="button"
                  class="flex flex-1 items-center gap-2 px-4 py-3 text-left"
                  onclick={() => openTargetSheet(target)}
                >
                  <span class="flex-1 text-sm font-medium">
                    {#if first?.$type?.endsWith('#taxonScope')}
                      <Taxon taxon={first as TaxonScope} />
                    {:else if first?.$type?.endsWith('#verbatimScope')}
                      {(first as VerbatimScope).verbatimTargetScope ?? 'Unknown'}
                    {/if}
                  </span><!--
                    No whitespace before the icon: it would end up in the row's
                    text between the target name and its count.
                  -->{#if hasCount && occurrenceRemarks[target.atUri]}
                    <MessageSquareText
                      class="text-muted-foreground size-4 shrink-0"
                      role="img"
                      aria-label="Has remarks"
                    />
                  {/if}
                </button>
                <button
                  type="button"
                  class="mr-3 flex min-h-11 min-w-11 p-2 items-center justify-center rounded-full text-sm font-bold tabular-nums active:scale-120 transition-transform
                    {hasCount
                      ? 'bg-primary text-primary-foreground'
                      : 'border-2 border-border text-muted-foreground hover:border-primary hover:text-foreground'}"
                  onclick={() => increment(target.atUri)}
                  aria-label="Increase count"
                >
                  {displayCount(qty)}
                </button>
              </li>
            {/each}
          </ul>
        {/each}
      {/if}
      {#if targetFilter.filterQuery.trim() || targetFilter.onlyCounted}
        <Button variant="ghost" class="w-full mb-4" onclick={() => targetFilter.reset()}>
          Show all targets
        </Button>
      {/if}
    {/if}
  </div>

  <!--
    The floor belongs to the target search above, not to incidentals. That
    filter bar sticks to the top of the scroll area, and staying there costs
    scroll height; filtering removes rows, so without a floor somewhere below it
    the browser clamps scrollTop back to what the shorter content allows and
    drags the bar down the screen just as the results appear under it. Putting
    it here rather than on the targets means the slack falls after "Add
    incidental", so a search that finds nothing still shows the offer to record
    one instead of burying it a screen below. Conditional so a protocol with
    only a handful of targets is not padded out for no reason, and
    .mobile-scroll-floor (layout.css) so it applies only where that scroll area
    exists to be held in place.
  -->
  <div class="flex-1 mt-6 {targetFilter.filterQuery.trim() ? 'mobile-scroll-floor' : ''}">
    <h2 class="mb-2 text-sm font-semibold">Incidentals</h2>
    {#if incidentals.length > 0}
      <ul class="-mx-4 mb-4 divide-y border-y sm:mx-0 sm:rounded-lg sm:border">
        {#each incidentals as incidental (incidental.localId)}
          {@const resolved = !!incidental.taxonID}
          <li use:liFlash={flashingIncidentals[incidental.localId] ?? 0} class="flex items-center p-2">
            <button
              type="button"
              class="flex flex-1 items-center gap-2 px-4 py-3 text-left"
              onclick={() => openEditIncidentalSheet(incidental)}
            >
              <span class="flex-1 text-sm">
                {#if resolved}
                  <Taxon
                    taxon={{
                      ...incidental,
                      scientificName: incidental.scientificName ?? 'Unknown',
                      taxonRank: incidental.taxonRank ?? 'unknown rank'
                    }}
                  />
                {:else}
                  <span class="text-muted-foreground italic">
                    Placeholder: {incidental.placeholder ?? 'Unknown'}
                  </span>
                {/if}
              </span>
            </button>
            <button
              type="button"
              class="mr-3 flex min-h-11 min-w-11 items-center justify-center rounded-full p-2 text-sm font-bold tabular-nums active:scale-120 transition-transform
                {incidental.organismQuantity && Number(incidental.organismQuantity) > 0
                  ? 'bg-primary text-primary-foreground'
                  : 'border-2 border-border text-muted-foreground hover:border-primary hover:text-foreground'}"
              onclick={() => incrementIncidental(incidental.localId)}
              aria-label="Increase incidental count"
            >
              {displayCount(incidental.organismQuantity)}
            </button>
          </li>
        {/each}
      </ul>
    {/if}
    <Button variant="outline" class="w-full mb-4" onclick={openAddIncidentalSheet}>
      Add incidental
    </Button>
  </div>

  <Field.Field class="mb-6">
    <Field.Label for="eventRemark">
      Remarks
      <span class="text-muted-foreground font-normal">(optional)</span>
    </Field.Label>
    <Textarea
      id="eventRemark"
      rows={3}
      maxlength={REMARK_MAX_BYTES}
      placeholder="Conditions, anything unusual, anything the counts don't capture"
      bind:value={eventRemarkBody}
      oninput={() => (remarkError = null)}
      aria-invalid={remarkError ? 'true' : undefined}
      aria-describedby={remarkError ? 'remark-error' : undefined}
    />
    {#if remarkError}
      <p id="remark-error" class="text-destructive text-sm">{remarkError}</p>
    {/if}
    <!-- Deliberately subordinate to the textarea rather than a field of its
         own: the license covers the remark text, not the survey. -->
    <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
      <Label
        for="eventRemarkLicense"
        class="text-muted-foreground font-normal"
      >
        License
      </Label>
      <Select.Root type="single" bind:value={eventRemarkLicense}>
        <Select.Trigger
          id="eventRemarkLicense"
          size="sm"
          class="bg-transparent px-2"
        >
          {eventRemarkLicense === ACCOUNT_DEFAULT_LICENSE
            ? accountDefaultLabel
            : licenseLabel(eventRemarkLicense)}
        </Select.Trigger>
        <Select.Content>
          <Select.Item value={ACCOUNT_DEFAULT_LICENSE} label={accountDefaultLabel}>
            <span class="flex flex-col items-start">
              <span>
                {accountDefaultLicense
                  ? `Your default: ${accountDefaultLabel}`
                  : 'Account default'}
              </span>
              <span class="text-muted-foreground text-xs">
                Whatever is set on your account when this uploads
              </span>
            </span>
          </Select.Item>
          {#if existingOtherLicense}
            <Select.Item value={existingOtherLicense} label={existingOtherLicense}>
              <span class="flex flex-col items-start">
                <span class="break-all">{existingOtherLicense}</span>
                <span class="text-muted-foreground text-xs">
                  The license this remark already has
                </span>
              </span>
            </Select.Item>
          {/if}
          {#each REMARK_LICENSES as option (option.value)}
            <Select.Item value={option.value} label={option.label}>
              <span class="flex flex-col items-start">
                <span>{option.fullLabel}</span>
                <span class="text-muted-foreground text-xs">{option.description}</span>
              </span>
            </Select.Item>
          {/each}
        </Select.Content>
      </Select.Root>
      <a href="/app/account" class="text-primary ml-auto text-xs hover:underline">
        Change your default
      </a>
    </div>
  </Field.Field>

  <div class="sticky bottom-0 -mx-4 border-t bg-background px-4 py-4 sm:mx-0">
    <div class="flex gap-2">
      <Button variant="outline" class="flex-1" onclick={cancel}>
        {isEdit ? 'Cancel' : 'Cancel Survey'}
      </Button>
      <Button
        class="flex-1"
        onclick={() => (finishDialogOpen = true)}
        disabled={submitting}
      >
        {#if submitting}
          Saving…
        {:else if isEdit}
          Save Survey
        {:else}
          Finish Survey
        {/if}
      </Button>
    </div>
  </div>
  </div>
</main>

{#snippet occurrenceForm()}
  <div class="flex flex-col gap-4">
    <div class="flex flex-col gap-2">
      <Label for="organism-qty">Organism quantity</Label>
      <Input
        id="organism-qty"
        type="number"
        bind:value={
          () => editingQuantity,
          (newVal) => editingQuantity = newVal == null ? '' : String(newVal)
        }
        onkeydown={(e) => {
          if (e.key === 'Enter') {
            e.stopPropagation();
            e.preventDefault();
            saveSheet();
            return false;
          }
        }}
      />
    </div>
    <div class="flex flex-col gap-2">
      <Label for="occurrence-remark">
        Remarks
        <span class="text-muted-foreground font-normal">(optional)</span>
      </Label>
      <Textarea
        id="occurrence-remark"
        rows={3}
        class="max-h-40"
        maxlength={REMARK_MAX_BYTES}
        placeholder="Behavior, condition, anything the count doesn't capture"
        bind:value={editingRemark}
        disabled={!editingHasCount}
        oninput={() => (occurrenceRemarkError = null)}
        aria-invalid={occurrenceRemarkError ? 'true' : undefined}
        aria-describedby={occurrenceRemarkError ? 'occurrence-remark-error' : undefined}
      />
      {#if occurrenceRemarkError}
        <p id="occurrence-remark-error" class="text-destructive text-sm">
          {occurrenceRemarkError}
        </p>
      {:else if !editingHasCount}
        <p class="text-muted-foreground text-sm">Add a count to leave remarks.</p>
      {/if}
    </div>
    <div class="flex gap-2">
      <Button variant="outline" class="flex-1" onclick={resetTarget}>Reset</Button>
      <Button class="flex-1" onclick={saveSheet}>Done</Button>
    </div>
  </div>
{/snippet}

{#snippet incidentalForm()}
  <div class="flex flex-col gap-4">
    {#if online.value}
      {#if selectedTaxon}
        <div class="flex gap-2 justify-between items-center">
          <span>
            <Taxon
              taxon={{
                scientificName: selectedTaxon.scientificName,
                vernacularName: selectedTaxon.commonName!,
                taxonRank: selectedTaxon.taxonRank
              }} />
          </span>
          <Button
            variant="outline"
            onclick={() => {selectedTaxon = null;}}
          >
            Edit
          </Button>
        </div>
      {:else}
        <TaxonAutocomplete
          placeholder="Search taxa…"
          onSelectTaxon={(r) => (selectedTaxon = r)}
          onQueryChange={(q) => (incidentalPlaceholder = q)}
          portalTarget={incidentalPortalTarget}
          initialValue={incidentalPlaceholder || undefined}
          fullScreenOnMobile
        />
      {/if}
    {:else}
      <div class="flex flex-col gap-2">
        <Label for="incidental-verbatim">What did you see?</Label>
        <Input
          id="incidental-verbatim"
          bind:value={incidentalPlaceholder}
          placeholder="e.g. small brown bird"
        />
      </div>
    {/if}
    <div class="flex flex-col gap-2">
      <Label for="incidental-qty">Organism quantity</Label>
      <Input
        id="incidental-qty"
        type="number"
        bind:value={
          () => incidentalOrganismQty,
          (v) => (incidentalOrganismQty = v == null ? '' : String(v))
        }
      />
    </div>
    <div class="flex gap-2">
      {#if editingIncidentalId != null}
        <Button variant="destructive" class="flex-1" onclick={deleteIncidental}>Delete</Button>
      {/if}
      <Button
        class="flex-1"
        onclick={saveIncidentalSheet}
        disabled={!selectedTaxon && !incidentalPlaceholder.trim()}
      >
        {editingIncidentalId != null ? 'Save' : 'Add'}
      </Button>
    </div>
  </div>
{/snippet}

<Dialog.Root bind:open={cancelDialogOpen}>
  <Dialog.Content>
    <Dialog.Header>
      <Dialog.Title>{isEdit ? 'Cancel editing?' : 'Cancel survey?'}</Dialog.Title>
      <Dialog.Description>
        {isEdit ? 'Your changes will not be saved.' : 'Your progress will be lost.'}
      </Dialog.Description>
    </Dialog.Header>
    <div class="flex gap-2">
      <Button variant="outline" class="flex-1" onclick={() => (cancelDialogOpen = false)}>
        {isEdit ? 'Keep editing' : 'Keep surveying'}
      </Button>
      <Button variant="destructive" class="flex-1" onclick={confirmCancel}>
        {isEdit ? 'Discard changes' : 'Cancel survey'}
      </Button>
    </div>
  </Dialog.Content>
</Dialog.Root>

<AlertDialog.Root bind:open={finishDialogOpen}>
  <AlertDialog.Content>
    <AlertDialog.Header>
      <AlertDialog.Title>{isEdit ? 'Save survey?' : 'Finish survey?'}</AlertDialog.Title>
      <AlertDialog.Description>
        {protocol.record.title} · {locationName || 'no location set'} ·
        {mode === 'past' ? `${pastDurationMinutes} min` : formatElapsed(elapsedSeconds)} ·
        {nonZeroOccurrences}
        {nonZeroOccurrences === 1 ? 'observation' : 'observations'}
      </AlertDialog.Description>
      {#if !isEdit && hasUnresolvedIncidentals(incidentals)}
        {@const unresolvedCount = incidentals.filter((i) => !i.taxonID).length}
        <p class="text-sm text-yellow-700 dark:text-yellow-400 mt-1">
          {unresolvedCount} incidental{unresolvedCount === 1 ? '' : 's'} without taxa. You can resolve them before uploading.
        </p>
      {/if}
      {#if !isEdit && (finishGeometry.latitude || finishGeometry.bbox || finishGeometry.track)}
        <div class="mt-2 flex flex-col gap-2 text-sm">
          {#if finishGeometry.latitude && finishGeometry.longitude}
            <label class="flex items-center gap-2">
              <Checkbox bind:checked={publishPoint} />
              {publishPointLabel}
            </label>
          {/if}
          {#if finishGeometry.bbox}
            <label class="flex items-center gap-2">
              <Checkbox bind:checked={publishBbox} />
              Publish bounding box
            </label>
          {/if}
          {#if finishGeometry.track}
            <label class="flex items-center gap-2">
              <Checkbox bind:checked={publishTrack} />
              Publish GPS track (GPX file)
            </label>
          {/if}
        </div>
      {/if}
    </AlertDialog.Header>
    <AlertDialog.Footer>
      <AlertDialog.Cancel>
        {isEdit ? 'Keep editing' : resumingComplete ? 'Keep editing' : 'Keep going'}
      </AlertDialog.Cancel>
      <AlertDialog.Action onclick={finish}>
        {isEdit ? 'Save' : 'Finish'}
      </AlertDialog.Action>
    </AlertDialog.Footer>
  </AlertDialog.Content>
</AlertDialog.Root>

{#if isWide}
  <Dialog.Root bind:open={sheetOpen}>
    <Dialog.Content>
      <Dialog.Header>
        <Dialog.Title>
          {#if selectedTarget}
            {@const taxonScope = selectedTarget.record.scope.find(s => s.$type?.endsWith('#taxonScope'))}
            {#if taxonScope}
              <Taxon taxon={taxonScope as TaxonScope} />
            {/if}
            {@const verbatimScope = selectedTarget.record.scope.find(s => s.$type?.endsWith('#verbatimScope'))}
            {#if verbatimScope}
              {(verbatimScope as VerbatimScope).verbatimTargetScope}
            {/if}
          {:else}
            Details
          {/if}
        </Dialog.Title>
        <Dialog.Description>Edit occurrence details</Dialog.Description>
      </Dialog.Header>
      {@render occurrenceForm()}
    </Dialog.Content>
  </Dialog.Root>
{:else}
  <Sheet.Root bind:open={sheetOpen}>
    <Sheet.Content side="bottom">
      <Sheet.Header>
        <Sheet.Title>
          {selectedTarget ? targetLabel(selectedTarget.record.scope) : 'Details'}
        </Sheet.Title>
        <Sheet.Description>Edit occurrence details</Sheet.Description>
      </Sheet.Header>
      <div class="px-6 pb-6">
        {@render occurrenceForm()}
      </div>
    </Sheet.Content>
  </Sheet.Root>
{/if}

{#if isWide}
  <Dialog.Root bind:open={incidentals_sheetOpen}>
    <Dialog.Content bind:ref={incidentalDialogContentRef}>
      <Dialog.Header>
        <Dialog.Title>
          {editingIncidentalId != null ? 'Edit incidental' : 'Add incidental'}
        </Dialog.Title>
        <Dialog.Description>Record an incidental observation</Dialog.Description>
      </Dialog.Header>
      {@render incidentalForm()}
    </Dialog.Content>
  </Dialog.Root>
{:else}
  <Sheet.Root bind:open={incidentals_sheetOpen}>
    <Sheet.Content side="bottom" bind:ref={incidentalSheetContentRef}>
      <Sheet.Header>
        <Sheet.Title>
          {editingIncidentalId != null ? 'Edit incidental' : 'Add incidental'}
        </Sheet.Title>
        <Sheet.Description>Record an incidental observation</Sheet.Description>
      </Sheet.Header>
      <div class="px-6 pb-6">
        {@render incidentalForm()}
      </div>
    </Sheet.Content>
  </Sheet.Root>
{/if}

<style>
  @keyframes li-flash {
    from {
      transform: translateY(-50%) scale(0);
      opacity: 0.6;
    }
    to {
      transform: translateY(-50%) scale(16);
      opacity: 0;
    }
  }

  :global(.li-flash) {
    position: relative;
    overflow: hidden;
  }

  :global(.li-flash::after) {
    content: "";
    position: absolute;
    pointer-events: none;
    border-radius: 50%;
    background: oklch(0.85 0.2 91.936);
    width: 3rem;
    height: 3rem;
    top: 50%;
    right: 0.625rem;
    animation: li-flash 500ms ease-out forwards;
  }
</style>
