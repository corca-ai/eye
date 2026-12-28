import { frequency, sampleDay, validateRules, type DaySample } from '../analytics/rolling.js';
import type { FrequencyRule } from '../metrics.js';
import { invariant } from '../core/errors.js';
import type {
  Measurement,
  MetricBatch,
  MetricDay,
  MetricOutcomes,
  MetricRange,
  MetricRangeQuery,
  MetricStatus,
  MetricTrends,
  OutcomeQuery,
  TrendQuery,
  ExportPage,
  Observation,
} from '../metrics.js';
import { dailyMeasurements } from '../metrics.js';
import { StoredObject } from './base.js';

const HOUR = 3600000,
  DAY = 24 * HOUR,
  WEEK = DAY * 7;
/** Daily summaries, whether measured by the host or observed here. */
const DAILY = 1096 * DAY;
const TRENDS = 50000;
/** Every subject is followed equally long, so sources stay comparable. */
const FOLLOWED = 28 * DAY;
const SERIES = 204000,
  K = 512,
  LIMIT = 20000;
type Plan = { rule: FrequencyRule; since: number };
const code = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const dim = /^[a-zA-Z0-9_.:%-]{1,128}$/;
const floor = (time: number, window: number) => Math.floor(time / window) * window;
type Counters = {
  accepted: number;
  refused: number;
  updated: number | null;
  minute: number;
  used: number;
  series: number;
  discovery?: { hour: number; labels: string[] };
  features: number;
};
type Summary = {
  hour: number;
  unit: string;
  signal: string;
  dimension: string;
  count: number;
  total: number;
  bins: number[];
};
type Feature = {
  unit: string;
  week: number;
  source: string;
  counts: Record<string, number>;
  truncated: boolean;
  /** Starting day and distinct signals, kept only while the subject is followed. */
  day?: number;
  reached?: string[];
};
type Snapshot = { id: string; at: number; expires: number; changes: number; boundary: number };
const MAX_CHANGES = 4096;
const tables = ['hourly', 'daily', 'series', 'features', 'cohorts', 'closed'] as const;
type Table = (typeof tables)[number];
function valid(input: unknown): asserts input {
  invariant(input, 'invalid_input', 'Invalid metric observation');
}
function validate(event: Observation) {
  valid(
    typeof event.unit === 'string' &&
      code.test(event.unit) &&
      typeof event.signal === 'string' &&
      code.test(event.signal),
  );
  valid(typeof event.subject === 'string' && event.subject.length > 0 && event.subject.length <= 260);
  valid(event.source === undefined || (typeof event.source === 'string' && dim.test(event.source)));
  valid(!event.discovery || (event.dimension !== 'other' && event.source === undefined));
  valid(event.source === undefined || event.start === true);
  valid(event.discovery === undefined || typeof event.discovery === 'boolean');
  valid(event.dimension === undefined || (typeof event.dimension === 'string' && dim.test(event.dimension)));
  valid(event.value === undefined || (Number.isFinite(event.value) && Math.abs(event.value) <= 1e12));
  valid(
    event.count === undefined ||
      (Number.isSafeInteger(event.count) && event.count > 0 && event.count <= 65535),
  );
}
/** Closed and exported samples stay at week resolution. */
function weekly(data: string) {
  const { day: _day, reached: _reached, ...row } = JSON.parse(data) as Feature;
  return JSON.stringify(row);
}
function validateTrend({ from, to, signals }: TrendQuery) {
  valid(
    [from, to].every((at) => Number.isSafeInteger(at) && at > 1e12 && at < 1e13 && at % DAY === 0) &&
      to > from &&
      to - from <= DAILY,
  );
  valid(
    Array.isArray(signals) &&
      signals.length > 0 &&
      signals.length <= 32 &&
      signals.every((signal) => typeof signal === 'string' && code.test(signal)),
  );
}
/** Sorted entries, so equal inputs always serialize identically. */
function metricValues(input: Record<string, number>) {
  const values = Object.entries(input);
  valid(
    values.length <= 256 &&
      values.every(
        ([key, n]) => code.test(key) && Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER,
      ),
  );
  return Object.fromEntries(values.sort(([a], [b]) => a.localeCompare(b)));
}
function measurement(row: Measurement, now: number) {
  valid(
    Number.isSafeInteger(row.hour) &&
      row.hour % HOUR === 0 &&
      row.hour >= floor(now, HOUR) - 60 * DAY &&
      row.hour < floor(now, HOUR),
  );
  valid(Number.isSafeInteger(row.revision) && row.revision >= 0 && row.revision <= now + 60000);
  valid(
    Array.isArray(row.levels) &&
      row.levels.length <= 256 &&
      row.levels.every((k) => typeof k === 'string' && code.test(k)),
  );
  return JSON.stringify({
    hour: row.hour,
    revision: row.revision,
    levels: [...new Set(row.levels)].sort(),
    values: metricValues(row.values),
  });
}

