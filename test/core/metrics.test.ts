import { expect, it } from 'vitest';
import { createMetricBuffer, dailyMeasurements } from '../../src/metrics.js';

it('coalesces events, suppresses empty sends and stops at identity boundaries', async () => {
  const sent: Record<string, number>[] = [];
  const buffer = createMetricBuffer(async (counts) => {
    sent.push(counts);
  });
  buffer.add('edit');
  buffer.add('edit', 3);
  buffer.add('unbounded key!');
  await buffer.flush();
  await buffer.flush();
  buffer.add('new');
  buffer.stop();
  await buffer.flush();
  expect(sent).toEqual([{ edit: 4 }]);
});
it('takes the latest level, sums flows and distinguishes zero from absent', () => {
  expect(
    dailyMeasurements([
      { hour: 3600000, revision: 2, levels: ['level'], values: { level: 4, flow: 1 } },
      { hour: 0, revision: 1, levels: ['level'], values: { level: 6, flow: 2, empty: 0 } },
    ]).get(0),
  ).toEqual({ level: 4, flow: 3, empty: 0 });
});

it('drains a visibility flush requested during a pending display without another timer', async () => {
  const sent: Record<string, number>[] = [];
  let release!: () => void;
  const pending = new Promise<void>((done) => {
    release = done;
  });
  const buffer = createMetricBuffer(async (counts) => {
    sent.push(counts);
    await pending;
  });
  buffer.add('display');
  const first = buffer.flush();
  await Promise.resolve();
  buffer.add('edit');
  const second = buffer.flush();
  expect(second).toBe(first);
  expect(sent).toEqual([{ display: 1 }]);
  release();
  await second;
  buffer.stop();
  expect(sent).toEqual([{ display: 1 }, { edit: 1 }]);
});
