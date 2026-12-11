import {FormatError, sha256} from '../wire/bytes.js';
import {TESTS, type Measure} from '../wire/examination.js';
import {activeRound, type Evidence, type Lot, lotEpochs, lotPhase} from '../lab/lots.js';

/**
 * Evidence as written into a portable receipt.  A receipt written before
 * equipment periods existed has no `epoch` on its evidence; readers treat that
 * as the first period.  New receipts always name the period.
 */
export interface DocumentEvidence {
  meter: number;
  serial: number;
  digest: string;
  epoch?: number;
  batch?: string;
  legacy?: boolean;
}

export interface DocumentReading {
  metric: Measure;
  basisPoints: number;
  evidence: DocumentEvidence;
}

interface ReceiptBody {
  /** 1 predates equipment periods; 2 names the period of every piece of evidence. */
  schema: 1 | 2;
  lot: string;
  crop: string;
  grams: number;
  epoch?: number;
  epochs?: number[];
  round: number;
  policy: string;
  intake: DocumentEvidence;
  readings: DocumentReading[];
  decision: DocumentEvidence;
  retestTrail: {
    round: number;
    reason: string;
    request: DocumentEvidence;
    previousDecision: DocumentEvidence;
    previousFailures: Measure[];
  }[];
}

export interface Receipt extends ReceiptBody {
  digest: string;
}

/**
 * Copy evidence with only the fields the receipt digest covers.  Batch names
 * and the legacy flag are provenance shown in hand-off reviews but are not part
 * of the integrity hash, so a receipt survives a reload across journal
 * formats.  The equipment period is covered: it is what makes each piece of
 * evidence traceable to a period.
 */
function sourceOnly(value: Evidence | DocumentEvidence): DocumentEvidence {
  return {
    meter: value.meter,
    serial: value.serial,
    digest: value.digest,
    ...(value.epoch === undefined ? {} : {epoch: value.epoch}),
  };
}

/** Legacy digest projection: drop everything equipment periods introduced. */
function legacySource(value: DocumentEvidence): DocumentEvidence {
  return {meter: value.meter, serial: value.serial, digest: value.digest};
}

function bodyDigest(body: ReceiptBody): string {
  // Use a fixed field order for documents that crossed a JSON export boundary.
  const legacy = body.schema === 1;
  const source = (value: DocumentEvidence) => legacy ? legacySource(value) : sourceOnly(value);
  const payload: Record<string, unknown> = {
    schema: body.schema,
    lot: body.lot,
    crop: body.crop,
    grams: body.grams,
    ...(legacy ? {} : {epoch: body.epoch, epochs: body.epochs}),
    round: body.round,
    policy: body.policy,
    intake: source(body.intake),
    readings: body.readings.map(reading => ({
      metric: reading.metric, basisPoints: reading.basisPoints, evidence: source(reading.evidence),
    })),
    decision: source(body.decision),
    retestTrail: body.retestTrail.map(step => ({
      round: step.round, reason: step.reason, request: source(step.request),
      previousDecision: source(step.previousDecision), previousFailures: step.previousFailures,
    })),
  };
  return sha256(JSON.stringify(payload));
}

function assemble(lot: Lot, schema: 1 | 2): ReceiptBody {
  const round = activeRound(lot);
  if (lotPhase(lot) !== 'qualified' || !round.close) {
    throw new FormatError('no-receipt', 'only a current qualified lot can receive a receipt');
  }
  const source = schema === 1 ? legacySource : sourceOnly;
  return {
    schema,
    lot: lot.id,
    crop: lot.crop,
    grams: lot.grams,
    ...(schema === 1 ? {} : {epoch: lot.epoch, epochs: lotEpochs(lot)}),
    round: round.number,
    policy: round.close.verdict.policy,
    intake: source(lot.intake),
    readings: TESTS.map(metric => {
      const reading = round.readings[metric]!;
      return {metric, basisPoints: reading.basisPoints, evidence: source(reading)};
    }),
    decision: source(round.close.marks),
    retestTrail: lot.history.slice(1).map((later, index) => {
      const previous = lot.history[index]!.close!;
      return {
        round: later.number,
        reason: later.retest!.reason,
        request: source(later.retest!.marks),
        previousDecision: source(previous.marks),
        previousFailures: [...previous.verdict.failed],
      };
    }),
  };
}

export function issueReceipt(lot: Lot): Receipt {
  const body = assemble(lot, 2);
  return {...body, digest: bodyDigest(body)};
}

/** Receipt the current ledger would have produced before equipment periods. */
function legacyReceipt(lot: Lot): Receipt {
  const body = assemble(lot, 1);
  return {...body, digest: bodyDigest(body)};
}

export type ReceiptStatus = 'current' | 'withdrawn' | 'unknown' | 'changed' | 'invalid';

export function checkReceipt(receipt: Receipt, lot: Lot | undefined): ReceiptStatus {
  try {
    if (!receipt || (receipt.schema !== 1 && receipt.schema !== 2)) return 'invalid';
    if (receipt.digest !== bodyDigest(receipt)) return 'invalid';
  } catch (error) {
    if (error instanceof TypeError) return 'invalid';
    throw error;
  }
  if (!lot || lot.id !== receipt.lot) return 'unknown';
  // A pre-period receipt cannot account for evidence from more than one
  // equipment period; require a current receipt once a sample has crossed.
  if (receipt.schema === 1 && lotEpochs(lot).length > 1) return 'changed';
  const expected = receipt.schema === 1 ? legacyReceipt : issueReceipt;
  if (lot.void) {
    const {void: _, ...beforeVoid} = lot;
    return lotPhase(beforeVoid) === 'qualified' && expected(beforeVoid).digest === receipt.digest
      ? 'withdrawn' : 'changed';
  }
  if (lotPhase(lot) !== 'qualified') return 'changed';
  return expected(lot).digest === receipt.digest ? 'current' : 'changed';
}
