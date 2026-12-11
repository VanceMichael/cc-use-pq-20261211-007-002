import {epochNumber, FormatError, LEGACY_EPOCH, sha256} from '../wire/bytes.js';
import {type InstrumentRecord} from '../wire/examination.js';
import {Registry, type RegisterResult} from '../lab/registry.js';

const MAX_ENTRIES = 25_000;

interface JournalEntry {
  record: InstrumentRecord;
  result: RegisterResult;
}

export interface JournalBody {
  version: 2;
  entries: JournalEntry[];
}

interface LegacyJournalBody {
  version: 1;
  entries: JournalEntry[];
}

/**
 * Version 1 journals predate equipment periods.  They stay readable: every
 * stored frame replays in the first period, which is where the old records
 * were decided.  Version 2 adds the optional `epoch` on each record.
 */
const LEGACY_JOURNAL_VERSION = 1;

function validRecord(value: InstrumentRecord): boolean {
  return Boolean(value) && Number.isInteger(value.meter) && value.meter > 0
    && Number.isInteger(value.serial) && value.serial > 0
    && typeof value.digest === 'string' && /^[a-f0-9]{64}$/.test(value.digest)
    && typeof value.event === 'object' && value.event !== null
    && (value.epoch === undefined || (Number.isInteger(value.epoch) && value.epoch > 0))
    && (value.batch === undefined || typeof value.batch === 'string')
    && (value.legacy === undefined || typeof value.legacy === 'boolean')
    && (value.handover === undefined
        || (typeof value.handover === 'object' && value.handover !== null
            && (value.handover.fromEpoch === undefined
                || (Number.isInteger(value.handover.fromEpoch) && value.handover.fromEpoch > 0))));
}

export class Checkpoint {
  private readonly registry = new Registry();
  private readonly entries: JournalEntry[] = [];
  private readonly sourceRows = new Map<string, JournalEntry[]>();

  append(record: InstrumentRecord): RegisterResult {
    if (!validRecord(record)) throw new FormatError('checkpoint-record', 'invalid evidence record');
    if (this.entries.length >= MAX_ENTRIES) {
      throw new FormatError('journal-limit', 'intake ledger reached its evidence capacity');
    }
    const result = this.registry.admit(record);
    const entry = {record: structuredClone(record), result: structuredClone(result)};
    this.entries.push(entry);
    const rows = this.sourceRows.get(record.event.lot) ?? [];
    rows.push(entry);
    this.sourceRows.set(record.event.lot, rows);
    return result;
  }

  lot(id: string) {
    return this.registry.lot(id);
  }

  serial(meter: number, serial: number, epoch?: number) {
    return this.registry.serial(meter, serial, epoch);
  }

  serialOccurrences(meter: number, serial: number) {
    return this.registry.serialOccurrences(meter, serial);
  }

  lots() {
    return this.registry.summaries();
  }

  totals() {
    return this.registry.totals();
  }

  evidenceFor(lot: string) {
    return structuredClone(this.sourceRows.get(lot) || []);
  }

  get size(): number {
    return this.entries.length;
  }

  serialize(): string {
    const body: JournalBody = {version: 2, entries: this.entries};
    return JSON.stringify({body, digest: sha256(JSON.stringify(body))});
  }

  static parse(raw: string): Checkpoint {
    let journal;
    try {
      journal = JSON.parse(raw) as {body: JournalBody | LegacyJournalBody; digest: string};
    } catch {
      throw new FormatError('journal-json', 'the intake ledger is not valid JSON');
    }
    const version = journal?.body?.version;
    if ((version !== LEGACY_JOURNAL_VERSION && version !== 2) || !Array.isArray(journal?.body?.entries)) {
      throw new FormatError('journal-version', 'the intake ledger has an unsupported format');
    }
    const body = journal.body;
    if (body.entries.length > MAX_ENTRIES) {
      throw new FormatError('journal-limit', 'the stored intake ledger is over capacity');
    }
    if (sha256(JSON.stringify(body)) !== journal.digest) {
      throw new FormatError('journal-digest', 'the intake ledger does not match its stored digest');
    }
    const checkpoint = new Checkpoint();
    for (const entry of body.entries) {
      if (!entry) throw new FormatError('journal-entry', 'stored evidence entry is missing');
      const record: InstrumentRecord = version === LEGACY_JOURNAL_VERSION
        ? {...entry.record, epoch: LEGACY_EPOCH}
        : entry.record.epoch === undefined ? {...entry.record, epoch: LEGACY_EPOCH} : entry.record;
      record.epoch = epochNumber(record.epoch, 'stored epoch');
      if (JSON.stringify(checkpoint.append(record)) !== JSON.stringify(entry.result)) {
        throw new FormatError('journal-replay', 'stored outcome differs from replay');
      }
    }
    return checkpoint;
  }
}
