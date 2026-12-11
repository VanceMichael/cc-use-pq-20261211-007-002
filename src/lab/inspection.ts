import {type Lot, type Evidence, lotEpochs, lotPhase, activeRound} from './lots.js';
import {TESTS} from '../wire/examination.js';

export function roundHistory(lot: Lot) {
  return {
    lot: lot.id,
    crop: lot.crop,
    status: lotPhase(lot),
    epoch: lot.epoch,
    intakeEpoch: lot.intake.epoch,
    intake: lot.intake,
    rounds: lot.history.map(round => ({
      number: round.number,
      state: round.close ? round.close.verdict.qualified ? 'qualified' : 'failed' : 'collecting',
      readings: TESTS.flatMap(metric => {
        const reading = round.readings[metric];
        return reading ? [{metric, ...reading}] : [];
      }),
      ...(round.retest ? {retest: round.retest} : {}),
      ...(round.close ? {close: round.close} : {}),
    })),
    ...(lot.handovers.length ? {handovers: lot.handovers} : {}),
    ...(lot.void ? {withdrawal: lot.void} : {}),
    epochs: lotEpochs(lot),
    byEpoch: epochTrace(lot),
  };
}

type Relation = 'same-sample' | 'different-crop' | 'different-sample';
export function compareRounds(left: Lot, right: Lot) {
  const relation: Relation = left.id === right.id ? 'same-sample'
    : left.crop === right.crop ? 'different-sample' : 'different-crop';
  const before = activeRound(left);
  const after = activeRound(right);
  return {
    left: {lot: left.id, round: before.number, state: lotPhase(left), epoch: left.epoch},
    right: {lot: right.id, round: after.number, state: lotPhase(right), epoch: right.epoch},
    relation,
    sameEpoch: left.epoch === right.epoch,
    differences: TESTS.flatMap(metric => {
      const a = before.readings[metric];
      const b = after.readings[metric];
      if ((!a && !b) || (a && b && a.basisPoints === b.basisPoints)) return [];
      return [{metric, first: a?.basisPoints ?? null, second: b?.basisPoints ?? null}];
    }),
  };
}

export interface BoundaryReport {
  lot: string;
  round: number;
  epoch: number;
  nearLimit: {metric: string; basisPoints: number; limit: number; availableMargin: number; evidence: Evidence}[];
  phase: ReturnType<typeof lotPhase>;
}

export function inspectBoundary(lot: Lot, margin: number): BoundaryReport {
  const round = activeRound(lot);
  const nearLimit: BoundaryReport['nearLimit'] = [];
  if (round.close) {
    for (const metric of TESTS) {
      const reading = round.readings[metric];
      if (!reading) continue;
      const limit = round.close.verdict.limits[metric];
      if (Math.abs(limit - reading.basisPoints) <= margin) {
        const {meter, serial, digest, epoch} = reading;
        nearLimit.push({metric, basisPoints: reading.basisPoints, limit,
                        availableMargin: limit - reading.basisPoints, evidence: {meter, serial, digest, epoch}});
      }
    }
  }
  return {lot: lot.id, round: round.number, epoch: lot.epoch, nearLimit, phase: lotPhase(lot)};
}

/** Per-period evidence counts, so a receipt can be traced to its origin. */
export function epochTrace(lot: Lot) {
  const counts = new Map<number, {readings: number; decisions: number; handovers: number}>();
  const touch = (epoch: number) => {
    const entry = counts.get(epoch) ?? {readings: 0, decisions: 0, handovers: 0};
    counts.set(epoch, entry);
    return entry;
  };
  touch(lot.intake.epoch);
  for (const round of lot.history) {
    for (const metric of TESTS) {
      if (round.readings[metric]) touch(round.readings[metric].epoch).readings++;
    }
    if (round.retest) touch(round.retest.marks.epoch).readings++;
    if (round.close) touch(round.close.marks.epoch).decisions++;
  }
  for (const step of lot.handovers) {
    touch(step.fromEpoch).handovers++;
    touch(step.toEpoch).handovers++;
  }
  if (lot.void) touch(lot.void.marks.epoch);
  return [...counts].sort(([a], [b]) => a - b).map(([epoch, value]) => ({epoch, ...value}));
}
