<#
.SYNOPSIS
  Native Windows PowerShell launcher for Google Colab CLI + agent_pipline (GPU-enabled).

.DESCRIPTION
  Wraps the local `colab` CLI directly from PowerShell (no chmod or WSL required).
  Sessions created via `new` or `up` are tracked in colab-cli so they do not
  show `[?]` in `colab sessions`.

  Supports Option C on A100 80 GB (`-LlmBackend vllm-litellm` or `auto`) with
  LiteLLM gateway routing + vLLM primary model, while preserving Ollama fallback
  for L4 / A100_G4 tiers.

.EXAMPLES
  .\colab.ps1 up -Session agent-pipline -Gpu L4
  .\colab.ps1 up -Session agent-pipline -Gpu L4 -DeployMode bundle -DistUrl https://github.com/God-Lion/agent_pipline/releases/download/v1.0.0/agent_pipline-colab-1.0.0.tar.gz
  .\colab.ps1 up -Session agent-pipline -Gpu A100 -HighMem
  .\colab.ps1 up -Session agent-pipline -Gpu A100 -HighMem -LlmBackend vllm-litellm
  .\colab.ps1 setup -Session agent-pipline
  .\colab.ps1 start -Session agent-pipline
  .\colab.ps1 start -Session agent-pipline -DeployMode bundle
  .\colab.ps1 status -Session agent-pipline
  .\colab.ps1 ssh -Session agent-pipline
  .\colab.ps1 logs -Session agent-pipline
  .\colab.ps1 stop -Session agent-pipline
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [ValidateSet('up', 'new', 'setup', 'start', 'status', 'doctor', 'diagnose', 'ssh', 'logs', 'switch-models', 'colibri', 'stop', 'help')]
  [string]$Command = 'help',

  [Alias('s')]
  [string]$Session = 'agent-pipline',

  [ValidateSet('T4', 'L4', 'G4', 'A100', 'H100')]
  [string]$Gpu = 'L4',

  [switch]$HighMem,

  [ValidateSet('AUTO', 'L4', 'A100_G4', 'A100_80G')]
  [string]$Profile = 'AUTO',

  [ValidateSet('auto', 'ollama', 'vllm-litellm')]
  [string]$LlmBackend = 'auto',

  [string]$PrimaryModel = '',
  [string]$SecondaryModel = '',
  [string]$ContextLength = '',
  [string]$KvCacheType = 'q8_0',
  [string]$FlashAttention = '1',
  [string]$NumParallel = '',
  [string]$MaxLoadedModels = '2',
  [string]$KeepAlive = '-1',

  # Option C: vLLM + LiteLLM knobs (used when A100_80G + vllm-litellm)
  [string]$VllmPrimaryModel = 'Qwen/Qwen3-32B-AWQ',
  [int]$VllmMaxModelLen = 32768,
  [double]$VllmGpuUtil = 0.72,
  [int]$VllmPort = 8001,
  [int]$LiteLlmPort = 4000,

  [string]$OverwriteEnv = '1',
  [string]$InstallVoiceModels = '',
  [string]$GeminiApiKey = '',
  [switch]$PruneSmallModels,
  [ValidateSet('source', 'bundle')]
  [string]$DeployMode = 'bundle',
  [string]$DistUrl = '',
  [string]$DistSha256 = '',
  [string]$CurrentLink = '/content/current',
  [string]$RepoDir = '/content/agent_pipline',
  [int]$UiPort = 5173,
  [int]$ApiPort = 8787
)

$ErrorActionPreference = 'Stop'

function Require-ColabCli {
  if (-not (Get-Command colab -ErrorAction SilentlyContinue)) {
    throw "Error: 'colab' CLI not found on PATH."
  }
}

function Invoke-RemoteBash {
  param([string]$Script)
  Require-ColabCli
  $lfScript = ($Script -replace "`r`n", "`n" -replace "`r", "`n") + "`n"
  $lfScript | & colab ssh -s $Session -- sh -c "tr -d '\r' | bash -s"
  if ($LASTEXITCODE -ne 0) {
    throw "Remote command failed with exit code $LASTEXITCODE."
  }
}

function Get-RepoCloneLine {
  $shPath = Join-Path $PSScriptRoot 'colab.sh'
  if (Test-Path $shPath) {
    $match = Select-String -Path $shPath -Pattern 'git clone .*agent_pipline' | Select-Object -First 1
    if ($match) { return $match.Line.Trim() }
  }
  throw "Could not read agent_pipline git clone line from colab.sh."
}

