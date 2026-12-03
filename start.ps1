<#
  CamLink one-shot launcher. Run from anywhere:

      powershell -ExecutionPolicy Bypass -File .\start.ps1            # desktop app (default)
      powershell -ExecutionPolicy Bypass -File .\start.ps1 -Browser   # web dashboard instead

  What it does:
    1. First run: asks for the camera login and writes .env (gitignored).
    2. Checks each camera (single camera: finds it again if its IP changed).
    3. npm install (first run) + build; checks every camera's login and asks for rejected passwords.
    4. Downloads MediaMTX v1.21.4 (SHA-256 verified) into tools\ on first run and starts it.
    5. Starts the CamLink server.
    6. Opens the desktop app (Python + VLC; app\.venv is created on first run). Closing it stops everything.
       With -Browser, opens http://localhost:3010 instead; Ctrl+C stops everything.
#>
param([switch]$Browser)
$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1's progress bar makes Invoke-WebRequest downloads crawl.
$ProgressPreference = 'SilentlyContinue'
Set-Location -LiteralPath $PSScriptRoot

$MtxVersion = '1.21.4'
$AppUrl = 'http://localhost:3010'   # opened in the browser
# PowerShell 5.1 resolves 'localhost' to ::1 and doesn't fall back to IPv4; the server listens on 127.0.0.1.
$ApiUrl = 'http://127.0.0.1:3010'
$EnvFile = Join-Path $PSScriptRoot '.env'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-Step([string]$msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Write-Ok([string]$msg) { Write-Host "    $msg" -ForegroundColor Green }
function Write-Warn2([string]$msg) { Write-Host "    $msg" -ForegroundColor Yellow }

function Read-EnvFile {
  $vals = @{}
  if (Test-Path $EnvFile) {
    foreach ($line in [IO.File]::ReadAllLines($EnvFile)) {
      if ($line -match '^\s*([A-Z0-9_]+)\s*=\s*(.*)$') {
        $v = $Matches[2].Trim()
        if ($v.Length -ge 2 -and (($v[0] -eq "'" -and $v[-1] -eq "'") -or ($v[0] -eq '"' -and $v[-1] -eq '"'))) { $v = $v.Substring(1, $v.Length - 2) }
        $vals[$Matches[1]] = $v
      }
    }
  }
  return $vals
}

function Set-EnvValue([string]$key, [string]$value) {
  $lines = @()
  if (Test-Path $EnvFile) { $lines = @([IO.File]::ReadAllLines($EnvFile)) }
  $found = $false
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match "^\s*$key\s*=") { $lines[$i] = "$key=$value"; $found = $true }
  }
  if (-not $found) { $lines += "$key=$value" }
  [IO.File]::WriteAllText($EnvFile, (($lines -join "`r`n") + "`r`n"), $Utf8NoBom)
}

function Test-IPv4([string]$s) {
  return [bool]($s -match '^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$')
}

function Test-Port([string]$ip, [int]$port, [int]$timeoutMs = 3000) {
  $c = New-Object Net.Sockets.TcpClient
  try {
    $t = $c.ConnectAsync($ip, $port)
    return ($t.Wait($timeoutMs) -and $c.Connected)
  } catch { return $false } finally { $c.Dispose() }
}

function Find-Camera([string]$knownIp) {
  # Scan the /24 of the last known IP first, then every other local IPv4 /24 this PC is on
  # (e.g. after moving the camera from the hotspot to the router's Wi-Fi).
  $prefixes = @(($knownIp -split '\.')[0..2] -join '.')
  Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' -and $_.PrefixLength -ge 16 } |
    ForEach-Object { ($_.IPAddress -split '\.')[0..2] -join '.' } |
    ForEach-Object { if ($prefixes -notcontains $_) { $prefixes += $_ } }
  foreach ($p in $prefixes) {
    $hit = Find-CameraIn $p
    if ($hit) { return $hit }
  }
  return $null
}

function Find-CameraIn([string]$prefix) {
  # Hosts in $prefix.0/24 with ONVIF (8000) and RTSP (5543) open.
  Write-Warn2 "Scanning $prefix.0/24 for the camera (ports 8000 + 5543)..."
  $clients = @{}
  foreach ($n in 2..254) {
    $ip = "$prefix.$n"
    $c = New-Object Net.Sockets.TcpClient
    $clients[$ip] = @{ Client = $c; Task = $c.ConnectAsync($ip, 8000) }
  }
  Start-Sleep -Milliseconds 2000
  $hits = @()
  foreach ($ip in $clients.Keys) {
    $e = $clients[$ip]
    if ($e.Task.IsCompleted -and -not $e.Task.IsFaulted -and $e.Client.Connected) { $hits += $ip }
    $e.Client.Dispose()
  }
  foreach ($ip in $hits) { if (Test-Port $ip 5543) { return $ip } }
  return $null
}

