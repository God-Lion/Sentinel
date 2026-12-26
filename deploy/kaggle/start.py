#!/usr/bin/env python3
"""
Kaggle notebook launcher for Sentinel (standalone).

Runs the production single-port bundle (dist/server/index.js, which serves both
the built UI and the /api backend) and exposes it through a Cloudflare Quick
Tunnel. The printed browser link contains a one-time bootstrap token that sets
the HttpOnly session cookie, then redirects to /.

Usage (in a cell, after deploy/kaggle/setup.sh):
    !python3 deploy/kaggle/start.py
Optional:
    !python3 deploy/kaggle/start.py --rebuild
    !python3 deploy/kaggle/start.py --no-tunnel
"""
import argparse
import os
import re
import shutil
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

NODE_MAJOR = 22


def repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


def prepare_path() -> None:
    """Make tools installed by setup.sh visible in this process."""
    candidates = [
        Path.home() / ".local" / f"node{NODE_MAJOR}" / "bin",
        Path.home() / ".local" / "npm" / "bin",
        Path.home() / ".local" / "bin",
        Path("/usr/local/bin"),
    ]
    current = os.environ.get("PATH", "").split(os.pathsep)
    for directory in reversed(candidates):
        if directory.is_dir() and str(directory) not in current:
            current.insert(0, str(directory))
    os.environ["PATH"] = os.pathsep.join(current)


def find_tool(name: str) -> str | None:
    found = shutil.which(name)
    if found:
        return found
    for directory in (
        Path.home() / ".local" / f"node{NODE_MAJOR}" / "bin",
        Path.home() / ".local" / "npm" / "bin",
        Path.home() / ".local" / "bin",
        Path("/usr/local/bin"),
    ):
        candidate = directory / name
        if candidate.is_file():
            return str(candidate)
    return None


def http_code(url: str, headers: dict[str, str] | None = None) -> int:
    request = urllib.request.Request(url, headers=headers or {})
    try:
        with urllib.request.urlopen(request, timeout=2) as response:
            return int(response.status)
    except urllib.error.HTTPError as error:
        return int(error.code)
    except Exception:
        return 0


def stop_existing() -> None:
    """Stop a previous Sentinel bundle/tunnel started from this repo."""
    root = repo_root()
    patterns = [
        str(root / "dist" / "server" / "index.js"),
        "scripts/start.mjs",
        "src/server/index.ts",
        "vite/bin/vite.js",
        "cloudflared tunnel",
    ]
    for pattern in patterns:
        subprocess.run(["pkill", "-f", pattern], check=False,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1)


def read_env_var(root: Path, key: str) -> str:
    env_file = root / ".env"
    if not env_file.is_file():
        return ""
    pattern = re.compile(rf"^\s*{re.escape(key)}=(.*)$")
    value = ""
    for line in env_file.read_text(encoding="utf-8", errors="replace").splitlines():
        match = pattern.match(line)
        if match:
            value = match.group(1).strip().strip('"').strip("'")
    return value


def token_path(root: Path) -> Path:
    token_file = read_env_var(root, "PIPELINE_API_TOKEN_FILE")
    if token_file:
        return Path(token_file)
    db_dir = read_env_var(root, "PIPELINE_DB_DIR")
    return (Path(db_dir) if db_dir else root / "db") / "api-token"


def read_token(root: Path) -> str:
    token = read_env_var(root, "PIPELINE_API_TOKEN")
    if token:
        return token
    path = token_path(root)
    try:
        return path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return ""


