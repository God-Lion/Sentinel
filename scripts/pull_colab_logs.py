#!/usr/bin/env python3
"""Pull and parse Google Colab agent_pipline logs into ./colab-logs/.

By default, pulls directly from the active Colab runtime via the `colab` CLI
(`/content/*.log` and `/content/agent_pipline/logs/*.log`). You can also pass
`--source-dir` to sync from a local folder (e.g., Google Drive).
"""
import argparse
import json
import re
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

SIGNAL_PATTERN = re.compile(
    r"(error|warn|fail|timeout|400|500|502|503|slm|ollama|gemma|qwen|tunnel|trycloudflare|offline|disconnect)",
    re.IGNORECASE,
)
ANSI_PATTERN = re.compile(r"\x1b\[[0-9;]*[a-zA-Z]")
DEFAULT_REMOTE_DIRS = ("/content", "/content/agent_pipline/logs")


def clean_line(line: str) -> str:
    return ANSI_PATTERN.sub("", line).rstrip("\r\n")


def find_colab_bin() -> str:
    found = shutil.which("colab")
    if not found:
        raise FileNotFoundError(
            "`colab` CLI not found on PATH. Install it or pass --source-dir to sync from a local folder."
        )
    return found


def colab_ls(colab_bin: str, remote_dir: str, session: str | None) -> list[str]:
    cmd = [colab_bin, "ls"]
    if session:
        cmd.extend(["-s", session])
    cmd.append(remote_dir)
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        err = (res.stderr or res.stdout).strip()
        print(f"[warn] colab ls {remote_dir} failed: {err}", file=sys.stderr)
        return []
    files: list[str] = []
    for raw in res.stdout.splitlines():
        name = clean_line(raw).strip()
        if not name or name.startswith("[colab]") or name.endswith("/"):
            continue
        if name.endswith(".log") or "pipeline" in name.lower():
            files.append(name)
    return files


def colab_download(
    colab_bin: str, remote_path: str, local_path: Path, session: str | None
) -> bool:
    local_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [colab_bin, "download"]
    if session:
        cmd.extend(["-s", session])
    cmd.extend([remote_path, str(local_path)])
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        err = (res.stderr or res.stdout).strip()
        print(f"[warn] Failed to download {remote_path}: {err}", file=sys.stderr)
        return False
    return True


HTTP_ERROR_PATTERN = re.compile(r"(?:\bstatus[=:]?\s*|\|\s*)(400|500|502|503)\b")


def pull_from_colab(
    raw_out: Path,
    remote_dirs: list[str],
    session: str | None,
    skip_ollama: bool = False,
) -> list[tuple[Path, Path]]:
    colab_bin = find_colab_bin()
    downloaded: list[tuple[Path, Path]] = []
    for rdir in remote_dirs:
        rdir_clean = rdir.rstrip("/")
        print(f"[colab] Listing {rdir_clean} ...")
        names = colab_ls(colab_bin, rdir_clean, session)
        for name in sorted(names):
            if skip_ollama and name.startswith("ollama"):
                print(f"[colab] Skipping {rdir_clean}/{name} (--skip-ollama)")
                continue
            remote_path = f"{rdir_clean}/{name}"
            # Put /content/*.log at raw/<name>, and repo logs under raw/logs/<name>
            rel = Path(name) if rdir_clean == "/content" else Path("logs") / name
            dest = raw_out / rel
            print(f"[colab] Downloading {remote_path} -> {dest}")
            if colab_download(colab_bin, remote_path, dest, session):
                downloaded.append((rel, dest))
    return downloaded