function Get-ColibriCloneLine {
  $shPath = Join-Path $PSScriptRoot 'colab.sh'
  if (Test-Path $shPath) {
    $match = Select-String -Path $shPath -Pattern 'git clone .*colibri' | Select-Object -First 1
    if ($match) { return $match.Line.Trim() }
  }
  throw "Could not read colibri git clone line from colab.sh."
}

function Resolve-LatestColabBundle {
  param([string]$Repo = 'God-Lion/agent_pipline')
  $apiUrl = "https://api.github.com/repos/$Repo/releases/latest"
  try {
    $release = Invoke-RestMethod -Uri $apiUrl -Headers @{ 'User-Agent' = 'agent_pipline-colab-ps1' } -TimeoutSec 15
    $tar = $release.assets | Where-Object { $_.name -match '^agent_pipline-colab-.*\.tar\.gz$' } | Select-Object -First 1
    if (-not $tar) { return $null }
    $sha = $release.assets | Where-Object { $_.name -eq "$($tar.name).sha256" } | Select-Object -First 1
    return [pscustomobject]@{
      Tag    = $release.tag_name
      TarUrl = $tar.browser_download_url
      ShaUrl = if ($sha) { $sha.browser_download_url } else { '' }
    }
  }
  catch {
    Write-Warning "Could not query latest release at ${apiUrl}: $($_.Exception.Message)"
    return $null
  }
}

function Cmd-New {
  Require-ColabCli
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & colab status -s $Session 2>&1 | Out-Null
    $exists = ($LASTEXITCODE -eq 0)
  }
  finally {
    $ErrorActionPreference = $prevEap
  }
  if ($exists) {
    Write-Host "Colab CLI session '$Session' already exists."
    & colab status -s $Session
    return
  }

  $colabArgs = @('new', '-s', $Session, '--gpu', $Gpu.ToUpper())
  if ($HighMem) { $colabArgs += '--high-mem' }

  Write-Host "Provisioning CLI-managed Colab session '$Session' with GPU=$($Gpu.ToUpper())..."
  & colab @colabArgs
  if ($LASTEXITCODE -ne 0) { throw "colab new failed with exit code $LASTEXITCODE." }
  & colab sessions
}

