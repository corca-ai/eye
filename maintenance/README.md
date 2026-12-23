The [retention job](retention.py) serves legacy installations that stored raw events in an R2 Iceberg Catalog. The current Worker template uses SQLite and creates no Catalog.

## Validation and deletion

Run from the repository root. For an installed package replace both maintenance paths with `node_modules/@eye/workers/maintenance`. Supply `EYE_CATALOG_TOKEN` through the runner's secret store with Catalog and R2 object read/write access for the selected bucket.

```sh
uv run --locked --project maintenance python maintenance/retention.py \
  --warehouse ACCOUNT_ID_BUCKET --namespace eye
```

The default run validates the events and projections schemas in the named namespace. Missing tables report `not_created`. Add `--apply` to delete rows older than 60 days by occurrence time. Each run fixes one cutoff. The attribute_keys dictionary retains the partially live UTC boundary day. Schedule daily runs with failure alerts where ongoing deletion is required.

## Recovery and file reclamation

PyIceberg commits a metadata change for fully expired files and rewrites boundary files. Commit conflicts trigger metadata reloads and up to three retries. The next pass can safely repeat after an unknown outcome. Partition transforms use the native pyiceberg-core dependency in the lockfile.

Old snapshots can still reference deleted rows. Check snapshot expiration settings and actual reclamation in Catalog maintenance runs. For example, `--older-than-days 1 --retain-last 1` permits expiration after one day while retaining the latest snapshot. Keep R2 lifecycle deletion rules away from active Iceberg data files.

## Local verification

```sh
uv run --locked --project maintenance python -m unittest discover -s maintenance
```

The local SQL Catalog and Parquet tests cover cutoffs, repeated execution, schema refusal and partitioned rewrites. Remote credentials, concurrent writes and physical file reclamation require separate verification.
