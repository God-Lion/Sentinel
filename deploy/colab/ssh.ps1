param(
  [string]$HostName = $env:CF_SSH_HOST,
  [string]$DriveKeyPath = "G:\My Drive\colab_ssh\id_ed25519",
  [string]$LocalKeyPath = (Join-Path $env:USERPROFILE ".ssh\colab_id_ed25519"),
  [switch]$KeepDriveKey
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($HostName)) {
  Write-Error "Provide -HostName <cf-ssh-hostname> or set `$env:CF_SSH_HOST."
  exit 1
}

if (-not (Get-Command ssh -ErrorAction SilentlyContinue)) {
  Write-Error "OpenSSH client ('ssh') not found in PATH."
  exit 1
}

if (-not (Get-Command cloudflared -ErrorAction SilentlyContinue)) {
  Write-Error "'cloudflared' not found in PATH. Install it (e.g. winget install Cloudflare.cloudflared) and retry."
  exit 1
}

$sshDir = Split-Path -Parent $LocalKeyPath
if (-not (Test-Path $sshDir)) {
  New-Item -ItemType Directory -Force -Path $sshDir | Out-Null
}

if (Test-Path $DriveKeyPath) {
  Copy-Item -Path $DriveKeyPath -Destination $LocalKeyPath -Force
  Write-Host "Copied session key from '$DriveKeyPath' -> '$LocalKeyPath'"
  if (-not $KeepDriveKey) {
    Remove-Item -Path $DriveKeyPath -Force
    Write-Host "Removed temporary key from Drive ('$DriveKeyPath')."
  }
} elseif (-not (Test-Path $LocalKeyPath)) {
  Write-Error "Neither Drive key ('$DriveKeyPath') nor local key ('$LocalKeyPath') exists."
  exit 1
}

# Lock down NTFS permissions so Windows OpenSSH accepts the private key.
$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
icacls $LocalKeyPath /inheritance:r | Out-Null
icacls $LocalKeyPath /grant:r "${currentUser}:R" | Out-Null
if ($LASTEXITCODE -ne 0) {
  Write-Error "Failed to restrict permissions on '$LocalKeyPath'."
  exit $LASTEXITCODE
}

$proxyCmd = "cloudflared access tcp --hostname $HostName --url %h:%p"
Write-Host "Connecting to root@$HostName via cloudflared..."
& ssh -i $LocalKeyPath -o "ProxyCommand=$proxyCmd" "root@$HostName"
exit $LASTEXITCODE
