These studies explain earlier performance decisions. The linked records are pinned to the last project revision before the documentation rewrite. They include older storage paths and local measurement conditions. Current [experiment reports](<Experiment reports.md>) read SQLite aggregates.

## Storage and queries

- [Query structure](https://github.com/corca-ai/eye/blob/6ca929a211b2c752457ee6d0bbaae672930633d3/docs/QUERY-STRUCTURE.md) compares range selection and joins by identity against earlier SQL.
- [Query sweeps](https://github.com/corca-ai/eye/blob/6ca929a211b2c752457ee6d0bbaae672930633d3/docs/QUERY-SWEEPS.md) derives identity intervals, event presence and competing experiment counts using ordered scans.
- [Normalization and packing](https://github.com/corca-ai/eye/blob/6ca929a211b2c752457ee6d0bbaae672930633d3/docs/NORMALIZATION-PACK.md) evaluates shared filters and message-local settings dictionaries.
- [Compact state](https://github.com/corca-ai/eye/blob/6ca929a211b2c752457ee6d0bbaae672930633d3/docs/STATE-OPTIMIZATION.md) covers combining writes and caching successful dictionary entries.
- [Incremental cost](https://github.com/corca-ai/eye/blob/6ca929a211b2c752457ee6d0bbaae672930633d3/docs/INCREMENTAL-COST.md) measures narrower state reads, alarm scheduling and optional rollups. Returned JSON bytes are a proxy for work and cannot predict billed storage reads.

## SDK and policy

- [SDK measurements](https://github.com/corca-ai/eye/blob/6ca929a211b2c752457ee6d0bbaae672930633d3/docs/PERFORMANCE-SDK.md) compare signature reuse, policy lookup sharing and event batching.
- [Request budgets](https://github.com/corca-ai/eye/blob/6ca929a211b2c752457ee6d0bbaae672930633d3/docs/REQUEST-PERFORMANCE.md) measure local submission overhead and rejection under saturation.
- [Policy score crossings](https://github.com/corca-ai/eye/blob/6ca929a211b2c752457ee6d0bbaae672930633d3/docs/POLICY-TIME.md) explores predicting when arm rankings change under decay. Threshold crossings and numerical edge cases complicate this optimization. The runtime reevaluates on publication.
