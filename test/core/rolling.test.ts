import { expect, it } from 'vitest';
import { sampleDay, type DaySample } from '../../src/analytics/rolling.js';
it('maintains sorted unique bottom ranks and reports only sample changes', () => {
  const sample: DaySample = { ranks: [], overflow: false };
  const rank = (n: number) => String(n).padStart(4, '0');
  for (let i = 512; i > 0; --i) expect(sampleDay(sample, rank(i))).toBe(true);
  expect(sampleDay(sample, rank(300))).toBe(false);
  expect(sampleDay(sample, rank(888))).toBe(true);
  expect(sample.overflow).toBe(true);
  expect(sampleDay(sample, rank(999))).toBe(false);
  expect(sampleDay(sample, rank(0))).toBe(true);
  expect(sample.ranks).toEqual(Array.from({ length: 512 }, (_, i) => rank(i)));
});
