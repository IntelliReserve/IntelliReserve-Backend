<#
  IntelliReserve local launcher (Windows PowerShell 5.1+).
  Called by Start-IntelliReserve.bat / Stop-IntelliReserve.bat in the backend repository.
  The frontend repository must be cloned next to it, as "frontend" or "IntelliReserve-Frontend"
  (or set IR_FRONTEND_DIR to its path).

    start            check prerequisites, start MongoDB (Docker) and the four services, open the browser
    start -Setup     first-time setup / repair: install dependencies, create venvs, .env, train model,
                     create the MongoDB container, seed rooms, create the first admin, pull TinyLlama
    stop             stop ONLY the processes (and the MongoDB container) this launcher started
    status           show what is running

  Safety rules
    * Never deletes Docker containers or volumes, databases, .env files or user data.
    * Never prints secrets from backend\.env.
    * A service whose port is already in use is left alone (not started twice, never stopped).
    * Processes are recorded in .ir-run\processes.json with their start time; "stop" kills a
      PID only if it still has that start time, so a reused PID is never killed by mistake.
#>
param(
  [Parameter(Position = 0)][ValidateSet('start', 'stop', 'status')][string]$Action = 'start',
  [switch]$Setup,
  [switch]$NoBrowser,
  [switch]$StopDatabase
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$Backend = Split-Path -Parent $PSScriptRoot
$Parent = Split-Path -Parent $Backend
function Find-Frontend {
  $candidates = @()
  if ($env:IR_FRONTEND_DIR) { $candidates += $env:IR_FRONTEND_DIR }
  $candidates += (Join-Path $Parent 'frontend'), (Join-Path $Parent 'IntelliReserve-Frontend')
  foreach ($c in $candidates) { if (Test-Path (Join-Path $c 'package.json')) { return (Resolve-Path $c).Path } }
  return $null
}
$Frontend = Find-Frontend
$RunDir = Join-Path $Backend '.ir-run'
$LogDir = Join-Path $RunDir 'logs'
$StateFile = Join-Path $RunDir 'processes.json'
$Container = 'ir-mongo'
$Volume = 'ir-mongo-data'
$ForecastPy = Join-Path $Backend '.venv\Scripts\python.exe'
$ChatPy = Join-Path $Backend 'chat_api\.venv\Scripts\python.exe'
$AppUrl = 'http://localhost:5173'

function Say([string]$msg, [string]$color = 'Gray') { Write-Host $msg -ForegroundColor $color }
function Ok([string]$msg) { Say "  [ OK ] $msg" 'Green' }
function Warn([string]$msg) { Say "  [WARN] $msg" 'Yellow' }
function Info([string]$msg) { Say "  [....] $msg" 'Cyan' }
function Fail([string]$msg) { Say "  [FAIL] $msg" 'Red' }

function Find-Exe([string]$name, [string[]]$candidates) {
  $cmd = Get-Command $name -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  foreach ($c in $candidates) { if ($c -and (Test-Path $c)) { return $c } }
  return $null
}

$Docker = Find-Exe 'docker' @("$env:LOCALAPPDATA\Programs\DockerDesktop\resources\bin\docker.exe", "$env:ProgramFiles\Docker\Docker\resources\bin\docker.exe")
$DockerDesktop = Find-Exe 'Docker Desktop.exe' @("$env:LOCALAPPDATA\Programs\DockerDesktop\Docker Desktop.exe", "$env:ProgramFiles\Docker\Docker\Docker Desktop.exe")
$Ollama = Find-Exe 'ollama' @("$env:LOCALAPPDATA\Programs\Ollama\ollama.exe", "$env:ProgramFiles\Ollama\ollama.exe")
$Node = Find-Exe 'node' @("$env:ProgramFiles\nodejs\node.exe")
$Npm = Find-Exe 'npm.cmd' @("$env:ProgramFiles\nodejs\npm.cmd")

# ---------------------------------------------------------------- state file
function Get-State {
  if (-not (Test-Path $StateFile)) { return @() }
  # PS 5.1 ConvertFrom-Json emits a JSON array as ONE object; enumerate it explicitly.
  try { $data = Get-Content $StateFile -Raw | ConvertFrom-Json } catch { return @() }
  return @($data | ForEach-Object { $_ })
}
function Save-State($entries) {
  New-Item -ItemType Directory -Force $RunDir | Out-Null
  if (@($entries).Count -eq 0) { Remove-Item $StateFile -ErrorAction SilentlyContinue; return }
  ConvertTo-Json -InputObject @($entries) -Depth 4 | Set-Content -Path $StateFile -Encoding UTF8
}
function Test-OwnedProcess($entry) {
  # True only if the PID is alive AND was started at the recorded time (guards against PID reuse).
  if (-not $entry.pid) { return $false }
  $p = Get-Process -Id $entry.pid -ErrorAction SilentlyContinue
  if (-not $p) { return $false }
  try {
    # Both sides in UTC: a [datetime] cast of an ISO "...Z" string yields LOCAL time.
    $recorded = ([datetime]$entry.startedUtc).ToUniversalTime()
    return ([math]::Abs(($p.StartTime.ToUniversalTime() - $recorded).TotalSeconds) -lt 2)
  } catch { return $false }
}
function Test-PidAlive($entry) {
  return [bool]($entry.pid -and (Get-Process -Id $entry.pid -ErrorAction SilentlyContinue))
}

# ---------------------------------------------------------------- helpers
function Test-Port([int]$port) {
  return [bool](Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)
}
function Test-Http([string]$url, [int]$timeoutSec = 3) {
  try {
    $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec $timeoutSec
    return ($r.StatusCode -ge 200 -and $r.StatusCode -lt 500)
  } catch { return $false }
}
function Wait-Http([string]$url, [int]$seconds) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    if (Test-Http $url 3) { return $true }
    Start-Sleep -Milliseconds 1000
  }
  return $false
}
function Invoke-Checked([string]$what, [scriptblock]$block) {
  Info $what
  & $block
  if ($LASTEXITCODE -ne 0) { throw "$what failed (exit code $LASTEXITCODE)" }
}
function Get-EnvValue([string]$key) {
  $file = Join-Path $Backend '.env'
  if (-not (Test-Path $file)) { return $null }
  foreach ($line in Get-Content $file) {
    if ($line -match "^\s*$key\s*=\s*(.*)$") { return $Matches[1].Trim() }
  }
  return $null
}
function Invoke-Mongo([string]$js) {
  $out = & $Docker exec $Container mongosh --quiet --eval $js 2>$null
  return ($out | Out-String).Trim()
}