/** One separate SQLite instance per installation. All transactions are synchronous. */
export class MetricStore extends StoredObject {
  private init() {
    if (!this.kv.get('initialized')) this.create();
    if (!this.kv.get('outcomes')) {
      this.sql.exec(`CREATE TABLE outcomes (day INTEGER, unit TEXT, source TEXT, signal TEXT, count INTEGER,
        PRIMARY KEY(day,unit,source,signal)) WITHOUT ROWID`);
      this.kv.put('outcomes', true);
    }
    // Installations older than this table start from the hours they still hold.
    if (this.kv.get('trends')) return;
    this.sql.exec(`
      CREATE TABLE trends (day INTEGER, signal TEXT, unit TEXT, dimension TEXT, count INTEGER, total REAL,
        PRIMARY KEY(day,signal,unit,dimension)) WITHOUT ROWID;
      INSERT INTO trends SELECT hour-hour%${DAY}, signal, unit, dimension, sum(count), sum(total) FROM (
        SELECT data->>'hour' hour, data->>'signal' signal, data->>'unit' unit, data->>'dimension' dimension,
          data->>'count' count, data->>'total' total FROM records WHERE kind='series'
      ) WHERE unit<>'exposure' GROUP BY 1,2,3,4;
    `);
    this.kv.put('trends', true);
  }
  private create() {
    this.sql.exec(`
      CREATE TABLE records (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, key TEXT, expires INTEGER, data TEXT, UNIQUE(kind,key));
      CREATE INDEX expiry ON records(expires);
      CREATE TABLE samples (metric TEXT, day INTEGER, data TEXT, PRIMARY KEY(metric,day));
      CREATE TABLE receipts (key TEXT PRIMARY KEY, expires INTEGER);
      CREATE INDEX receipt_expiry ON receipts(expires);
      CREATE TABLE before_image (id INTEGER PRIMARY KEY, kind TEXT, data TEXT);
    `);
    this.kv.put('initialized', true);
    this.kv.put('salt', crypto.randomUUID());
  }
  private counters(): Counters {
    return (
      this.kv.get<Counters>('state') ?? {
        accepted: 0,
        refused: 0,
        updated: null,
        minute: 0,
        used: 0,
        series: 0,
        features: 0,
      }
    );
  }
  private get(kind: Table, key: string) {
    return this.sql
      .exec<{ data: string }>('SELECT data FROM records WHERE kind=? AND key=?', kind, key)
      .toArray()[0]?.data;
  }
  // Only the first modification of an existing row needs an old image.
  private clearSnapshot() {
    this.kv.delete('snapshot');
    this.kv.delete('snapshotReport');
    this.sql.exec('DELETE FROM before_image');
  }
  private preserve(kind: Table, key: string) {
    const snap = this.kv.get<Snapshot>('snapshot');
    if (!snap) return;
    if (snap.expires <= Date.now()) {
      this.clearSnapshot();
      return;
    }
    const added = this.sql.exec(
      'INSERT OR IGNORE INTO before_image SELECT id,kind,data FROM records WHERE kind=? AND key=? AND id<=?',
      kind,
      key,
      snap.boundary,
    );
    if (!added.rowsWritten) return;
    if (snap.changes >= MAX_CHANGES) this.clearSnapshot();
    else this.kv.put('snapshot', { ...snap, changes: snap.changes + 1 });
  }
  private set(kind: Table, key: string, expires: number, data: string) {
    this.preserve(kind, key);
    this.sql.exec(
      'INSERT INTO records(kind,key,expires,data) VALUES(?,?,?,?) ON CONFLICT(kind,key) DO UPDATE SET data=excluded.data, expires=excluded.expires',
      kind,
      key,
      expires,
      data,
    );
  }
  private async wake() {
    const next = floor(Date.now(), 60000) + 60000;
    await this.wakeAt(next);
  }
  override async alarm() {
    await this.retryAlarm(async () => {
      const now = Date.now();
      this.atomic(() => {
        const c = this.counters();
        if (c.discovery && c.discovery.hour < floor(now, HOUR)) delete c.discovery;
        for (const row of this.sql
          .exec<{ kind: Table; key: string }>('SELECT kind,key FROM records WHERE expires<=? LIMIT 512', now)
          .toArray()) {
          if (row.kind === 'series') c.series--;
          if (row.kind === 'closed') c.features--;
          if (row.kind === 'features') {
            const data = this.get('features', row.key)!;
            this.set(
              'closed',
              crypto.randomUUID(),
              (JSON.parse(data) as Feature).week + 8 * WEEK,
              weekly(data),
            );
          }
          this.preserve(row.kind, row.key);
          this.sql.exec('DELETE FROM records WHERE kind=? AND key=?', row.kind, row.key);
        }
        this.kv.put('state', c);
        this.sql.exec('DELETE FROM samples WHERE day<?', now - 29 * DAY);
        this.init();
        this.sql.exec('DELETE FROM trends WHERE day<=?', now - DAILY);
        this.sql.exec('DELETE FROM outcomes WHERE day<=?', now - DAILY);
        this.sql.exec(
          'DELETE FROM receipts WHERE key IN (SELECT key FROM receipts WHERE expires<=? LIMIT 2000)',
          now,
        );
        const snap = this.kv.get<Snapshot>('snapshot');
        if (snap && snap.expires <= now) this.clearSnapshot();
      });
      const next = this.sql
        .exec<{ at: number | null }>(
          'SELECT min(expires) at FROM (SELECT min(expires) expires FROM records UNION ALL SELECT min(expires) FROM receipts UNION ALL SELECT min(day)+2505600000 FROM samples UNION ALL SELECT min(day)+94694400000 FROM trends UNION ALL SELECT min(day)+94694400000 FROM outcomes)',
        )
        .one().at;
      const expires = this.kv.get<Snapshot>('snapshot')?.expires;
      this.alarmStarted();
      if (expires !== undefined && (next === null || expires <= next)) await this.wakeAt(expires);
      else if (next == null) await this.ctx.storage.deleteAlarm();
      else await this.wakeAt(Math.max(now + 10000, Math.min(next, now + HOUR)));
    });
  }
  async measure(rows: Measurement[]) {
    const now = Date.now();
    valid(Array.isArray(rows) && rows.length > 0 && rows.length <= 24);
    const changed = this.atomic(() => {
      this.init();
      const days = new Set<number>();
      let changes = 0;
      for (const row of rows) {
        const data = measurement(row, now);
        const old = this.get('hourly', String(row.hour));
        if (old) {
          const prev = JSON.parse(old) as Measurement;
          if (prev.revision > row.revision || old === data) continue;
          invariant(prev.revision !== row.revision, 'conflict', 'Conflicting measurement revision');
        }
        this.set('hourly', String(row.hour), floor(row.hour, DAY) + 61 * DAY, data);
        days.add(floor(row.hour, DAY));
        changes++;
      }
      for (const day of days) {
        const hours = this.hours(day, day + DAY);
        const values = dailyMeasurements(hours).get(day);
        this.set(
          'daily',
          String(day),
          day + 1096 * DAY,
          JSON.stringify({ day, hours: hours.length, values }),
        );
      }
      return changes;
    });
    if (changed) await this.wake();
    return changed;
  }
  /** Days still open to `measure` stay derived from their hours, so the two writers never compete. */
  async importDays(days: MetricDay[]) {
    const now = Date.now();
    valid(Array.isArray(days) && days.length > 0 && days.length <= 100);
    const changed = this.atomic(() => {
      this.init();
      let changes = 0;
      for (const { day, hours, values } of days) {
        valid(
          Number.isSafeInteger(day) &&
            day % DAY === 0 &&
            day > now - 1096 * DAY &&
            day + DAY <= floor(now, HOUR) - 60 * DAY,
        );
        valid(Number.isSafeInteger(hours) && hours >= 1 && hours <= 24);
        const data = JSON.stringify({ day, hours, values: metricValues(values) });
        const old = this.get('daily', String(day));
        if (old && (JSON.parse(old) as MetricDay).hours >= hours) continue;
        this.set('daily', String(day), day + 1096 * DAY, data);
        changes++;
      }
      return changes;
    });
    if (changed) await this.wake();
    return changed;
  }
  range({ resolution, from, to }: MetricRangeQuery): MetricRange {
    this.init();
    valid(resolution === 'hour' || resolution === 'day');
    const step = resolution === 'hour' ? HOUR : DAY;
    valid(
      [from, to].every((at) => Number.isSafeInteger(at) && at > 1e12 && at < 1e13 && at % step === 0) &&
        to > from &&
        to - from <= (resolution === 'hour' ? 61 : 1096) * DAY,
    );
    const columns = new Map<string, number>();
    const rows: MetricRange['rows'] = [];
    for (const { data } of this.sql.exec<{ data: string }>(
      'SELECT data FROM records WHERE kind=? AND key>=? AND key<? ORDER BY key',
      resolution === 'hour' ? 'hourly' : 'daily',
      String(from),
      String(to),
    )) {
      const row = JSON.parse(data) as Measurement | MetricDay;
      const values: (number | null)[] = [];
      for (const [key, value] of Object.entries(row.values)) {
        if (!columns.has(key)) columns.set(key, columns.size);
        values[columns.get(key)!] = value;
      }
      rows.push(
        'day' in row
          ? { at: row.day, hours: row.hours, revision: null, values }
          : { at: row.hour, hours: 1, revision: row.revision, values },
      );
    }
    // Later rows can introduce columns, so earlier rows are filled last.
    const keys = [...columns.keys()];
    for (const row of rows) row.values = keys.map((_, i) => row.values[i] ?? null);
    return { keys, rows };
  }
  trends({ from, to, signals }: TrendQuery): MetricTrends {
    this.atomic(() => this.init());
    validateTrend({ from, to, signals });
    const series: MetricTrends['series'] = [];
    let size = 0;
    for (const { signal, unit, dimension, ...point } of this.sql.exec<{
      signal: string;
      unit: string;
      dimension: string;
      day: number;
      count: number;
      total: number;
    }>(
      `SELECT signal,unit,dimension,day,count,total FROM trends
       WHERE day>=? AND day<? AND signal IN (SELECT value FROM json_each(?))
       ORDER BY signal,unit,dimension,day LIMIT ${TRENDS + 1}`,
      from,
      to,
      JSON.stringify(signals),
    )) {
      invariant(++size <= TRENDS, 'unavailable', 'Trend query exceeds its row limit');
      const last = series.at(-1);
      if (last?.signal === signal && last.unit === unit && last.dimension === dimension)
        last.points.push(point);
      else series.push({ signal, unit, dimension, points: [point] });
    }
    return {
      since: this.sql.exec<{ day: number | null }>('SELECT min(day) day FROM trends').one().day,
      series,
    };
  }
  outcomes({ unit, from, to, signals }: OutcomeQuery): MetricOutcomes {
    this.atomic(() => this.init());
    validateTrend({ from, to, signals });
    valid(typeof unit === 'string' && code.test(unit));
    const series: MetricOutcomes['series'] = [];
    let size = 0;
    for (const { source, signal, ...point } of this.sql.exec<{
      source: string;
      signal: string;
      day: number;
      count: number;
    }>(
      `SELECT source,signal,day,count FROM outcomes
       WHERE day>=? AND day<? AND unit=? AND signal IN (SELECT value FROM json_each(?))
       ORDER BY source,signal,day LIMIT ${TRENDS + 1}`,
      from,
      to,
      unit,
      JSON.stringify(signals),
    )) {
      invariant(++size <= TRENDS, 'unavailable', 'Outcome query exceeds its row limit');
      const last = series.at(-1);
      if (last?.source === source && last.signal === signal) last.points.push(point);
      else series.push({ source, signal, points: [point] });
    }
    return {
      since: this.sql
        .exec<{ day: number | null }>('SELECT min(day) day FROM outcomes WHERE unit=?', unit)
        .one().day,
      series,
    };
  }
  hours(from: number, to: number): Measurement[] {
    this.init();
    valid(
      Number.isSafeInteger(from) &&
        Number.isSafeInteger(to) &&
        from > 1e12 &&
        to > from &&
        to - from <= 24 * HOUR,
    );
    return this.sql
      .exec<{ data: string }>(
        "SELECT data FROM records WHERE kind='hourly' AND key>=? AND key<? ORDER BY key",
        String(from),
        String(to),
      )
      .toArray()
      .map((row) => JSON.parse(row.data) as Measurement);
  }
  configureFrequency(rules: FrequencyRule[]) {
    validateRules(rules);
    rules = rules.map(({ id, signal, unit, minimumDays, windowDays, offsetMinutes }) => ({
      id,
      signal,
      unit,
      minimumDays,
      windowDays,
      offsetMinutes,
    }));
    this.atomic(() => {
      this.init();
      const previous = this.kv.get<Plan[]>('rules') ?? [];
      const plans = rules.map((rule) => ({ rule, since: Date.now() }));
      for (const old of previous) {
        const plan = plans.find((p) => p.rule.id === old.rule.id);
        if (
          plan &&
          plan.rule.unit === old.rule.unit &&
          plan.rule.signal === old.rule.signal &&
          plan.rule.minimumDays === old.rule.minimumDays &&
          plan.rule.windowDays === old.rule.windowDays &&
          plan.rule.offsetMinutes === old.rule.offsetMinutes
        )
          plan.since = old.since;
        else this.sql.exec('DELETE FROM samples WHERE metric=?', old.rule.id);
      }
      if (JSON.stringify(previous) !== JSON.stringify(plans)) this.kv.put('rules', plans);
    });
  }
  frequencyReport() {
    const now = Date.now();
    return (this.kv.get<Plan[]>('rules') ?? []).map(({ rule, since }) => {
      const offset = rule.offsetMinutes * 60000;
      const today = floor(now + offset, DAY) - offset;
      const from = today - (rule.windowDays - 1) * DAY;
      const days = this.sql
        .exec<{ data: string }>(
          'SELECT data FROM samples WHERE metric=? AND day BETWEEN ? AND ?',
          rule.id,
          from,
          today,
        )
        .toArray()
        .map((r) => JSON.parse(r.data) as DaySample);
      return {
        id: rule.id,
        ...frequency(days, rule.minimumDays),
        complete: since <= from && (this.kv.get<number>('lost') ?? 0) < from,
      };
    });
  }
  private saturated(c: Counters, now: number, size: number, projection: boolean) {
    const minute = floor(now, 60000);
    if (c.minute !== minute) {
      c.minute = minute;
      c.used = 0;
    }
    if (c.used + size > (projection ? LIMIT : LIMIT - 4000)) {
      if (this.kv.get('lost') !== minute) {
        this.kv.put('lost', minute);
        c.refused += size;
        this.kv.put('state', c);
      }
      return true;
    }
    return false;
  }
  async observe(
    input: Omit<MetricBatch, 'events'> & { events: (Observation & { receivedAt?: number })[] },
    projection = false,
  ) {
    valid(
      typeof input.id === 'string' &&
        input.id.length <= 256 &&
        input.id.length > 0 &&
        Array.isArray(input.events) &&
        input.events.length > 0 &&
        input.events.length <= 100,
    );
    input.events.forEach(validate);
    this.atomic(() => this.init());
    if (this.atomic(() => this.saturated(this.counters(), Date.now(), input.events.length, projection)))
      return false;
    const salt = this.kv.get<string>('salt');
    const digest = async (text: string) => {
      const bytes = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(JSON.stringify([salt, text])),
      );
      return Array.from(new Uint8Array(bytes).slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
    };
    const keys = [...new Set(input.events.map((e) => e.unit + ':' + e.subject))];
    const ranks = new Map(await Promise.all(keys.map(async (key) => [key, await digest(key)] as const)));
    const receipt = await digest(input.id);
    const now = Date.now();
    const result = this.atomic(() => {
      const c = this.counters();
      if (this.saturated(c, now, input.events.length, projection)) return false;
      this.sql.exec(
        'DELETE FROM receipts WHERE key IN (SELECT key FROM receipts WHERE expires<=? LIMIT 4)',
        now,
      );
      if (!this.sql.exec('INSERT OR IGNORE INTO receipts VALUES(?,?)', receipt, now + 120000).rowsWritten)
        return false;
      c.used += input.events.length;
      const pending = new Map<string, Summary>();
      const trends = new Map<string, { count: number; total: number }>();
      const plans = this.kv.get<Plan[]>('rules') ?? [];
      const samples = new Map<string, { metric: string; day: number; sample: DaySample; dirty: boolean }>();
      const groups = new Map<string, Observation[]>();
      let full = false;
      for (const event of input.events) {
        const { signal, unit, count = 1, value = 1 } = event;
        let dimension = event.dimension ?? '';
        const at = event.receivedAt ?? now;
        valid(Number.isSafeInteger(at) && at <= now + 60000 && at > now - 60 * DAY);
        const rank = ranks.get(unit + ':' + event.subject)!;
        if (event.discovery) {
          const hour = floor(now, HOUR);
          if (c.discovery?.hour !== hour) c.discovery = { hour, labels: [] };
          if (!c.discovery.labels.includes(dimension)) {
            if (c.discovery.labels.length < 8) c.discovery.labels.push(dimension);
            else dimension = 'other';
          }
        }
        const hour = floor(at, HOUR);
        const key = JSON.stringify([hour, unit, signal, dimension]);
        let row = pending.get(key);
        if (!row) {
          const old = this.get('series', key);
          if (!old && c.series >= (projection ? SERIES : SERIES - 60000)) {
            if (!full) this.kv.put('lost', floor(now, 60000));
            c.refused++;
            full = true;
            continue;
          }
          if (!old) c.series++;
          row = old
            ? (JSON.parse(old) as Summary)
            : { signal, unit, hour, dimension, count: 0, total: 0, bins: Array(16).fill(0) };
          pending.set(key, row);
        }
        if (!event.discovery) {
          const group = groups.get(rank) ?? [];
          group.push(event);
          groups.set(rank, group);
        }
        if (!event.discovery)
          for (const { rule } of plans) {
            if (rule.signal !== signal || rule.unit !== unit) continue;
            const offset = rule.offsetMinutes * 60000;
            const day = floor(at + offset, DAY) - offset;
            const sampleKey = rule.id + ':' + day;
            if (!samples.has(sampleKey)) {
              const existing = this.sql
                .exec<{ data: string }>('SELECT data FROM samples WHERE metric=? AND day=?', rule.id, day)
                .toArray()[0];
              samples.set(sampleKey, {
                metric: rule.id,
                dirty: false,
                day,
                sample: existing ? JSON.parse(existing.data) : { ranks: [], overflow: false },
              });
            }
            const entry = samples.get(sampleKey)!;
            if (sampleDay(entry.sample, rank)) entry.dirty = true;
          }
        const bin = Math.min(15, Math.floor(Math.log2(1 + Math.abs(value))));
        row.bins[bin] = row.bins[bin]! + count;
        row.count += count;
        row.total += value * count;
        // Experiments keep their own history, and each policy revision is a new dimension.
        if (unit !== 'exposure') {
          const id = JSON.stringify([floor(at, DAY), signal, unit, dimension]);
          const trend = trends.get(id) ?? { count: 0, total: 0 };
          trends.set(id, { count: trend.count + count, total: trend.total + value * count });
        }
        c.accepted++;
      }
      for (const [rank, items] of groups) this.feature(items, rank, now, c);
      for (const { metric, day, sample, dirty } of samples.values())
        if (dirty)
          this.sql.exec('INSERT OR REPLACE INTO samples VALUES(?,?,?)', metric, day, JSON.stringify(sample));
      for (const [key, row] of pending) this.set('series', key, row.hour + 60 * DAY, JSON.stringify(row));
      for (const [id, { count, total }] of trends)
        this.sql.exec(
          'INSERT INTO trends VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET count=count+excluded.count, total=total+excluded.total',
          ...(JSON.parse(id) as [number, string, string, string]),
          count,
          total,
        );
      c.updated = now;
      this.kv.put('state', c);
      return !full;
    });
    if (result || this.kv.get<number>('alarmAt') === undefined) await this.wake();
    return result;
  }
  /** An evicted sample takes its counts back, so the table describes retained samples only. */
  private reach({ unit, day, source }: Feature, signals: string[], step: 1 | -1) {
    if (day === undefined || !source) return;
    for (const signal of signals)
      this.sql.exec(
        'INSERT INTO outcomes VALUES(?,?,?,?,?) ON CONFLICT DO UPDATE SET count=count+excluded.count',
        day,
        unit,
        source,
        signal,
        step,
      );
    if (step < 0)
      this.sql.exec('DELETE FROM outcomes WHERE day=? AND unit=? AND source=? AND count<=0', day, unit, source);
  }
  private feature(items: Observation[], rank: string, now: number, c: Counters) {
    const e = items.find((item) => item.start) ?? items[0]!;
    const week = floor(now, WEEK);
    const key = e.unit + ':' + rank;
    const old = this.get('features', key);
    let row: Feature | undefined = old ? (JSON.parse(old) as Feature) : undefined;
    if (row && now >= row.week + 5 * WEEK) return;
    if (!row && e.start) {
      const group = e.unit + ':' + week;
      const cohort = JSON.parse(this.get('cohorts', group) ?? '{"n":0,"size":0,"max":""}') as {
        n: number;
        size: number;
        max: string;
      };
      if (cohort.size < K && c.features >= 20000) return;
      const expires = week + 8 * WEEK;
      // Once overflow is established, rejected ranks cannot affect the estimate.
      if (cohort.n > K && rank >= cohort.max) return;
      cohort.n = Math.min(K + 1, cohort.n + 1);
      if (cohort.size < K || rank < cohort.max) {
        if (cohort.size === K) {
          const evicted = e.unit + ':' + cohort.max;
          const lost = JSON.parse(this.get('features', evicted) ?? '{}') as Feature;
          this.reach(lost, lost.reached ?? [], -1);
          this.preserve('features', evicted);
          this.sql.exec("DELETE FROM records WHERE kind='features' AND key=?", evicted);
        } else {
          cohort.size++;
          c.features++;
        }
        row = {
          unit: e.unit,
          week,
          source: '',
          counts: {},
          truncated: false,
          day: floor(now, DAY),
          reached: [],
        };
        if (cohort.n > K) {
          const largest = this.sql
            .exec<{ key: string }>(
              "SELECT key FROM records WHERE kind='features' AND expires=? AND key>=? AND key<? ORDER BY key DESC LIMIT 1",
              week + 5 * WEEK,
              e.unit + ':',
              e.unit + ';',
            )
            .toArray()[0];
          cohort.max = largest && largest.key > key ? largest.key.slice(e.unit.length + 1) : rank;
        } else if (rank > cohort.max) cohort.max = rank;
      }
      this.set('cohorts', group, expires, JSON.stringify({ ...cohort, week, unit: e.unit }));
    }
    if (!row) return;
    const known = row.source ? (row.reached?.length ?? 0) : 0;
    const followed = row.day !== undefined && now < row.day + FOLLOWED;
    for (const e of items) {
      if (followed && row.reached && row.reached.length < 256 && !row.reached.includes(e.signal))
        row.reached.push(e.signal);
      if (!row.source && e.source) row.source = e.source;
      const field = Math.floor((now - row.week) / WEEK) + ':' + e.signal;
      if (Object.hasOwn(row.counts, field) || Object.keys(row.counts).length < 64) {
        const n = (row.counts[field] ?? 0) + (e.count ?? 1);
        row.counts[field] = Math.min(65535, n);
        if (n > 65535) row.truncated = true;
      } else row.truncated = true;
    }
    if (row.reached) this.reach(row, row.reached.slice(known), 1);
    this.set('features', key, row.week + 5 * WEEK, JSON.stringify(row));
  }
  status(): MetricStatus {
    this.atomic(() => this.init());
    const { accepted, refused, updated, series, features } = this.counters();
    const first = this.sql
      .exec<{ k: string | null }>("SELECT min(key) k FROM records WHERE kind='hourly'")
      .one().k;
    return {
      accepted,
      refused,
      updated,
      rows: series,
      features,
      earliest: first ? Number(first) : null,
      capacity: SERIES,
    };
  }
  async page(id: string | null, cursor: number): Promise<ExportPage> {
    const result = this.atomic<ExportPage>(() => {
      this.init();
      valid(Number.isSafeInteger(cursor) && cursor >= 0);
      let snap = this.kv.get<Snapshot>('snapshot');
      if (id === null) {
        valid(cursor === 0);
        this.sql.exec('DELETE FROM before_image');
        const boundary = this.sql.exec<{ id: number }>('SELECT coalesce(max(id),0) id FROM records').one().id;
        snap = {
          id: crypto.randomUUID(),
          at: Date.now(),
          expires: Date.now() + 600000,
          changes: 0,
          boundary,
        };
        this.kv.put('snapshot', snap);
        this.kv.put('snapshotReport', this.frequencyReport());
      }
      invariant(
        snap && (id === null || id === snap.id) && Date.now() < snap.expires,
        'unavailable',
        'Expired snapshot',
      );
      const pageRows = this.sql.exec<{ id: number; kind: string; data: string }>(
        `
        SELECT r.id,r.kind,r.data FROM records r WHERE r.id>? AND r.id<=?
        AND NOT EXISTS (SELECT 1 FROM before_image b WHERE b.id=r.id)
        UNION ALL SELECT id,kind,data FROM before_image WHERE id>?
        ORDER BY id LIMIT 1025`,
        cursor,
        snap.boundary,
        cursor,
      );
      const records: { id: number; kind: string; data: string }[] = [];
      let next: number | null = null;
      let bytes = 0;
      for (const record of pageRows) {
        // Stored fields are restricted to ASCII. Charge twice the data length for JSON escaping.
        bytes += record.data.length * 2 + 64;
        if (records.length === 1024 || (records.length && bytes > 1024 * 1024)) {
          next = records.at(-1)!.id;
          break;
        }
        records.push(record);
      }
      const rows = records.map(({ kind, data }) => {
        if (kind === 'cohorts') {
          const { max, n, size, unit, week } = JSON.parse(data);
          const overflow = n > size;
          const estimated = overflow
            ? Math.max(size, ((size - 1) * 2 ** 48) / (parseInt(max.slice(0, 12), 16) + 1))
            : size;
          data = JSON.stringify({ size, unit, week, estimated, overflow, inclusion: size / estimated });
        }
        if (kind === 'features') data = weekly(data);
        return { table: kind === 'closed' ? 'features' : kind, data };
      });
      if (cursor === 0)
        for (const view of this.kv.get<object[]>('snapshotReport') ?? [])
          rows.push({ table: 'frequency', data: JSON.stringify(view) });
      return {
        cursor,
        version: 1,
        snapshot: snap.id,
        at: snap.at,
        rows,
        next,
      };
    });
    if (id === null) await this.wakeAt(result.at + 600000);
    return result;
  }
}
