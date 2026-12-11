import {epochOf} from '../wire/bytes.js';
import {type Crop, type Examination, type InstrumentRecord, type Measure, TESTS} from '../wire/examination.js';
import {type Verdict, determineVerdict, minimumMass, missingMetrics, requireMeasurements} from './rules.js';

export interface Evidence {
  meter: number;
  serial: number;
  digest: string;
  /** Equipment period in which this evidence was produced. */
  epoch: number;
  /** Declaration batch that delivered it, when one was supplied. */
  batch?: string;
  /** True when the delivering declaration predates equipment periods. */
  legacy?: boolean;
}

export interface Observation extends Evidence {
  basisPoints: number;
}

export interface EndOfRound {
  marks: Evidence;
  verdict: Verdict;
}

export interface Retest {
  marks: Evidence;
  reason: string;
  previousRound: number;
}

export interface VoidNotice {
  marks: Evidence;
  reason: string;
  round: number;
}

/**
 * Explicit record that lets a sample still under examination continue on the
 * instrument after it was serviced.  The instrument keeps its number; only the
 * equipment period advances, and only when the delivering shift declaration
 * says so.
 */
export interface HandoverNotice {
  round: number;
  fromEpoch: number;
  toEpoch: number;
  /** Batch that declared the continuation, when known. */
  batch?: string;
}

export interface Round {
  number: number;
  readings: Partial<Record<Measure, Observation>>;
  retest?: Retest;
  close?: EndOfRound;
}

export interface Lot {
  id: string;
  crop: Crop;
  grams: number;
  /** Equipment period that currently owns this sample. */
  epoch: number;
  intake: Evidence;
  history: Round[];
  handovers: HandoverNotice[];
  void?: VoidNotice;
}

export type Rejection = 'not-found' | 'lot-exists' | 'insufficient-mass' | 'voided' | 'outdated-round'
  | 'wrong-meter' | 'already-measured' | 'not-open' | 'missing-values' | 'retest-not-allowed' | 'retest-limit'
  | 'handover-required' | 'outdated-epoch' | 'handover-mismatch' | 'handover-not-allowed';
export type LotDecision = {accepted: true; lot: Lot} | {accepted: false; code: Rejection; message: string};

const MAX_ROUNDS = 4;

function refuse(code: Rejection, message: string): LotDecision {
  return {accepted: false, code, message};
}

export function activeRound(lot: Lot): Round {
  return lot.history[lot.history.length - 1]!;
}

export function evidenceOf(record: InstrumentRecord): Evidence {
  return {
    meter: record.meter,
    serial: record.serial,
    digest: record.digest,
    epoch: epochOf(record),
    ...(record.batch === undefined ? {} : {batch: record.batch}),
    ...(record.legacy === undefined ? {} : {legacy: record.legacy}),
  };
}

export function measurements(round: Round): Partial<Record<Measure, number>> {
  const values: Partial<Record<Measure, number>> = {};
  for (const metric of TESTS) {
    const reading = round.readings[metric];
    if (reading !== undefined) values[metric] = reading.basisPoints;
  }
  return values;
}

function open(lot: Lot | undefined, event: Extract<Examination, {action: 'open'}>, marks: Evidence): LotDecision {
  if (lot) return refuse('lot-exists', 'this sample ID already has a permanent intake record');
  if (event.grams < minimumMass(event.crop)) {
    return refuse('insufficient-mass', 'the lot falls short of the sample mass for this crop');
  }
  return {accepted: true, lot: {
    id: event.lot,
    crop: event.crop,
    grams: event.grams,
    epoch: marks.epoch,
    intake: marks,
    history: [{number: 1, readings: {}}],
    handovers: [],
  }};
}

function replaceRound(lot: Lot, round: Round): LotDecision {
  return {accepted: true, lot: {...lot, history: [...lot.history.slice(0, -1), round]}};
}

function addObservation(lot: Lot, round: Round, event: Extract<Examination, {action: 'reading'}>,
                        marks: Evidence): LotDecision {
  if (round.close) return refuse('not-open', 'closed rounds cannot accept further measurements');
  if (round.readings[event.metric]) return refuse('already-measured', 'only one measurement per metric is admitted');
  return replaceRound(lot, {...round, readings: {
    ...round.readings,
    [event.metric]: {...marks, basisPoints: event.basisPoints},
  }});
}

function close(lot: Lot, round: Round, marks: Evidence): LotDecision {
  if (round.close) return refuse('not-open', 'the round already has a verdict');
  const readings = measurements(round);
  const missing = missingMetrics(readings);
  if (missing.length) return refuse('missing-values', 'missing measurements: ' + missing.join(', '));
  const verdict = determineVerdict(lot.crop, requireMeasurements(readings));
  return replaceRound(lot, {...round, close: {marks, verdict}});
}

function retest(lot: Lot, round: Round, marks: Evidence, reason: string): LotDecision {
  if (round.close?.verdict.qualified !== false) {
    return refuse('retest-not-allowed', 'only a completed failed round can open a retest');
  }
  if (lot.history.length >= MAX_ROUNDS) return refuse('retest-limit', 'the lab has exhausted the retest allowance');
  const next: Round = {number: round.number + 1, readings: {},
                       retest: {marks, reason, previousRound: round.number}};
  return {accepted: true, lot: {...lot, history: [...lot.history, next]}};
}

