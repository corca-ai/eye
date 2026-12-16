"""Convert a staff download to Parquet using a local DuckDB process."""
import argparse
import hashlib
import json
from pathlib import Path
import tempfile
import os
import re
import urllib.parse
import urllib.request
import duckdb


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("Refusing redirects on a credentialed export")


def pages(source):
    if not source.startswith("https://"):
        with open(source, encoding="utf8") as handle:
            for line in handle:
                yield json.loads(line)
        return
    opener = urllib.request.build_opener(NoRedirect)
    headers = {"Cookie": os.environ["EYE_COOKIE"], "Accept": "application/json"}
    query = {}
    while True:
        url = source + "?" + urllib.parse.urlencode(query)
        with opener.open(urllib.request.Request(url, headers=headers), timeout=30) as resp:
            page = json.load(resp)
        yield page
        if page["next"] is None:
            return
        query = dict(snapshot=page["snapshot"], cursor=page["next"])


def convert(source, target):
    if target.exists():
        raise ValueError("Output directory already exists")
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        folder = Path(tmp)
        snap = None
        tables = {}
        cursor = 0
        for page in pages(source):
            if (page["version"] != 1 or cursor is None or
                    page.get("cursor", 0) != cursor or
                    (snap is not None and snap != page["snapshot"])):
                raise ValueError("Inconsistent snapshot")
            snap = page["snapshot"]
            if page["next"] is not None and page["next"] <= cursor:
                raise ValueError("Invalid continuation")
            cursor = page["next"]
            for row in page["rows"]:
                name = row["table"]
                if not re.fullmatch("[a-z][a-z0-9_]{0,63}", name):
                    raise ValueError("Invalid table name")
                data = json.loads(row["data"])
                with (folder / (name + ".jsonl")).open("a", encoding="utf8") as handle:
                    print(json.dumps(data, allow_nan=False), file=handle)
                tables[name] = tables.get(name, 0) + 1
        if not snap or cursor is not None:
            raise ValueError("Truncated snapshot")
        manifest = {"version": 1, "snapshot": snap, "tables": {}}
        with duckdb.connect() as db:
            for name, count in tables.items():
                raw = folder / (name + ".jsonl")
                path = raw.with_suffix(".parquet")
                table = db.read_json(str(raw), format="newline_delimited", sample_size=-1)
                table.write_parquet(str(path), compression="zstd")
                if db.read_parquet(str(path)).count("*").fetchone()[0] != count:
                    raise ValueError("Row count mismatch")
                with path.open("rb") as handle:
                    checksum = hashlib.file_digest(handle, "sha256").hexdigest()
                manifest["tables"][name] = {"rows": count, "sha256": checksum,
                                             "schema": dict(zip(table.columns, map(str, table.types)))}
                raw.unlink()
            if "series" in tables:
                # Compute age at the snapshot once, locally, without recurring cloud writes.
                db.execute("CREATE VIEW series AS FROM read_parquet('" + str(folder / "series.parquet").replace("'", "''") + "')")
                result = db.sql("""
                    SELECT unit, signal, dimension, half_life_days,
                           sum(total * weight) AS weighted_sum, sum(count * weight) AS weighted_count,
                           sum(total * weight)/nullif(sum(count * weight),0) AS weighted_mean
                    FROM (SELECT *, pow(2, (hour - ?)/(86400000.0 * half_life_days)) AS weight
                          FROM series CROSS JOIN (VALUES (1),(7),(28)) AS h(half_life_days))
                    GROUP BY ALL
                """, params=[page["at"]])
                path = folder / "smoothing.parquet"
                result.write_parquet(str(path), compression="zstd")
                with path.open("rb") as handle:
                    manifest["tables"]["smoothing"] = {"rows": result.count("*").fetchone()[0],
                        "sha256": hashlib.file_digest(handle, "sha256").hexdigest(),
                        "schema": dict(zip(result.columns, map(str, result.types)))}
        manifest["at"] = page["at"]
        (folder / "manifest.json").write_text(json.dumps(manifest, indent=2))
        folder.rename(target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", help="Downloaded NDJSON or https://host/api/sysop/... (EYE_COOKIE)")
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    convert(args.source, args.out)
