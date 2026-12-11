import assert from 'node:assert/strict';
import {test} from 'node:test';
import {encode, type Examination} from '../src/wire/examination.js';
import {sha256, LEGACY_EPOCH} from '../src/wire/bytes.js';
import {validateDeclaration} from '../src/wire/export.js';
import {encodeFixture} from '../src/wire/fixture.js';
import {IntakeService} from '../src/desk/service.js';
import {Checkpoint, type JournalBody} from '../src/desk/checkpoint.js';
import {ExportReconciliation} from '../src/lab/reconciliation.js';
import {Registry} from '../src/lab/registry.js';
import {lotPhase} from '../src/lab/lots.js';
import {type Handoff} from '../src/desk/handoff.js';

const LOT = 'SPAN-07';
const meter = 20;

function frames(values: Examination[], start: number, m = meter) {
  return values.map((event, index) => encode(event, m, start + index));
}

function declaration(bytes: Buffer, lots: string[], epoch?: number,
                     handovers?: Array<{lot: string; fromEpoch?: number}>) {
  return {
    batch: 'SHIFT-' + (epoch ?? 'LEGACY'),
    byteLength: bytes.length,
    contentDigest: sha256(bytes),
    meters: [meter],
    expectedLots: lots,
    ...(epoch === undefined ? {} : {epoch}),
    ...(handovers === undefined ? {} : {handovers}),
  };
}

function readings(sample: string, round: number, moisture: number): Examination[] {
  return [
    {action: 'reading', lot: sample, round, metric: 'moisture', basisPoints: moisture},
    {action: 'reading', lot: sample, round, metric: 'foreignMatter', basisPoints: 50},
    {action: 'reading', lot: sample, round, metric: 'damaged', basisPoints: 300},
    {action: 'close', lot: sample, round},
  ];
}

async function spanLot() {
  const service = new IntakeService();
  // Morning old instrument: opens the sample, records one reading, then stops.
  const morning = Buffer.concat(frames([
    {action: 'open', lot: LOT, crop: 'wheat', grams: 900},
    {action: 'reading', lot: LOT, round: 1, metric: 'moisture', basisPoints: 1200},
  ], 1));
  await service.ingest([morning], declaration(morning, [LOT], 1));
  // Afternoon serviced instrument: numbering restarts at 1 and the shift
  // declaration explicitly carries the still-open sample forward.
  const afternoon = Buffer.concat(frames([
    {action: 'reading', lot: LOT, round: 1, metric: 'foreignMatter', basisPoints: 50},
    {action: 'reading', lot: LOT, round: 1, metric: 'damaged', basisPoints: 300},
    {action: 'close', lot: LOT, round: 1},
  ], 2));
  const report = await service.ingest([afternoon],
    declaration(afternoon, [LOT], 2, [{lot: LOT, fromEpoch: 1}]));
  return {service, morning, afternoon, report};
}

test('old declaration without a period keeps its records readable in the first period', () => {
  const parsed = validateDeclaration({
    batch: 'OLD-01', byteLength: 0, contentDigest: 'a'.repeat(64),
    meters: [meter], expectedLots: [],
  });
  assert.equal(parsed.epoch, undefined);
  assert.equal(parsed.handovers, undefined);

  // A journal written before periods existed still replays to the same state.
  const registry = new Registry();
  const first = frames([{action: 'open', lot: LOT, crop: 'wheat', grams: 900}], 1)[0]!;
  // Build the v1 journal by hand exactly as the older writer did.
  const checkpoint = new Checkpoint();
  checkpoint.append({
    meter, serial: 1,
    event: {action: 'open', lot: LOT, crop: 'wheat', grams: 900},
    digest: sha256(first),
  });
  const current = JSON.parse(checkpoint.serialize()) as {body: JournalBody; digest: string};
  const entries = current.body.entries.map(entry => {
    const {epoch: _, batch: _b, legacy: _l, handover: _h, ...record} = entry.record;
    return {record, result: entry.result};
  });
  const body = {version: 1 as const, entries};
  const legacyJournal = JSON.stringify({body, digest: sha256(JSON.stringify(body))});

  const loaded = Checkpoint.parse(legacyJournal);
  assert.equal(loaded.lot(LOT).epoch, LEGACY_EPOCH);
  assert.equal(loaded.lot(LOT).intake.epoch, LEGACY_EPOCH);
  assert.deepEqual(loaded.serial(meter, 1, LEGACY_EPOCH)?.outcome,
                   {state: 'accepted', lot: LOT});
  // Re-serializing migrates the same decision into the current format.
  const migrated = Checkpoint.parse(loaded.serialize());
  assert.equal(lotPhase(migrated.lot(LOT)), 'collecting');

  assert.equal(registry.admit({meter, serial: 1, event: {action: 'open', lot: LOT, crop: 'wheat', grams: 900},
                               digest: sha256(first)}).state, 'accepted');
});

