import { env } from 'cloudflare:workers';
import { expect, it } from 'vitest';

const hour = 3600000;
const at = Math.floor(Date.now() / hour) * hour - hour;
const sample = { unit: 'visitor', signal: 'visit', subject: 'private-account', start: true };

it('deduplicates summaries and omits subjects and ranks from the download', async () => {
  const db = env.METRICS.getByName(crypto.randomUUID());
  const input = { id: 'one', events: [sample, { ...sample, count: 4 }] };
  expect(await db.observe(input)).toBe(true);
  expect(await db.observe(input)).toBe(false);
  expect(await db.status()).toMatchObject({ accepted: 2, features: 1, rows: 1 });
  const page = await db.page(null, 0);
  expect(JSON.stringify(page)).not.toContain(sample.subject);
  const data = page.rows.map((r) => JSON.parse(r.data));
  expect(data).toContainEqual(expect.objectContaining({ count: 5 }));
  expect(data).toContainEqual(expect.objectContaining({ size: 1, inclusion: 1 }));
  await expect(
    Promise.resolve(db.observe({ id: 'bad', events: [{ ...sample, signal: 'arbitrary text' }] })),
  ).rejects.toThrow();
});

it('keeps snapshot cursors stable across updates, additions and repeated reads', async () => {
  const db = env.METRICS.getByName(crypto.randomUUID());
  const events = Array.from({ length: 100 }, (_, i) => ({ ...sample, signal: 'action' + i }));
  await db.observe({ events, id: 'first' });
  for (let batch = 1; batch <= 10; batch++)
    await db.observe({ id: 'set' + batch, events: events.map((e) => ({ ...e, dimension: 'set' + batch })) });
  const first = await db.page(null, 0);
  expect(first.rows.length).toBe(1024);
  const second = await db.page(first.snapshot, first.next!);
  expect(second.next).toBeNull();
  await db.observe({ events: [...events.slice(1), { ...sample, signal: 'later' }], id: 'second' });
  expect(await db.page(first.snapshot, first.next!)).toEqual(second);
  expect(await db.page(first.snapshot, 0)).toEqual(first);
  const newPage = await db.page(null, 0);
  expect(newPage.snapshot).not.toBe(first.snapshot);
  await expect(Promise.resolve(db.page(first.snapshot, 0))).rejects.toThrow();
});

it('imports exact hours without filling gaps, rejects conflicting revisions atomically', async () => {
  const db = env.METRICS.getByName(crypto.randomUUID());
  const row = { hour: at, revision: 1, values: { current: 12, created: 0 }, levels: ['current'] };
  expect(await db.measure([row])).toBe(1);
  expect(await db.measure([row])).toBe(0);
  await expect(
    Promise.resolve(
      db.measure([
        { ...row, hour: at - hour },
        { ...row, values: { current: 11 } },
      ]),
    ),
  ).rejects.toThrow();
  expect(await db.hours(at - hour, at + hour)).toEqual([row]);
  await expect(Promise.resolve(db.measure([{ ...row, hour: at - 61 * 24 * hour }]))).rejects.toThrow();
});

it('isolates admission, reserves room for outcomes and exports only aggregate learning state', async () => {
  const db = env.SITES.getByName(crypto.randomUUID());
  expect(await db.reserveLearning(8000, 100, true)).toBe(true);
  expect(await db.reserveLearning(1, 100, true)).toBe(false);
  expect(await db.reserveLearning(1, 100, false)).toBe(true);
  await db.createGoal('purchase');
  let page = await db.reportPage(0, 0);
  expect(page.records[0]?.data).toContain('purchase');
  while (page.next) page = await db.reportPage(page.next.index, page.next.after);
});