# ---------------------------------------------------------------- docker + mongo
function Initialize-Docker {
  if (-not $Docker) { throw 'Docker is not installed. Install Docker Desktop (free for personal use), then run Start-IntelliReserve.bat --setup.' }
  & $Docker info *> $null
  if ($LASTEXITCODE -eq 0) { Ok 'Docker is running'; return }
  if (-not $DockerDesktop) { throw 'Docker is not running. Start Docker Desktop and try again.' }
  Info 'Starting Docker Desktop (this can take a minute)...'
  Start-Process -FilePath $DockerDesktop | Out-Null
  $deadline = (Get-Date).AddSeconds(150)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 3
    & $Docker info *> $null
    if ($LASTEXITCODE -eq 0) { Ok 'Docker is running'; return }
  }
  throw 'Docker did not become ready within 150 seconds. Open Docker Desktop and try again.'
}

function Initialize-Mongo([ref]$state) {
  $status = (& $Docker inspect -f '{{.State.Status}}' $Container 2>$null | Out-String).Trim()
  if (-not $status) {
    if (-not $Setup) { throw "MongoDB container '$Container' does not exist. Run Start-IntelliReserve.bat --setup to create it." }
    Info "Creating MongoDB container '$Container' (data in Docker volume '$Volume')"
    & $Docker run -d --name $Container -p 127.0.0.1:27017:27017 -v "${Volume}:/data/db" mongo:7 --replSet rs0 --bind_ip_all | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'docker run failed' }
    $state.Value += [pscustomobject]@{ name = 'mongodb'; kind = 'container'; container = $Container; startedUtc = (Get-Date).ToUniversalTime().ToString('o') }
  } elseif ($status -ne 'running') {
    if (Test-Port 27017) { throw "Port 27017 is used by another program, so '$Container' cannot start. Stop that program first." }
    Info "Starting existing MongoDB container '$Container'"
    & $Docker start $Container | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "docker start $Container failed" }
    $state.Value += [pscustomobject]@{ name = 'mongodb'; kind = 'container'; container = $Container; startedUtc = (Get-Date).ToUniversalTime().ToString('o') }
  } else {
    Ok "MongoDB container '$Container' already running"
  }

  # Wait for mongod, then for the replica set to have a writable primary.
  $deadline = (Get-Date).AddSeconds(60)
  while ((Invoke-Mongo 'db.runCommand({ping:1}).ok') -ne '1') {
    if ((Get-Date) -gt $deadline) { throw 'MongoDB did not answer within 60 seconds (see: docker logs ir-mongo)' }
    Start-Sleep -Seconds 1
  }
  $rs = Invoke-Mongo 'try { rs.status().ok } catch (e) { e.codeName }'
  if ($rs -eq 'NotYetInitialized') {
    if (-not $Setup) { throw 'The MongoDB replica set is not initialised. Run Start-IntelliReserve.bat --setup.' }
    Info 'Initialising replica set rs0'
    Invoke-Mongo "rs.initiate({_id:'rs0',members:[{_id:0,host:'localhost:27017'}]}).ok" | Out-Null
  }
  $deadline = (Get-Date).AddSeconds(60)
  while ((Invoke-Mongo 'db.hello().isWritablePrimary') -ne 'true') {
    if ((Get-Date) -gt $deadline) { throw 'The replica set has no primary after 60 seconds (see: docker logs ir-mongo)' }
    Start-Sleep -Seconds 1
  }
  Ok 'MongoDB replica set rs0 is ready'
}

