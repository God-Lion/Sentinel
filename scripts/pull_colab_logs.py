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
DEFAULT_RETENTION_DAYS = 14

SECRET_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"), "[REDACTED_PRIVATE_KEY]"),
    (re.compile(r"(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}"), r"\1 [REDACTED_TOKEN]"),
    (re.compile(r"\b(sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{12,})\b"), "[REDACTED_API_KEY]"),
    (re.compile(r"(?i)\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY)[A-Z0-9_]*\s*[=:]\s*)([^\s'\"`&,;]{6,})"), r"\1[REDACTED]"),
    (re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"), "[REDACTED_EMAIL]"),
]


def redact_secrets(text: str) -> str:
    """Scrubs common API keys, tokens, private keys, env secrets, and emails before sharing logs."""
    out = text
    for pattern, repl in SECRET_PATTERNS:
        out = pattern.sub(repl, out)
    return out


def prune_old_logs(raw_dir: Path, max_days: int) -> int:
    """Deletes files under `raw_dir` older than `max_days` days. Returns number of removed files."""
    if max_days <= 0 or not raw_dir.exists():
        return 0
    cutoff_ts = datetime.now(timezone.utc).timestamp() - (max_days * 86400)
    removed = 0
    for path in raw_dir.rglob("*"):
        if not path.is_file():
            continue
        try:
            if path.stat().st_mtime < cutoff_ts:
                path.unlink()
                removed += 1
        except OSError:
            continue
    return removed


def clean_line(line: str, redact: bool = False) -> str:
    cleaned = ANSI_PATTERN.sub("", line).rstrip("\r\n")
    return redact_secrets(cleaned) if redact else cleaned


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


HTTP_ERROR_PATTERN = re.compile(r"(?:\bstatus[=:]?\s*|\|\s*)(400|401|403|404|429|500|502|503|504)\b")
LOG_LEVEL_PATTERN = re.compile(r"\b(ERROR|FATAL|WARN|WARNING|INFO|DEBUG)\b")
EXPLICIT_FAILURE_PATTERN = re.compile(
    r"(?:ERR_MODULE_NOT_FOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|UnhandledPromiseRejection|"
    r"\bTraceback\b|\bException\b|\bTypeError:|\bSyntaxError:|\bReferenceError:|"
    r"\bgate=FAIL\b|\bstatus=(?:failed|FAILED_EXECUTION)\b|\bexitCode=[1-9]\d*|"
    r"\bCommand refused:|\bRead refused:|\bWrite refused:|\bRun refused:|\bREFUSAL CIRCUIT BREAKER|"
    r"\bROLLED_BACK\b|\bcrash(?:ed|ing)?\b|\bterminated unexpectedly\b)",
    re.IGNORECASE,
)
REFUSAL_PATTERNS = {
    "exploration_limit": re.compile(r"broad directory/search exploration limit", re.IGNORECASE),
    "duplicate_read": re.compile(r"Read refused:", re.IGNORECASE),
    "repeated_command": re.compile(r"Command refused:.*already ran", re.IGNORECASE),
    "circuit_breaker": re.compile(r"REFUSAL CIRCUIT BREAKER|Policy circuit breaker", re.IGNORECASE),
    "other_refusal": re.compile(r"\b(?:Write|Run|Command) refused:", re.IGNORECASE),
}
SCORECARD_PATTERN = re.compile(
    r"\[Scorecard\]\s+gate=(\S+).*?tools=(\d+)/(\d+)\s+fail(?:,\s*(\d+)\s+repeats\s*\((\d+)%\))?.*?"
    r"agent_p50=(\d+|n/a)(?:ms)?.*?cache_hits=(\d+)/(\d+)",
    re.IGNORECASE,
)
PROMPT_CACHE_PATTERN = re.compile(r"\[PromptCache\].*?cache_read=(\d+)", re.IGNORECASE)
AGENT_LATENCY_PATTERN = re.compile(
    r"\[([A-Za-z0-9_]+Agent)\][^\n]*?(?:durationMs=|took\s+|\()(\d{2,7})\s*ms",
    re.IGNORECASE,
)


def _percentile(sorted_vals: list[int], pct: float) -> int | None:
    if not sorted_vals:
        return None
    idx = min(len(sorted_vals) - 1, max(0, int((pct / 100.0) * len(sorted_vals) + 0.999999) - 1))
    return sorted_vals[idx]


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


