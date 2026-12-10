# =============================================================================
# install-zabbix-agent2.ps1
#
# Installs Zabbix Agent 2 on Windows (x64) from the official Zabbix MSI and
# configures Server / ServerActive / Hostname. Optionally adds a Windows
# Firewall rule so the Zabbix server can reach TCP 10050.
#
# The values in the "values" block below are filled in by the Nipa Ops Console
# (Zabbix -> pick a Windows instance -> copy the script). You can also edit
# them by hand and run the file.
#
# Run it in an elevated PowerShell (Run as Administrator):
#   Set-ExecutionPolicy -Scope Process Bypass -Force
#   .\install-zabbix-agent2.ps1
#
# Requirements
#   - Administrator rights (the agent service and the firewall rule need them)
#   - Internet access to cdn.zabbix.com, or a local MSI in $MsiPath
#   - MongoDB / MSSQL / PostgreSQL plugins are separate MSI packages on Windows
#     and are not installed by this script
#
# Safe to re-run: it upgrades an existing agent and rewrites the same settings.
# =============================================================================

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# ---------------------------------------------------------------- values
$ZbxVersion   = '@ZBX_VERSION@'
$Server       = '@ZBX_SERVER@'
$ServerActive = '@ZBX_SERVER_ACTIVE@'
$HostName     = '@ZBX_HOSTNAME@'
$ListenPort   = 10050
$Firewall     = '@FIREWALL@'
$MsiPath      = ''

# ---------------------------------------------------------------- helpers
function Info($m) { Write-Host "[INFO] $m" }
function Ok($m)   { Write-Host "[ OK ] $m" -ForegroundColor Green }
function Warn($m) { Write-Host "[WARN] $m" -ForegroundColor Yellow }
function Fail($m) { Write-Host "[FAIL] $m" -ForegroundColor Red; exit 1 }

# Rewrite one "Key=value" line of the agent config (comments and other keys are kept)
function Set-ConfValue {
  param([string]$Path, [string]$Key, [string]$Value)
  $pattern = '^\s*#?\s*' + [regex]::Escape($Key) + '\s*='
  $lines = @(Get-Content -LiteralPath $Path)
  $done = $false
  $out = New-Object System.Collections.Generic.List[string]
  foreach ($line in $lines) {
    if (-not $done -and $line -match $pattern) { $out.Add("$Key=$Value"); $done = $true }
    else { $out.Add($line) }
  }
  if (-not $done) { $out.Add("$Key=$Value") }
  Set-Content -LiteralPath $Path -Value $out -Encoding ASCII
}

# "10.0.0.5, proxy.example.com" -> IP list usable by New-NetFirewallRule
function Resolve-Remote {
  param([string]$List)
  $out = @()
  foreach ($raw in $List.Split(',')) {
    $s = $raw.Trim()
    if (-not $s) { continue }
    $s = $s -replace ':\d+$', ''          # drop an optional :port
    if ($s -match '^(\d{1,3}\.){3}\d{1,3}(/\d{1,2})?$') { $out += $s; continue }
    if ($s -match '^[0-9a-fA-F:]+(/\d{1,3})?$') { $out += $s; continue }
    try {
      $ips = [System.Net.Dns]::GetHostAddresses($s) | Where-Object { $_.AddressFamily -eq 'InterNetwork' } | ForEach-Object { $_.IPAddressToString }
      if ($ips) { $out += $ips } else { Warn "cannot resolve $s" }
    } catch { Warn "cannot resolve $s" }
  }
  return $out
}

# ---------------------------------------------------------------- checks
$principal = New-Object Security.Principal.WindowsPrincipal -ArgumentList ([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Fail 'Run this script in an elevated PowerShell (Run as Administrator)'
}

if ($ZbxVersion -notmatch '^\d+\.\d+$') { Fail 'ZbxVersion is not set - generate the script from the web console, or edit the values block' }
if (-not $Server) { Fail 'Server is empty - generate the script from the web console, or edit the values block' }
if ($HostName -notmatch '^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$') { Fail "HostName '$HostName' is not a valid Windows computer name (A-Z a-z 0-9 -, 1-63 chars)" }
if (-not $ServerActive) { $ServerActive = $Server }
if ($Firewall -ne 'skip') { $Firewall = 'auto' }

$svcName = 'Zabbix Agent 2'
Info "Zabbix agent 2 $ZbxVersion on $env:COMPUTERNAME - server $Server"

# ---------------------------------------------------------------- MSI
if (-not $MsiPath) {
  $fileName = "zabbix_agent2-$ZbxVersion-latest-windows-amd64-openssl.msi"
  $url = "https://cdn.zabbix.com/zabbix/binaries/stable/$ZbxVersion/latest/$fileName"
  $MsiPath = Join-Path $env:TEMP $fileName
  Info "Downloading $url"
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri $url -OutFile $MsiPath -UseBasicParsing
  } catch {
    Fail "Download failed: $($_.Exception.Message) - download the MSI manually and put its path in the MsiPath value"
  }
}
if (-not (Test-Path -LiteralPath $MsiPath)) { Fail "MSI not found: $MsiPath" }