function Cmd-Setup {
  $effectiveMode = $DeployMode
  $effectiveDistUrl = $DistUrl
  $effectiveSha256 = $DistSha256
  if ($effectiveMode -eq 'bundle' -and -not $effectiveDistUrl) {
    $latest = Resolve-LatestColabBundle
    if ($latest) {
      Write-Host "Resolved latest release bundle: $($latest.Tag) -> $($latest.TarUrl)"
      $effectiveDistUrl = $latest.TarUrl
    }
    else {
      Write-Warning "No published Colab bundle found yet. Check https://github.com/God-Lion/agent_pipline/actions and falling back to -DeployMode source."
      $effectiveMode = 'source'
    }
  }
  $cloneLine = Get-RepoCloneLine
  $script = @"
set -euo pipefail
export GPU_PROFILE='$Profile'
export LLM_BACKEND='$LlmBackend'
export PRIMARY_SLM_MODEL='$PrimaryModel'
export SECONDARY_SLM_MODEL='$SecondaryModel'
export OLLAMA_CONTEXT_LENGTH='$ContextLength'
export OLLAMA_KV_CACHE_TYPE='$KvCacheType'
export OLLAMA_FLASH_ATTENTION='$FlashAttention'
export OLLAMA_NUM_PARALLEL='$NumParallel'
export OLLAMA_MAX_LOADED_MODELS='$MaxLoadedModels'
export OLLAMA_KEEP_ALIVE='$KeepAlive'
export VLLM_PRIMARY_MODEL='$VllmPrimaryModel'
export VLLM_MAX_MODEL_LEN='$VllmMaxModelLen'
export VLLM_GPU_UTIL='$VllmGpuUtil'
export VLLM_PORT='$VllmPort'
export LITELLM_PORT='$LiteLlmPort'
export OVERWRITE_ENV='$OverwriteEnv'
export INSTALL_VOICE_MODELS='$InstallVoiceModels'
export GEMINI_API_KEY='$GeminiApiKey'
export DEPLOY_MODE='$effectiveMode'
export DIST_URL='$effectiveDistUrl'
export DIST_SHA256='$effectiveSha256'
export CURRENT_LINK='$CurrentLink'
export REPO_DIR='$RepoDir'

detect_vram_gb() {
  if command -v nvidia-smi >/dev/null 2>&1; then
    local mb
    mb=`$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits | head -n1 | tr -d '[:space:]')
    [[ -n "`$mb" ]] && awk "BEGIN { printf \"%.1f\", `$mb / 1024.0 }" && return 0
  fi
  echo "0.0"
}

VRAM_GB=`$(detect_vram_gb)
PROFILE="`$GPU_PROFILE"
if [[ "`$PROFILE" == "AUTO" ]]; then
  if awk "BEGIN { exit !(`$VRAM_GB >= 70.0) }"; then
    PROFILE="A100_80G"
  elif awk "BEGIN { exit !(`$VRAM_GB >= 35.0) }"; then
    PROFILE="A100_G4"
  else
    PROFILE="L4"
  fi
fi

BACKEND="`$LLM_BACKEND"
if [[ "`$BACKEND" == "auto" ]]; then
  if [[ "`$PROFILE" == "A100_80G" ]]; then
    BACKEND="vllm-litellm"
  else
    BACKEND="ollama"
  fi
fi

if [[ "`$PROFILE" == "A100_80G" ]]; then
  PRIMARY_SLM_MODEL="`${PRIMARY_SLM_MODEL:-coder-primary}"
  SECONDARY_SLM_MODEL="`${SECONDARY_SLM_MODEL:-general-secondary}"
  OLLAMA_CONTEXT_LENGTH="`${OLLAMA_CONTEXT_LENGTH:-65536}"
  OLLAMA_NUM_PARALLEL="`${OLLAMA_NUM_PARALLEL:-4}"
elif [[ "`$PROFILE" == "A100_G4" ]]; then
  PRIMARY_SLM_MODEL="`${PRIMARY_SLM_MODEL:-gemma4:12b-it-q8_0}"
  SECONDARY_SLM_MODEL="`${SECONDARY_SLM_MODEL:-qwen3:8b-q8_0}"
  OLLAMA_CONTEXT_LENGTH="`${OLLAMA_CONTEXT_LENGTH:-32768}"
  OLLAMA_NUM_PARALLEL="`${OLLAMA_NUM_PARALLEL:-2}"
else
  PRIMARY_SLM_MODEL="`${PRIMARY_SLM_MODEL:-gemma4:12b}"
  SECONDARY_SLM_MODEL="`${SECONDARY_SLM_MODEL:-qwen3:8b}"
  OLLAMA_CONTEXT_LENGTH="`${OLLAMA_CONTEXT_LENGTH:-8192}"
  OLLAMA_NUM_PARALLEL="`${OLLAMA_NUM_PARALLEL:-2}"
fi

export PRIMARY_SLM_MODEL SECONDARY_SLM_MODEL OLLAMA_CONTEXT_LENGTH OLLAMA_KV_CACHE_TYPE OLLAMA_FLASH_ATTENTION OLLAMA_NUM_PARALLEL OLLAMA_MAX_LOADED_MODELS OLLAMA_KEEP_ALIVE LLM_BACKEND="`$BACKEND"
[[ -n "`$OVERWRITE_ENV" ]] && export OVERWRITE_ENV || unset OVERWRITE_ENV
[[ -n "`$INSTALL_VOICE_MODELS" ]] && export INSTALL_VOICE_MODELS || unset INSTALL_VOICE_MODELS
[[ -n "`$GEMINI_API_KEY" ]] && export GEMINI_API_KEY || unset GEMINI_API_KEY

echo "Detected VRAM: `${VRAM_GB} GB -> Profile: `$PROFILE | Backend: `$BACKEND"
echo "Primary: `$PRIMARY_SLM_MODEL | Secondary: `$SECONDARY_SLM_MODEL | Context: `$OLLAMA_CONTEXT_LENGTH | KV: `$OLLAMA_KV_CACHE_TYPE | Parallel: `$OLLAMA_NUM_PARALLEL | KeepAlive: `$OLLAMA_KEEP_ALIVE"

if [[ -d "`$REPO_DIR/.git" ]]; then
  git -C "`$REPO_DIR" pull --ff-only
else
  $cloneLine
fi

cd "`$REPO_DIR"
bash deploy/colab/setup.sh

if [[ "`$DEPLOY_MODE" == "bundle" ]]; then
  if [[ -z "`$DIST_URL" ]]; then
    echo "Error: -DeployMode bundle requires -DistUrl <url-or-local-tarball-path>." >&2
    exit 2
  fi
  BUNDLE_ARGS=(--mode bundle --dist-url "`$DIST_URL")
  if [[ -n "`$DIST_SHA256" ]]; then
    BUNDLE_ARGS+=(--sha256 "`$DIST_SHA256")
  fi
  echo "=== Deploying release bundle (`$DIST_URL) -> `$CURRENT_LINK ==="
  CURRENT_LINK="`$CURRENT_LINK" bash "`$REPO_DIR/deploy/colab/update.sh" "`${BUNDLE_ARGS[@]}"
fi

if [[ "`$BACKEND" == "vllm-litellm" ]]; then
  echo "=== Option C: Writing LiteLLM gateway config ==="
  cat <<'LITELLM_EOF' > /content/litellm_config.yaml
model_list:
  - model_name: coder-primary
    litellm_params:
      model: openai/${VllmPrimaryModel}
      api_base: http://127.0.0.1:${VllmPort}/v1
      api_key: local
      timeout: 60
      rpm: 120

  - model_name: general-secondary
    litellm_params:
      model: openai/qwen3:8b
      api_base: http://127.0.0.1:11434/v1
      api_key: local
      timeout: 30
      rpm: 240

  - model_name: frontier-gemini
    litellm_params:
      model: gemini/gemini-3.8-flash
      api_key: os.environ/GEMINI_API_KEY
      timeout: 180

  - model_name: frontier-deepseek
    litellm_params:
      model: deepseek/deepseek-chat
      api_key: os.environ/DEEPSEEK_API_KEY
      api_base: os.environ/DEEPSEEK_BASE_URL
      timeout: 180

  - model_name: frontier-anthropic
    litellm_params:
      model: anthropic/claude-sonnet-5-5
      api_key: os.environ/ANTHROPIC_API_KEY
      timeout: 180

router_settings:
  routing_strategy: simple-shuffle
  num_retries: 2
  fallbacks:
    - coder-primary: [frontier-gemini, frontier-deepseek]
    - general-secondary: [coder-primary, frontier-gemini]
LITELLM_EOF

  if ! python3 -c "import vllm, litellm" >/dev/null 2>&1; then
    echo "Installing vllm and litellm[proxy]..."
    pip install -q "vllm" "litellm[proxy]"
  fi

  # Apply Option C env overrides in repo .env
  ENV_FILE="`$REPO_DIR/.env"
  if [[ -f "`$ENV_FILE" ]]; then
    for kv in \
      "PRIMARY_SLM_MODEL=coder-primary" \
      "PRIMARY_SLM_BASE_URL=http://127.0.0.1:`$LITELLM_PORT/v1" \
      "SECONDARY_SLM_MODEL=general-secondary" \
      "SECONDARY_SLM_BASE_URL=http://127.0.0.1:`$LITELLM_PORT/v1" \
      "CLASSIFY_SLM_PROVIDER=secondary" \
      "VOICE_SLM_PROVIDER=primary" \
      "SLM_LANES=on" \
      "SLM_PRIMARY_SLOTS=2" \
      "SLM_SECONDARY_SLOTS=2" \
      "SLM_SECONDARY_RESERVE=1" \
      "PIPELINE_VRAM_POLICY=1" \
      "PIPELINE_VRAM_BUDGET_MB=80000" \
      "ROUTER_LEARNING_ENABLED=1" \
      "ROUTER_LEARNING_MIN_SAMPLES=4" \
      "ROUTER_LEARNING_SUCCESS_FLOOR=0.6" \
      "ROUTER_LEARNING_EXPLORATION_RATE=0.05"; do
      k="`${kv%%=*}"
      if grep -q "^`${k}=" "`$ENV_FILE"; then
        sed -i "s|^`${k}=.*|`${kv}|" "`$ENV_FILE"
      else
        echo "`$kv" >> "`$ENV_FILE"
      fi
    done
  fi
fi
"@
  Invoke-RemoteBash -Script $script
}

function Cmd-Start {
  $script = @"
set -euo pipefail
TUNNEL_LOG="/content/start_tunnel.log"
pkill -f 'deploy/colab/start.py' || true
rm -f "`$TUNNEL_LOG"

EFFECTIVE_MODE='$DeployMode'
START_ROOT='$RepoDir'
if [[ "`$EFFECTIVE_MODE" == "bundle" ]]; then
  if [[ -f '$CurrentLink/deploy/colab/start.py' && -f '$CurrentLink/dist/server/index.js' ]]; then
    START_ROOT='$CurrentLink'
  else
    echo "Notice: no bundle found at '$CurrentLink'; falling back to source mode at '$RepoDir'."
    EFFECTIVE_MODE="source"
  fi
fi

if [[ '$LlmBackend' == 'vllm-litellm' ]] || [[ -f /content/litellm_config.yaml && '$LlmBackend' == 'auto' ]]; then
  echo "=== Starting vLLM ($VllmPrimaryModel on :$VllmPort) & LiteLLM (:$LiteLlmPort) ==="
  pkill -f 'vllm.entrypoints.openai.api_server' || true
  pkill -f 'litellm --config' || true
  sleep 1

  setsid nohup python3 -m vllm.entrypoints.openai.api_server \
    --model '$VllmPrimaryModel' \
    --port '$VllmPort' \
    --max-model-len '$VllmMaxModelLen' \
    --gpu-memory-utilization '$VllmGpuUtil' \
    --quantization awq \
    --trust-remote-code \
    >/content/vllm.log 2>&1 </dev/null &
  VLLM_PID=`$!
  disown "`$VLLM_PID" 2>/dev/null || true

  echo "Waiting for vLLM health on :$VllmPort (PID `$VLLM_PID)..."
  for _ in `$(seq 1 180); do
    if curl -fsS --max-time 2 "http://127.0.0.1:$VllmPort/health" >/dev/null 2>&1; then
      echo "vLLM is ready."
      break
    fi
    if ! kill -0 "`$VLLM_PID" 2>/dev/null; then
      echo "vLLM exited early. Last log lines:"
      tail -n 40 /content/vllm.log || true
      exit 1
    fi
    sleep 1
  done

  setsid nohup litellm --config /content/litellm_config.yaml --host 127.0.0.1 --port '$LiteLlmPort' \
    >/content/litellm.log 2>&1 </dev/null &
  LITELLM_PID=`$!
  disown "`$LITELLM_PID" 2>/dev/null || true

  for _ in `$(seq 1 60); do
    if curl -fsS --max-time 2 "http://127.0.0.1:$LiteLlmPort/health/liveliness" >/dev/null 2>&1; then
      echo "LiteLLM is ready on :$LiteLlmPort (PID `$LITELLM_PID)."
      break
    fi
    sleep 0.5
  done
fi

setsid nohup python3 -u "`$START_ROOT/deploy/colab/start.py" --mode "`$EFFECTIVE_MODE" --tunnel --port '$UiPort' --api-port '$ApiPort' >"`$TUNNEL_LOG" 2>&1 </dev/null &
START_PID=`$!
disown "`$START_PID" 2>/dev/null || true

UI_URL=""
for _ in `$(seq 1 180); do
  if [[ -f "`$TUNNEL_LOG" ]]; then
    if grep -q 'LIVE BROWSER LINK:' "`$TUNNEL_LOG"; then
      UI_URL=`$(grep 'LIVE BROWSER LINK:' "`$TUNNEL_LOG" | tail -n1)
      break
    fi
    if ! kill -0 "`$START_PID" 2>/dev/null; then
      echo 'start.py exited early. Last log lines:'
      tail -n 40 "`$TUNNEL_LOG"
      exit 1
    fi
  fi
  sleep 0.5
done

if [[ -n "`$UI_URL" ]]; then
  echo "`$UI_URL"
  echo "Running detached in background (PID `$START_PID, log: `$TUNNEL_LOG)."
else
  echo "Timed out waiting for LIVE BROWSER LINK; check `$TUNNEL_LOG:"
  tail -n 30 "`$TUNNEL_LOG" || true
fi
"@
  Invoke-RemoteBash -Script $script
}

