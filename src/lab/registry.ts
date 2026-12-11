import {epochOf, FormatError} from '../wire/bytes.js';
import {type InstrumentRecord, TESTS} from '../wire/examination.js';
import {
  activeRound, applyExamination, type Lot, lotEpochs, lotPhase, nextExpected, type Rejection,
} from './lots.js';

export type RegisterResult =
  | {state: 'accepted'; lot: string}
  | {state: 'rejected'; lot: string; code: Rejection; message: string}
  | {state: 'duplicate'; lot: string; original: 'accepted' | 'rejected'}
  | {state: 'conflict'; lot: string; code: 'serial-conflict'; message: string};

export type RecordedResult = Extract<RegisterResult, {state: 'accepted' | 'rejected'}>;

export interface SerialEntry {
  digest: string;
  epoch: number;
  outcome: RecordedResult;
}

/**
 * Serial identity is scoped to the equipment period: maintenance restarts a
 * meter's numbering, so the same digits in a later period identify a different
 * frame.  Replaying the same digits within one period still has to agree.
 */
function serialKey(meter: number, epoch: number, serial: number): string {
  return meter + ':' + epoch + ':' + serial;
}

export interface RegistrySummary {
  lots: number;
  collecting: number;
  failed: number;
  qualified: number;
  void: number;
  acceptedSerials: number;
  rejectedSerials: number;
  epochs: number[];
}

interface SerialIdentity {
  meter: number;
  epoch: number;
  serial: number;
}

export class Registry {
  private readonly lots = new Map<string, Lot>();
  private readonly serials = new Map<string, SerialEntry & SerialIdentity>();

  admit(record: InstrumentRecord): RegisterResult {
    const epoch = epochOf(record);
    const key = serialKey(record.meter, epoch, record.serial);
    const previous = this.serials.get(key);
    if (previous) {
      if (previous.digest === record.digest) {
        return {state: 'duplicate', lot: previous.outcome.lot, original: previous.outcome.state};
      }
      return {state: 'conflict', lot: record.event.lot, code: 'serial-conflict',
              message: 'same meter, equipment period and serial identify a different frame'};
    }

    const lotId = record.event.lot;
    const decision = applyExamination(this.lots.get(lotId), record);
    let outcome: RecordedResult;
    if (decision.accepted) {
      this.lots.set(lotId, decision.lot);
      outcome = {state: 'accepted', lot: lotId};
    } else {
      outcome = {state: 'rejected', lot: lotId, code: decision.code, message: decision.message};
    }
    this.serials.set(key, {meter: record.meter, epoch, serial: record.serial, digest: record.digest, outcome});
    return outcome;
  }

  lot(id: string): Lot {
    const lot = this.lots.get(id);
    if (!lot) throw new FormatError('not-found', 'sample ID is not in the ledger');
    return structuredClone(lot);
  }

  /** All periods in which this meter recorded the given serial. */
  serialOccurrences(meter: number, sequence: number): SerialEntry[] {
    return [...this.serials.values()]
      .filter(entry => entry.meter === meter && entry.serial === sequence)
      .sort((a, b) => a.epoch - b.epoch)
      .map(entry => structuredClone({digest: entry.digest, epoch: entry.epoch, outcome: entry.outcome}));
  }

  serial(meter: number, sequence: number, epoch?: number): SerialEntry | undefined {
    if (epoch !== undefined) {
      const value = this.serials.get(serialKey(meter, epoch, sequence));
      return value && structuredClone({digest: value.digest, epoch: value.epoch, outcome: value.outcome});
    }
    const matches = this.serialOccurrences(meter, sequence);
    if (matches.length > 1) {
      throw new FormatError('ambiguous-serial', 'this meter and serial exist in more than one equipment period');
    }
    return matches[0];
  }

  summaries(): readonly ReturnType<typeof lotView>[] {
    return [...this.lots.values()].sort((a, b) => a.id.localeCompare(b.id, 'en')).map(lotView);
  }

  totals(): RegistrySummary {
    const stats: RegistrySummary = {lots: this.lots.size, collecting: 0, failed: 0, qualified: 0,
                                   void: 0, acceptedSerials: 0, rejectedSerials: 0, epochs: []};
    const epochs = new Set<number>();
    for (const lot of this.lots.values()) {
      stats[lotPhase(lot)]++;
      for (const epoch of lotEpochs(lot)) epochs.add(epoch);
    }
    for (const entry of this.serials.values()) {
      if (entry.outcome.state === 'accepted') stats.acceptedSerials++;
      else stats.rejectedSerials++;
      epochs.add(entry.epoch);
    }
    stats.epochs = [...epochs].sort((a, b) => a - b);
    return stats;
  }
}

export function lotView(lot: Lot) {
  const round = activeRound(lot);
  const phase = lotPhase(lot);
  return {
    id: lot.id,
    crop: lot.crop,
    grams: lot.grams,
    meter: lot.intake.meter,
    epoch: lot.epoch,
    intakeEpoch: lot.intake.epoch,
    phase,
    round: round.number,
    readings: TESTS.filter(metric => round.readings[metric]).map(metric => ({
      metric,
      basisPoints: round.readings[metric]!.basisPoints,
      sourceSerial: round.readings[metric]!.serial,
      epoch: round.readings[metric]!.epoch,
    })),
    ...(round.close ? {verdict: structuredClone(round.close.verdict)} : {}),
    ...(lot.handovers.length ? {handovers: structuredClone(lot.handovers)} : {}),
    ...(lot.void ? {voidReason: lot.void.reason} : {}),
    next: nextExpected(lot),
  };
}
