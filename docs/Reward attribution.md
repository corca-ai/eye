Every experiment in an installation shares the same registered goals. The [incremental learner](../src/runtime/incremental.ts#IncrementalLearning.accept) divides each goal among eligible experiments, then applies time decay and observation eligibility separately.

## Identity and ordering

A cid identifies a browser. An authenticated uid takes precedence. The first login links the preceding anonymous segment's latest exposures to the uid. A later goal on another device with that uid can receive credit. Holds still depend on each device's stored state, so arm choices can differ.

An explicit logout starts a new anonymous segment. Confirming an already anonymous state preserves the segment. A direct account switch never transfers one account's references to the other.

The Queue consumer orders a batch by occurrence time and then event ID. Across batches, an older exposure or identity change cannot rewind newer state. When the latest known exposure follows a goal, the learner cannot reconstruct the previous exposure. Out-of-order delivery can change both the selected arm and the number of experiments sharing credit. The `learning_approximation` counters diagnose these cases without bounding the reward error.

## Sharing a goal

The host supplies finite values in a common unit, including zero and negative refunds. Registration and pause status are evaluated at occurrence. Site-level goal totals count a deduplicated accepted event once, independently of experiment attribution.

1. Take the last actual exposure for each experiment under the goal's identity. Keep exposures that precede the goal in event order and are within their attribution window, including its endpoint.
2. Divide the goal value equally across those experiments. A closed observation can still be in this denominator.
3. For each eligible open sample, multiply its share by `2 ** (-elapsedMs / attributionHalfLifeMs)`. Elapsed time starts at that experiment's latest exposure. Unused shares stay unallocated.

For a purchase worth 100 shared by two experiments, each starts with 50. If one attribution half-life has passed for the first experiment, it receives 25. Closing the other experiment's sample does not increase that 25.

## Observation window

The first actual exposure starts a sample. Repeated exposures can refresh attribution without moving the end of the observation. A goal must occur in `[start, end)` and be processed before the [closing deadline](../src/core/sample-context.ts#observationCloseAt), one minute after the end. A Queue delay can miss that deadline even if the server received the goal in time.

[Normal reassignment](../src/core/local-assignment.ts#selectLocal) waits for both the minimum hold and observation end. If the hold continues, a later exposure can start another sample on the same arm. An identity change or arm deactivation can force an earlier switch. Existing samples retain their original deadlines and close with zero if they earned nothing. Published rewards are never retroactively corrected.

## Adaptive selection

[Policy evaluation](../src/core/policy.ts#evaluateUnreservedPolicy) discounts completed evidence using the learning half-life, independently of attribution decay. Scores include an uncertainty bonus. Each active arm has a minimum probability of `explorationFloor / activeArmCount` for new selections.

An arm with decayed weight below `bootstrapQuota` is cold. When warm arms exist, `bootstrapShare` caps the cold group's share subject to exploration floors. Protected exploration declines as evidence grows. When all arms are cold, the largest weight divided by the quota determines how far the distribution moves from uniform toward score-based selection.

Crossing the quota can change probabilities abruptly. Holds and default choices also affect actual traffic. Comparing observed arm means alone cannot establish causal uplift. The production policy is adaptive. Fixed 50:50 selection appears in the validation harness.
