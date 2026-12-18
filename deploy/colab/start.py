#!/usr/bin/env python3
"""
Google Colab launcher for agent_pipline.

Starts `pnpm start --skip-checks` in the background, waits for the API server
and Vite UI to respond, and exposes the UI via either a Cloudflare Quick Tunnel
(`--tunnel`, default) or an inline Colab iframe (`--iframe`).
"""
import argparse
import os
import re
import subprocess
import sys
import time
from pathlib import Path


def repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


def log_path(root: Path) -> Path:
    if Path("/content").is_dir():
        return Path("/content/pipeline.log")
    logs_dir = root / "logs"
    logs_dir.mkdir(parents=True, exist_ok=True)
    return logs_dir / "colab-pipeline.log"


def stop_existing() -> None:
    for pattern in ("vite", "src/server/index.ts", "scripts/start.mjs", "cloudflared"):
        subprocess.run(["pkill", "-f", pattern], check=False)
    time.sleep(1.5)


def http_code(url: str, headers: list[str] | None = None) -> str:
    cmd = ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "2"]
    for h in headers or []:
        cmd.extend(["-H", h])
    cmd.append(url)
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=3)
        return res.stdout.strip()
    except Exception:
        return ""


def tail_log(path: Path, lines: int = 30) -> str:
    if not path.exists():
        return ""
    text = path.read_text(encoding="utf-8", errors="replace").splitlines()
    return "\n".join(text[-lines:])


def main() -> int:
    parser = argparse.ArgumentParser(description="Launch agent_pipline for Google Colab.")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--tunnel", action="store_true", help="Expose UI with cloudflared trycloudflare tunnel (default).")
    mode.add_argument("--iframe", action="store_true", help="Render UI inside a Colab notebook iframe.")
    parser.add_argument("--port", type=int, default=5173, help="Vite UI port (default: 5173).")
    parser.add_argument("--api-port", type=int, default=8787, help="API server port (default: 8787).")
    parser.add_argument("--timeout", type=int, default=60, help="Seconds to wait for server readiness (default: 60).")
    args = parser.parse_args()

    use_iframe = args.iframe
    root = repo_root()
    log_file = log_path(root)

    stop_existing()

    ssh_script = root / "deploy" / "colab" / "setup_github_ssh.sh"
    if ssh_script.is_file():
        subprocess.run(["bash", str(ssh_script), "--restore-only"], cwd=str(root), check=False)
    gh_auth_script = root / "deploy" / "colab" / "setup_github_auth.sh"
    if gh_auth_script.is_file():
        subprocess.run(["bash", str(gh_auth_script), "--restore-only"], cwd=str(root), check=False)

    env = os.environ.copy()
    env["PIPELINE_UI_HOST"] = "0.0.0.0"
    env["PIPELINE_UI_PORT"] = str(args.port)
    env["PIPELINE_ALLOWED_HOSTS"] = env.get("PIPELINE_ALLOWED_HOSTS") or "*"

    print(f"▶ Starting agent_pipline in {root} (log: {log_file})...")
    with log_file.open("w", encoding="utf-8") as fh:
        subprocess.Popen(
            ["pnpm", "start", "--skip-checks"],
            cwd=str(root),
            env=env,
            stdout=fh,
            stderr=subprocess.STDOUT,
        )

    api_ready = False
    ui_ready = False
    deadline = time.time() + args.timeout
    while time.time() < deadline:
        if not api_ready:
            api_ready = http_code(f"http://127.0.0.1:{args.api_port}/api/health", ["x-pipeline-client: ui"]) == "200"
        if not ui_ready:
            ui_ready = http_code(f"http://127.0.0.1:{args.port}/") in ("200", "304")
        if api_ready and ui_ready:
            break
        time.sleep(1)

    if not (api_ready and ui_ready):
        print(f"✖ Timed out waiting for API ({api_ready}) / UI ({ui_ready}). Last log lines:")
        print(tail_log(log_file, 30))
        return 1

    print(f"✔ API healthy on :{args.api_port} and UI ready on :{args.port}")

    if use_iframe:
        try:
            from google.colab import output  # type: ignore
        except ImportError:
            print("✖ google.colab is not available in this Python environment. Re-run with --tunnel.")
            return 1
        output.serve_kernel_port_as_iframe(args.port, height=700)
        return 0

    print(f"▶ Opening Cloudflare Quick Tunnel to http://127.0.0.1:{args.port} ...")
    tunnel = subprocess.Popen(
        [
            "cloudflared",
            "tunnel",
            "--url",
            f"http://127.0.0.1:{args.port}",
            "--protocol",
            "http2",
            "--no-autoupdate",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    assert tunnel.stdout is not None
    try:
        for line in tunnel.stdout:
            match = re.search(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com", line)
            if match:
                print(f"\n🎉 LIVE BROWSER LINK: {match.group(0)}")
                print("Keep this cell running while you use the UI.")
            elif "err=" in line.lower() or "failed" in line.lower():
                print("[cloudflared]", line.strip())
    except KeyboardInterrupt:
        tunnel.terminate()
    return 0


if __name__ == "__main__":
    sys.exit(main())
