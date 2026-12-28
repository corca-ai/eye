import { runInDurableObject } from 'cloudflare:test';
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

it('reads aligned multi-day ranges by column and keeps missing periods and metrics distinct from zero', async () => {
  const db = env.METRICS.getByName(crypto.randomUUID());
  const day = 24 * hour;
  const start = Math.floor(at / day) * day - 40 * day;
  await db.measure([
    { hour: start, revision: 1, values: { created: 2 }, levels: ['current'] },
    { hour: start + 30 * day, revision: 2, values: { created: 0, current: 5 }, levels: ['current'] },
    { hour: start + 30 * day + hour, revision: 3, values: { created: 4, current: 3 }, levels: ['current'] },
  ]);
  const to = start + 31 * day;
  expect(await db.range({ resolution: 'hour', from: start, to })).toEqual({
    keys: ['created', 'current'],
    rows: [
      { at: start, hours: 1, revision: 1, values: [2, null] },
      { at: start + 30 * day, hours: 1, revision: 2, values: [0, 5] },
      { at: start + 30 * day + hour, hours: 1, revision: 3, values: [4, 3] },
    ],
  });
  expect(await db.range({ resolution: 'day', from: start, to })).toEqual({
    keys: ['created', 'current'],
    rows: [
      { at: start, hours: 1, revision: null, values: [2, null] },
      { at: start + 30 * day, hours: 2, revision: null, values: [4, 3] },
    ],
  });
  for (const query of [
    { resolution: 'hour' as const, from: to - 62 * day, to },
    { resolution: 'day' as const, from: to - 1097 * day, to },
    { resolution: 'day' as const, from: start + hour, to },
  ])
    await expect(Promise.resolve(db.range(query))).rejects.toThrow();
});

it('backfills only closed days and lets only wider coverage replace a stored summary', async () => {
  const db = env.METRICS.getByName(crypto.randomUUID());
  const day = 24 * hour;
  const old = Math.floor(at / day) * day - 90 * day;
  const partial = { day: old, hours: 9, values: { created: 3 } };
  const full = { day: old, hours: 24, values: { created: 8 } };
  expect(await db.importDays([partial])).toBe(1);
  expect(await db.importDays([full])).toBe(1);
  expect(await db.importDays([full, partial, { ...full, values: { created: 1 } }])).toBe(0);
  expect((await db.range({ resolution: 'day', from: old, to: old + day })).rows).toEqual([
    { at: old, hours: 24, revision: null, values: [8] },
  ]);
  // The second day is still open to measure(), so the whole batch is refused.
  await expect(
    Promise.resolve(db.importDays([{ ...full, day: old - day }, { ...full, day: old + 31 * day }])),
  ).rejects.toThrow();
  expect((await db.range({ resolution: 'day', from: old - day, to: old })).rows).toEqual([]);
});

it('keeps daily trends past hourly expiry and builds them once for older installations', async () => {
  const db = env.METRICS.getByName(crypto.randomUUID());
  const day = 24 * hour;
  const today = Math.floor(Date.now() / day) * day;
  const visit = { ...sample, dimension: 'external' };
  const events = [
    { ...visit, count: 2, receivedAt: today - 3 * day },
    { ...visit, value: 5, receivedAt: today - 3 * day + hour },
    { ...visit, receivedAt: today - day },
    { ...sample, unit: 'exposure', receivedAt: today - day },
    { ...sample, signal: 'ignored', receivedAt: today - 5 * day },
  ];
  await db.observe({ id: 'one', events });
  const query = { from: today - 4 * day, to: today, signals: ['visit'] };
  const expected = {
    since: today - 5 * day,
    series: [
      {
        signal: 'visit',
        unit: 'visitor',
        dimension: 'external',
        points: [
          { day: today - 3 * day, count: 3, total: 7 },
          { day: today - day, count: 1, total: 1 },
        ],
      },
    ],
  };
  expect(await db.trends(query)).toEqual(expected);
  await runInDurableObject(db, (_actor, state) => {
    state.storage.sql.exec('DROP TABLE trends');
    state.storage.kv.delete('trends');
  });
  expect(await db.trends(query)).toEqual(expected);
  await runInDurableObject(db, async (actor, state) => {
    state.storage.sql.exec('UPDATE records SET expires=1');
    state.storage.sql.exec('UPDATE trends SET day=day-? WHERE signal=?', 1096 * day, 'ignored');
    await actor.alarm();
  });
  expect(await db.trends(query)).toEqual({ ...expected, since: today - 3 * day });
  for (const bad of [
    { ...query, from: query.from + hour },
    { ...query, from: today - 1097 * day },
    { ...query, signals: [] },
  ])
    await expect(Promise.resolve(db.trends(bad))).rejects.toThrow();
});

