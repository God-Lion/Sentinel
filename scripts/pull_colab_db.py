#!/usr/bin/env python3
"""Pull and extract all SQLite .db stores from Google Colab (via Drive or colab ssh)."""
import argparse
import json
import shutil
import sqlite3
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path


def backup_and_dump_db(src_db: Path, out_dir: Path) -> dict:
    db_name = src_db.name
    snap_path = out_dir / "raw" / db_name
    snap_path.parent.mkdir(parents=True, exist_ok=True)

    # WAL-safe snapshot using SQLite online backup API
    with sqlite3.connect(src_db) as src_conn, sqlite3.connect(snap_path) as dst_conn:
        src_conn.backup(dst_conn)

    tables_data: dict[str, list[dict]] = {}
    schemas: dict[str, str] = {}
    integrity = "unknown"

    with sqlite3.connect(snap_path) as conn:
        conn.row_factory = sqlite3.Row
        integrity = str(conn.execute("PRAGMA integrity_check;").fetchone()[0])
        objs = conn.execute(
            "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
        ).fetchall()
        for obj in objs:
            t_name = obj["name"]
            schemas[t_name] = obj["sql"] or ""
            rows = conn.execute(f'SELECT * FROM "{t_name}"').fetchall()
            tables_data[t_name] = [dict(r) for r in rows]

    dump_path = out_dir / "json" / f"{src_db.stem}.json"
    dump_path.parent.mkdir(parents=True, exist_ok=True)
    dump_path.write_text(
        json.dumps({"database": db_name, "integrity": integrity, "schemas": schemas, "tables": tables_data}, indent=2, default=str),
        encoding="utf-8",
    )

    return {
        "database": db_name,
        "integrity": integrity,
        "table_counts": {k: len(v) for k, v in tables_data.items()},
        "total_rows": sum(len(v) for v in tables_data.items() and [v for v in tables_data.values()]),
    }


def pull_from_ssh(session: str, remote_db_dir: str, stage_dir: Path) -> Path:
    stage_dir.mkdir(parents=True, exist_ok=True)
    # Use Python on the remote VM to create WAL-safe temp snapshots before copying
    remote_cmd = (
        f"python3 -c \"import glob, os, shutil, sqlite3; "
        f"src='{remote_db_dir}'; dst='/tmp/db_snap'; shutil.rmtree(dst, ignore_errors=True); os.makedirs(dst, exist_ok=True); "
        f"[ (lambda p: (sqlite3.connect(p).backup(sqlite3.connect(os.path.join(dst, os.path.basename(p)))), print(os.path.basename(p))) )(p) "
        f"for p in glob.glob(os.path.join(src, '*.db')) ]\""
    )
    subprocess.run(["colab", "ssh", "-s", session, "--", "bash", "-lc", remote_cmd], check=True)
    # Copy snapshots out via tar over colab ssh stdout
    tar_path = stage_dir / "db_snap.tar.gz"
    proc = subprocess.run(
        ["colab", "ssh", "-s", session, "--", "tar", "-czf", "-", "-C", "/tmp/db_snap", "."],
        check=True,
        capture_output=True,
    )
    tar_path.write_bytes(proc.stdout)
    extract_dir = stage_dir / "extracted"
    shutil.rmtree(extract_dir, ignore_errors=True)
    extract_dir.mkdir(parents=True, exist_ok=True)
    subprocess.run(["tar", "-xzf", str(tar_path), "-C", str(extract_dir)], check=True)
    return extract_dir


def main() -> int:
    parser = argparse.ArgumentParser(description="Extract all .db files from Colab into ./colab-db/")
    parser.add_argument("--source-dir", type=Path, help="Local/Drive folder containing .db snapshots (skips colab ssh)")
    parser.add_argument("--session", default="agent-pipline", help="Colab CLI session name (default: agent-pipline)")
    parser.add_argument("--remote-db-dir", default="/content/agent_pipline/db", help="Remote db directory on Colab")
    parser.add_argument("--out-dir", type=Path, default=Path("colab-db"), help="Output folder (default: ./colab-db)")
    args = parser.parse_args()

    out_dir = args.out_dir
    out_dir.mkdir(parents=True, exist_ok=True)

    if args.source_dir:
        db_root = args.source_dir
    else:
        db_root = pull_from_ssh(args.session, args.remote_db_dir, out_dir / "_stage")

    db_files = sorted(db_root.glob("*.db"))
    if not db_files:
        print(f"No .db files found in {db_root}", file=sys.stderr)
        return 1

    summaries = []
    for db_file in db_files:
        summaries.append(backup_and_dump_db(db_file, out_dir))

    report = {
        "pulled_at": datetime.now(timezone.utc).isoformat(),
        "source": str(db_root),
        "databases": summaries,
    }
    (out_dir / "parsed_db.json").write_text(json.dumps(report, indent=2), encoding="utf-8")

    lines = [
        "# Colab DB Extraction Summary",
        f"- **Pulled at (UTC):** {report['pulled_at']}",
        f"- **Source:** `{report['source']}`",
        "",
    ]
    for item in summaries:
        lines.append(f"## `{item['database']}` (integrity: `{item['integrity']}`, rows: **{item['total_rows']}**)")
        for table, count in item["table_counts"].items():
            lines.append(f"- `{table}`: {count}")
        lines.append("")

    (out_dir / "summary.md").write_text("\n".join(lines), encoding="utf-8")
    print(f"Extracted {len(db_files)} databases to {out_dir}/ (summary.md, parsed_db.json, json/*.json, raw/*.db)")
    return 0


if __name__ == "__main__":
    sys.exit(main())