test('maintenance restarts serial numbers, so equal digits in a later period are separate frames', async () => {
  const registry = new Registry();
  const openFrame = frames([{action: 'open', lot: LOT, crop: 'wheat', grams: 900}], 1)[0]!;
  const readingFrame = frames([
    {action: 'reading', lot: LOT, round: 1, metric: 'moisture', basisPoints: 1200},
  ], 1)[0]!;

  // Old machine: serial 1 opens the sample in period one.
  assert.equal(registry.admit({
    meter, serial: 1, epoch: 1, digest: sha256(openFrame),
    event: {action: 'open', lot: LOT, crop: 'wheat', grams: 900},
  }).state, 'accepted');

  // Serviced machine: serial 1 is reused.  Different period, so not a conflict.
  const reused = registry.admit({
    meter, serial: 1, epoch: 2, digest: sha256(readingFrame),
    event: {action: 'reading', lot: LOT, round: 1, metric: 'moisture', basisPoints: 1200},
    handover: {},
  });
  assert.equal(reused.state, 'accepted');

  // Within one period the same serial with different bytes is still a conflict.
  const clash = registry.admit({
    meter, serial: 1, epoch: 2, digest: sha256(frames([
      {action: 'reading', lot: LOT, round: 1, metric: 'foreignMatter', basisPoints: 10},
    ], 1)[0]!),
    event: {action: 'reading', lot: LOT, round: 1, metric: 'foreignMatter', basisPoints: 10},
  });
  assert.equal(clash.state, 'conflict');

  // Replaying the identical frame inside its own period is a duplicate.
  const replay = registry.admit({
    meter, serial: 1, epoch: 1, digest: sha256(openFrame),
    event: {action: 'open', lot: LOT, crop: 'wheat', grams: 900},
  });
  assert.deepEqual(replay, {state: 'duplicate', lot: LOT, original: 'accepted'});

  // Both occurrences are visible side by side.
  assert.deepEqual(registry.serialOccurrences(meter, 1).map(entry => entry.epoch), [1, 2]);
});

test('a collecting sample continues into the next period only with an explicit handover', async () => {
  const service = new IntakeService();
  const morning = Buffer.concat(frames([
    {action: 'open', lot: LOT, crop: 'wheat', grams: 900},
  ], 1));
  await service.ingest([morning], declaration(morning, [LOT], 1));

  // Without a handover entry the later period cannot silently adopt the sample.
  const orphan = Buffer.concat(frames([
    {action: 'reading', lot: LOT, round: 1, metric: 'moisture', basisPoints: 1200},
  ], 99));
  const refused = await service.ingest([orphan], declaration(orphan, [LOT], 2));
  assert.equal(refused.counts.rejected, 1);
  assert.equal(refused.findings[0]!.code, 'handover-required');
  assert.equal(service.status(LOT).epoch, 1);

  // With an explicit handover the sample advances and keeps its history.
  const afternoon = Buffer.concat(frames([
    {action: 'reading', lot: LOT, round: 1, metric: 'moisture', basisPoints: 1200},
    {action: 'reading', lot: LOT, round: 1, metric: 'foreignMatter', basisPoints: 50},
    {action: 'reading', lot: LOT, round: 1, metric: 'damaged', basisPoints: 300},
    {action: 'close', lot: LOT, round: 1},
  ], 1));
  const accepted = await service.ingest([afternoon], declaration(afternoon, [LOT], 2, [{lot: LOT, fromEpoch: 1}]));
  assert.equal(accepted.counts.accepted, 4);
  const view = service.status(LOT);
  assert.equal(view.epoch, 2);
  assert.equal(view.intakeEpoch, 1);
  assert.equal(view.phase, 'qualified');
  assert.deepEqual(view.handovers?.map(step => [step.fromEpoch, step.toEpoch]), [[1, 2]]);

  const receipt = service.receipt(LOT);
  assert.equal(receipt.schema, 2);
  assert.equal(receipt.epoch, 2);
  assert.deepEqual(receipt.epochs, [1, 2]);
  assert.equal(receipt.intake.epoch, 1);
  assert.deepEqual(receipt.readings.map(reading => [reading.metric, reading.evidence.epoch]), [
    ['moisture', 2], ['foreignMatter', 2], ['damaged', 2],
  ]);
  assert.equal(service.verify(receipt), 'current');
});

