import { invariant } from './core/errors.js';

/** Positive safe integer limits per server SDK instance. Override individual fields in collectionLimits. */
export interface CollectionLimits {
  /** Lifetime event budget, default 1000. Flushing does not replenish it. */
  maxEvents: number;
  /** Lifetime byte budget, default 1000000. Estimate UTF-8 JSON bytes plus 200 bytes per event. */
  maxBytes: number;
  /** Queued and in-flight byte budget, default 480000. Replenished after each successful or failed send. */
  maxPendingBytes: number;
  /** Maximum top-level keys in each of attributes and userAttributes, default 256. */
  maxAttributeKeys: number;
  /** Maximum UTF-16 code units per attribute string, default 100000. The 100000-byte event limit also applies. */
  maxAttributeStringLength: number;
}
const defaults: Readonly<CollectionLimits> = Object.freeze({ maxEvents: 1000, maxBytes: 1_000_000,
  maxPendingBytes: 480_000, maxAttributeKeys: 256, maxAttributeStringLength: 100_000 });

export function collectionLimits(input: Partial<CollectionLimits> | undefined): Readonly<CollectionLimits> {
  if (input === undefined) return defaults;
  invariant(typeof input === 'object' && input !== null && !Array.isArray(input), 'invalid_input', 'Invalid collectionLimits');
  const result = { ...defaults };
  for (const key of Object.keys(input)) {
    invariant(Object.hasOwn(defaults, key), 'invalid_input', `Unknown collection limit: ${key}`);
    const value = input[key as keyof CollectionLimits];
    invariant(typeof value === 'number' && Number.isSafeInteger(value) && value > 0, 'invalid_input', `${key} must be a positive safe integer`);
    result[key as keyof CollectionLimits] = value;
  }
  return result;
}