# ---------------------------------------------------------------- setup / repair
function New-Secret {
  $bytes = New-Object byte[] 48
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  return -join ($bytes | ForEach-Object { $_.ToString('x2') })
}

function Find-Python311 {
  $py = Get-Command py -ErrorAction SilentlyContinue
  if ($py) {
    $path = (& py -3.11 -c 'import sys; print(sys.executable)' 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -eq 0 -and $path) { return $path }
  }
  $candidate = "$env:LOCALAPPDATA\Programs\Python\Python311\python.exe"
  if (Test-Path $candidate) { return $candidate }
  return $null
}

function Assert-Frontend {
  if (-not $Frontend) {
    throw "Frontend repository not found. Clone it next to this folder as 'frontend' (or 'IntelliReserve-Frontend'), or set IR_FRONTEND_DIR to its path."
  }
}

function Invoke-Setup {
  Say "`nSetup / repair" 'White'
  Assert-Frontend
  if (-not $Node -or -not $Npm) { throw 'Node.js 22+ is required (https://nodejs.org).' }
  # Parse 'node --version' (PS 5.1 mangles quotes inside native arguments, so no -p script).
  $nodeMajor = 0
  if (((& $Node --version) | Out-String) -match 'v(\d+)\.') { $nodeMajor = [int]$Matches[1] }
  if ($nodeMajor -lt 22) { throw "Node.js 22+ is required (found $nodeMajor)." }

  foreach ($dir in @($Backend, $Frontend)) {
    $leaf = Split-Path $dir -Leaf
    if (Test-Path (Join-Path $dir 'node_modules')) {
      # Not reinstalled: npm ci deletes node_modules, which breaks dev servers running from it.
      Ok "$leaf\node_modules present (delete it and run setup again to reinstall)"
      continue
    }
    Push-Location $dir
    try { Invoke-Checked "npm ci in $leaf" { & $Npm ci --no-audit --no-fund } } finally { Pop-Location }
  }

  $envFile = Join-Path $Backend '.env'
  if (-not (Test-Path $envFile)) {
    $text = Get-Content (Join-Path $Backend '.env.example') -Raw
    $text = $text -replace 'SESSION_SECRET=.*', ("SESSION_SECRET=" + (New-Secret))
    Set-Content -Path $envFile -Value $text -Encoding UTF8
    Ok 'Created backend\.env with a new random SESSION_SECRET (not shown)'
  } else { Ok 'backend\.env exists (left unchanged)' }

  $python = Find-Python311
  if (-not $python) { throw 'Python 3.11 is required for the forecasting and chat services (https://www.python.org/downloads/).' }
  # New Python 3.11 venvs bundle old pip and setuptools versions with known advisories, so upgrade them once on creation.
  if (-not (Test-Path $ForecastPy)) {
    Invoke-Checked 'Creating backend\.venv' { & $python -m venv (Join-Path $Backend '.venv') }
    Invoke-Checked 'Upgrading pip and setuptools in backend\.venv' { & $ForecastPy -m pip install --disable-pip-version-check -q --upgrade pip setuptools }
  }
  Invoke-Checked 'Installing forecasting requirements' { & $ForecastPy -m pip install --disable-pip-version-check -q -r (Join-Path $Backend 'requirements.txt') }
  if (-not (Test-Path $ChatPy)) {
    Invoke-Checked 'Creating backend\chat_api\.venv' { & $python -m venv (Join-Path $Backend 'chat_api\.venv') }
    Invoke-Checked 'Upgrading pip and setuptools in backend\chat_api\.venv' { & $ChatPy -m pip install --disable-pip-version-check -q --upgrade pip setuptools }
  }
  Invoke-Checked 'Installing chat requirements' { & $ChatPy -m pip install --disable-pip-version-check -q -r (Join-Path $Backend 'chat_api\requirements.txt') }

  Push-Location $Backend
  try {
    if (-not (Test-Path 'ai\models\prophet_model.json')) {
      if (-not (Test-Path 'ai\dataset\bookings_history.csv')) { Invoke-Checked 'Generating SYNTHETIC training data' { & $ForecastPy ai\dataset\extract_bookings.py --end-date 2026-12-12 --seed 42 } }
      Invoke-Checked 'Preparing dataset' { & $ForecastPy ai\models\prepare_dataset.py }
      # Pinned end date and seed: reproduces the model and metrics documented in docs/ARCHITECTURE.md.
      Invoke-Checked 'Training forecast model' { & $ForecastPy ai\models\train_model.py }
    } else { Ok 'Forecast model present (not retrained)' }
  } finally { Pop-Location }

  $script:SetupDone = $true
}