it('counts each sampled subject once per outcome by source and start day', async () => {
  const db = env.METRICS.getByName(crypto.randomUUID());
  const day = 24 * hour;
  const today = Math.floor(Date.now() / day) * day;
  const account = (subject: string, signal: string) => ({ unit: 'subject', subject, signal });
  const start = (subject: string, source: string) => ({ ...account(subject, 'joined'), source, start: true });
  await db.observe({
    id: 'one',
    events: [start('a', 'example.org'), start('b', 'example.org'), start('c', 'unknown')],
  });
  // Heavy use fills the weekly counters before the outcome that matters arrives.
  const busy = Array.from({ length: 70 }, (_, i) => account('a', 'use' + i));
  await db.observe({ id: 'two', events: [...busy, account('stranger', 'paid')] });
  await db.observe({ id: 'three', events: [account('a', 'paid'), account('a', 'paid'), account('c', 'paid')] });
  await db.observe({ id: 'four', events: [account('a', 'paid')] });
  const query = { unit: 'subject', from: today, to: today + day, signals: ['joined', 'paid'] };
  const row = (source: string, signal: string, count: number) => ({
    source,
    signal,
    points: [{ day: today, count }],
  });
  const expected = {
    since: today,
    series: [
      row('example.org', 'joined', 2),
      row('example.org', 'paid', 1),
      row('unknown', 'joined', 1),
      row('unknown', 'paid', 1),
    ],
  };
  expect(await db.outcomes(query)).toEqual(expected);
  await runInDurableObject(db, (_actor, state) => {
    state.storage.sql.exec(
      "UPDATE records SET data=json_set(data,'$.day',?) WHERE kind='features'",
      today - 28 * day,
    );
  });
  await db.observe({ id: 'late', events: [account('b', 'paid')] });
  expect(await db.outcomes(query)).toEqual(expected);
  const samples = (await db.page(null, 0)).rows.filter((r) => r.table === 'features');
  expect(samples).toHaveLength(3);
  expect(samples.some((r) => /"(day|reached)"/.test(r.data))).toBe(false);
});

it('takes back the outcomes of samples evicted from a full week', async () => {
  const db = env.METRICS.getByName(crypto.randomUUID());
  const day = 24 * hour;
  const today = Math.floor(Date.now() / day) * day;
  for (let batch = 0; batch < 7; batch++)
    await db.observe({
      id: 'batch' + batch,
      events: Array.from({ length: 100 }, (_, i) => ({ ...sample, subject: batch + ':' + i, source: 'link' })),
    });
  const { series } = await db.outcomes({ unit: 'visitor', from: today, to: today + day, signals: ['visit'] });
  expect(series).toEqual([{ source: 'link', signal: 'visit', points: [{ day: today, count: 512 }] }]);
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

it('preserves an aggregate download across alarm expiry and removes expired rows from subsequent snapshots', async () => {
  const db = env.METRICS.getByName(crypto.randomUUID());
  await db.observe({ id: 'before', events: [sample] });
  const page = await db.page(null, 0);
  await runInDurableObject(db, async (actor, state) => {
    state.storage.sql.exec("UPDATE records SET expires=1 WHERE kind='series'");
    await actor.alarm();
  });
  expect(await db.page(page.snapshot, 0)).toEqual(page);
  expect((await db.page(null, 0)).rows.some((row) => row.table === 'series')).toBe(false);
});

it('does not modify frequency samples on repeat and excludes discovery subjects', async () => {
  const db = env.METRICS.getByName(crypto.randomUUID());
  await db.configureFrequency([
    { id: 'days', signal: 'visit', unit: 'visitor', windowDays: 7, minimumDays: 1, offsetMinutes: 0 },
  ]);
  await db.observe({ id: 'first', events: [sample] });
  await runInDurableObject(db, (_actor, state) => {
    state.storage.sql.exec(
      "CREATE TRIGGER unchanged BEFORE INSERT ON samples BEGIN SELECT RAISE(ABORT, 'redundant write'); END",
    );
  });
  await db.observe({
    id: 'again',
    events: [sample, { ...sample, subject: 'external', discovery: true, dimension: 'domain' }],
  });
  expect(await db.frequencyReport()).toMatchObject([{ population: 1 }]);
});

it('keeps rejected series out of samples while existing series can still advance', async () => {
  const db = env.METRICS.getByName(crypto.randomUUID());
  const rule = {
    unit: 'visitor',
    signal: 'blocked',
    id: 'days',
    windowDays: 7,
    minimumDays: 1,
    offsetMinutes: 0,
  };
  await db.configureFrequency([rule]);
  await db.observe({ id: 'before', events: [sample] });
  await runInDurableObject(db, (_actor, state) => {
    const kv = state.storage.kv;
    kv.put('state', { ...kv.get<object>('state'), series: 144000 });
  });
  expect(
    await db.observe({ id: 'full', events: [sample, { ...sample, subject: 'other', signal: 'blocked' }] }),
  ).toBe(false);
  expect(await db.status()).toMatchObject({ accepted: 2, refused: 1, features: 1 });
  expect(await db.frequencyReport()).toMatchObject([{ population: 0, complete: false }]);
  expect(
    await db.observe({ id: 'trusted', events: [{ ...sample, subject: 'other', signal: 'blocked' }] }, true),
  ).toBe(true);
  await db.configureFrequency([
    { offsetMinutes: 0, minimumDays: 1, windowDays: 7, id: 'days', signal: 'blocked', unit: 'visitor' },
  ]);
  expect(await db.frequencyReport()).toMatchObject([{ population: 1 }]);
});

it('clears old images and snapshot metadata even after the last record expires', async () => {
  const db = env.METRICS.getByName(crypto.randomUUID());
  await db.observe({ id: 'before', events: [{ ...sample, start: false }] });
  const page = await db.page(null, 0);
  await runInDurableObject(db, async (actor, state) => {
    const { sql, kv } = state.storage;
    sql.exec('UPDATE records SET expires=1');
    sql.exec('DELETE FROM receipts');
    await actor.alarm();
    expect(sql.exec('SELECT count(*) AS n FROM before_image').one().n).toBe(1);
    expect(await state.storage.getAlarm()).toBe(page.at + 600000);
    kv.put('snapshot', { ...kv.get<object>('snapshot'), expires: 1 });
    await actor.alarm();
    expect(sql.exec('SELECT count(*) AS n FROM before_image').one().n).toBe(0);
    expect(kv.get('snapshotReport')).toBeUndefined();
  });
});
