import {FormatError, identifier, uint} from '../wire/bytes.js';
import {Checkpoint} from './checkpoint.js';
import {compareRounds, inspectBoundary, roundHistory} from '../lab/inspection.js';

export function inspectDesk(checkpoint: Checkpoint, words: readonly string[]): unknown {
  const [action, first, second, third] = words;
  if (action === 'history' && first && !second) {
    return roundHistory(checkpoint.lot(identifier(first,'lot')));
  }
  if (action === 'compare' && first && second) {
    return compareRounds(checkpoint.lot(identifier(first,'first lot')), checkpoint.lot(identifier(second,'second lot')));
  }
  if (action === 'boundary' && first && second && /^\d+$/.test(second)) {
    return inspectBoundary(checkpoint.lot(identifier(first,'lot')), uint(Number(second),'margin',10000));
  }
  if (action === 'serial' && first && second && /^\d+$/.test(first) && /^\d+$/.test(second)) {
    const meter = uint(Number(first),'meter');
    const serial = uint(Number(second),'serial');
    if (!meter || !serial) throw new FormatError('origin','meter and serial must be nonzero');
    // An optional third word pins the equipment period; without it the
    // result is ambiguous once maintenance reused the same serial.
    if (third !== undefined) {
      if (!/^\d+$/.test(third)) throw new FormatError('epoch','equipment period must be numeric');
      const epoch = uint(Number(third),'epoch');
      if (!epoch) throw new FormatError('epoch','equipment period begins at one');
      const stored = checkpoint.serial(meter,serial,epoch);
      return stored ? {meter,serial,...stored} : {meter,serial,epoch,state:'not-seen'};
    }
    const matches = checkpoint.serialOccurrences(meter,serial);
    if (!matches.length) return {meter,serial,state:'not-seen'};
    if (matches.length === 1) return {meter,serial,...matches[0]!};
    return {meter,serial,state:'ambiguous-epoch',matches};
  }
  throw new FormatError('command',
    'expected history LOT, compare LOT LOT, boundary LOT MARGIN or serial METER SERIAL [EPOCH]');
}
