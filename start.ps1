# Windows version of start.sh. Run it through start.cmd (double-click it).
# Starts the app with the firewall port open, keeps the laptop awake, and undoes
# both when the app stops, even if the window is closed. Stop the app with Ctrl+C.
Set-Location -LiteralPath $PSScriptRoot

$port = if ($env:PORT) { $env:PORT } else { '3000' }
if ($port -notmatch '^\d{1,5}$') { Write-Host "PORT must be a number, not '$port'."; exit 1 }
$env:PORT = $port

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host 'Node.js is not installed. Install it from https://nodejs.org (version 18 or newer), then start again.'
  exit 1
}

# Runs $cleanup in a hidden PowerShell once this window's process ends, however it ends.
function Start-Watcher([string]$setup, [string]$cleanup, [switch]$Elevated) {
  $script = "$setup`ntry { Wait-Process -Id $PID -ErrorAction SilentlyContinue } finally { $cleanup }"
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
  $options = @{ FilePath = 'powershell.exe'; WindowStyle = 'Hidden'
                ArgumentList = "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $encoded" }
  if ($Elevated) { $options.Verb = 'RunAs' }
  Start-Process @options
}

# Firewall: opened for the local network only, while the app runs. Needs administrator
# rights, so Windows asks for permission once. A rule left by a crash is replaced here.
$rule = 'VoteAttawhid'
$open = "Remove-NetFirewallRule -DisplayName '$rule' -ErrorAction SilentlyContinue; " +
        "New-NetFirewallRule -DisplayName '$rule' -Direction Inbound -Protocol TCP -LocalPort $port " +
        "-RemoteAddress LocalSubnet -Action Allow -Profile Any | Out-Null"
$close = "Remove-NetFirewallRule -DisplayName '$rule' -ErrorAction SilentlyContinue"
try {
  Start-Watcher $open $close -Elevated
  $opened = $false
  for ($i = 0; $i -lt 20 -and -not $opened; $i++) {
    Start-Sleep -Milliseconds 500
    $opened = [bool](Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue)
  }
  if ($opened) { Write-Host "Firewall: port $port opened. It closes when the app stops." }
  else { Write-Host "Firewall: could not open port $port. Other computers may not reach the app." }
} catch {
  Write-Host "Firewall: permission refused, port $port not opened. Other computers may not reach the app."
}

# A "Cancel" on Windows' own firewall question about Node.js blocks it, whatever the rule above says.
$blocked = Get-NetFirewallRule -Direction Inbound -Action Block -Enabled True -ErrorAction SilentlyContinue |
  Get-NetFirewallApplicationFilter | Where-Object { $_.Program -like '*\node.exe' }
if ($blocked) {
  Write-Host 'Warning: Windows firewall blocks Node.js, so other computers cannot connect.'
  Write-Host '  Fix: Windows Security > Firewall > Allow an app through firewall > Node.js: tick Private and Public.'
}
Write-Host 'If Windows asks whether to allow Node.js on the network, click Allow.'

# Keep the laptop awake: no sleep while the app runs...
Add-Type -Namespace VoteAttawhid -Name Power -MemberDefinition `
  '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'
[VoteAttawhid.Power]::SetThreadExecutionState([uint32]2147483649) | Out-Null  # CONTINUOUS | SYSTEM_REQUIRED

# ...and none when the lid is closed. The previous setting comes back when the app stops.
$lid = [regex]::Matches((powercfg /query SCHEME_CURRENT SUB_BUTTONS LIDACTION | Out-String), '0x[0-9a-fA-F]{8}')
if ($LASTEXITCODE -eq 0 -and $lid.Count -ge 2) {
  $ac = [Convert]::ToInt32($lid[$lid.Count - 2].Value, 16)
  $dc = [Convert]::ToInt32($lid[$lid.Count - 1].Value, 16)
  $restore = "powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION $ac; " +
             "powercfg /setdcvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION $dc; powercfg /setactive SCHEME_CURRENT"
  powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0
  powercfg /setdcvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0
  powercfg /setactive SCHEME_CURRENT
  if ($LASTEXITCODE -eq 0) {
    Start-Watcher '' $restore | Out-Null
    Write-Host 'Closing the lid will not put the laptop to sleep while the app runs.'
  } else { Write-Host 'Do not close the lid: it would put the laptop to sleep.' }
} else { Write-Host 'Do not close the lid: it would put the laptop to sleep.' }

try {
  node server.js
  $code = $LASTEXITCODE
} finally {
  [VoteAttawhid.Power]::SetThreadExecutionState([uint32]2147483648) | Out-Null  # CONTINUOUS: sleep allowed again
}
exit $code
