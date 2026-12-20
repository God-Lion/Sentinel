#!/usr/bin/env python3
"""Pull and extract all SQLite stores from Google Colab (via Drive, archive, or colab ssh).

Every database found is reported in parsed_db.json (and summary.md), including its snapshot/json paths,
checksums, integrity result, per-table row counts and any per-database error. A corrupt or locked store is
recorded instead of aborting the rest of the export.
"""
import argparse
import base64
import hashlib
import json
import re
import shutil
import sqlite3
import subprocess
import sys
import tarfile
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

SQLITE_SUFFIXES = (".db", ".sqlite", ".sqlite3")


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _read_tables(conn: sqlite3.Connection) -> tuple[dict[str, list[dict]], dict[str, str], dict[str, str]]:
    tables_data: dict[str, list[dict]] = {}
    schemas: dict[str, str] = {}
    table_errors: dict[str, str] = {}
    objs = conn.execute(
        "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    ).fetchall()
    for obj in objs:
        t_name = obj["name"]
        schemas[t_name] = obj["sql"] or ""
        quoted = t_name.replace('"', '""')
        try:
            rows = conn.execute(f'SELECT * FROM "{quoted}"').fetchall()
            tables_data[t_name] = [dict(r) for r in rows]
        except Exception as exc:
            tables_data[t_name] = []
            table_errors[t_name] = str(exc)
    return tables_data, schemas, table_errors


def backup_and_dump_db(src_db: Path, out_dir: Path, stem: str | None = None) -> dict:
    db_name = src_db.name
    out_stem = stem or src_db.stem
    raw_rel = f"raw/{out_stem}{src_db.suffix.lower()}"
    json_rel = f"json/{out_stem}.json"
    snap_path = out_dir / raw_rel
    snap_path.parent.mkdir(parents=True, exist_ok=True)

    summary: dict = {
        "database": db_name,
        "source_path": str(src_db),
        "raw_file": raw_rel,
        "json_file": json_rel,
        "integrity": "unknown",
        "table_counts": {},
        "total_rows": 0,
    }
    try:
        summary["source_size_bytes"] = src_db.stat().st_size
        summary["source_sha256"] = sha256_of(src_db)
    except OSError as exc:
        summary["integrity"] = "error"
        summary["error"] = f"source read failed: {exc}"
        return summary

    # WAL-safe snapshot using passive WAL checkpoint + SQLite online backup API
    # Matches Node `SQLITE_BUSY_TIMEOUT_MS = 5000` and gracefully falls back to read-only URI if locked.
    try:
        try:
            src_conn = sqlite3.connect(src_db, timeout=5.0)
            try:
                src_conn.execute("PRAGMA busy_timeout = 5000;")
                src_conn.execute("PRAGMA wal_checkpoint(PASSIVE);")
            except Exception:
                pass
        except sqlite3.OperationalError:
            src_conn = sqlite3.connect(f"file:{src_db}?mode=ro", uri=True, timeout=5.0)
            try:
                src_conn.execute("PRAGMA busy_timeout = 5000;")
            except Exception:
                pass
        with closing(src_conn), closing(sqlite3.connect(snap_path, timeout=5.0)) as dst_conn:
            dst_conn.execute("PRAGMA busy_timeout = 5000;")
            src_conn.backup(dst_conn)
        summary["snapshot_size_bytes"] = snap_path.stat().st_size
        summary["snapshot_sha256"] = sha256_of(snap_path)
    except Exception as exc:
        summary["integrity"] = "error"
        summary["error"] = f"snapshot failed: {exc}"
        return summary

    tables_data: dict[str, list[dict]] = {}
    schemas: dict[str, str] = {}
    table_errors: dict[str, str] = {}
    integrity = "unknown"
    try:
        with closing(sqlite3.connect(snap_path)) as conn:
            conn.row_factory = sqlite3.Row
            rows = conn.execute("PRAGMA integrity_check;").fetchall()
            integrity = "; ".join(str(r[0]) for r in rows) if rows else "unknown"
            tables_data, schemas, table_errors = _read_tables(conn)
    except Exception as exc:
        integrity = "error"
        summary["error"] = f"integrity/read failed: {exc}"

    try:
        dump_path = out_dir / json_rel
        dump_path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "database": db_name,
            "integrity": integrity,
            "schemas": schemas,
            "tables": tables_data,
        }
        if table_errors:
            payload["table_errors"] = table_errors
        dump_path.write_text(
            json.dumps(
                payload,
                indent=2,
                default=lambda o: o.hex() if isinstance(o, (bytes, bytearray)) else str(o),
            ),
            encoding="utf-8",
        )
    except Exception as exc:
        summary["json_file"] = None
        summary.setdefault("error", f"json export failed: {exc}")

    table_counts = {k: len(v) for k, v in tables_data.items()}
    summary.update(
        {
            "integrity": integrity,
            "table_counts": table_counts,
            "total_rows": sum(table_counts.values()),
        }
    )
    if table_errors:
        summary["table_errors"] = table_errors
    return summary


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
        "import base64, glob, io, os, sqlite3, tarfile; "
        f"src={remote_db_dir!r}; "
        "suffixes = ('.db', '.sqlite', '.sqlite3'); "
        "buf = io.BytesIO(); "
        "files = sorted(p for p in glob.glob(os.path.join(src, '*')) "
        "if os.path.isfile(p) and p.lower().endswith(suffixes)); "
        "with tarfile.open(fileobj=buf, mode='w:gz') as tf: "
        "  for p in files: "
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