def build_bundle(root: Path) -> int:
    pnpm = find_tool("pnpm") or "pnpm"
    print("==> Rebuilding UI and server bundle...")
    node_options = os.environ.get("NODE_OPTIONS") or "--max-old-space-size=4096"
    env = os.environ.copy()
    env["NODE_OPTIONS"] = node_options
    for command in ([pnpm, "exec", "vite", "build"], [pnpm, "build"]):
        result = subprocess.run(command, cwd=str(root), env=env, check=False)
        if result.returncode != 0:
            return result.returncode
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Launch Sentinel on Kaggle.")
    parser.add_argument("--api-port", type=int, default=8787,
                        help="Port for the combined UI + API server (default: 8787).")
    parser.add_argument("--no-tunnel", action="store_true",
                        help="Do not start cloudflared; keep the server running locally.")
    parser.add_argument("--rebuild", action="store_true",
                        help="Run `vite build` and `pnpm build` before starting.")
    parser.add_argument("--timeout", type=int, default=90,
                        help="Seconds to wait for the server to become healthy (default: 90).")
    args = parser.parse_args()

    prepare_path()
    root = repo_root()
    node = find_tool("node")
    if not node:
        print("Node.js not found. Run `bash deploy/kaggle/setup.sh` first.", file=sys.stderr)
        return 1

    if args.rebuild:
        code = build_bundle(root)
        if code != 0:
            return code

    if not (root / "dist" / "index.html").is_file() or not (
        root / "dist" / "server" / "index.js"
    ).is_file():
        print(
            "Bundle missing (dist/index.html or dist/server/index.js). "
            "Run `bash deploy/kaggle/setup.sh` first.",
            file=sys.stderr,
        )
        return 1

    stop_existing()

    logs_dir = root / "logs"
    logs_dir.mkdir(parents=True, exist_ok=True)
    log_file = logs_dir / "kaggle-pipeline.log"

    env = os.environ.copy()
    env["NODE_ENV"] = "production"
    env["SERVER_PORT"] = str(args.api_port)
    env["PIPELINE_UI_DIST"] = str(root / "dist")
    env["PIPELINE_ALLOWED_HOSTS"] = "*"
    env["PIPELINE_API_AUTH"] = "on"
    env["PIPELINE_SELF_IMPROVEMENT"] = "0"
    env["PIPELINE_AUTO_HEAL"] = "0"
    env["PIPELINE_IDLE_AUTO_EXECUTE"] = "0"
    env["PIPELINE_GRAPH_LIVE_REFRESH"] = "0"
    env.setdefault(
        "PIPELINE_DB_DIR",
        read_env_var(root, "PIPELINE_DB_DIR") or str(root / "db"),
    )

    print(f"==> Starting Sentinel bundle on 127.0.0.1:{args.api_port} (log: {log_file})")
    log_handle = log_file.open("w", encoding="utf-8")
    server = subprocess.Popen(
        [node, str(root / "dist" / "server" / "index.js")],
        cwd=str(root),
        env=env,
        stdout=log_handle,
        stderr=subprocess.STDOUT,
    )

    tunnel_ref: list[subprocess.Popen | None] = [None]

    def handle_signal(_signum, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    try:
        token = ""
        deadline = time.time() + args.timeout
        healthy = False
        while time.time() < deadline:
            if server.poll() is not None:
                print(f"Server exited early with code {server.returncode}. Last log lines:")
                print(tail_log(log_file))
                return 1
            token = read_token(root)
            headers = {"x-pipeline-client": "ui"}
            if token:
                headers["x-pipeline-token"] = token
            if http_code(f"http://127.0.0.1:{args.api_port}/api/health", headers) == 200:
                healthy = True
                break
            time.sleep(1)

        if not healthy:
            print(f"Timed out waiting for API health on :{args.api_port}. Last log lines:")
            print(tail_log(log_file))
            return 1

        if not token:
            print("API token file was not created; cannot build a bootstrap link.", file=sys.stderr)
            return 1

        local_url = f"http://127.0.0.1:{args.api_port}"
        print(f"==> Sentinel is healthy on {local_url}")

        if args.no_tunnel:
            print(f"==> Local bootstrap link: {local_url}/?token={token}")
            print("==> Running without a tunnel; press Ctrl+C to stop.")
            while server.poll() is None:
                time.sleep(1)
            return 0

        cloudflared = find_tool("cloudflared")
        if not cloudflared:
            print(
                "cloudflared not found. Run `bash deploy/kaggle/setup.sh` first "
                "or pass --no-tunnel.",
                file=sys.stderr,
            )
            return 1

        print(f"==> Opening Cloudflare Quick Tunnel to {local_url} ...")
        tunnel = subprocess.Popen(
            [
                cloudflared,
                "tunnel",
                "--url",
                local_url,
                "--protocol",
                "http2",
                "--no-autoupdate",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        tunnel_ref[0] = tunnel
        assert tunnel.stdout is not None

        link = None
        for line in tunnel.stdout:
            match = re.search(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com", line)
            if match and link is None:
                link = match.group(0)
                print(f"\nLIVE BROWSER LINK: {link}/?token={token}")
                print("Open it in Chrome (one-time token sets the session cookie).")
                print("Keep this cell running while you use the UI; press Stop to shut down.\n")
            elif line.strip() and link is None:
                # Show cloudflared diagnostics only until the link is up.
                if any(word in line.lower() for word in ("err", "fail", "error")):
                    print("[cloudflared]", line.strip())
        if tunnel.poll() not in (None, 0):
            print(f"cloudflared exited with code {tunnel.returncode}. Last log lines:")
            print(tail_log(log_file))
            return 1
        return 0
    except KeyboardInterrupt:
        print("\nStopping Sentinel and tunnel...")
        return 0
    finally:
        if tunnel_ref[0] is not None and tunnel_ref[0].poll() is None:
            tunnel_ref[0].terminate()
        if server.poll() is None:
            server.terminate()
            try:
                server.wait(timeout=5)
            except Exception:
                server.kill()
        log_handle.close()


def tail_log(path: Path, lines: int = 30) -> str:
    if not path.exists():
        return "(no log file)"
    text = path.read_text(encoding="utf-8", errors="replace").splitlines()
    return "\n".join(text[-lines:])


if __name__ == "__main__":
    sys.exit(main())