def parse_log_file(src_file: Path, tail_lines: int = 0) -> dict:
    raw_text = src_file.read_text(encoding="utf-8", errors="replace")
    all_lines = [clean_line(l) for l in raw_text.splitlines() if l.strip()]
    total_lines = len(all_lines)
    start_idx = max(0, total_lines - tail_lines) if tail_lines > 0 else 0
    lines = all_lines[start_idx:]

    errors: list[dict] = []
    warnings: list[dict] = []
    model_events: list[dict] = []
    other_signals: list[dict] = []

    for idx, line in enumerate(lines, start=start_idx + 1):
        entry = {"line": idx, "text": line}
        lower = line.lower()

        if "error" in lower or "err=" in lower or "failed" in lower or HTTP_ERROR_PATTERN.search(line):
            errors.append(entry)
        elif "warn" in lower or "⚠" in line:
            warnings.append(entry)
        elif any(k in lower for k in ("slm", "ollama", "gemma", "qwen", "inflight", "model")):
            model_events.append(entry)
        elif SIGNAL_PATTERN.search(line):
            other_signals.append(entry)

    return {
        "source": str(src_file),
        "total_lines": total_lines,
        "parsed_lines": len(lines),
        "counts": {
            "errors": len(errors),
            "warnings": len(warnings),
            "model_events": len(model_events),
            "other_signals": len(other_signals),
        },
        "tail": lines[-40:],
        "errors": errors[-50:],
        "warnings": warnings[-50:],
        "model_events": model_events[-50:],
        "other_signals": other_signals[-50:],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Pull and parse Colab logs into ./colab-logs/")
    parser.add_argument(
        "--source-dir",
        type=Path,
        default=None,
        help="Optional local folder containing synced Colab logs (if omitted, pulls live via `colab` CLI)",
    )
    parser.add_argument(
        "-s",
        "--session",
        type=str,
        default=None,
        help="Colab CLI session name (default: active unique session)",
    )
    parser.add_argument(
        "--remote-dir",
        action="append",
        dest="remote_dirs",
        help="Remote Colab directory to scan for logs (repeatable; default: /content and /content/agent_pipline/logs)",
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=Path("colab-logs"),
        help="Local output directory in your workspace (default: ./colab-logs)",
    )
    parser.add_argument(
        "--no-parse",
        action="store_true",
        help="Only download raw logs without generating summary.md / parsed_logs.json",
    )
    parser.add_argument(
        "--skip-ollama",
        action="store_true",
        help="Skip downloading verbose ollama*.log files",
    )
    parser.add_argument(
        "--tail-lines",
        type=int,
        default=0,
        help="Only parse the last N non-empty lines per log file (0 = all lines)",
    )
    parser.add_argument(
        "--watch",
        type=float,
        default=0,
        help="Poll interval in seconds (0 = run once and exit)",
    )
    args = parser.parse_args()

    def sync_once() -> None:
        raw_out = args.out_dir / "raw"
        raw_out.mkdir(parents=True, exist_ok=True)

        pulled_files: list[tuple[Path, Path]] = []
        source_label: str

        if args.source_dir is not None:
            source_label = str(args.source_dir)
            if not args.source_dir.exists():
                print(f"[skip] Source folder does not exist yet: {args.source_dir}")
                return
            log_files = [
                p for p in args.source_dir.rglob("*")
                if p.is_file() and (p.suffix == ".log" or "pipeline" in p.name.lower())
            ]
            for src in sorted(log_files):
                rel = src.relative_to(args.source_dir)
                dest = raw_out / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dest)
                pulled_files.append((rel, dest))
        else:
            remote_dirs = args.remote_dirs or list(DEFAULT_REMOTE_DIRS)
            source_label = f"colab:{args.session or 'active'} ({', '.join(remote_dirs)})"
            pulled_files = pull_from_colab(raw_out, remote_dirs, args.session, skip_ollama=args.skip_ollama)

        if args.no_parse:
            print(f"[ok] Downloaded {len(pulled_files)} file(s) -> {raw_out}")
            return

        summary = {
            "pulled_at": datetime.now(timezone.utc).isoformat(),
            "source": source_label,
            "files": [],
        }

        md_lines = [
            "# Colab Log Summary",
            f"- **Pulled at (UTC):** {summary['pulled_at']}",
            f"- **Source:** `{source_label}`",
            "",
        ]

        for rel, dest in pulled_files:
            parsed = parse_log_file(dest, tail_lines=args.tail_lines)
            summary["files"].append(parsed)

            md_lines.extend([
                f"## `{rel}` ({parsed['total_lines']} lines)",
                f"- Errors: **{parsed['counts']['errors']}** | Warnings: **{parsed['counts']['warnings']}** | Model/SLM lines: **{parsed['counts']['model_events']}**",
                "",
            ])

            if parsed["errors"]:
                md_lines.append("### Recent Errors / Failures")
                for item in parsed["errors"][-15:]:
                    md_lines.append(f"- L{item['line']}: `{item['text']}`")
                md_lines.append("")

            if parsed["model_events"]:
                md_lines.append("### Recent Model / SLM Activity")
                for item in parsed["model_events"][-15:]:
                    md_lines.append(f"- L{item['line']}: `{item['text']}`")
                md_lines.append("")

        (args.out_dir / "parsed_logs.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
        (args.out_dir / "summary.md").write_text("\n".join(md_lines), encoding="utf-8")
        print(f"[ok] Synced {len(pulled_files)} file(s) -> {args.out_dir / 'summary.md'}")

    if args.watch > 0:
        import time
        while True:
            sync_once()
            time.sleep(args.watch)
    else:
        sync_once()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
