`decide()` uses a local [DecisionCache](../src/decisions.ts#DecisionCache) and signed user context. It can await local signature verification without waiting for a policy RPC. Share an isolate cache per service binding. Keep identity and assignments in the host session.

## Freshness

| Cache entry | Decision and refresh |
| --- | --- |
| Fresh policy | Select locally, even without a prior token. |
| Stale but usable policy | Select locally and recheck in the background. |
| Empty or expired entry | Return `unavailable` and start background preparation when configured. |
| Confirmed missing experiment | Cache the absence and return `no_active_arm`. A prepared result has a null policy. |
| Inactive experiment or no active arms | Return `no_active_arm`. |

The default refresh interval is 15 minutes from the last successful check. Maximum age is six hours from original publication. Rechecking an unchanged policy preserves publication and learning times. Missing entries use the same timing rules from confirmation.

With a custom `maxAgeMs` and no `freshMs`, the [refresh interval](../src/policy-timing.ts#policyFreshMs) is the smaller of 15 minutes and half the maximum age, with a one-millisecond minimum. An explicit `freshMs` must fit within `maxAgeMs`.

## Explicit preparation

`prepare({ subject, experimentId })` reuses a usable entry, refreshes stale data in the background and waits on a miss or expiration. Set `forceRefresh: true` to bypass the cache. Concurrent ordinary preparations share an in-flight lookup. Forced lookups run independently. A missing experiment can remain absent until rechecked.

`reuseUntil` limits when the decision can be applied. Signed context can outlive this deadline. Preserve context to continue a hold or observation across requests. A changed assignment or first exposure triggers `onPrepared` after signing. Repeated exposures within a sample need no new token.

## Operations

A cached policy can remain usable during a remote outage or after a pause. For an immediate stop, gate selection, application and exposure in the host. A shorter refresh interval and maximum age reduce propagation delays at the cost of extra lookups.

Use `onDecision` to compare missed participation by region, authentication status and visit type. Use `onError` for refresh, persistence and delivery failures. Check losses by arm. [Default arms](<Default arms.md>) have separate authority and signed state.