function Invoke-PostDbSetup {
  Push-Location $Backend
  try {
    Invoke-Checked 'Seeding rooms (only missing rooms are added)' { & $Node seedResources.js }
    $user = Get-EnvValue 'BOOTSTRAP_USERNAME'
    $pass = Get-EnvValue 'BOOTSTRAP_PASSWORD'
    $dbName = 'intellireserve'
    $uri = $env:MONGO_URI
    if (-not $uri) { $uri = Get-EnvValue 'MONGO_URI' }
    if ($uri -and $uri -match 'mongodb(?:\+srv)?://[^/]+/([^?]+)') { $dbName = $Matches[1] }
    $admins = Invoke-Mongo "db.getSiblingDB('$dbName').users.countDocuments({role:'admin',status:'active'})"
    if ($admins -eq '0') {
      if ($user -and $pass) {
        Info 'Creating the first administrator from BOOTSTRAP_USERNAME / BOOTSTRAP_PASSWORD'
        & $Node src\scripts\createAdmin.js
      } else {
        Warn 'No administrator exists. Set BOOTSTRAP_USERNAME and BOOTSTRAP_PASSWORD (12+ chars) in backend\.env and run setup again.'
      }
    } else { Ok "Administrator account exists ($admins active)" }
  } finally { Pop-Location }

  if ($Ollama) {
    if (Wait-Http 'http://127.0.0.1:11434/api/tags' 2) {
      $tags = (Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:11434/api/tags').Content
      if ($tags -notmatch '"tinyllama') { Invoke-Checked 'Downloading TinyLlama (~640 MB, one time)' { & $Ollama pull tinyllama } }
      else { Ok 'TinyLlama model present' }
    }
  } else { Warn 'Ollama not installed: the assistant still works, without the optional TinyLlama date fallback (https://ollama.com).' }
}

# ---------------------------------------------------------------- prerequisites (normal start)
function Test-Prerequisites {
  Assert-Frontend
  $missing = @()
  if (-not $Node) { $missing += 'Node.js 22+' }
  if (-not (Test-Path (Join-Path $Backend 'node_modules'))) { $missing += 'backend\node_modules' }
  if (-not (Test-Path (Join-Path $Frontend 'node_modules'))) { $missing += 'frontend\node_modules' }
  if (-not (Test-Path (Join-Path $Backend '.env'))) { $missing += 'backend\.env' }
  if (-not (Test-Path $ForecastPy)) { $missing += 'backend\.venv (forecasting)' }
  if (-not (Test-Path $ChatPy)) { $missing += 'backend\chat_api\.venv (assistant)' }
  if (-not (Test-Path (Join-Path $Backend 'ai\models\prophet_model.json'))) { $missing += 'trained forecast model' }
  if ($missing.Count) {
    Fail ('Missing: ' + ($missing -join ', '))
    throw 'Run Start-IntelliReserve.bat --setup once to install everything.'
  }
  Ok 'Dependencies, virtual environments, .env and model are present'
}

# ---------------------------------------------------------------- services
$Services = @(
  @{ name = 'backend';  port = 8000; health = 'http://127.0.0.1:8000/api/health'; wait = 60;  dir = $Backend;  exe = { $Node };       args = @('src/server.js') },
  @{ name = 'forecast'; port = 5005; health = 'http://127.0.0.1:5005/health';     wait = 120; dir = $Backend;  exe = { $ForecastPy }; args = @('ai/routes/ai_routes.py') },
  @{ name = 'chat';     port = 8001; health = 'http://127.0.0.1:8001/health';     wait = 60;  dir = $Backend;  exe = { $ChatPy };     args = @('chat_api/main.py') },
  @{ name = 'frontend'; port = 5173; health = $AppUrl;                            wait = 60;  dir = $Frontend; exe = { $Node };       args = @('node_modules/vite/bin/vite.js', '--host', 'localhost', '--port', '5173', '--strictPort') }
)

function Start-IrService([hashtable]$svc, [ref]$state) {
  $existing = @($state.Value | Where-Object { $_.name -eq $svc.name -and $_.kind -eq 'process' })
  foreach ($e in $existing) {
    if (Test-OwnedProcess $e) { Ok "$($svc.name) already running (started earlier by this launcher, PID $($e.pid))"; return }
  }
  $state.Value = @($state.Value | Where-Object { -not ($_.name -eq $svc.name -and $_.kind -eq 'process') })

  if (Test-Port $svc.port) {
    if (Test-Http $svc.health 5) { Ok "$($svc.name) already running on port $($svc.port) (not started by this launcher; left alone)" }
    else { Warn "Port $($svc.port) is in use but $($svc.name) does not answer $($svc.health). If it is an older IntelliReserve process started by hand, close it and run the launcher again." }
    return
  }
  New-Item -ItemType Directory -Force $LogDir | Out-Null
  $out = Join-Path $LogDir "$($svc.name).out.log"
  $err = Join-Path $LogDir "$($svc.name).err.log"
  $exe = & $svc.exe
  $env:PYTHONUNBUFFERED = '1'
  $p = Start-Process -FilePath $exe -ArgumentList $svc.args -WorkingDirectory $svc.dir -WindowStyle Hidden `
       -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
  $state.Value += [pscustomobject]@{
    name = $svc.name; kind = 'process'; pid = $p.Id; port = $svc.port
    startedUtc = $p.StartTime.ToUniversalTime().ToString('o')
  }
  Save-State $state.Value
  Info "Started $($svc.name) (PID $($p.Id)); logs in backend\.ir-run\logs\$($svc.name).*.log"
}

function Start-OllamaIfNeeded([ref]$state) {
  if (Test-Http 'http://127.0.0.1:11434/api/tags' 2) { Ok 'Ollama is running'; return }
  if (-not $Ollama) { Warn 'Ollama not installed: the assistant works without the optional TinyLlama fallback.'; return }
  New-Item -ItemType Directory -Force $LogDir | Out-Null
  $p = Start-Process -FilePath $Ollama -ArgumentList 'serve' -WindowStyle Hidden -PassThru `
       -RedirectStandardOutput (Join-Path $LogDir 'ollama.out.log') -RedirectStandardError (Join-Path $LogDir 'ollama.err.log')
  $state.Value += [pscustomobject]@{ name = 'ollama'; kind = 'process'; pid = $p.Id; port = 11434; startedUtc = $p.StartTime.ToUniversalTime().ToString('o') }
  Save-State $state.Value
  if (Wait-Http 'http://127.0.0.1:11434/api/tags' 30) { Ok "Started Ollama (PID $($p.Id))" } else { Warn 'Ollama did not start; the assistant will work without it.' }
}

# ---------------------------------------------------------------- actions
function Invoke-Start {
  Say "`nIntelliReserve - starting" 'White'
  New-Item -ItemType Directory -Force $RunDir | Out-Null
  $state = @(Get-State)
  if ($Setup) { Invoke-Setup } else { Test-Prerequisites }
  Initialize-Docker
  Initialize-Mongo ([ref]$state)
  Save-State $state
  if ($Setup) { Invoke-PostDbSetup }
  Start-OllamaIfNeeded ([ref]$state)
  foreach ($svc in $Services) { Start-IrService $svc ([ref]$state) }

  Say "`nWaiting for services" 'White'
  $allOk = $true
  foreach ($svc in $Services) {
    if (Wait-Http $svc.health $svc.wait) { Ok "$($svc.name) ready ($($svc.health))" }
    else {
      $allOk = $false
      if ($svc.name -eq 'backend' -or $svc.name -eq 'frontend') { Fail "$($svc.name) is not responding; see backend\.ir-run\logs\$($svc.name).err.log" }
      else { Warn "$($svc.name) is not responding (optional; booking still works). See backend\.ir-run\logs\$($svc.name).err.log" }
    }
  }
  # Retry: on the first run after a fresh install Vite optimises dependencies and can stall a request briefly.
  if (-not (Wait-Http $AppUrl 30)) { throw 'The web app did not start.' }
  Say "`nIntelliReserve is running at $AppUrl" 'Green'
  Say 'Stop it with Stop-IntelliReserve.bat (only what this launcher started is stopped).'
  if (-not $NoBrowser) { Start-Process $AppUrl | Out-Null }
  if (-not $allOk) { exit 2 }
}

function Invoke-Stop {
  Say "`nIntelliReserve - stopping" 'White'
  $state = @(Get-State)
  if ($state.Count -eq 0) { Ok 'Nothing to stop: this launcher has no running processes recorded.'; return }
  $remaining = @()
  foreach ($e in ($state | Where-Object { $_.kind -eq 'process' })) {
    if (Test-OwnedProcess $e) {
      & taskkill.exe /PID $e.pid /T /F *> $null
      # The process can take a moment to exit after taskkill.
      for ($i = 0; $i -lt 20 -and (Get-Process -Id $e.pid -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 250 }
      if (Get-Process -Id $e.pid -ErrorAction SilentlyContinue) { Warn "Could not stop $($e.name) (PID $($e.pid))"; $remaining += $e }
      else { Ok "Stopped $($e.name) (PID $($e.pid))" }
    } elseif (Test-PidAlive $e) {
      Info "$($e.name): PID $($e.pid) now belongs to a different program (PID reused); left alone"
    } else {
      Info "$($e.name) (PID $($e.pid)) already exited; nothing to stop"
    }
  }
  foreach ($e in ($state | Where-Object { $_.kind -eq 'container' })) {
    if ($StopDatabase) {
      & $Docker stop $e.container *> $null
      if ($LASTEXITCODE -eq 0) { Ok "Stopped container $($e.container) (data volume kept)" } else { Warn "Could not stop $($e.container)"; $remaining += $e }
    } else {
      Info "MongoDB container $($e.container) left running (use --stop-db to stop it; data is never deleted)"
      $remaining += $e
    }
  }
  Save-State $remaining
}

function Invoke-Status {
  $state = @(Get-State)
  Say "`nIntelliReserve - status" 'White'
  foreach ($svc in $Services) {
    $owned = @($state | Where-Object { $_.name -eq $svc.name -and $_.kind -eq 'process' -and (Test-OwnedProcess $_) })
    $by = 'not running'
    if (Test-Port $svc.port) { $by = 'port in use, but no health response (older version or another program)' }
    if (Test-Http $svc.health 3) { if ($owned.Count) { $by = "running (launcher PID $($owned[0].pid))" } else { $by = 'running (started outside the launcher)' } }
    Say ("  {0,-9} port {1,-5} {2}" -f $svc.name, $svc.port, $by)
  }
  if ($Docker) { Say ("  mongodb   port 27017 " + (& $Docker inspect -f '{{.State.Status}}' $Container 2>$null)) }
  Say ("  ollama    port 11434 " + $(if (Test-Http 'http://127.0.0.1:11434/api/tags' 2) { 'running' } else { 'not running' }))
}

# Allow dot-sourcing (tests) without running an action.
if ($MyInvocation.InvocationName -eq '.') { return }

try {
  switch ($Action) {
    'start' { Invoke-Start }
    'stop' { Invoke-Stop }
    'status' { Invoke-Status }
  }
} catch {
  Fail $_.Exception.Message
  exit 1
}
