#!/usr/bin/env python3
"""
Google Colab launcher for agent_pipline.

Starts `pnpm start --skip-checks` in the background, waits for the API server
and Vite UI to respond, and exposes the UI via a Cloudflare Quick Tunnel
(`--tunnel`, default), an inline Colab iframe (`--iframe`), or leaves the
servers running locally without a tunnel (`--no-tunnel`).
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
    root = repo_root()
    try:
        subprocess.run(
            ["pnpm", "exec", "tsx", "src/cli/index.ts", "down", "--drain-ms", "5000"],
            cwd=str(root),
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10,
        )
    except Exception:
        pass
    for pattern in ("vite", "scripts/start.mjs", "cloudflared"):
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


ENFORCED_COLAB_ENV = {
    "PIPELINE_API_AUTH": "on",
    "PIPELINE_UI_HOST": "127.0.0.1",
    "PIPELINE_AUTO_HEAL": "0",
    "PIPELINE_IDLE_AUTO_EXECUTE": "0",
    "SLM_PRIMARY_SLOTS": "1",
}

DEFAULT_COLAB_OLLAMA_ENV = {
    "OLLAMA_KV_CACHE_TYPE": "q8_0",
    "OLLAMA_CONTEXT_LENGTH": "16384",
    "OLLAMA_NUM_PARALLEL": "2",
}


def read_env_var(root: Path, key: str) -> str:
    env_file = root / ".env"
    if not env_file.is_file():
        return ""
    pat = re.compile(rf"^\s*{re.escape(key)}=(.*)$")
    val = ""
    for line in env_file.read_text(encoding="utf-8", errors="replace").splitlines():
        m = pat.match(line)
        if m:
            val = m.group(1).strip().strip('"').strip("'")
    return val


def enforce_colab_env(root: Path) -> None:
    env_file = root / ".env"
    if not env_file.is_file():
        return
    lines = env_file.read_text(encoding="utf-8", errors="replace").splitlines()
    changed = False
    for key, target in ENFORCED_COLAB_ENV.items():
        pat = re.compile(rf"^\s*{re.escape(key)}=(.*)$")
        found = False
        for i, line in enumerate(lines):
            m = pat.match(line)
            if m:
                found = True
                cur = m.group(1).strip().strip('"').strip("'")
                if cur != target:
                    lines[i] = f"{key}={target}"
                    print(f"✔ Enforced {key}={target} in .env (was: {cur or '<empty>'})")
                    changed = True
        if not found:
            lines.append(f"{key}={target}")
            print(f"✔ Added {key}={target} to .env")
            changed = True
    for key, default_val in DEFAULT_COLAB_OLLAMA_ENV.items():
        pat = re.compile(rf"^\s*{re.escape(key)}=(.*)$")
        if not any(pat.match(line) for line in lines):
            lines.append(f"{key}={default_val}")
            print(f"✔ Added default {key}={default_val} to .env")
            changed = True
    if changed:
        env_file.write_text("\n".join(lines) + "\n", encoding="utf-8")


def ensure_graphify(root: Path, force: bool = False) -> None:
    graph_path = root / "graphify-out" / "graph.json"
    if graph_path.is_file() and not force:
        return
    print("▶ Building Graphify code graph..." if not force else "▶ Refreshing Graphify code graph...")
    for cmd in (
        [sys.executable, "-m", "graphify", "extract", "src", "--code-only"],
        ["graphify", "extract", "src", "--code-only"],
    ):
        try:
            res = subprocess.run(cmd, cwd=str(root), capture_output=True, text=True, timeout=120)
            if res.returncode == 0 and graph_path.is_file():
                print("✔ Graphify code graph ready at graphify-out/graph.json")
                return
        except Exception:
            continue
    if not graph_path.is_file():
        print("⚠ graphify-out/graph.json not created; run `pnpm graphify:extract` or `/graphify` once ready.")


def health_headers(root: Path, env: dict[str, str]) -> list[str]:
    headers = ["x-pipeline-client: ui"]
    auth_val = (env.get("PIPELINE_API_AUTH") or read_env_var(root, "PIPELINE_API_AUTH") or "on").strip().lower()
    if auth_val not in ("off", "0", "false", "no", "disable", "disabled"):
        token = (env.get("PIPELINE_API_TOKEN") or read_env_var(root, "PIPELINE_API_TOKEN")).strip()
        if not token:
            token_file_env = (env.get("PIPELINE_API_TOKEN_FILE") or read_env_var(root, "PIPELINE_API_TOKEN_FILE")).strip()
            db_dir_env = (env.get("PIPELINE_DB_DIR") or read_env_var(root, "PIPELINE_DB_DIR")).strip()
            token_file = Path(token_file_env) if token_file_env else (Path(db_dir_env) if db_dir_env else root / "db") / "api-token"
            if token_file.is_file():
                token = token_file.read_text(encoding="utf-8", errors="replace").strip()
        if token:
            headers.append(f"x-pipeline-token: {token}")
    return headers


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
    mode.add_argument(
        "--no-tunnel",
        action="store_true",
        help="Start API and UI without spawning cloudflared or a Colab iframe.",
    )
    parser.add_argument(
        "--mode",
        choices=("source", "bundle"),
        default=os.environ.get("DEPLOY_MODE", "source"),
        help="Run mode: 'source' (tsx + Vite dev) or 'bundle' (single-port Node serving dist/ + static UI).",
    )
    parser.add_argument("--port", type=int, default=5173, help="Vite UI port in source mode (default: 5173).")
    parser.add_argument("--api-port", type=int, default=8787, help="API server port (default: 8787).")
    parser.add_argument("--timeout", type=int, default=60, help="Seconds to wait for server readiness (default: 60).")
    parser.add_argument("--refresh-graph", action="store_true", help="Force-refresh graphify-out/graph.json before starting.")
    parser.add_argument("--enable-self-improvement", action="store_true", help="Allow PIPELINE_SELF_IMPROVEMENT=1 from .env (default: enforced off on Colab).")
    args = parser.parse_args()

    use_iframe = args.iframe
    root = repo_root()
    log_file = log_path(root)

    stop_existing()
    enforce_colab_env(root)
    ensure_graphify(root, force=args.refresh_graph)

    ssh_script = root / "deploy" / "colab" / "setup_github_ssh.sh"
    if ssh_script.is_file():
        subprocess.run(["bash", str(ssh_script), "--restore-only"], cwd=str(root), check=False)
    gh_auth_script = root / "deploy" / "colab" / "setup_github_auth.sh"
    if gh_auth_script.is_file():
        subprocess.run(["bash", str(gh_auth_script), "--restore-only"], cwd=str(root), check=False)

    env = os.environ.copy()
    # Bind Vite to loopback so its /api proxy injects x-pipeline-token (vite.config.ts only adds the
    # shared token on loopback hosts). cloudflared, Colab iframes, and SSH port-forwarding all connect to 127.0.0.1.
    env["PIPELINE_UI_HOST"] = "127.0.0.1"
    env["PIPELINE_UI_PORT"] = str(args.port)
    env["PIPELINE_ALLOWED_HOSTS"] = env.get("PIPELINE_ALLOWED_HOSTS") or "*"
    for k, v in ENFORCED_COLAB_ENV.items():
        env[k] = v

    # PIPELINE_SELF_IMPROVEMENT is opt-in on Colab: enforced off unless --enable-self-improvement
    # is passed, in which case whatever is in .env (or the pipeline default) applies.
    if args.enable_self_improvement:
        env.pop("PIPELINE_SELF_IMPROVEMENT", None)  # let .env or pipeline default decide
    else:
        env["PIPELINE_SELF_IMPROVEMENT"] = "0"

    is_bundle = args.mode == "bundle"
    print(f"▶ Starting agent_pipline in {root} (mode={args.mode}, log: {log_file})...")
    with log_file.open("w", encoding="utf-8") as fh:
        if is_bundle:
            env["NODE_ENV"] = "production"
            env["SERVER_PORT"] = str(args.api_port)
            env["PIPELINE_UI_DIST"] = str(root / "dist")
            env["PIPELINE_DB_DIR"] = env.get("PIPELINE_DB_DIR") or ("/content/db" if Path("/content").is_dir() else str(root / "db"))
            subprocess.Popen(
                ["node", str(root / "dist" / "server" / "index.js")],
                cwd=str(root),
                env=env,
                stdout=fh,
                stderr=subprocess.STDOUT,
            )
        else:
            subprocess.Popen(
                ["pnpm", "start", "--skip-checks"],
                cwd=str(root),
                env=env,
                stdout=fh,
                stderr=subprocess.STDOUT,
            )

    target_port = args.api_port if is_bundle else args.port
    api_ready = False
    ui_ready = False
    proxy_ready = is_bundle
    deadline = time.time() + args.timeout
    while time.time() < deadline:
        if not api_ready:
            api_ready = http_code(f"http://127.0.0.1:{args.api_port}/api/health", health_headers(root, env)) == "200"
        if not ui_ready:
            ui_ready = http_code(f"http://127.0.0.1:{target_port}/") in ("200", "304")
        if not is_bundle and api_ready and ui_ready and not proxy_ready:
            proxy_ready = http_code(f"http://127.0.0.1:{args.port}/api/health", ["x-pipeline-client: ui"]) == "200"
        if api_ready and ui_ready and proxy_ready:
            break
        time.sleep(1)

    if not (api_ready and ui_ready and proxy_ready):
        print(f"✖ Timed out waiting for API ({api_ready}) / UI ({ui_ready}) / UI proxy auth ({proxy_ready}). Last log lines:")
        print(tail_log(log_file, 30))
        return 1

    print(f"✔ API healthy on :{args.api_port} and UI ready on :{target_port}")

    if args.no_tunnel:
        print("ℹ Skipping Cloudflare tunnel (--no-tunnel). Servers remain running in the background.")
        return 0

    if use_iframe:
        try:
            from google.colab import output  # type: ignore
        except ImportError:
            print("✖ google.colab is not available in this Python environment. Re-run with --tunnel.")
            return 1
        output.serve_kernel_port_as_iframe(target_port, height=700)
        return 0

    print(f"▶ Opening Cloudflare Quick Tunnel to http://127.0.0.1:{target_port} ...")
    tunnel = subprocess.Popen(
        [
            "cloudflared",
            "tunnel",
            "--url",
            f"http://127.0.0.1:{target_port}",
            "--protocol",
            "http2",
            "--no-autoupdate",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    assert tunnel.stdout is not None
    bootstrap_token = ""
    if is_bundle:
        for hdr in health_headers(root, env):
            if hdr.lower().startswith("x-pipeline-token:"):
                bootstrap_token = hdr.split(":", 1)[1].strip()
    try:
        for line in tunnel.stdout:
            match = re.search(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com", line)
            if match:
                base_url = match.group(0)
                if bootstrap_token:
                    print(f"\n🎉 LIVE BROWSER LINK: {base_url}/?token={bootstrap_token}")
                    print("(One-time bootstrap sets HttpOnly session cookie and redirects to /.)")
                else:
                    print(f"\n🎉 LIVE BROWSER LINK: {base_url}")
                print("Keep this cell running while you use the UI.")
            elif "err=" in line.lower() or "failed" in line.lower():
                print("[cloudflared]", line.strip())
    except KeyboardInterrupt:
        tunnel.terminate()
    return 0


if __name__ == "__main__":
    sys.exit(main())
