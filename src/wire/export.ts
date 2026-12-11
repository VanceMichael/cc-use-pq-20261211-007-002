import {createHash} from 'node:crypto';
import {epochNumber, FormatError, identifier, uint} from './bytes.js';

export interface ExportDeclaration {
  batch: string;
  byteLength: number;
  contentDigest: string;
  meters: number[];
  expectedLots: string[];
  /**
   * Equipment period recorded on the maintenance register for this shift.
   * Older declarations omit the field and therefore belong to period one.
   */
  epoch?: number;
  /**
   * Samples already under examination that this shift explicitly continues on
   * the serviced instrument.  Without such an entry a later period cannot pick
   * up an older sample.
   */
  handovers?: DeclaredHandover[];
}

export interface DeclaredHandover {
  lot: string;
  /** Period left behind.  Omitted means "whatever period owns the sample". */
  fromEpoch?: number;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new FormatError('schema', label + ' contains missing or unknown fields');
  }
}

const REQUIRED_KEYS = ['batch', 'byteLength', 'contentDigest', 'meters', 'expectedLots'] as const;
const OPTIONAL_KEYS = ['epoch', 'handovers'] as const;

function handovers(raw: unknown): DeclaredHandover[] {
  if (!Array.isArray(raw) || raw.length > 4096) {
    throw new FormatError('declaration', 'handovers must be an array of at most 4096 entries');
  }
  const entries = raw.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new FormatError('declaration', 'each handover must be an object');
    }
    const value = entry as Record<string, unknown>;
    const keys = Object.hasOwn(value, 'fromEpoch') ? ['lot', 'fromEpoch'] : ['lot'];
    exactKeys(value, keys, 'handover');
    if (typeof value.lot !== 'string') throw new FormatError('declaration', 'handover lot must be a string');
    const lot = identifier(value.lot, 'handover lot');
    return {
      lot,
      ...(Object.hasOwn(value, 'fromEpoch') ? {fromEpoch: epochNumber(value.fromEpoch, 'handover source period')} : {}),
    };
  });
  if (new Set(entries.map(entry => entry.lot)).size !== entries.length) {
    throw new FormatError('declaration', 'a lot may be handed over only once per declaration');
  }
  return entries;
}

export function validateDeclaration(input: unknown): ExportDeclaration {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new FormatError('declaration', 'export declaration must be a JSON object');
  }
  const value = input as Record<string, unknown>;
  const present = OPTIONAL_KEYS.filter(key => Object.hasOwn(value, key));
  exactKeys(value, [...REQUIRED_KEYS, ...present], 'export declaration');
  const withEpoch = Object.hasOwn(value, 'epoch');
  const withHandovers = Object.hasOwn(value, 'handovers');
  if (withHandovers && !withEpoch) {
    throw new FormatError('declaration', 'handovers require the declaration to name its equipment period');
  }
  if (typeof value.batch !== 'string') throw new FormatError('declaration', 'batch must be a string');
  const batch = identifier(value.batch, 'batch');
  if (typeof value.byteLength !== 'number') throw new FormatError('declaration', 'byteLength must be a number');
  const byteLength = uint(value.byteLength, 'export byte length', 32 * 1024 * 1024);
  const contentDigest = value.contentDigest;
  if (typeof contentDigest !== 'string' || !/^[0-9a-f]{64}$/.test(contentDigest)) {
    throw new FormatError('declaration', 'contentDigest must be a lowercase SHA-256 digest');
  }
  if (!Array.isArray(value.meters) || !value.meters.length || value.meters.length > 256) {
    throw new FormatError('declaration', 'a declaration must identify between 1 and 256 meters');
  }
  if (!Array.isArray(value.expectedLots) || value.expectedLots.length > 4096) {
    throw new FormatError('declaration', 'expectedLots must be an array of at most 4096 IDs');
  }
  const meters = value.meters.map((meter: unknown) => {
    if (typeof meter !== 'number' || !meter) throw new FormatError('declaration', 'invalid meter in declaration');
    return uint(meter, 'meter');
  });
  const expectedLots = value.expectedLots.map((lot: unknown) => {
    if (typeof lot !== 'string') throw new FormatError('declaration', 'invalid lot in declaration');
    return identifier(lot, 'lot');
  });
  if (new Set(meters).size !== meters.length || new Set(expectedLots).size !== expectedLots.length) {
    throw new FormatError('declaration', 'declared meters and lots must not contain duplicates');
  }
  if (!byteLength && expectedLots.length) {
    throw new FormatError('declaration', 'an empty export cannot declare samples');
  }
  return {
    batch,
    byteLength,
    contentDigest,
    meters: meters.sort((a, b) => a - b),
    expectedLots: expectedLots.sort(),
    ...(withEpoch ? {epoch: epochNumber(value.epoch, 'declaration epoch')} : {}),
    ...(withHandovers ? {handovers: handovers(value.handovers)} : {}),
  };
}

export class ExportVerification {
  private readonly digest = createHash('sha256');
  private bytes = 0;
  constructor(readonly declaration: ExportDeclaration) {}

  observe(chunk: Uint8Array): void {
    this.bytes += chunk.byteLength;
    if (this.bytes > this.declaration.byteLength) {
      throw new FormatError('export-size', 'export contains more bytes than declared');
    }
    this.digest.update(chunk);
  }

  finish(): void {
    if (this.bytes !== this.declaration.byteLength) {
      throw new FormatError('export-size', 'export ended before the declared length');
    }
    if (this.digest.digest('hex') !== this.declaration.contentDigest) {
      throw new FormatError('export-digest', 'export does not match the declared digest');
    }
  }

  allows(meter: number): boolean {
    return this.declaration.meters.includes(meter);
  }
}
