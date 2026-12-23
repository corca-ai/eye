/** Explicitly enabled summaries. Collection starts prospectively with no backfill. */
export interface SummaryConfig {
  /** At most 32 IDs across both lists. Empty lists disable collection. */
  goalIds: string[];
  experimentIds: string[];
}
/** Collection configuration and status. A capacity failure stops summary queries while learning continues. */
export interface SummaryStatus {
  config: SummaryConfig;
  state: 'disabled' | 'collecting' | 'capacity_exceeded';
  /** First covered UTC hour in Unix ms, based on goal occurrence or observation start. */
  coverageFrom: number | null;
  bucketMs: number;
}
/** One configured goal or experiment. No attribute filters or cohort breakdown. */
export type SummaryTarget = { kind: 'goals'; goalId: string } | { kind: 'learning'; experimentId: string };
/** Whole UTC hours in [from, to), Unix ms. Limit to 59 covered days and exclude the current hour. */
export type SummaryQuery = { from: number; to: number } & SummaryTarget;
/** Count accepted goals or completed samples. Total is the unweighted sum and mean is total/count. Empty groups are omitted. */
export type SummaryRow = { count: number; total: number; mean: number } & (
  { kind: 'goals'; goalId: string } |
  { kind: 'learning'; experimentId: string; armId: string; generation: number; observationWindowMs: number }
);
/** Point-in-time aggregates. Later processing and sample closures can change earlier buckets. */
export interface SummaryReport {
  rows: SummaryRow[];
  meta: {
    basis: 'durable_local'; from: number; to: number; coverageFrom: number; bucketMs: number;
    /** Read time in Unix ms. This gives no guarantee of ingestion completeness. */
    queriedAt: number;
  };
}
/** Read durable aggregates. Missing coverage never triggers a raw event scan. */
export interface SummariesAPI {
  /** All-goal experiment dashboard from processing-order durable materializations. No raw query or backfill. */
  dashboard(query: import('./dashboard.js').DashboardQuery): Promise<import('./dashboard.js').DashboardReport>;
  /** Automatic receipt-hour coverage and immutable cutoff; no configure call needed. Returns status, not totals. */
  hours(): Promise<import('./hourly-goals.js').HourlyGoalStatus>;
  /** Read immutable receipt-hour goal totals within coverage, on whole UTC hours, at most 59 days. */
  series(query: import('./hourly-goals.js').HourlyGoalQuery): Promise<import('./hourly-goals.js').HourlyGoalReport>;
  /** Administrative operation. Changing the list resets all optional summaries. Identical retries preserve them.
   * After capacity_exceeded, disable collection with empty lists before reconfiguring. */
  configure(config: SummaryConfig): Promise<SummaryStatus>;
  /** Read active targets and coverage without starting collection. */
  status(): Promise<SummaryStatus>;
  /** Query completed UTC hours. Invalid ranges fail with invalid_input and missing coverage with unavailable. */
  query(query: SummaryQuery): Promise<SummaryReport>;
}
