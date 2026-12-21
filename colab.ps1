<#
.SYNOPSIS
  Native Windows PowerShell launcher for Google Colab CLI + agent_pipline (GPU-enabled).

.DESCRIPTION
  Wraps the local `colab` CLI directly from PowerShell (no chmod or WSL required).
  Sessions created via `new` or `up` are tracked in colab-cli so they do not
  show `[?]` in `colab sessions`.

.EXAMPLES
  .\colab.ps1 up -Session agent-pipline -Gpu L4
  .\colab.ps1 up -Session agent-pipline -Gpu A100 -HighMem
  .\colab.ps1 setup -Session agent-pipline
  .\colab.ps1 start -Session agent-pipline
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

  [string]$PrimaryModel = '',
  [string]$SecondaryModel = '',
  [string]$ContextLength = '',
  [string]$KvCacheType = 'q8_0',
  [string]$FlashAttention = '1',
  [string]$NumParallel = '',
  [string]$MaxLoadedModels = '2',
  [string]$KeepAlive = '-1',
  [string]$OverwriteEnv = '1',
  [string]$InstallVoiceModels = '',
  [string]$GeminiApiKey = '',
  [switch]$PruneSmallModels,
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
  $cloneLine = Get-RepoCloneLine
  $script = @"
set -euo pipefail
export GPU_PROFILE='$Profile'
export PRIMARY_SLM_MODEL='$PrimaryModel'
export SECONDARY_SLM_MODEL='$SecondaryModel'
export OLLAMA_CONTEXT_LENGTH='$ContextLength'
export OLLAMA_KV_CACHE_TYPE='$KvCacheType'
export OLLAMA_FLASH_ATTENTION='$FlashAttention'
export OLLAMA_NUM_PARALLEL='$NumParallel'
export OLLAMA_MAX_LOADED_MODELS='$MaxLoadedModels'
export OLLAMA_KEEP_ALIVE='$KeepAlive'
export OVERWRITE_ENV='$OverwriteEnv'
export INSTALL_VOICE_MODELS='$InstallVoiceModels'
export GEMINI_API_KEY='$GeminiApiKey'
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

if [[ "`$PROFILE" == "A100_80G" ]]; then
  PRIMARY_SLM_MODEL="`${PRIMARY_SLM_MODEL:-gemma4:12b-it-q8_0}"
  SECONDARY_SLM_MODEL="`${SECONDARY_SLM_MODEL:-qwen3:8b-q8_0}"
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

export PRIMARY_SLM_MODEL SECONDARY_SLM_MODEL OLLAMA_CONTEXT_LENGTH OLLAMA_KV_CACHE_TYPE OLLAMA_FLASH_ATTENTION OLLAMA_NUM_PARALLEL OLLAMA_MAX_LOADED_MODELS OLLAMA_KEEP_ALIVE
[[ -n "`$OVERWRITE_ENV" ]] && export OVERWRITE_ENV || unset OVERWRITE_ENV
[[ -n "`$INSTALL_VOICE_MODELS" ]] && export INSTALL_VOICE_MODELS || unset INSTALL_VOICE_MODELS
[[ -n "`$GEMINI_API_KEY" ]] && export GEMINI_API_KEY || unset GEMINI_API_KEY

echo "Detected VRAM: `${VRAM_GB} GB -> Profile: `$PROFILE"
echo "Primary: `$PRIMARY_SLM_MODEL | Secondary: `$SECONDARY_SLM_MODEL | Context: `$OLLAMA_CONTEXT_LENGTH | KV: `$OLLAMA_KV_CACHE_TYPE | Parallel: `$OLLAMA_NUM_PARALLEL | KeepAlive: `$OLLAMA_KEEP_ALIVE"

if [[ -d "`$REPO_DIR/.git" ]]; then
  git -C "`$REPO_DIR" pull --ff-only
else
  $cloneLine
fi

cd "`$REPO_DIR"
bash deploy/colab/setup.sh
"@
  Invoke-RemoteBash -Script $script
}

function Cmd-Start {
  $script = @"
set -euo pipefail
TUNNEL_LOG="/content/start_tunnel.log"
pkill -f 'deploy/colab/start.py' || true
rm -f "`$TUNNEL_LOG"

setsid nohup python3 -u '$RepoDir/deploy/colab/start.py' --tunnel --port '$UiPort' --api-port '$ApiPort' >"`$TUNNEL_LOG" 2>&1 </dev/null &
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
