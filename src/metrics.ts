/** A host-defined period, already measured by its authority. Missing keys stay absent. */
export interface Measurement {
  hour: number;
  revision: number;
  values: Record<string, number>;
  levels: string[];
}
/** One UTC day already summarized by its authority. `hours` counts the hours it covers. */
export interface MetricDay {
  day: number;
  hours: number;
  values: Record<string, number>;
}
export interface MetricRangeQuery {
  resolution: 'hour' | 'day';
  /** Inclusive start, aligned to the resolution in UTC. */
  from: number;
  /** Exclusive end, aligned to the resolution in UTC. */
  to: number;
}
/** Names appear once. `values` follow `keys`, and a metric missing from a row is null. */
export interface MetricRange {
  keys: string[];
  rows: { at: number; hours: number; revision: number | null; values: (number | null)[] }[];
}
export interface TrendQuery {
  /** Inclusive first UTC day. */
  from: number;
  /** Exclusive end, aligned to a UTC day. */
  to: number;
  /** 1–32 signal names. */
  signals: string[];
}
export interface MetricTrends {
  /** First UTC day with any collected observation. Earlier days are unknown, not zero. */
  since: number | null;
  series: {
    signal: string;
    unit: string;
    dimension: string;
    /** Days without an observation are absent. */
    points: { day: number; count: number; total: number }[];
  }[];
}
export interface OutcomeQuery extends TrendQuery {
  unit: string;
}
/** How many sampled subjects from each source reached a signal, by the day they started. */
export interface MetricOutcomes {
  /** First day with a sampled start. Earlier days are unknown, not zero. */
  since: number | null;
  series: { source: string; signal: string; points: { day: number; count: number }[] }[];
}
export interface Observation {
  signal: string;
  unit: string;
  /** Transient input to keyed hashing, never an exported dimension. */
  subject: string;
  count?: number;
  value?: number;
  dimension?: string;
  /** First nonempty acquisition label wins, even if another signal arrived first. */
  source?: string;
  /** Bound untrusted dimensions. Discovery observations never enter individual samples. */
  discovery?: boolean;
  /** Register this unit once in a new cohort. */
  start?: boolean;
}
export interface MetricBatch {
  id: string;
  events: Observation[];
}
export interface MetricStatus {
  accepted: number;
  refused: number;
  updated: number | null;
  earliest: number | null;
  rows: number;
  features: number;
  capacity: number;
}
export interface ExportPage {
  cursor: number;
  version: 1;
  snapshot: string;
  at: number;
  rows: { table: string; data: string }[];
  next: number | null;
}
export interface FrequencyRule {
  id: string;
  unit: string;
  signal: string;
  windowDays: number;
  minimumDays: number;
  offsetMinutes: number;
}
export interface MetricsService {
  configureFrequency(rules: FrequencyRule[]): Promise<void>;
  frequencyReport(): Promise<
    {
      id: string;
      exact: boolean;
      sampleSize: number;
      estimate: number;
      population: number;
      qualifying: number;
      complete: boolean;
    }[]
  >;
  observe(batch: MetricBatch): Promise<boolean>;
  measure(rows: Measurement[]): Promise<number>;
  reportPage(
    index: number,
    after: number,
  ): Promise<{ records: ExportPage['rows']; next: { index: number; after: number } | null }>;
  metricStatus(): Promise<MetricStatus>;
  metricExport(snapshot: string | null, cursor: number): Promise<ExportPage>;
  metricHours(from: number, to: number): Promise<Measurement[]>;
  /** Up to 61 days of hours or 1,096 daily summaries. Missing periods have no row. */
  metricRange(query: MetricRangeQuery): Promise<MetricRange>;
  /** Daily counts and value sums of observed signals for up to 1,096 days, without experiment exposures. */
  metricTrends(query: TrendQuery): Promise<MetricTrends>;
  /** Sampled subjects per source that reached each signal within 28 days of starting. */
  metricOutcomes(query: OutcomeQuery): Promise<MetricOutcomes>;
  /** Backfill 1–100 days that `measure` no longer accepts. Only wider hour coverage replaces a stored day. */
  importDays(days: MetricDay[]): Promise<number>;
}

/** One in-memory accumulator per tab. No interval, durable receipts or per-input fetch. */
export function createMetricBuffer(
  send: (counts: Record<string, number>, id: string) => Promise<void>,
  delay = 30_000,
) {
  let counts = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sending: Promise<void> | undefined;
  let flushPending = false;
  let stopped = false;
  function schedule() {
    if (timer === undefined && !stopped) timer = setTimeout(() => void flush(), delay);
  }
  function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    if (counts.size && !stopped) flushPending = true;
    if (sending) return sending;
    if (!flushPending) return Promise.resolve();
    sending = Promise.resolve().then(drain);
    return sending;
  }
  async function drain() {
    try {
      while (flushPending && !stopped) {
        flushPending = false;
        clearTimeout(timer);
        timer = undefined;
        const packet = counts;
        counts = new Map();
        try {
          await send(Object.fromEntries(packet), crypto.randomUUID());
        } catch {
          /* Never retry into another identity. */
        }
      }
    } finally {
      sending = undefined;
      if (counts.size) schedule();
    }
  }
  return {
    add(signal: string, amount = 1) {
      if (stopped || !/^[a-z][a-z0-9_]{0,47}$/.test(signal) || !Number.isSafeInteger(amount) || amount < 1)
        return;
      if (!counts.has(signal) && counts.size >= 32) return;
      counts.set(signal, Math.min(65535, (counts.get(signal) ?? 0) + amount));
      if (counts.size >= 32) void flush();
      else schedule();
    },
    flush,
    stop() {
      stopped = true;
      counts.clear();
      clearTimeout(timer);
    },
  };
}

/** Combine only compatible time buckets. Levels use the last observed value. */
export function dailyMeasurements(hours: readonly Measurement[]) {
  const days = new Map<number, Record<string, number>>();
  for (const row of [...hours].sort((a, b) => a.hour - b.hour)) {
    const day = Math.floor(row.hour / 86400000) * 86400000;
    const values = days.get(day) ?? (Object.create(null) as Record<string, number>);
    for (const [key, value] of Object.entries(row.values))
      values[key] = row.levels.includes(key) ? value : (values[key] ?? 0) + value;
    days.set(day, values);
  }
  return days;
}
