<#
  Native viewer for a camera — plays H.265 main (or H.264 sub) directly, no browser.

      powershell -ExecutionPolicy Bypass -File .\view.ps1                # camera 1, main stream, ffplay
      powershell -ExecutionPolicy Bypass -File .\view.ps1 -Camera 2      # second camera in CAMERA_IP
      powershell -ExecutionPolicy Bypass -File .\view.ps1 -Stream sub
      powershell -ExecutionPolicy Bypass -File .\view.ps1 -Player vlc

  Source:
    - If CamLink (start.ps1) is running, plays the relay's re-stream rtsp://127.0.0.1:8554/cam<N>_<stream>
      (no password needed; the camera serves one session however many viewers there are).
    - Otherwise asks the camera for its current RTSP URL via ONVIF and connects directly over UDP
      (the E31Q's RTSP-over-TCP stalls).
  The window reconnects automatically if the stream drops. Close it (or press Q / Esc in ffplay) to quit.
#>
param(
  [ValidateRange(1, 64)] [int]$Camera = 1,
  [ValidateSet('main', 'sub')] [string]$Stream = 'main',
  [ValidateSet('ffplay', 'vlc')] [string]$Player = 'ffplay'
)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

function Read-EnvFile {
  $vals = @{}
  if (Test-Path '.env') {
    foreach ($line in [IO.File]::ReadAllLines((Join-Path $PSScriptRoot '.env'))) {
      if ($line -match '^\s*([A-Z0-9_]+)\s*=\s*(.*)$') {
        $v = $Matches[2].Trim()
        if ($v.Length -ge 2 -and (($v[0] -eq "'" -and $v[-1] -eq "'") -or ($v[0] -eq '"' -and $v[-1] -eq '"'))) { $v = $v.Substring(1, $v.Length - 2) }
        $vals[$Matches[1]] = $v
      }
    }
  }
  return $vals
}

function Find-Exe([string]$name, [string[]]$extra) {
  $cmd = Get-Command $name -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  foreach ($p in $extra) { $hit = Get-ChildItem -Path $p -ErrorAction SilentlyContinue | Select-Object -First 1; if ($hit) { return $hit.FullName } }
  return $null
}

function Join-Args([string[]]$items) {
  # Windows PowerShell 5.1's Start-Process doesn't quote array items containing spaces.
  ($items | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } }) -join ' '
}

function Get-Source {
  # 1) CamLink relay, if running and the path is registered.
  $path = "cam${Camera}_$Stream"
  try {
    Invoke-RestMethod "http://127.0.0.1:9997/v3/config/paths/get/$path" -TimeoutSec 2 | Out-Null
    return @{ Url = "rtsp://127.0.0.1:8554/$path"; Transport = 'tcp'; Label = 'CamLink relay' }
  } catch { }
  # 2) Direct to the camera, URL resolved via ONVIF (never hardcoded).
  $envVals = Read-EnvFile
  if (-not $envVals['CAMERA_PASS']) { throw 'No .env with camera login - run start.ps1 once first.' }
  if (-not (Test-Path 'dist/scripts/stream-urls.js')) { throw 'CamLink is not built yet - run start.ps1 once first.' }
  $json = & node 'dist/scripts/stream-urls.js' $Camera 2>&1
  if ($LASTEXITCODE -ne 0) { throw "Could not get the stream URL from camera ${Camera}: $json" }
  $urls = $json | ConvertFrom-Json
  $raw = $urls.$Stream
  if (-not $raw) { throw "Camera $Camera has no $Stream stream." }
  # Per-camera overrides (CAMERA_<n>_USER / CAMERA_<n>_PASS) win over the shared login.
  $u = $envVals["CAMERA_${Camera}_USER"]; if (-not $u) { $u = $envVals['CAMERA_USER'] }
  $p = $envVals["CAMERA_${Camera}_PASS"]; if (-not $p) { $p = $envVals['CAMERA_PASS'] }
  $user = [Uri]::EscapeDataString($u)
  $pass = [Uri]::EscapeDataString($p)
  return @{ Url = ($raw -replace '^rtsp://', "rtsp://${user}:${pass}@"); Transport = 'udp'; Label = 'camera (direct)' }
}

$ffplay = Find-Exe 'ffplay' @("$env:LOCALAPPDATA\Microsoft\WinGet\Packages\Gyan.FFmpeg*\ffmpeg-*\bin\ffplay.exe")
$vlc = Find-Exe 'vlc' @("$env:ProgramFiles\VideoLAN\VLC\vlc.exe", "${env:ProgramFiles(x86)}\VideoLAN\VLC\vlc.exe")
if ($Player -eq 'ffplay' -and -not $ffplay) { Write-Host 'ffplay not found, using VLC.' -ForegroundColor Yellow; $Player = 'vlc' }
if ($Player -eq 'vlc' -and -not $vlc) { throw 'Neither ffplay nor VLC found. Install one: winget install Gyan.FFmpeg  (or VideoLAN.VLC)' }

$camIps = @((Read-EnvFile)['CAMERA_IP'] -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
if ($camIps.Count -gt 0 -and $Camera -gt $camIps.Count) { throw "Camera $Camera isn't configured: CAMERA_IP in .env lists $($camIps.Count) camera(s)." }
$title = "Camera $Camera $(if ($camIps.Count -ge $Camera) { '(' + $camIps[$Camera - 1] + ') ' })- $Stream"
$attempt = 0
while ($true) {
  try {
    $src = Get-Source
  } catch {
    $attempt++
    $wait = [Math]::Min(10, 2 * $attempt)
    Write-Host "$($_.Exception.Message) Retrying in $wait s (Ctrl+C to quit)..." -ForegroundColor Yellow
    Start-Sleep -Seconds $wait
    continue
  }
  Write-Host "Playing $Stream from $($src.Label) with $Player ..." -ForegroundColor Cyan

  if ($Player -eq 'ffplay') {
    # Low-latency playback; H.265 decodes natively. Large probe so H.265 parameter sets are found.
    $playerArgs = @('-hide_banner', '-loglevel', 'warning',
      '-rtsp_transport', $src.Transport, '-fflags', 'nobuffer', '-flags', 'low_delay', '-framedrop',
      # Big UDP receive buffer: 2304x1296 keyframes arrive as bursts of hundreds of packets.
      '-buffer_size', '8388608', '-reorder_queue_size', '2000',
      '-probesize', '1000000', '-analyzeduration', '1000000',
      '-timeout', '8000000',
      '-window_title', $title, '-x', '1280', '-y', '720', $src.Url)
    $p = Start-Process -FilePath $ffplay -ArgumentList (Join-Args $playerArgs) -NoNewWindow -PassThru -Wait
  } else {
    $tcp = if ($src.Transport -eq 'tcp') { '--rtsp-tcp' } else { '--no-rtsp-tcp' }
    $playerArgs = @($tcp, '--network-caching=300', '--rtsp-timeout=8', '--meta-title', $title, '--play-and-exit', $src.Url)
    $p = Start-Process -FilePath $vlc -ArgumentList (Join-Args $playerArgs) -PassThru -Wait
  }

  # ffplay exits 0 when the user closes the window or presses Q/Esc; anything else is a stream failure.
  if ($p.ExitCode -eq 0) { break }
  $attempt++
  $wait = [Math]::Min(10, 2 * $attempt)
  Write-Host "Stream dropped (exit $($p.ExitCode)). Reconnecting in $wait s - Ctrl+C to quit." -ForegroundColor Yellow
  Start-Sleep -Seconds $wait
}