function Wait-Http([string]$url, [int]$seconds) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    try { Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 2 | Out-Null; return $true } catch { Start-Sleep -Milliseconds 500 }
  }
  return $false
}

# ---------------------------------------------------------------- 0. Node
Write-Step 'Checking Node.js'
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js is not installed (need >= 22.9): https://nodejs.org' }
Write-Ok ("node " + (node -v))

# ---------------------------------------------------------------- 1. .env
$envVals = Read-EnvFile
if (-not $envVals['CAMERA_PASS']) {
  Write-Step 'First run: camera login (saved to .env, which git ignores)'
  do {
    $ip = Read-Host 'Camera IP address (press Enter for 192.168.137.78)'
    if (-not $ip) { $ip = '192.168.137.78' }
    $validIp = Test-IPv4 $ip
    if (-not $validIp) { Write-Warn2 "'$ip' is not an IP address like 192.168.137.78 - try again." }
  } while (-not $validIp)
  $user = Read-Host 'Camera username (press Enter for admin)'
  if (-not $user) { $user = 'admin' }
  $sec = Read-Host 'Camera password (input hidden)' -AsSecureString
  $pass = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
  if (-not $pass) { throw 'A camera password is required.' }
  if (-not (Test-Path $EnvFile)) { Copy-Item (Join-Path $PSScriptRoot '.env.example') $EnvFile }
  Set-EnvValue 'CAMERA_IP' $ip
  Set-EnvValue 'CAMERA_USER' $user
  if ($pass.Contains("'")) { Set-EnvValue 'CAMERA_PASS' ('"' + $pass + '"') } else { Set-EnvValue 'CAMERA_PASS' ("'" + $pass + "'") }
  $pass = $null
  $envVals = Read-EnvFile
  Write-Ok '.env written'
}