def find_db_files(root: Path, exclude_root: Path | None = None) -> list[Path]:
    root = root.resolve()
    exclude = exclude_root.resolve() if exclude_root else None
    found: list[Path] = []
    for path in root.rglob("*"):
        if not path.is_file() or path.suffix.lower() not in SQLITE_SUFFIXES:
            continue
        if "_stage" in path.relative_to(root).parts:
            continue
        resolved = path.resolve()
        if exclude and (resolved == exclude or exclude in resolved.parents):
            continue
        found.append(path)
    return sorted(found, key=lambda p: p.relative_to(root).as_posix())


def unique_stems(files: list[Path], root: Path) -> dict[Path, str]:
    root = root.resolve()
    by_stem: dict[str, list[Path]] = {}
    for path in files:
        by_stem.setdefault(path.stem.lower(), []).append(path)
    used: set[str] = set()
    stems: dict[Path, str] = {}
    for path in files:
        if len(by_stem[path.stem.lower()]) > 1:
            stem = "__".join(path.resolve().relative_to(root).with_suffix("").parts)
        else:
            stem = path.stem
        stem = re.sub(r"[^A-Za-z0-9._-]+", "_", stem) or "database"
        candidate = stem
        index = 2
        while candidate.lower() in used:
            candidate = f"{stem}_{index}"
            index += 1
        used.add(candidate.lower())
        stems[path] = candidate
    return stems


def main() -> int:
    parser = argparse.ArgumentParser(description="Extract all SQLite stores from Colab into ./colab-db/")
    parser.add_argument("--source-dir", type=Path, help="Local/Drive folder containing .db/.sqlite snapshots (skips colab ssh)")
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

    db_root = db_root.resolve()
    exclude_root = out_dir if args.source_dir and db_root != out_dir.resolve() else None
    db_files = find_db_files(db_root, exclude_root=exclude_root)
    if not db_files:
        print(f"No SQLite files found in {db_root}", file=sys.stderr)
        return 1

    stems = unique_stems(db_files, db_root)
    summaries: list[dict] = []
    for db_file in db_files:
        try:
            summaries.append(backup_and_dump_db(db_file, out_dir, stems[db_file]))
        except Exception as exc:
            summaries.append(
                {
                    "database": db_file.name,
                    "source_path": str(db_file),
                    "integrity": "error",
                    "error": f"extraction failed: {exc}",
                    "table_counts": {},
                    "total_rows": 0,
                }
            )

    exported = sum(1 for item in summaries if item.get("json_file") and not item.get("error"))
    errors = [{"database": item["database"], "error": item["error"]} for item in summaries if item.get("error")]
    totals = {
        "databases_found": len(db_files),
        "exported": exported,
        "integrity_ok": sum(1 for item in summaries if item.get("integrity") == "ok"),
        "with_errors": len(errors),
        "total_rows": sum(int(item.get("total_rows", 0)) for item in summaries),
    }
    report = {
        "pulled_at": datetime.now(timezone.utc).isoformat(),
        "source": str(db_root),
        "totals": totals,
        "databases": summaries,
        "errors": errors,
    }
    (out_dir / "parsed_db.json").write_text(json.dumps(report, indent=2), encoding="utf-8")

    lines = [
        "# Colab DB Extraction Summary",
        f"- **Pulled at (UTC):** {report['pulled_at']}",
        f"- **Source:** `{report['source']}`",
        f"- **Databases:** {totals['databases_found']} found, {totals['exported']} exported, "
        f"{totals['integrity_ok']} integrity ok, {totals['with_errors']} with errors",
        "",
    ]
    for item in summaries:
        lines.append(f"## `{item['database']}` (integrity: `{item['integrity']}`, rows: **{item['total_rows']}**)")
        if item.get("source_path"):
            lines.append(f"- **Source:** `{item['source_path']}`")
        if item.get("json_file"):
            lines.append(f"- **JSON:** `{item['json_file']}`")
        if item.get("raw_file"):
            lines.append(f"- **Snapshot:** `{item['raw_file']}`")
        if item.get("snapshot_sha256"):
            lines.append(f"- **Snapshot SHA-256:** `{item['snapshot_sha256']}`")
        if item.get("error"):
            lines.append(f"- **Error:** {item['error']}")
        for table, count in item["table_counts"].items():
            lines.append(f"- `{table}`: {count}")
        for table, error in (item.get("table_errors") or {}).items():
            lines.append(f"- `{table}` error: {error}")
        lines.append("")

    (out_dir / "summary.md").write_text("\n".join(lines), encoding="utf-8")

    if args.cleanup_stage and stage_dir.exists():
        shutil.rmtree(stage_dir, ignore_errors=True)

    print(
        f"Extracted {len(db_files)} databases ({exported} exported, {len(errors)} errors) to {out_dir}/ "
        "(summary.md, parsed_db.json, json/*.json, raw/*)"
    )
    return 0 if exported > 0 else 1


if __name__ == "__main__":
    sys.exit(main())