test('handover that names the wrong source period is refused', async () => {
  const service = new IntakeService();
  const morning = Buffer.concat(frames([{action: 'open', lot: LOT, crop: 'wheat', grams: 900}], 1));
  await service.ingest([morning], declaration(morning, [LOT], 1));
  const mislabelled = Buffer.concat(frames([
    {action: 'reading', lot: LOT, round: 1, metric: 'moisture', basisPoints: 1200},
  ], 1));
  // Declares period 5 as the source even though period 1 owns the sample.
  const report = await service.ingest([mislabelled],
    declaration(mislabelled, [LOT], 2, [{lot: LOT, fromEpoch: 5}]));
  assert.equal(report.counts.rejected, 1);
  assert.equal(report.findings[0]!.code, 'handover-mismatch');
  assert.equal(service.status(LOT).epoch, 1);
});

test('evidence older than the intake period cannot join the sample', async () => {
  const service = new IntakeService();
  const opening = Buffer.concat(frames([{action: 'open', lot: LOT, crop: 'wheat', grams: 900}], 1));
  await service.ingest([opening], declaration(opening, [LOT], 3));
  const stale = Buffer.concat(frames([
    {action: 'reading', lot: LOT, round: 1, metric: 'moisture', basisPoints: 1200},
  ], 1));
  const report = await service.ingest([stale], declaration(stale, [LOT], 2));
  assert.equal(report.findings[0]!.code, 'outdated-epoch');
});

test('the hand-over review lists the old declaration, the new period and the sampling evidence', async () => {
  const {service} = await spanLot();
  const report = service.handoff({name: 'DELIVERY-SPAN', lots: [LOT], includeReceipts: true}) as Handoff;
  assert.equal(report.qualified, 1);
  assert.deepEqual(report.epochs, [1, 2]);
  const document = report.cleared[0]!;
  assert.equal(document.intakeEpoch, 1);
  assert.equal(document.epoch, 2);
  assert.deepEqual(document.epochs, [1, 2]);
  // The old and new declarations both show up, each with its period.
  assert.deepEqual(document.declarations, [
    {batch: 'SHIFT-1', epoch: 1, legacy: false},
    {batch: 'SHIFT-2', epoch: 2, legacy: false},
  ]);
  // Every reading names the period whose instrument produced it.
  assert.deepEqual(document.evidence.map((row: {role: string; epoch: number}) => [row.role, row.epoch]), [
    ['intake', 1], ['reading', 1], ['reading', 2], ['reading', 2], ['decision', 2],
  ]);

  // A withheld sample reports the same provenance so the reviewer can see why.
  const partial = new IntakeService();
  const legacyOpen = Buffer.concat(frames([{action: 'open', lot: 'WAIT-07', crop: 'wheat', grams: 900}], 1));
  await partial.ingest([legacyOpen], {batch: 'OLD-SHIFT', byteLength: legacyOpen.length,
    contentDigest: sha256(legacyOpen), meters: [meter], expectedLots: ['WAIT-07']});
  const pending = partial.handoff({name: 'WAIT-LIST', lots: ['WAIT-07'], includeReceipts: false}) as Handoff;
  const [hold] = pending.holds;
  assert.equal(hold!.reason, 'unclosed');
  assert.deepEqual(hold!.declarations, [{batch: 'OLD-SHIFT', epoch: 1, legacy: true}]);
  assert.deepEqual(hold!.evidence?.map(row => [row.role, row.epoch]), [['intake', 1]]);
});