function Cmd-Status {
  Require-ColabCli
  Write-Host '=== colab sessions ==='
  & colab sessions
  Write-Host "=== colab status ($Session) ==="
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & colab status -s $Session
    $statusExit = $LASTEXITCODE
  }
  finally {
    $ErrorActionPreference = $prevEap
  }
  if ($statusExit -ne 0) {
    Write-Host "No active session '$Session'. Start one with: .\colab.ps1 up -Session $Session -Gpu L4"
    return
  }

  $healthCmd = ''
  $shPath = Join-Path $PSScriptRoot 'colab.sh'
  if (Test-Path $shPath) {
    $m = Select-String -Path $shPath -Pattern 'curl -s -H "x-pipeline-client: ui"' | Select-Object -First 1
    if ($m) { $healthCmd = $m.Line.Trim() }
  }
  if (-not $healthCmd) { $healthCmd = "echo '(missing health command)'" }

  $script = @"
set -euo pipefail
echo '=== API Health ==='
$healthCmd || echo '(unreachable)'
echo ''
echo '=== LiteLLM / vLLM Health ==='
curl -fsS --max-time 2 "http://127.0.0.1:$LiteLlmPort/health/liveliness" 2>/dev/null || echo '(litellm down)'
echo ''
curl -fsS --max-time 2 "http://127.0.0.1:$VllmPort/health" 2>/dev/null || echo '(vllm down)'
echo ''
pgrep -af 'vllm|litellm' || echo '(none)'
echo '=== pipeline.log (last 30 lines) ==='
tail -n 30 /content/pipeline.log 2>/dev/null || echo '(missing)'
echo '=== Active Tunnels ==='
pgrep -af 'cloudflared|pinggy' || echo '(none)'
echo '=== ollama ps ==='
ollama ps 2>/dev/null || echo '(ollama not running)'
echo '=== nvidia-smi ==='
nvidia-smi 2>/dev/null || echo '(no GPU)'
"@
  Invoke-RemoteBash -Script $script
}