def parse_log_file(src_file: Path, tail_lines: int = 0, redact: bool = True) -> dict:
    raw_text = src_file.read_text(encoding="utf-8", errors="replace")
    all_lines = [clean_line(l, redact=redact) for l in raw_text.splitlines() if l.strip()]
    total_lines = len(all_lines)
    start_idx = max(0, total_lines - tail_lines) if tail_lines > 0 else 0
    lines = all_lines[start_idx:]

    errors: list[dict] = []
    warnings: list[dict] = []
    model_events: list[dict] = []
    other_signals: list[dict] = []

    refusals = {k: 0 for k in REFUSAL_PATTERNS}
    scorecards: list[dict] = []
    prompt_cache_hits = 0
    prompt_cache_tokens = 0
    agent_latencies: dict[str, list[int]] = {}

    for idx, line in enumerate(lines, start=start_idx + 1):
        entry = {"line": idx, "text": line}
        lower = line.lower()

        # Structured telemetry extraction (independent of severity)
        if REFUSAL_PATTERNS["exploration_limit"].search(line):
            refusals["exploration_limit"] += 1
        elif REFUSAL_PATTERNS["duplicate_read"].search(line):
            refusals["duplicate_read"] += 1
        elif REFUSAL_PATTERNS["repeated_command"].search(line):
            refusals["repeated_command"] += 1
        elif REFUSAL_PATTERNS["circuit_breaker"].search(line):
            refusals["circuit_breaker"] += 1
        elif REFUSAL_PATTERNS["other_refusal"].search(line):
            refusals["other_refusal"] += 1

        sc = SCORECARD_PATTERN.search(line)
        if sc:
            scorecards.append({
                "line": idx,
                "gate": sc.group(1),
                "tool_failed": int(sc.group(2)),
                "tool_total": int(sc.group(3)),
                "repeats": int(sc.group(4)) if sc.group(4) else 0,
                "repeat_pct": int(sc.group(5)) if sc.group(5) else 0,
                "agent_p50_ms": int(sc.group(6)) if sc.group(6).isdigit() else None,
                "cache_hits": int(sc.group(7)),
                "cache_total": int(sc.group(8)),
            })

        pc = PROMPT_CACHE_PATTERN.search(line)
        if pc:
            tokens = int(pc.group(1))
            if tokens > 0:
                prompt_cache_hits += 1
                prompt_cache_tokens += tokens

        al = AGENT_LATENCY_PATTERN.search(line)
        if al:
            agent_latencies.setdefault(al.group(1), []).append(int(al.group(2)))

        # Severity classification: respect explicit INFO/WARN/ERROR tags so INFO tool calls
        # mentioning "error" in a path or task title are not miscounted as errors.
        level_match = LOG_LEVEL_PATTERN.search(line)
        level = level_match.group(1).upper() if level_match else None
        is_explicit_failure = bool(EXPLICIT_FAILURE_PATTERN.search(line) or HTTP_ERROR_PATTERN.search(line))

        if level in ("ERROR", "FATAL") or is_explicit_failure:
            errors.append(entry)
        elif level in ("WARN", "WARNING") or "⚠" in line:
            warnings.append(entry)
        elif level == "INFO":
            if any(k in lower for k in ("slm", "ollama", "gemma", "qwen", "inflight", "promptcache", "scorecard")):
                model_events.append(entry)
        elif "err=" in lower or "error:" in lower or "failed:" in lower:
            errors.append(entry)
        elif any(k in lower for k in ("slm", "ollama", "gemma", "qwen", "inflight", "model", "promptcache")):
            model_events.append(entry)
        elif SIGNAL_PATTERN.search(line):
            other_signals.append(entry)

    agent_latency_summary = {}
    for agent, vals in sorted(agent_latencies.items()):
        vals_sorted = sorted(vals)
        agent_latency_summary[agent] = {
            "count": len(vals_sorted),
            "p50_ms": _percentile(vals_sorted, 50),
            "p95_ms": _percentile(vals_sorted, 95),
            "max_ms": vals_sorted[-1],
        }

    total_refusals = sum(refusals.values())
    avg_repeat_pct = (
        round(sum(s["repeat_pct"] for s in scorecards) / len(scorecards), 1)
        if scorecards
        else None
    )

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
        "metrics": {
            "refusals": {**refusals, "total": total_refusals},
            "repeat_rate_pct": avg_repeat_pct,
            "scorecards": scorecards[-10:],
            "prompt_cache": {
                "hits": prompt_cache_hits,
                "cache_read_tokens": prompt_cache_tokens,
            },
            "agent_latency_ms": agent_latency_summary,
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
    parser.add_argument(
        "--max-days",
        type=int,
        default=DEFAULT_RETENTION_DAYS,
        help=f"Prune pulled raw logs older than N days (default: {DEFAULT_RETENTION_DAYS}; 0 disables pruning)",
    )
    parser.add_argument(
        "--no-redact",
        action="store_true",
        help="Disable secret/PII redaction in parsed summaries",
    )
    parser.add_argument(
        "--redact-raw",
        action="store_true",
        help="Also redact secrets/PII in-place inside downloaded raw log files",
    )
    args = parser.parse_args()

    def sync_once() -> None:
        raw_out = args.out_dir / "raw"
        raw_out.mkdir(parents=True, exist_ok=True)
        pruned = prune_old_logs(raw_out, args.max_days)
        if pruned > 0:
            print(f"[prune] Removed {pruned} raw log file(s) older than {args.max_days} day(s)")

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

        if args.redact_raw:
            for _, dest in pulled_files:
                try:
                    raw_text = dest.read_text(encoding="utf-8", errors="replace")
                    dest.write_text(redact_secrets(raw_text), encoding="utf-8")
                except OSError:
                    pass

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
            parsed = parse_log_file(dest, tail_lines=args.tail_lines, redact=not args.no_redact)
            summary["files"].append(parsed)

            metrics = parsed.get("metrics", {})
            ref_total = metrics.get("refusals", {}).get("total", 0)
            rep_pct = metrics.get("repeat_rate_pct")
            pc = metrics.get("prompt_cache", {})
            md_lines.extend([
                f"## `{rel}` ({parsed['total_lines']} lines)",
                f"- Errors: **{parsed['counts']['errors']}** | Warnings: **{parsed['counts']['warnings']}** | Model/SLM lines: **{parsed['counts']['model_events']}**",
                f"- Tool Refusals: **{ref_total}** | Avg Repeat Rate: **{f'{rep_pct}%' if rep_pct is not None else 'n/a'}** | PromptCache Hits: **{pc.get('hits', 0)}** ({pc.get('cache_read_tokens', 0)} tokens)",
                "",
            ])

            lat = metrics.get("agent_latency_ms") or {}
            if lat:
                md_lines.append("### Per-Agent Latency (ms)")
                for agent_name, stats in lat.items():
                    md_lines.append(
                        f"- `{agent_name}`: count={stats['count']}, p50={stats['p50_ms']}ms, p95={stats['p95_ms']}ms, max={stats['max_ms']}ms"
                    )
                md_lines.append("")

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