it('applies only configured signals to distinct-day cohorts', async () => {
  const db = env.METRICS.getByName(crypto.randomUUID());
  const rule = {
    id: 'repeat',
    signal: 'visit',
    unit: 'visitor',
    minimumDays: 2,
    windowDays: 7,
    offsetMinutes: 540,
  };
  await db.configureFrequency([rule]);
  await db.observe({ id: 'daily', events: [sample, sample, { ...sample, subject: 'bob', signal: 'other' }] });
  expect(await db.frequencyReport()).toMatchObject([
    { exact: true, population: 1, estimate: 0, complete: false },
  ]);
  await db.configureFrequency([rule]);
  expect(await db.frequencyReport()).toMatchObject([{ population: 1 }]);
});

it('does not project a retried goal twice', async () => {
  const name = crypto.randomUUID();
  const db = env.SITES.getByName(name);
  const { createdAt } = await db.createGoal('complete');
  const goal = {
    eventId: 'one',
    kind: 'goal' as const,
    subject: { cid: 'client' },
    occurredAt: createdAt,
    goalId: 'complete',
    value: 1,
  };
  expect(await db.consumeLearning(name, [goal], [createdAt], true)).toEqual([true]);
  expect(await db.consumeLearning(name, [goal], [createdAt], true)).toEqual([false]);
  expect(await db.consumeLearning(name, [goal], [createdAt])).toEqual([true]);
});

it('uses receipt-hour and excludes frequency attachments from continuation length', async () => {
  const db = env.METRICS.getByName(crypto.randomUUID());
  await db.configureFrequency([
    { id: 'rule', signal: 'signal0', unit: 'visitor', minimumDays: 1, windowDays: 7, offsetMinutes: 0 },
  ]);
  const events = Array.from({ length: 24 }, (_, i) => ({
    ...sample,
    start: false,
    signal: 'signal' + i,
    receivedAt: at,
  }));
  await db.observe({ events, id: 'batch' });
  const page = await db.page(null, 0);
  expect(page.rows).toHaveLength(25);
  expect(page.next).toBeNull();
  expect(JSON.parse(page.rows[0]!.data).hour).toBe(at);
});

it('caps discovery labels, omits discovery samples and fills acquisition once in either order', async () => {
  const db = env.METRICS.getByName(crypto.randomUUID());
  await db.observe({
    id: 'refs',
    events: Array.from({ length: 20 }, (_, i) => ({
      ...sample,
      subject: 'domain' + i,
      dimension: 'domain' + i,
      discovery: true,
    })),
  });
  expect(await db.status()).toMatchObject({ features: 0, rows: 9 });
  const origin = { ...sample, source: 'original' };
  await db.observe({ id: 'initial', events: [sample, { ...origin, subject: 'second' }] });
  await db.observe({ id: 'acquire', events: [origin, { ...sample, subject: 'second' }] });
  await db.observe({ id: 'duplicate', events: [{ ...sample, source: 'later' }] });
  const page = await db.page(null, 0);
  expect(page.rows.filter((r) => r.table === 'features').map((r) => JSON.parse(r.data).source)).toEqual([
    'original',
    'original',
  ]);
  expect(page.rows.map((r) => JSON.parse(r.data))).toContainEqual(
    expect.objectContaining({ dimension: 'other', count: 12 }),
  );
});

it('rejects ambiguous source assignments and preserves an explicitly unknown first source', async () => {
  const db = env.METRICS.getByName(crypto.randomUUID());
  await expect(
    Promise.resolve(
      db.observe({ id: 'no-start', events: [{ ...sample, source: 'campaign', start: false }] }),
    ),
  ).rejects.toThrow();
  await expect(
    Promise.resolve(
      db.observe({ id: 'reserved', events: [{ ...sample, dimension: 'other', discovery: true }] }),
    ),
  ).rejects.toThrow();
  await db.observe({ id: 'initial', events: [{ ...sample, source: 'unknown' }] });
  await db.observe({ id: 'later', events: [{ ...sample, source: 'later' }] });
  const page = await db.page(null, 0);
  expect(JSON.parse(page.rows.find((r) => r.table === 'features')!.data).source).toBe('unknown');
});