function Cmd-Logs {
  $script = @'
set -euo pipefail
echo '=== /content/pipeline.log ==='
tail -n 60 /content/pipeline.log 2>/dev/null || echo '(missing)'
echo ''
echo '=== /content/vllm.log ==='
tail -n 40 /content/vllm.log 2>/dev/null || echo '(missing)'
echo ''
echo '=== /content/litellm.log ==='
tail -n 40 /content/litellm.log 2>/dev/null || echo '(missing)'
echo ''
echo '=== /content/ollama.log ==='
tail -n 40 /content/ollama.log 2>/dev/null || echo '(missing)'
echo ''
echo '=== /content/cloudflared_ui.log ==='
tail -n 20 /content/cloudflared_ui.log 2>/dev/null || echo '(missing)'
'@
  Invoke-RemoteBash -Script $script
}

function Cmd-SwitchModels {
  $OverwriteEnv = '1'
  Cmd-Setup
  if ($PruneSmallModels) {
    Invoke-RemoteBash -Script "ollama rm gemma3:4b llama3.2:1b || true"
  }
  Write-Host "Models updated. Re-run '.\colab.ps1 start -Session $Session' to restart the UI/API."
}

function Cmd-Colibri {
  $cloneLine = Get-ColibriCloneLine
  $script = @"
set -euo pipefail
if [[ ! -d /content/colibri/.git ]]; then
  $cloneLine
fi
cd /content/colibri/c
make qwen36 CUDA=1 CUDA_ARCH=native
echo ''
echo 'Colibri built. Configure COLI_CUDA=1, PRIMARY_SLM_BASE_URL (port 8000 /v1), and PRIMARY_SLM_MODEL in /content/agent_pipline/.env.'
"@
  Invoke-RemoteBash -Script $script
}

