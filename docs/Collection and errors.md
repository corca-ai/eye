A [Submission](../src/client.ts#Submission) reports local admission. Queue delivery, attribution and policy publication happen later. Track admission and asynchronous errors separately to locate loss.

## Success boundaries

| Operation | What success establishes | Failure handling |
| --- | --- | --- |
| Server `goal` or assigned `expose` | Locally validated and queued | Inspect the return value and monitor `onError` for delivery failures. The request wrapper also reports refusals to the hook. |
| Server `flush()` | Pending sends reached the Queue | Handle rejection. The SDK does not automatically replay failed sends. |
| Browser `expose()` | The handle was accepted locally, now or previously | An unaccepted fallback, expired or disposed handle returns false. |
| Browser `flush()` | Bounded attempts finished | Check `onError` for loss, even on resolution. |
| Administration, reports and server preparation | The requested result is available | Handle rejected promises. Browser preparation can report individual failures in a snapshot. |

## Submission window

Use Unix milliseconds. Both SDK and collection server reject future events and submissions older than 15 seconds. On retry preserve `eventId`, `occurredAt`, subject and payload. Omitted ID and time default to a UUID and current time. Assign both explicitly for retryable events.

The server stamps first receipt. Queue retries preserve it. A valid receipt does not extend the [learning deadline](<Reward attribution.md#observation-window>). There is no historical replay for late external events.

## Budgets

[CollectionLimits](../src/collection-limits.ts#CollectionLimits) defines the server SDK defaults. One instance admits 1,000 events and 1,000,000 estimated bytes over its lifetime. Count UTF-8 JSON plus 200 bytes per event. Up to 480,000 estimated bytes can be queued or in flight. Completing a send, successfully or otherwise, releases only the pending budget.

Each event is limited to 100,000 bytes. Legacy attributes and userAttributes each allow 256 top-level keys and strings of up to 100,000 UTF-16 code units by default. The Worker strips descriptive attributes before learning. Attribute violations yield `invalid_input`. Budget exhaustion yields `unavailable` without sampling previously accepted events.

The SDK batches across microtasks, starts delivery on the next event-loop turn and uses `waitUntil`. A full batch or explicit flush starts sending sooner. Batches are limited to 100 events and 240,000 bytes.

The Worker separately budgets 10,000 events and 10 MB per installation per minute, reserving 20% for packets without exposures. [SiteControl](../src/runtime/site.ts#SiteControl.reserveLearning) also refuses new reservations above 4 billion SQLite bytes. A rejected mixed packet may already have submitted identity changes and goals in their original order. Preserve IDs on retry.

## Diagnosis

| Symptom | Check |
| --- | --- |
| Persistent `unavailable` decisions | Decision secret, cache age, refresh failures and session writes |
| `no_active_arm` | Registration, experiment state, active arms and [policy refresh](<Policy cache.md>) |
| Goals but no learning average | Actual exposure, attribution window, observation end and processing time |
| Missing dashboard history | Installation binding, coverage start and Queue lag |
| Failed hourly query | Whole UTC hours, finalized cutoff, range and row limit |

Branch on stable [error codes](../src/core/errors.ts#ErrorCode) when available. Transport errors can lack a code and RPC errors can lose their prototype. Treat messages as diagnostics.