# ---------------------------------------------------------------- 2. Cameras
$camIps = @($envVals['CAMERA_IP'] -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
Write-Step "Checking camera(s): $($camIps -join ', ')"
$onvifPort = 8000
if ($envVals['CAMERA_ONVIF_PORT']) { $onvifPort = [int]$envVals['CAMERA_ONVIF_PORT'] }
if ($camIps.Count -le 1) {
  # Single camera: if it moved (hotspot DHCP), find it and update .env.
  $camIp = $camIps[0]
  if (-not (Test-IPv4 $camIp)) {
    Write-Warn2 "CAMERA_IP in .env is not a valid IP address; searching the local networks instead."
    $camIp = '192.168.137.1'
  }
  if (Test-Port $camIp $onvifPort) {
    Write-Ok 'Camera reachable'
  } else {
    $found = Find-Camera $camIp
    if ($found -eq $camIp) {
      Write-Ok 'Camera reachable (was slow to wake up)'
    } elseif ($found) {
      Write-Ok "Camera found at $found (was $camIp) - updating .env"
      Set-EnvValue 'CAMERA_IP' $found
    } else {
      Write-Warn2 'Camera not found. Continuing anyway; the app keeps retrying and shows status in the UI.'
    }
  }
} else {
  # Several cameras: report each; a scan can't tell which camera moved, so don't rewrite .env.
  for ($i = 0; $i -lt $camIps.Count; $i++) {
    $n = $i + 1
    $port = $onvifPort
    if ($envVals["CAMERA_${n}_ONVIF_PORT"]) { $port = [int]$envVals["CAMERA_${n}_ONVIF_PORT"] }
    if (Test-Port $camIps[$i] $port) { Write-Ok "cam$n $($camIps[$i]) reachable" }
    else { Write-Warn2 "cam$n $($camIps[$i]) not reachable - the app keeps retrying; check its IP in the ezyKam+ app." }
  }
}

# ---------------------------------------------------------------- 3. Install + build
if (-not (Test-Path (Join-Path $PSScriptRoot 'node_modules'))) {
  Write-Step 'Installing dependencies (first run)'
  npm install --no-fund --no-audit
  if ($LASTEXITCODE -ne 0) { throw 'npm install failed' }
}
Write-Step 'Building'
npm run build --silent
if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
Write-Ok 'Built'

# ---------------------------------------------------------------- 3b. Camera logins
Write-Step 'Checking camera logins'
$loginJson = & node 'dist/scripts/check-logins.js' 2>$null
try { $logins = @($loginJson | ConvertFrom-Json) } catch { $logins = @() }
foreach ($l in $logins) {
  switch ($l.status) {
    'ok' { Write-Ok "cam$($l.n) $($l.host): login OK" }
    'auth' {
      Write-Warn2 "cam$($l.n) $($l.host) rejected the password."
      $sec = Read-Host "Password for cam$($l.n) $($l.host) (input hidden, Enter to skip)" -AsSecureString
      $pass = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
      if ($pass) {
        if ($pass.Contains("'")) { Set-EnvValue "CAMERA_$($l.n)_PASS" ('"' + $pass + '"') } else { Set-EnvValue "CAMERA_$($l.n)_PASS" ("'" + $pass + "'") }
        Write-Ok "Saved as CAMERA_$($l.n)_PASS in .env"
      }
      $pass = $null
    }
    default { Write-Warn2 "cam$($l.n) $($l.host): $($l.status) - $($l.message)" }
  }
}

# ---------------------------------------------------------------- 4. MediaMTX
$mtxProc = $null
$serverProc = $null
$logDir = Join-Path $PSScriptRoot 'logs'
New-Item -ItemType Directory -Force $logDir | Out-Null
try {
  Write-Step 'Starting MediaMTX (video relay)'
  if (Test-Port '127.0.0.1' 9997 500) {
    Write-Ok 'Already running on :9997 - reusing it'
  } else {
    $mtxDir = Join-Path $PSScriptRoot "tools\mediamtx-$MtxVersion"
    $mtxExe = Join-Path $mtxDir 'mediamtx.exe'
    if (-not (Test-Path $mtxExe)) {
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      $name = "mediamtx_v${MtxVersion}_windows_amd64.zip"
      $base = "https://github.com/bluenviron/mediamtx/releases/download/v$MtxVersion"
      $zip = Join-Path $env:TEMP $name
      $sumsFile = Join-Path $env:TEMP "mediamtx-$MtxVersion-checksums.sha256"
      Write-Ok "Downloading $name"
      Invoke-WebRequest -Uri "$base/$name" -OutFile $zip -UseBasicParsing
      # Save to a file: PS 5.1 returns .sha256 responses as bytes, not text.
      Invoke-WebRequest -Uri "$base/checksums.sha256" -OutFile $sumsFile -UseBasicParsing
      $line = Get-Content $sumsFile | Where-Object { $_ -match [regex]::Escape($name) } | Select-Object -First 1
      Remove-Item $sumsFile
      $expected = ''
      if ($line -match '^([0-9a-fA-F]{64})') { $expected = $Matches[1].ToUpper() }
      $actual = (Get-FileHash $zip -Algorithm SHA256).Hash
      if (-not $expected -or $actual -ne $expected) { Remove-Item $zip; throw "MediaMTX checksum mismatch (expected '$expected', got '$actual') - aborting" }
      Write-Ok 'Checksum OK'
      New-Item -ItemType Directory -Force $mtxDir | Out-Null
      Expand-Archive -Path $zip -DestinationPath $mtxDir -Force
      Remove-Item $zip
    }
    $mtxProc = Start-Process -FilePath $mtxExe -ArgumentList "`"$(Join-Path $PSScriptRoot 'mediamtx.yml')`"" `
      -WorkingDirectory $mtxDir -WindowStyle Hidden -PassThru `
      -RedirectStandardOutput (Join-Path $logDir 'mediamtx.log') -RedirectStandardError (Join-Path $logDir 'mediamtx.err.log')
    if (-not (Wait-Http 'http://127.0.0.1:9997/v3/paths/list' 10)) { throw "MediaMTX did not start - see logs\mediamtx.log" }
    Write-Ok 'MediaMTX running (if Windows Firewall asks, allow it on private networks)'
  }

  # -------------------------------------------------------------- 5. Server
  Write-Step 'Starting CamLink'
  $busy = Get-NetTCPConnection -LocalPort 3010 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($busy) {
    $who = (Get-Process -Id $busy.OwningProcess -ErrorAction SilentlyContinue).ProcessName
    throw "Port 3010 is already in use by PID $($busy.OwningProcess) ($who). Close it (e.g. Stop-Process -Id $($busy.OwningProcess)) and run again."
  }
  $serverProc = Start-Process -FilePath 'node' -ArgumentList 'dist/server/index.js' -WorkingDirectory $PSScriptRoot `
    -NoNewWindow -PassThru -RedirectStandardOutput (Join-Path $logDir 'server.log') -RedirectStandardError (Join-Path $logDir 'server.err.log')
  if (-not (Wait-Http "$ApiUrl/api/cameras" 20)) { throw 'Server did not start - see logs\server.err.log' }
  Write-Ok "Server up at $AppUrl"

  # Streams are pulled on demand (when a viewer opens), so wait for the cameras to be online, not for video.
  Write-Step 'Waiting for the camera(s) to come online'
  $cams = @()
  for ($i = 0; $i -lt 20; $i++) {
    try {
      $cams = @(Invoke-RestMethod "$ApiUrl/api/cameras" -TimeoutSec 3)
      if ($cams.Count -gt 0 -and @($cams | Where-Object { $_.health.status -ne 'online' }).Count -eq 0) { break }
    } catch { }
    Start-Sleep 1
  }
  foreach ($c in $cams) {
    if ($c.health.status -eq 'online') { Write-Ok "$($c.id) $($c.name): online" }
    else {
      $msg = $c.health.status
      if ($c.health.lastError) { $msg += " - $($c.health.lastError.message)" }
      Write-Warn2 "$($c.id) $($c.name): $msg (the app keeps retrying)"
    }
  }

  if ($Browser) {
    Start-Process $AppUrl
    Write-Host "`nCamLink is running at $AppUrl  -  press Ctrl+C to stop." -ForegroundColor Green
    Write-Host "Logs: $logDir" -ForegroundColor DarkGray
    while (-not $serverProc.HasExited) { Start-Sleep -Seconds 1 }
    Write-Warn2 'Server exited - see logs\server.err.log'
  } else {
    # ------------------------------------------------------------ 6. Desktop app (native VLC decoding)
    Write-Step 'Starting the CamLink desktop app'
    $vlcDll = @("$env:ProgramFiles\VideoLAN\VLC\libvlc.dll", "${env:ProgramFiles(x86)}\VideoLAN\VLC\libvlc.dll") | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $vlcDll) { throw 'VLC (64-bit) is required for the desktop app: winget install VideoLAN.VLC  - or run start.ps1 -Browser' }
    $venv = Join-Path $PSScriptRoot 'app\.venv'
    $py = Join-Path $venv 'Scripts\python.exe'
    if (-not (Test-Path $py)) {
      if (-not (Get-Command python -ErrorAction SilentlyContinue)) { throw 'Python 3 (64-bit) is required for the desktop app - or run start.ps1 -Browser' }
      Write-Ok 'Creating the app''s Python environment (first run)'
      python -m venv $venv
      if ($LASTEXITCODE -ne 0) { throw 'Could not create app\.venv' }
    }
    & $py -m pip install --disable-pip-version-check --quiet -r (Join-Path $PSScriptRoot 'app\requirements.txt')
    if ($LASTEXITCODE -ne 0) { throw 'pip install of the app requirements failed' }
    Write-Ok "Desktop app open - close its window to stop CamLink. Logs: $logDir"
    $appProc = Start-Process -FilePath $py -ArgumentList "`"$(Join-Path $PSScriptRoot 'app\camlink_app.py')`"" `
      -WorkingDirectory $PSScriptRoot -NoNewWindow -PassThru `
      -RedirectStandardError (Join-Path $logDir 'app.err.log')
    while (-not $appProc.HasExited -and -not $serverProc.HasExited) { Start-Sleep -Seconds 1 }
    if ($serverProc.HasExited) { Write-Warn2 'Server exited - see logs\server.err.log' }
    if (-not $appProc.HasExited) { Stop-Process -Id $appProc.Id -Force -ErrorAction SilentlyContinue }
  }
}
finally {
  Write-Host "`nStopping..." -ForegroundColor DarkGray
  if ($serverProc -and -not $serverProc.HasExited) { Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue }
  if ($mtxProc -and -not $mtxProc.HasExited) { Stop-Process -Id $mtxProc.Id -Force -ErrorAction SilentlyContinue }
}
