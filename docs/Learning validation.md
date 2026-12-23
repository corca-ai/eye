Two deterministic suites test different parts of the learner. The stream harness combines local selection, in-memory SQLite, attribution and closure. The policy simulation isolates the allocation rule. Both use synthetic traffic.

## Event stream

Run from a checkout after installing dependencies. The optional environment variables write fresh results and the first fixed A/A run's delivery log outside version control.

```sh
npm run test:engine
EYE_STREAM_REPORT=/tmp/eye-engine-stream-results.json \
EYE_STREAM_LOG=/tmp/eye-web-stream.ndjson npm run test:engine
```

The [stream generator](https://github.com/corca-ai/eye/blob/main/test/helpers/engine-stream.ts) emits three exposures per visit, sometimes followed by login, cross-device purchases, refunds and logout. It uses a ten-minute observation, one-minute grace, one-hour attribution window and half-life, and twelve-hour learning half-life. Unordered scenarios simulate about 3% duplicate delivery and about 2% longer delays of 10–90 seconds. The harness injects internal batches directly, bypassing the external 15-second submission window.

The [six checks](https://github.com/corca-ai/eye/blob/main/test/core/engine-stream.test.ts) use the following gates.

| Scenario | Required result |
| --- | --- |
| Fixed A/A, eight seeds | B receives between 47% and 53%. Absolute purchase and reward z-scores stay below 3.29. |
| Adaptive A/A, eight seeds | Mean B share falls between 35% and 65%. Individual runs can skew. |
| Known winner | Mean late winner share exceeds 65%. Refunds and zero samples both occur. |
| Winner reversal | The current winner averages over 65% in each comparison interval. |
| Ordered replay | Sample rewards agree with the independent cohort reducer and survive changes in chunking and redelivery. |
| Unit conversion | Scaling rewards and rewardScale together by 1,000 preserves selections and rescaled rewards. |

The NDJSON log preserves order and duplicates as `{ siteId, receivedAt, event }`. The JSON report requires all six results. Check the process exit status before trusting a file left by an earlier run. [Historical stream results](https://github.com/corca-ai/eye/blob/490eaabd193afcebef5eb69635f9197166142abd/docs/engine-stream-results.json) used a previous event mix.

## Policy simulation

```sh
EYE_POLICY_REPORT=/tmp/eye-policy-simulation.json npm run test:core -- test/core/policy-simulation.test.ts
```

The [paired simulation](https://github.com/corca-ai/eye/blob/main/test/core/policy-simulation.test.ts) compares the current policy with a frozen baseline over 32 seeds per scenario. The expected fraction divides the sum of selected arms' expected rewards by the sum from always choosing the best arm.

Sparse traffic and a poor newcomer must improve that fraction by more than five percentage points. All scenarios must lose less than ten points against baseline. Late best-arm share must exceed 65% except for rare jackpots. [Earlier policy results](https://github.com/corca-ai/eye/blob/490eaabd193afcebef5eb69635f9197166142abd/docs/policy-simulation-results.json) preserve the measured comparisons.

## Interpretation

These are engineering regression thresholds. The fixed A/A check assumes independent visits and a fixed horizon. It does not correct for repeated users, multiple testing or early stopping. The tests cannot establish production uplift, delivery loss, network latency or Cloudflare cost.
