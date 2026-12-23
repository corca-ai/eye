The [metrics export](../src/metrics.ts#MetricsService.metricExport) captures a consistent snapshot of behavioral aggregates for local analysis. Live experiment reports have a separate cursor and can reflect a different point in time.

## Snapshot lifetime

Start with `metricExport(null, 0)`. Pass each returned snapshot ID and next cursor until next is null. A page holds at most 1,024 stored rows within an estimated 1 MiB budget, plus frequency metadata. Only one ten-minute snapshot can exist per installation. Restart on expiry, replacement or invalidation after more than 4,096 distinct changes to protected rows.

[reportPage](../src/metrics.ts#MetricsService.reportPage) starts at `(0, 0)`. For live experiment data, pass `next.index` and `next.after` until `next` is null. Keep these records separate from the metric export stream. Exports exclude raw subjects, salts, receipts and queue contents. Restrict access to the resulting files.

## Parquet conversion

Write one [ExportPage](../src/metrics.ts#ExportPage) per line. With uv installed, choose a new output directory.

```sh
npx eye export snapshot.ndjson --out ./analysis
```

For a trusted HTTPS staff endpoint, supply its URL instead of the file and set `EYE_COOKIE` in the process environment. The [converter](../scripts/export.py) rejects incomplete streams and writes compressed Parquet plus a manifest of schemas, row counts and SHA-256 checksums. For series it computes weighted sums, counts and means at half-lives of 1, 7 and 28 days locally.
