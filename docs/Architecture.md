The host SDK selects locally. A private [EyeWorker](../src/runtime/service.ts#EyeWorker.ingest) admits events and sends them through a Queue. Each installation has two SQLite-backed Durable Objects. SiteControl owns experiment state and learning. MetricStore owns [behavioral metrics](<Behavioral metrics.md>).

## Request and collection paths

A host isolate shares a [policy cache](<Policy cache.md>) per service binding. The host stores signed user context in its own sessions or cookies. Within a request the SDK tracks restoration, signing and host persistence separately per experiment. Slow storage cannot block a later signature. A late restore cannot overwrite newer state.

The SDK schedules delivery through `waitUntil`. The Worker timestamps and validates external events, strips legacy attributes and [packs learning fields](../src/runtime/queue-batch.ts#packIngestion). Repeated settings can share a dictionary when this reduces the message count. [Collection and errors](<Collection and errors.md>) covers limits and partial submission.

The [consumer](../src/runtime/service.ts#EyeWorker.queue) unpacks messages, orders valid events within the delivery batch and submits chunks of up to 100. A transient failure marks affected messages for retry. The template directs exhausted retries to the dead-letter queue. Projection of committed facts to MetricStore is best effort. A metrics failure cannot roll back learning or force Queue redelivery.

## SQLite transaction boundary

[SiteControl](../src/runtime/site.ts#SiteControl.consumeLearning) serializes identity changes, goal deduplication and [reward attribution](<Reward attribution.md>) across experiments in one installation. [ExperimentState](../src/runtime/experiment-state.ts#ExperimentState) reads and writes experiment definitions and statistics inside that boundary. Monitor CPU, storage, alarm delay and contention on busy installations.

- A transaction caches current definitions and pending changes. Later events in the same batch see earlier identity moves and reward updates. Rollback discards this state.
- The learner stores the latest exposure reference per identity and experiment. A [sample definition](../src/core/sample-context.ts#sampleDefinition) preserves the assignment, start time and attribution horizon. Unknown experiment, arm or generation references are refused individually.
- Each [closure](../src/runtime/incremental.ts#IncrementalLearning.close) processes up to 500 samples. Removing the sample, updating arm statistics and writing the dashboard and enabled summaries share one transaction. A storage failure rolls them all back. Retrying cannot reapply a committed closure.

Alarms coalesce ordinary closure and expiration work at minute boundaries. Overdue work continues in bounded pages. Scheduling delays do not extend reward eligibility. An idle installation does not poll just because an experiment exists.

## Learning generations

A [settings change](../src/runtime/experiment-state.ts#ExperimentState.updateSettings) increments `revision`. A new publication increments `sequence`. A learning generation groups compatible evidence. Reapplying identical settings changes neither revision nor generation.

| Change | Effect on evidence |
| --- | --- |
| Exploration floor, bonus multiplier, reward scale, bootstrap share or quota | Keep the current generation |
| Arm addition, pause or resume | Keep evidence for existing arms |
| Observation or attribution window, either half-life, or minimum hold | Start one new generation, even for a mixed patch |

Existing assignments finish under their original settings. Closing an old generation leaves the current policy clean. New evidence in the current generation or a changed revision forces recomputation on the next publication request. Otherwise [policy reuse](../src/runtime/experiment-state.ts#ExperimentState.cachedPolicy) is limited by the shortest of an hour, one eighth of the learning half-life and the caller's maximum age. `statsAsOf` describes applied evidence and can lag publication.

## Storage horizon

Historical maxima for the observation window, attribution window and grace period must sum to less than 60 days minus one hour. Grace is fixed at one minute for new observations. A higher historical bound remains in force. Shortening current settings cannot lower past maxima.

Deduplication, identity and exposure metadata expire on the 60-day event horizon. Cleanup proceeds in pages. Closed samples give way to aggregate statistics. [Experiment reports](<Experiment reports.md>) describes coverage limits and which series can still change.