function handover(lot: Lot, marks: Evidence, pending: {fromEpoch?: number} | undefined): LotDecision {
  const from = pending?.fromEpoch;
  if (from !== undefined && from !== lot.epoch) {
    return refuse('handover-mismatch', 'handover must leave the period that currently owns the sample');
  }
  if (marks.epoch <= lot.epoch) {
    return refuse('handover-mismatch', 'a handover declaration must name a later equipment period');
  }
  if (lotPhase(lot) === 'qualified' || lotPhase(lot) === 'void') {
    return refuse('handover-not-allowed', 'a finished sample cannot move to another equipment period');
  }
  return {accepted: true, lot: {
    ...lot,
    epoch: marks.epoch,
    handovers: [...lot.handovers, {
      round: activeRound(lot).number, fromEpoch: lot.epoch, toEpoch: marks.epoch,
      ...(marks.batch === undefined ? {} : {batch: marks.batch}),
    }],
  }};
}

export function applyExamination(existing: Lot | undefined, record: InstrumentRecord): LotDecision {
  const {event} = record;
  const marks = evidenceOf(record);
  if (event.action === 'open') return open(existing, event, marks);
  if (!existing) return refuse('not-found', 'the sample ID has no intake record');
  if (existing.void) return refuse('voided', 'the sample ID was permanently voided');
  if (existing.intake.meter !== record.meter) {
    return refuse('wrong-meter', 'sample events must come from the meter that opened the lot');
  }
  // A declaration can carry a still-open sample into its own period.  Only
  // that explicit statement lets evidence in a later period join the lot.
  if (marks.epoch > existing.epoch) {
    if (!record.handover) {
      return refuse('handover-required', 'only an explicit handover can continue a sample in a later equipment period');
    }
    const moved = handover(existing, marks, record.handover);
    if (!moved.accepted) return moved;
    const round = activeRound(moved.lot);
    if (event.round !== round.number) return refuse('outdated-round', 'event round does not match the current round');
    return advance(moved.lot, round, event, marks);
  }
  // A backfilled file from the old machine may arrive after the new period has
  // already taken over.  Evidence from a period the sample has passed through
  // still belongs to it, and is judged in that period; only evidence older than
  // the sample itself is out of place.
  if (marks.epoch < existing.intake.epoch) {
    return refuse('outdated-epoch', 'evidence predates the sample intake period');
  }
  const round = activeRound(existing);
  if (event.round !== round.number) return refuse('outdated-round', 'event round does not match the current round');
  return advance(existing, round, event, marks);
}

function advance(lot: Lot, round: Round, event: Examination, marks: Evidence): LotDecision {
  switch (event.action) {
    case 'reading': return addObservation(lot, round, event, marks);
    case 'close': return close(lot, round, marks);
    case 'retest': return retest(lot, round, marks, event.reason);
    case 'void': return {accepted: true, lot: {...lot, void: {marks, reason: event.reason, round: round.number}}};
    default: return refuse('not-found', 'this event does not apply to an admitted sample');
  }
}

export type LotPhase = 'collecting' | 'failed' | 'qualified' | 'void';

export function lotPhase(lot: Lot): LotPhase {
  if (lot.void) return 'void';
  const round = activeRound(lot);
  if (!round.close) return 'collecting';
  return round.close.verdict.qualified ? 'qualified' : 'failed';
}

export function nextExpected(lot: Lot): string[] {
  const phase = lotPhase(lot);
  if (phase === 'void') return [];
  if (phase === 'qualified') return ['issue', 'void'];
  if (phase === 'failed') return lot.history.length < MAX_ROUNDS ? ['retest', 'void'] : ['void'];
  const missing = missingMetrics(measurements(activeRound(lot)));
  return missing.length ? [...missing, 'void'] : ['close', 'void'];
}

/** Every equipment period touched by evidence retained for this sample. */
export function lotEpochs(lot: Lot): number[] {
  const epochs = new Set<number>([lot.intake.epoch, lot.epoch]);
  for (const round of lot.history) {
    for (const metric of TESTS) {
      const reading = round.readings[metric];
      if (reading) epochs.add(reading.epoch);
    }
    if (round.retest) epochs.add(round.retest.marks.epoch);
    if (round.close) epochs.add(round.close.marks.epoch);
  }
  for (const step of lot.handovers) {
    epochs.add(step.fromEpoch);
    epochs.add(step.toEpoch);
  }
  if (lot.void) epochs.add(lot.void.marks.epoch);
  return [...epochs].sort((a, b) => a - b);
}

/** Evidence provenance grouped by equipment period for hand-off review. */
export function lotEvidence(lot: Lot): Array<Evidence & {role: string; round: number; metric?: Measure}> {
  const rows: Array<Evidence & {role: string; round: number; metric?: Measure}> = [
    {...lot.intake, role: 'intake', round: 1},
  ];
  for (const round of lot.history) {
    for (const metric of TESTS) {
      const reading = round.readings[metric];
      if (reading) rows.push({...reading, role: 'reading', round: round.number, metric});
    }
    if (round.retest) rows.push({...round.retest.marks, role: 'retest', round: round.number});
    if (round.close) rows.push({...round.close.marks, role: 'decision', round: round.number});
  }
  if (lot.void) rows.push({...lot.void.marks, role: 'withdrawal', round: lot.void.round});
  return rows;
}