test('interleaved old and new files keep each record in its own period', async () => {
  const service = new IntakeService();
  // The sample is opened by the old machine and given its first reading.
  const morning = Buffer.concat(frames([
    {action: 'open', lot: LOT, crop: 'wheat', grams: 900},
    {action: 'reading', lot: LOT, round: 1, metric: 'moisture', basisPoints: 1200},
  ], 1));
  await service.ingest([morning], declaration(morning, [LOT], 1));
  // New period takes over and records two readings of its own.
  const afternoon = Buffer.concat(frames([
    {action: 'reading', lot: LOT, round: 1, metric: 'foreignMatter', basisPoints: 50},
    {action: 'reading', lot: LOT, round: 1, metric: 'damaged', basisPoints: 300},
  ], 1));
  await service.ingest([afternoon], declaration(afternoon, [LOT], 2, [{lot: LOT, fromEpoch: 1}]));
  // A supplementary file from the old machine arrives after the new records.
  const supplement = Buffer.concat(frames([
    {action: 'reading', lot: LOT, round: 1, metric: 'moisture', basisPoints: 1210},
  ], 3));
  const late = await service.ingest([supplement], declaration(supplement, [LOT], 1, [{lot: LOT, fromEpoch: 1}]));
  // Old period already measured moisture, so this is the one-measurement rule.
  assert.equal(late.findings[0]!.code, 'already-measured');

  // The close comes from the serviced instrument and completes the sample.
  const close = Buffer.concat(frames([{action: 'close', lot: LOT, round: 1}], 4));
  const finished = await service.ingest([close], declaration(close, [LOT], 2, [{lot: LOT, fromEpoch: 1}]));
  assert.equal(finished.counts.accepted, 1);
  const view = service.status(LOT);
  assert.equal(view.phase, 'qualified');
  assert.deepEqual(view.readings.map(reading => [reading.metric, reading.epoch]), [
    ['moisture', 1], ['foreignMatter', 2], ['damaged', 2],
  ]);
  // Per-period decisions are the same ones a file-at-a-time delivery gives.
  const receipt = service.receipt(LOT);
  assert.deepEqual(receipt.epochs, [1, 2]);
  assert.equal(receipt.readings.find(reading => reading.metric === 'moisture')!.evidence.epoch, 1);
});

test('backfilled evidence from a period the sample already left is judged in that period', async () => {
  const service = new IntakeService();
  const morning = Buffer.concat(frames([
    {action: 'open', lot: LOT, crop: 'wheat', grams: 900},
    {action: 'reading', lot: LOT, round: 1, metric: 'moisture', basisPoints: 1200},
  ], 1));
  await service.ingest([morning], declaration(morning, [LOT], 1));
  const afternoon = Buffer.concat(frames([
    {action: 'reading', lot: LOT, round: 1, metric: 'foreignMatter', basisPoints: 50},
  ], 2));
  await service.ingest([afternoon], declaration(afternoon, [LOT], 2, [{lot: LOT, fromEpoch: 1}]));

  // Late file from the old machine, at a serial the new period also used.
  const late = Buffer.concat(frames([
    {action: 'reading', lot: LOT, round: 1, metric: 'damaged', basisPoints: 300},
  ], 3));
  const report = await service.ingest([late], declaration(late, [LOT], 1, [{lot: LOT, fromEpoch: 1}]));
  assert.equal(report.counts.accepted, 1);
  assert.equal(report.counts.conflict, 0);
  const reading = service.status(LOT).readings.find(row => row.metric === 'damaged')!;
  assert.equal(reading.epoch, 1);
  // Serial 2 appears in both periods and is never treated as a conflict.
  assert.deepEqual(service.evidence(LOT)
    .filter(entry => entry.record.serial === 2)
    .map(entry => entry.record.epoch), [1, 2]);
});