function Cmd-Ssh {
  Require-ColabCli
  & colab ssh -s $Session -- bash -lc "cd '$RepoDir' 2>/dev/null || cd /content; exec bash -l"
}

function Cmd-Doctor {
  Invoke-RemoteBash -Script "set -euo pipefail; cd '$RepoDir' && pnpm agentp doctor --deep"
}

function Cmd-Diagnose {
  Invoke-RemoteBash -Script "set -euo pipefail; cd '$RepoDir' && pnpm agentp runs diagnose --latest"
}

function Cmd-Stop {
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    Invoke-RemoteBash -Script "pkill -f 'vllm.entrypoints.openai.api_server' || true; pkill -f 'litellm --config' || true" 2>&1 | Out-Null
  }
  catch { }
  finally {
    $ErrorActionPreference = $prevEap
  }
  Require-ColabCli
  & colab stop -s $Session
}

switch ($Command) {
  'up' { Cmd-New; Cmd-Setup; Cmd-Start }
  'new' { Cmd-New }
  'setup' { Cmd-Setup }
  'start' { Cmd-Start }
  'status' { Cmd-Status }
  'doctor' { Cmd-Doctor }
  'diagnose' { Cmd-Diagnose }
  'ssh' { Cmd-Ssh }
  'logs' { Cmd-Logs }
  'switch-models' { Cmd-SwitchModels }
  'colibri' { Cmd-Colibri }
  'stop' { Cmd-Stop }
  'help' { Get-Help $PSCommandPath -Examples }
}
