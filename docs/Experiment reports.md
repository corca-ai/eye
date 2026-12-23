The [reporting API](../src/analytics/summaries.ts#SummariesAPI) reads durable aggregates from SiteControl. Choose the time basis before comparing totals. All timestamps are Unix milliseconds and ranges include the start and exclude the end.

## Time bases

| Question | Method | Time basis |
| --- | --- | --- |
| What did an experiment receive? | `dashboard` | Assignment, exposure, attributed goal or observation start |
| What did the site collect in a finalized hour? | `hours` and `series` | First server receipt |
| What did selected goals or completed observations earn? | `configure`, `status` and `query` | Goal occurrence or observation start |

## Experiment dashboard

The [dashboard query](../src/runtime/dashboard.ts#Dashboard.query) accepts an experiment ID and 2–257 strictly increasing whole-minute boundaries spanning at most 59 days and ending no later than now. Use local midnight boundaries for local days, including daylight-saving transitions.

The [experiment example](../examples/host.ts#compareArms) requests a week of data. The [dashboard result](../src/analytics/dashboard.ts#DashboardReport) separates four kinds of evidence.

- `traffic` counts unique exposures by occurrence time and assignments seen through those exposures by assignment time. A decision alone cannot populate traffic.
- `rewards` groups credited goals by occurrence bucket, arm, generation and goal. Open observations can already have rewards.
- `learning` combines completed samples across the requested range by arm and generation, using observation start time. Zero-reward samples count.
- `policies` preserves publication times and arm scores. The probability applies to new selections.

[Attribution](<Reward attribution.md>) follows processing order. The dashboard reads only the covered part of the requested range. Treat time before `meta.coverageFrom` as unknown. `lastProcessedAt` records processing activity. Diagnostics are cumulative across the installation.

Coverage starts at a whole minute and moves forward with the 60-day horizon or eviction above 500,000 stored buckets. Narrow the range if the response exceeds 50,000 grouped cells, 5,000 policy publications or 50,000 policy cells.

## Finalized goal hours

Call `hours()` for the readable bounds. The [hourly store](../src/runtime/hourly-goals.ts#HourlyGoals) starts at the first whole UTC hour at or after initialization. The hour from 13:00 to 14:00 UTC becomes immutable at 14:10. A Queue retry keeps first receipt time, but a goal processed after finalization is permanently missing from that hour.

```ts
const summaries = eye.analytics.summaries;
const { coverageFrom, finalizedBefore: to } = await summaries.hours();
const from = Math.max(coverageFrom, to - 24 * 3_600_000);
if (from < to) {
  const { rows } = await summaries.series({ from, to, goalId: 'purchase' });
  console.log(rows);
}
```

Omit `goalId` for all goals. Rows contain `bucketStart`, `goalId`, `events` and signed `totalValue`. Empty buckets are omitted. Use whole UTC hours within finalized coverage, at most 59 days. A coverage gap or more than 50,000 result rows fails with `unavailable`. Collection is automatic and independent of optional summaries.

## Optional summaries

Enable frequently queried targets in one [configuration call](../src/analytics/summaries.ts#SummariesAPI.configure). **Changing the list resets every optional summary.** An identical retry preserves existing buckets. The combined limit is 32 goal and experiment IDs.

```ts
await eye.analytics.summaries.configure({
  goalIds: ['purchase'], experimentIds: ['checkout'],
});
```

This query runs only when the last 24 completed hours fall within coverage.

```ts
const status = await eye.analytics.summaries.status();
const hour = 3_600_000;
const to = Math.floor(Date.now() / hour) * hour;
const from = to - 24 * hour;
if (status.state === 'collecting' && status.coverageFrom !== null && from >= status.coverageFrom) {
  const report = await eye.analytics.summaries.query({
    kind: 'learning', experimentId: 'checkout', from, to,
  });
  console.log(report.rows);
}
```

The [purchase summary example](../examples/summary-dashboard.ts#purchaseDashboard) checks coverage before requesting a single goal. For goal totals use `{ kind: 'goals', goalId: 'purchase', from, to }`. Use completed UTC hours, at most 59 days within coverage. An unconfigured target or missing coverage fails with `unavailable`. An empty covered range returns no rows. Late processing can change earlier buckets.

Learning rows separate arm, generation and observation duration. They include both default and policy assignments. Combine totals and counts before computing a mean. An unrepresentable sum or mean fails with `numeric_range`.

At 50,000 stored rows the system first attempts bounded expiration cleanup. If capacity still prevents insertion, `capacity_exceeded` stops optional collection and queries while learning continues. Disable with two empty lists and reconfigure to start new coverage.
