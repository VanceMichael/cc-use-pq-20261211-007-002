import {epochOf, FormatError} from '../wire/bytes.js';
import {type ExportDeclaration} from '../wire/export.js';
import {type RegisterResult} from './registry.js';

type Observation = 'intake' | 'activity' | 'rejected';

/**
 * Serial review for one meter inside one equipment period.  Maintenance
 * restarts numbering, so gaps are only meaningful within a single period.
 */
export interface MeterReview {
  meter: number;
  epoch: number;
  firstSerial: number;
  lastSerial: number;
  distinctSerials: number;
  duplicateFrames: number;
  conflictingFrames: number;
  rejectedFrames: number;
  /** Number of contiguous missing ranges, not the number of absent serials. */
  gapCount: number;
  /** Contiguous missing ranges, reported as intervals rather than per number. */
  firstGaps: [number, number][];
  gaps: [number, number][];
}

interface PeriodState {
  serials: Set<number>;
  duplicate: number;
  conflict: number;
  rejected: number;
}

interface MeterState {
  periods: Map<number, PeriodState>;
}

export interface Reconciliation {
  batch: string;
  sourceDigest: string;
  epoch: number;
  declaredLots: number;
  observedLots: number;
  missing: string[];
  unexpected: string[];
  rejected: string[];
  unlistedMeters: number[];
  meters: MeterReview[];
}

export class ExportReconciliation {
  private readonly observations = new Map<string, Set<Observation>>();
  private readonly states = new Map<number, MeterState>();
  private readonly unlisted = new Set<number>();

  constructor(private readonly declaration: ExportDeclaration) {}

  get epoch(): number {
    return epochOf(this.declaration);
  }

  noteUnlisted(meter: number): void {
    if (this.unlisted.size >= 256 && !this.unlisted.has(meter)) {
      throw new FormatError('meter-limit', 'too many distinct undeclared meters');
    }
    this.unlisted.add(meter);
  }

  private period(meter: number, epoch: number): PeriodState {
    let state = this.states.get(meter);
    if (!state) {
      state = {periods: new Map()};
      this.states.set(meter, state);
    }
    let period = state.periods.get(epoch);
    if (!period) {
      period = {serials: new Set(), duplicate: 0, conflict: 0, rejected: 0};
      state.periods.set(epoch, period);
    }
    return period;
  }

  observe(meter: number, serial: number, result: RegisterResult, isIntake: boolean, epoch = this.epoch): void {
    const period = this.period(meter, epoch);
    period.serials.add(serial);
    switch (result.state) {
      case 'duplicate': period.duplicate++; break;
      case 'conflict': period.conflict++; break;
      case 'rejected': period.rejected++; break;
    }
    const accepted = result.state === 'accepted' || (result.state === 'duplicate' && result.original === 'accepted');
    const observation = accepted ? isIntake ? 'intake' : 'activity' : 'rejected';
    const known = this.observations.get(result.lot) ?? new Set();
    known.add(observation);
    this.observations.set(result.lot, known);
  }

  report(): Reconciliation {
    const expected = new Set(this.declaration.expectedLots);
    const admitted = [...this.observations].filter(([, seen]) => seen.has('intake')).map(([lot]) => lot);
    const admittedSet = new Set(admitted);
    const rejected = [...this.observations]
      .filter(([, seen]) => seen.has('rejected')).map(([lot]) => lot).sort();
    return {
      batch: this.declaration.batch,
      sourceDigest: this.declaration.contentDigest,
      epoch: this.epoch,
      declaredLots: expected.size,
      observedLots: admitted.length,
      missing: [...expected].filter(lot => !admittedSet.has(lot)).sort(),
      unexpected: admitted.filter(lot => !expected.has(lot)).sort(),
      rejected,
      unlistedMeters: [...this.unlisted].sort((a,b) => a - b),
      meters: this.declaration.meters.flatMap(meter => meterReviews(meter, this.states.get(meter), this.epoch)),
    };
  }
}

function meterReviews(meter: number, state: MeterState | undefined, declaredEpoch: number): MeterReview[] {
  const periods = [...(state?.periods ?? new Map<number, PeriodState>())].sort(([a], [b]) => a - b);
  // A declared meter that sent nothing still gets one row for its period.
  if (!periods.length) return [review(meter, declaredEpoch, undefined)];
  return periods.map(([epoch, period]) => review(meter, epoch, period));
}

function review(meter: number, epoch: number, state: PeriodState | undefined): MeterReview {
  const serials = [...(state?.serials ?? [])].sort((a,b) => a - b);
  const gaps: [number,number][] = [];
  for (let index = 1; index < serials.length; index++) {
    const before = serials[index - 1]!;
    const after = serials[index]!;
    // One interval per contiguous run; never one entry per missing number.
    if (after > before + 1) gaps.push([before + 1, after - 1]);
  }
  return {
    meter,
    epoch,
    firstSerial: serials[0] ?? 0,
    lastSerial: serials.at(-1) ?? 0,
    distinctSerials: serials.length,
    duplicateFrames: state?.duplicate ?? 0,
    conflictingFrames: state?.conflict ?? 0,
    rejectedFrames: state?.rejected ?? 0,
    gapCount: gaps.length,
    firstGaps: gaps.slice(0, 20),
    gaps,
  };
}