test('shift reconciliation reports serial gaps only inside one period', async () => {
  const service = new IntakeService();
  // Period 1 reaches serials 1 and 5 (serial 2..4 absent, one interval).
  const morning = Buffer.concat(frames([{action: 'open', lot: LOT, crop: 'wheat', grams: 900}], 1)
    .concat(frames([{action: 'reading', lot: LOT, round: 1, metric: 'moisture', basisPoints: 1200}], 5)));
  const first = await service.ingest([morning], declaration(morning, [LOT], 1));
  assert.equal(first.reconciliation!.epoch, 1);
  assert.deepEqual(first.reconciliation!.meters.map(row => [row.epoch, row.gaps]), [[1, [[2, 4]]]]);

  // Period 2 restarts at 1 and has its own, unrelated gap.
  const afternoon = Buffer.concat(frames([
    {action: 'reading', lot: LOT, round: 1, metric: 'foreignMatter', basisPoints: 50},
  ], 1).concat(frames([
    {action: 'reading', lot: LOT, round: 1, metric: 'damaged', basisPoints: 300},
  ], 3)));
  const second = await service.ingest([afternoon], declaration(afternoon, [LOT], 2, [{lot: LOT, fromEpoch: 1}]));
  assert.deepEqual(second.reconciliation!.meters.map(row => [row.epoch, row.gaps]), [[2, [[2, 2]]]]);
  // The two identical serial ranges never leak into one report as a conflict.
  assert.equal(second.reconciliation!.meters[0]!.conflictingFrames, 0);
  assert.deepEqual([...new Set(service.evidence(LOT).map(entry => entry.record.epoch))].sort(), [1, 2]);
});

test('ten thousand interleaved records give at most two gap intervals per period', () => {
  const declarationValue = validateDeclaration({
    batch: 'STRESS-01', byteLength: 0, contentDigest: 'a'.repeat(64),
    meters: [meter], expectedLots: [], epoch: 1,
  });
  const review = new ExportReconciliation(declarationValue);
  // 5,000 observed serials per period, each with two contiguous gaps, so the
  // interleaved stream is exactly 10,000 records.
  const missing: Record<number, Array<[number, number]>> = {
    1: [[10, 69], [4000, 4041]],
    2: [[20, 79], [2000, 2041]],
  };
  const absent = (epoch: number, serial: number) =>
    missing[epoch]!.some(([from, to]) => serial >= from && serial <= to);
  const accepted = {state: 'accepted', lot: 'STRESS-01'} as const;
  let delivered = 0;
  // Deliver periods interleaved, and each period's serials out of order.
  for (let serial = 5102; serial >= 1; serial--) {
    for (const epoch of [2, 1]) {
      if (absent(epoch, serial)) continue;
      review.observe(meter, serial, accepted, false, epoch);
      delivered++;
    }
  }
  assert.equal(delivered, 10_000);
  const report = review.report();
  assert.deepEqual(report.meters.map(row => row.epoch), [1, 2]);
  assert.deepEqual(report.meters.map(row => row.distinctSerials), [5000, 5000]);
  for (const row of report.meters) {
    assert.equal(row.gapCount, 2);
    assert.deepEqual(row.gaps, missing[row.epoch]);
    assert.equal(row.firstGaps.length, 2);
    // Interval form, never one entry per missing serial.
    assert.ok(row.gaps.every(([from, to]) => to >= from));
  }
});

test('declaration validates the optional period and handovers together', () => {
  const base = {batch: 'A-07', byteLength: 0, contentDigest: 'a'.repeat(64), meters: [meter], expectedLots: []};
  assert.equal(validateDeclaration(base).epoch, undefined);
  assert.deepEqual(validateDeclaration({...base, epoch: 2}).epoch, 2);
  assert.deepEqual(validateDeclaration({...base, epoch: 2, handovers: [{lot: LOT}]}).handovers, [{lot: LOT}]);
  assert.deepEqual(validateDeclaration({...base, epoch: 2, handovers: [{lot: LOT, fromEpoch: 1}]}).handovers,
                   [{lot: LOT, fromEpoch: 1}]);
  // A handover only makes sense when the declaration names its period.
  assert.throws(() => validateDeclaration({...base, handovers: [{lot: LOT}]}), {code: 'declaration'});
  assert.throws(() => validateDeclaration({...base, epoch: 0}), {code: 'epoch'});
  assert.throws(() => validateDeclaration({...base, epoch: 2, extra: 1}), {code: 'schema'});
  assert.throws(() => validateDeclaration({...base, epoch: 2, handovers: [{lot: LOT, fromEpoch: 0}]}), {code: 'epoch'});
  assert.throws(() => validateDeclaration({...base, epoch: 2, handovers: [{lot: LOT}, {lot: LOT}]}),
                {code: 'declaration'});
});

