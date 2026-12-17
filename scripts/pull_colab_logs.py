#!/usr/bin/env python3
"""Pull and parse Google Colab agent_pipline logs into ./colab-logs/."""
import argparse
import json
import re
import shutil
from datetime import datetime, timezone
from pathlib import Path

SIGNAL_PATTERN = re.compile(
    r"(error|warn|fail|timeout|400|500|502|503|slm|ollama|gemma|qwen|tunnel|trycloudflare|offline|disconnect)",
    re.IGNORECASE,
)
ANSI_PATTERN = re.compile(r"\x1b\[[0-9;]*[a-zA-Z]")


def clean_line(line: str) -> str:
    return ANSI_PATTERN.sub("", line).rstrip("\r\n")


def parse_log_file(src_file: Path) -> dict:
    raw_text = src_file.read_text(encoding="utf-8", errors="replace")
    lines = [clean_line(l) for l in raw_text.splitlines() if l.strip()]

    errors: list[dict] = []
    warnings: list[dict] = []
    model_events: list[dict] = []
    other_signals: list[dict] = []

    for idx, line in enumerate(lines, start=1):
        entry = {"line": idx, "text": line}
        lower = line.lower()

        if "error" in lower or "err=" in lower or "failed" in lower or "400 " in line or "500 " in line:
            errors.append(entry)
        elif "warn" in lower or "⚠" in line:
            warnings.append(entry)
        elif any(k in lower for k in ("slm", "ollama", "gemma", "qwen", "inflight", "model")):
            model_events.append(entry)
        elif SIGNAL_PATTERN.search(line):
            other_signals.append(entry)

    return {
        "source": str(src_file),
        "total_lines": len(lines),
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
        required=True,
        help="Folder containing synced Colab logs (e.g. Google Drive synced folder)",
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=Path("colab-logs"),
        help="Local output directory in your workspace (default: ./colab-logs)",
    )
    parser.add_argument(
        "--watch",
        type=float,
        default=0,
        help="Poll interval in seconds (0 = run once and exit)",
    )
    args = parser.parse_args()

    def sync_once() -> None:
        if not args.source_dir.exists():
            print(f"[skip] Source folder does not exist yet: {args.source_dir}")
            return

        raw_out = args.out_dir / "raw"
        raw_out.mkdir(parents=True, exist_ok=True)

        log_files = [
            p for p in args.source_dir.rglob("*")
            if p.is_file() and (p.suffix == ".log" or "pipeline" in p.name.lower())
        ]

        summary = {
            "pulled_at": datetime.now(timezone.utc).isoformat(),
            "source_dir": str(args.source_dir),
            "files": [],
        }

        md_lines = [
            "# Colab Log Summary",
            f"- **Pulled at (UTC):** {summary['pulled_at']}",
            f"- **Source:** `{args.source_dir}`",
            "",
        ]

        for src in sorted(log_files):
            rel = src.relative_to(args.source_dir)
            dest = raw_out / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dest)

            parsed = parse_log_file(dest)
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
        print(f"[ok] Synced {len(log_files)} file(s) -> {args.out_dir / 'summary.md'}")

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