$existing = Get-Service -Name $svcName -ErrorAction SilentlyContinue
if ($existing) { Info "Existing Zabbix Agent 2 found (status $($existing.Status)) - upgrading" }
else { Info 'No existing Zabbix Agent 2 - fresh install' }

# ---------------------------------------------------------------- install
$log = Join-Path $env:TEMP 'zabbix_agent2_install.log'
# SKIP=fw: this script adds its own rule (limited to the Zabbix server addresses)
$msiArgs = "/i `"$MsiPath`" /qn /norestart /l*v `"$log`" SERVER=`"$Server`" SERVERACTIVE=`"$ServerActive`" HOSTNAME=`"$HostName`" LISTENPORT=$ListenPort ENABLEPATH=1 SKIP=fw"
Info "msiexec (log: $log)"
$p = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\msiexec.exe') -ArgumentList $msiArgs -Wait -PassThru -NoNewWindow
if ($p.ExitCode -eq 3010) { Warn 'A reboot is required to finish the installation (exit 3010)' }
elseif ($p.ExitCode -ne 0) { Fail "msiexec exited with code $($p.ExitCode) - see $log" }
else { Ok "MSI installed (exit $($p.ExitCode))" }

# ---------------------------------------------------------------- config
$conf = Join-Path $env:ProgramFiles 'Zabbix Agent 2\zabbix_agent2.conf'
if (-not (Test-Path -LiteralPath $conf)) {
  $folder = Join-Path $env:ProgramFiles 'Zabbix Agent 2'
  $found = Get-ChildItem -LiteralPath $folder -Filter 'zabbix_agent2.conf' -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $found) { Fail 'zabbix_agent2.conf was not found after install' }
  $conf = $found.FullName
}
Set-ConfValue -Path $conf -Key 'Server' -Value $Server
Set-ConfValue -Path $conf -Key 'ServerActive' -Value $ServerActive
Set-ConfValue -Path $conf -Key 'Hostname' -Value $HostName
Set-ConfValue -Path $conf -Key 'ListenPort' -Value $ListenPort
Ok "Config written: $conf"

# ---------------------------------------------------------------- firewall
if ($Firewall -eq 'skip') {
  Warn 'Firewall: skipped - open TCP 10050 yourself if the server must connect in'
} else {
  $ruleName = 'Zabbix Agent 10050 (Ops Console)'
  $remote = @(Resolve-Remote $Server)
  try {
    Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
    if ($remote.Count -gt 0) {
      New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort $ListenPort -RemoteAddress $remote -Profile Any | Out-Null
      Ok "Firewall: TCP $ListenPort allowed from $($remote -join ', ')"
    } else {
      New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort $ListenPort -RemoteAddress Any -Profile Any | Out-Null
      Warn "Firewall: TCP $ListenPort opened for any remote address (could not resolve $Server) - restrict it later"
    }
  } catch {
    Warn "Firewall rule was not created: $($_.Exception.Message)"
  }
}

# ---------------------------------------------------------------- service
$svc = Get-Service -Name $svcName -ErrorAction SilentlyContinue
if (-not $svc) { Fail "Service '$svcName' was not created" }
try { Set-Service -Name $svcName -StartupType Automatic | Out-Null } catch { Warn "Could not set the service to Automatic: $($_.Exception.Message)" }
try { Restart-Service -Name $svcName -Force -ErrorAction Stop }
catch {
  try { Start-Service -Name $svcName -ErrorAction Stop }
  catch { Fail "The agent service did not start: $($_.Exception.Message)" }
}

Start-Sleep -Seconds 2
$svc = Get-Service -Name $svcName
if ($svc.Status -ne 'Running') { Fail "The agent service is $($svc.Status), expected Running" }
Ok "Service '$svcName' is running"

$listening = $false
try { $listening = [bool](Get-NetTCPConnection -State Listen -LocalPort $ListenPort -ErrorAction SilentlyContinue) }
catch { $listening = [bool](netstat -an | Select-String -Pattern ":$ListenPort ") }
if ($listening) { Ok "Agent is listening on port $ListenPort" }
else { Warn "Nothing is listening on port $ListenPort yet - check $conf and the service log" }

# ---------------------------------------------------------------- summary
Write-Host ''
Write-Host '===== Installation complete ====='
Write-Host "  Host name      : $HostName"
Write-Host "  Version        : Zabbix agent 2 $ZbxVersion (latest MSI build)"
Write-Host "  Server         : $Server"
Write-Host "  ServerActive   : $ServerActive"
Write-Host "  Listen port    : $ListenPort"
Write-Host "  Firewall       : $Firewall"
Write-Host "  Service        : $($svc.Status)"
Write-Host "  Config         : $conf"
Write-Host "  Install log    : $log"
Write-Host '================================='
Write-Host ''
Write-Host "Next: make sure Zabbix has a host named '$HostName' (Data collection -> Hosts)"
Write-Host '      with an agent interface on this machine IP, port 10050.'
Write-Host '      The console can create it for you: "Create host in Zabbix".'