test('fixture conversion stamps the declared period onto the declaration only', () => {
  const line = JSON.stringify({meter, serial: 1, action: 'open', lot: LOT, crop: 'wheat', grams: 900});
  const legacy = encodeFixture(line + '\n', 'SHIFT-01');
  assert.equal(legacy.declaration.epoch, undefined);
  const modern = encodeFixture(line + '\n', 'SHIFT-02', 2);
  assert.equal(modern.declaration.epoch, 2);
  assert.equal(modern.declaration.contentDigest, legacy.declaration.contentDigest);
  // The bytes are identical: the period lives on the declaration, not the frame.
  assert.deepEqual(modern.buffer, legacy.buffer);
  assert.throws(() => encodeFixture(line + '\n', 'SHIFT-03', 0), {code: 'epoch'});
});

test('cross-format replay keeps the original decisions and receipt intact', async () => {
  // A ledger built purely from legacy declarations must decide each record the
  // same way whether it is stored in the old journal shape or the new one.
  const build = async () => {
    const service = new IntakeService();
    const legacy = Buffer.concat(frames([
      {action: 'open', lot: LOT, crop: 'wheat', grams: 900},
      ...readings(LOT, 1, 1200),
    ], 1));
    await service.ingest([legacy], declaration(legacy, [LOT]));
    return {service, legacy};
  };
  const {service, legacy} = await build();
  const receipt = service.receipt(LOT);
  const status = service.status(LOT);

  // Strip the period fields to reproduce a journal written before they existed.
  const journal = JSON.parse(service.serialize()) as {body: JournalBody; digest: string};
  const entries = journal.body.entries.map(entry => {
    const {epoch: _, batch: _b, legacy: _l, handover: _h, ...record} = entry.record;
    return {record, result: entry.result};
  });
  const body = {version: 1 as const, entries};
  const reloaded = new IntakeService(Checkpoint.parse(
    JSON.stringify({body, digest: sha256(JSON.stringify(body))})));
  assert.deepEqual(reloaded.status(LOT), status);
  assert.equal(reloaded.status(LOT).epoch, LEGACY_EPOCH);
  assert.equal(reloaded.verify(receipt), 'current');

  // The new shape, reloaded, reaches the same conclusions too.
  const roundTripped = new IntakeService(Checkpoint.parse(service.serialize()));
  assert.deepEqual(roundTripped.status(LOT), status);
  assert.equal(roundTripped.verify(receipt), 'current');
  // Legacy evidence is traceable to the first period even after the migration.
  assert.equal(roundTripped.status(LOT).intakeEpoch, LEGACY_EPOCH);
  assert.equal(service.evidence(LOT)[0]!.record.legacy, true);
  assert.ok(legacy.length > 0);
});

test('a pre-period receipt is rejected once evidence spans two periods', async () => {
  const {service} = await spanLot();
  const modern = service.receipt(LOT);
  // Forge an old-shape receipt with a matching legacy digest.
  const {epoch: _e, epochs: _es, ...body} = modern;
  const old = {...body, schema: 1 as const} as Record<string, unknown>;
  const legacySource = (value: Record<string, unknown>) => ({
    meter: value.meter, serial: value.serial, digest: value.digest,
  });
  const payload = {
    schema: 1,
    lot: old.lot,
    crop: old.crop,
    grams: old.grams,
    round: old.round,
    policy: old.policy,
    intake: legacySource(old.intake as Record<string, unknown>),
    readings: (old.readings as Array<Record<string, unknown>>).map(reading => ({
      metric: reading.metric, basisPoints: reading.basisPoints,
      evidence: legacySource(reading.evidence as Record<string, unknown>),
    })),
    decision: legacySource(old.decision as Record<string, unknown>),
    retestTrail: (old.retestTrail as Array<Record<string, unknown>>).map(step => ({
      round: step.round, reason: step.reason,
      request: legacySource(step.request as Record<string, unknown>),
      previousDecision: legacySource(step.previousDecision as Record<string, unknown>),
      previousFailures: step.previousFailures,
    })),
  };
  const forged = {...payload, digest: sha256(JSON.stringify(payload))};
  // Rejected because a single-period receipt cannot locate evidence from two.
  assert.equal(service.verify(forged as never), 'changed');
  assert.equal(service.verify(modern), 'current');
});
