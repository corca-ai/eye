The [MetricsService](../src/metrics.ts#MetricsService) binding collects behavioral counters and host measurements and exports snapshots for offline analysis. The [Worker configuration](../templates/wrangler.json) binds METRICS separately from experiment state. [Offline analysis](<Offline analysis.md>) covers consistent snapshots and Parquet conversion. The host checks consent, validates inputs and authorizes staff access to reports and exports. Never forward arbitrary browser RPC payloads.

## Counters and admission

[createMetricBuffer](../src/metrics.ts#createMetricBuffer) from `@eye/workers/metrics` accumulates positive increments per tab. It flushes after 30 seconds by default or at 32 keys. Flush on hide and stop the buffer when identity changes. The host supplies unit, subject and allowed dimensions. Keep content and identifiers out of dimensions.

Submit 1–100 items to [observe](../src/runtime/metrics.ts#MetricStore.observe) with `{ id, events }`. The server stamps receipt time and hashes subjects with an installation salt. Use a stable batch ID for retries within two minutes. **False can mean a duplicate, rate refusal or partial admission at the series limit.** A fresh ID could double-count accepted items.

Each observation defaults to count 1 and value 1 per occurrence. Counts range from 1 to 65,535. Absolute value is limited to 10¹². The histogram bin is `min(15, floor(log2(1 + abs(value))))`.

- Hourly series retain 60 days, capped at 204,000 cells. The final 60,000 cells are reserved for Queue projections. The per-minute limit is 20,000 items with the last 4,000 reserved for projections.
- `metricStatus()` reports retained series, sampled feature rows, admitted items and refusals. Only the first overloaded batch per minute contributes to the rate refusal count. Duplicates and losses before ingestion are excluded.
- `discovery: true` bounds uncontrolled labels on a fixed signal. Per installation the first eight distinct dimensions in a processing hour survive. Later unseen values share the reserved `other` label. This favors early arrivals. Discovery items skip individual samples and frequency rules.

## Experiment projections

The [Queue consumer](../src/runtime/service.ts#EyeWorker.queue) projects compatible, newly accepted facts after learning commits. Delivery is best effort. Goals require a signal-compatible ID and a value within the metric range. A projected goal can update existing samples and frequency counts without recruiting a new sample.

Policy exposures use signal `exposure` with probability as value. Authorized defaults use `default_count` with value 1. Their dimension joins experiment, generation, arm, allocation and revision with colons. Percent signs and colons inside IDs become `%25` and `%3A`. Defaults use the authority revision. Unsupported dimensions are skipped. [Experiment collection](<Collection and errors.md>) has an independent admission budget.

## Sampling and frequency

Set `start: true` only on explicit eligibility observations. Supply `source: 'unknown'` when acquisition is unknown. A source requires start and cannot accompany discovery. The first nonempty source fills the sample label.

[MetricStore](../src/runtime/metrics.ts#MetricStore) samples up to 512 low hash ranks per unit and epoch week. The first week is partial. Feature rows expire five weeks from the cohort boundary. Cohort statistics expire after eight weeks. Each sampled unit holds at most 64 week-and-signal counters. Counts saturate at 65,535. Inspect `truncated` for overflow. A global 20,000-row cap limits recruitment. Estimates describe admitted candidates only.

[configureFrequency](../src/metrics.ts#MetricsService.configureFrequency) replaces up to 16 calendar-day rules. Each [rule](../src/analytics/rolling.ts#validateRules) spans 1–28 days at a fixed UTC offset. Configure before collection because changes reset affected day samples. `frequencyReport` returns observed or estimated counts, sample size and completeness. Missing input remains missing.

## Host measurements

[measure](../src/runtime/metrics.ts#MetricStore.measure) accepts 1–24 completed UTC hours per request. A newer revision replaces the whole hour. Identical retries are idempotent, older revisions are ignored and conflicting values at the same revision fail. List levels explicitly. [Daily aggregation](../src/metrics.ts#dailyMeasurements) takes the latest observed level and sums flows. Missing keys stay absent.

[metricRange](../src/metrics.ts#MetricsService.metricRange) reads up to 61 days of hours or 1,096 daily summaries in one call. Metric names appear once and each row lists values in that order. A missing metric is null and a missing period has no row. Daily rows report how many hours they cover.

[importDays](../src/metrics.ts#MetricsService.importDays) backfills days that have left the measurement window. A stored day changes only when the import covers more hours. Compare the stored summary with the source after importing.

## Daily trends

[metricTrends](../src/metrics.ts#MetricsService.metricTrends) reads observed signals as daily counts and value sums per unit and dimension, for up to 32 signals and 1,096 UTC days. Every admitted observation updates its hourly series and its day together, so trends outlive the 60-day hourly series. Experiment exposures are left out because experiments keep their own history. `since` is the first collected day: earlier days are unknown and a missing later day had no observation. A query over 50,000 rows fails instead of returning part of the answer. Trends are not part of the metric export.

## Outcomes by source

[metricOutcomes](../src/metrics.ts#MetricsService.metricOutcomes) counts how many sampled subjects of one unit reached each signal, grouped by their source and the UTC day they started. A subject counts once per signal, only within 28 days of starting, so every subject is followed equally long and a signal's count never exceeds the number of starts. Counts for the latest 28 days can still grow. Read the start signal in the same query as the denominator.

The table holds counts without subject identifiers for 1,096 days. An evicted sample takes its counts back. When a week overflows its 512 samples, the counts describe the sample rather than everyone. Samples started before this table existed are not counted. A source names where a subject came from, so keep it coarse enough that it cannot single a person out. The host decides which rare sources to combine when it displays them. Closed and exported samples keep their source but only the week they started.

## Reading hours

`metricHours(from, to)` reads up to 24 hours at once. Hourly records expire 60 days after their UTC day ends. Daily summaries expire 1,096 days after that day starts. Check these periods against the host retention policy.
