import type { FrequencyRule } from '../metrics.js';
import { invariant } from '../core/errors.js';

export const DAY = 86400000;
const SIZE = 512;
const MAX_RULES = 16;
export function validateRules(rules: FrequencyRule[]) {
  const ids = new Set<string>();
  invariant(Array.isArray(rules) && rules.length <= MAX_RULES, 'invalid_input', 'Too many rolling metrics');
  for (const r of rules) {
    invariant(
      [r.id, r.unit, r.signal].every(
        (v) => typeof v === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(v),
      ) &&
        !ids.has(r.id) &&
        Number.isInteger(r.offsetMinutes) &&
        Math.abs(r.offsetMinutes) <= 840 &&
        Number.isInteger(r.windowDays) &&
        r.windowDays > 0 &&
        r.windowDays <= 28 &&
        Number.isInteger(r.minimumDays) &&
        r.minimumDays > 0 &&
        r.minimumDays <= r.windowDays,
      'invalid_input',
      'Invalid frequency rule',
    );
    ids.add(r.id);
  }
}
export type DaySample = { ranks: string[]; overflow: boolean };
export function sampleDay(sample: DaySample, key: string) {
  const keys = sample.ranks;
  let low = 0,
    high = keys.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (keys[mid]! < key) low = mid + 1;
    else high = mid;
  }
  if (keys[low] === key) return false;
  if (keys.length === SIZE) {
    const firstOverflow = !sample.overflow;
    sample.overflow = true;
    if (low === SIZE) return firstOverflow;
    keys.pop();
  }
  keys.splice(low, 0, key);
  return true;
}
/** With the same ordering on every day, every member of the union bottom k
 * is retained on every day it occurred. Count once per day, not per event. */
export function frequency(days: DaySample[], minimumDays: number) {
  const hits = new Map<string, number>();
  for (const { ranks } of days) for (const rank of ranks) hits.set(rank, (hits.get(rank) ?? 0) + 1);
  const exact = hits.size <= SIZE && !days.some((d) => d.overflow);
  const sample = [...hits.keys()].sort().slice(0, SIZE);
  const population = exact
    ? sample.length
    : Math.max(SIZE, ((SIZE - 1) * 2 ** 48) / (1 + parseInt(sample[SIZE - 1]!.slice(0, 12), 16)));
  const qualifying = sample.filter((key) => hits.get(key)! >= minimumDays).length;
  return {
    exact,
    population,
    qualifying,
    sampleSize: sample.length,
    estimate: sample.length ? (population * qualifying) / sample.length : 0,
  };
}
