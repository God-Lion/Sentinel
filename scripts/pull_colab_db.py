#!/usr/bin/env python3
"""Pull and extract all SQLite .db stores from Google Colab (via Drive, archive, or colab ssh)."""
import argparse
import base64
import json
import re
import shutil
import sqlite3
import subprocess
import sys
import tarfile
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
        json.dumps(
            {
                "database": db_name,
                "integrity": integrity,
                "schemas": schemas,
                "tables": tables_data,
            },
            indent=2,
            default=lambda o: o.hex() if isinstance(o, (bytes, bytearray)) else str(o),
        ),
        encoding="utf-8",
    )

    table_counts = {k: len(v) for k, v in tables_data.items()}
    return {
        "database": db_name,
        "integrity": integrity,
        "table_counts": table_counts,
        "total_rows": sum(table_counts.values()),
    }


def _run_colab_ssh(session: str, remote_args: list[str], force: bool) -> subprocess.CompletedProcess:
    cmd = ["colab", "ssh", "-s", session]
    if force:
        cmd.append("--force")
    cmd.extend(["--", *remote_args])
    return subprocess.run(cmd, capture_output=True, text=True)


def _colab_ssh_with_retry(session: str, remote_args: list[str], force: bool) -> subprocess.CompletedProcess:
    proc = _run_colab_ssh(session, remote_args, force=force)
    combined = f"{proc.stdout}\n{proc.stderr}"
    if proc.returncode != 0 and not force and ("429" in combined or "Already-active SSH session" in combined):
        print("[pull_colab_db] Active/stale SSH session detected; retrying with --force...", file=sys.stderr)
        proc = _run_colab_ssh(session, remote_args, force=True)
    if proc.returncode != 0:
        raise subprocess.CalledProcessError(proc.returncode, proc.args, output=proc.stdout, stderr=proc.stderr)
    return proc


def _decode_b64_output(text: str, tar_path: Path) -> None:
    b64_payload = ""
    for line in text.splitlines():
        s = line.strip()
        if s.startswith("B64:"):
            b64_payload = s[4:].strip()
            break
    if not b64_payload:
        cleaned = re.sub(r"[^A-Za-z0-9+/=]", "", text)
        b64_payload = cleaned
    raw_bytes = base64.b64decode(b64_payload, validate=False)
    if raw_bytes[:2] != b"\x1f\x8b":
        raise ValueError(f"Decoded archive does not have gzip header (got {raw_bytes[:2].hex()}).")
    tar_path.write_bytes(raw_bytes)


def pull_from_ssh(session: str, remote_db_dir: str, stage_dir: Path, force: bool) -> Path:
    stage_dir.mkdir(parents=True, exist_ok=True)
    remote_script = (
        "import glob, io, os, sqlite3, tarfile, base64; "
        f"src={remote_db_dir!r}; "
        "buf = io.BytesIO(); "
        "with tarfile.open(fileobj=buf, mode='w:gz') as tf: "
        "  for p in sorted(glob.glob(os.path.join(src, '*.db'))): "
        "    snap = '/tmp/' + os.path.basename(p); "
        "    with sqlite3.connect(p) as s, sqlite3.connect(snap) as d: s.backup(d); "
        "    tf.add(snap, arcname=os.path.basename(p)); "
        "print('B64:' + base64.b64encode(buf.getvalue()).decode('ascii'))"
    )
    proc = _colab_ssh_with_retry(session, ["python3", "-c", remote_script], force=force)
    tar_path = stage_dir / "db_snap.tar.gz"
    _decode_b64_output(proc.stdout, tar_path)

    extract_dir = stage_dir / "extracted"
    shutil.rmtree(extract_dir, ignore_errors=True)
    extract_dir.mkdir(parents=True, exist_ok=True)
    with tarfile.open(tar_path, "r:gz") as tf:
        tf.extractall(extract_dir)
    return extract_dir


def extract_archive(archive_path: Path, stage_dir: Path) -> Path:
    extract_dir = stage_dir / "archive_extracted"
    shutil.rmtree(extract_dir, ignore_errors=True)
    extract_dir.mkdir(parents=True, exist_ok=True)
    with tarfile.open(archive_path, "r:gz") as tf:
        tf.extractall(extract_dir)
    return extract_dir


def find_db_files(root: Path) -> list[Path]:
    direct = sorted(root.glob("*.db"))
    if direct:
        return direct
    return sorted(p for p in root.rglob("*.db") if "_stage" not in p.parts)


def main() -> int:
    parser = argparse.ArgumentParser(description="Extract all .db files from Colab into ./colab-db/")
    parser.add_argument("--source-dir", type=Path, help="Local/Drive folder containing .db snapshots (skips colab ssh)")
    parser.add_argument("--source-archive", type=Path, help="Local .tar.gz archive containing .db snapshots (skips colab ssh)")
    parser.add_argument("--session", default="agent-pipline", help="Colab CLI session name (default: agent-pipline)")
    parser.add_argument("--remote-db-dir", default="/content/agent_pipline/db", help="Remote db directory on Colab")
    parser.add_argument("--out-dir", type=Path, default=Path("colab-db"), help="Output folder (default: ./colab-db)")
    parser.add_argument("--force", action="store_true", help="Pass --force to colab ssh immediately")
    parser.add_argument("--no-force", action="store_true", help="Do not retry colab ssh with --force on 429")
    parser.add_argument("--cleanup-stage", action="store_true", help="Delete _stage after extraction completes")
    args = parser.parse_args()

    out_dir = args.out_dir
    stage_dir = out_dir / "_stage"
    out_dir.mkdir(parents=True, exist_ok=True)

    if args.source_archive:
        db_root = extract_archive(args.source_archive, stage_dir)
    elif args.source_dir:
        db_root = args.source_dir
    else:
        force = args.force and not args.no_force
        db_root = pull_from_ssh(args.session, args.remote_db_dir, stage_dir, force=force or True)

    db_files = find_db_files(db_root)
    if not db_files:
        print(f"No .db files found in {db_root}", file=sys.stderr)
        return 1

    summaries = [backup_and_dump_db(db_file, out_dir) for db_file in db_files]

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

    if args.cleanup_stage and stage_dir.exists():
        shutil.rmtree(stage_dir, ignore_errors=True)

    print(f"Extracted {len(db_files)} databases to {out_dir}/ (summary.md, parsed_db.json, json/*.json, raw/*.db)")
    return 0


if __name__ == "__main__":
    sys.exit(main())