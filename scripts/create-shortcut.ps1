# Create "Nipa Ops Console" shortcuts (Desktop + Start menu) that run launcher.js from this folder.
# Closing every app window stops the server, so no stop shortcut is needed.
# Usage: npm run shortcut
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'Node.js not found in PATH - install Node.js 18+ from https://nodejs.org/ first' }

$shell = New-Object -ComObject WScript.Shell
foreach ($dir in [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs')) {
  $lnk = $shell.CreateShortcut((Join-Path $dir 'Nipa Ops Console.lnk'))
  $lnk.TargetPath = $node
  $lnk.Arguments = "`"$(Join-Path $root 'launcher.js')`""
  $lnk.WorkingDirectory = $root
  $lnk.WindowStyle = 7  # minimized: the launcher console closes by itself once the app window is open
  $lnk.IconLocation = "$(Join-Path $root 'public\app-icon.ico'),0"
  $lnk.Save()
  Write-Host "  $($lnk.FullName)"
}
