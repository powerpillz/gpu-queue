# Start GPU Queue in the background (no-op if it is already running).
$root = $PSScriptRoot
$cfg = node -e "const c=require(process.argv[1]);console.log(JSON.stringify({port:c.port,data:c.dataDir}))" "$root\config.js" | ConvertFrom-Json
if (-not $cfg) { "Could not read the settings (is Node 24+ on PATH?)"; exit 1 }
$url = "http://127.0.0.1:$($cfg.port)"
try { Invoke-RestMethod "$url/api/health" -TimeoutSec 2 | Out-Null; "GPU Queue already running: $url"; exit 0 } catch {}
New-Item -ItemType Directory -Force $cfg.data | Out-Null
Start-Process node -ArgumentList "`"$root\server.js`"" -WorkingDirectory $root -WindowStyle Hidden `
  -RedirectStandardOutput "$($cfg.data)\server.out.log" -RedirectStandardError "$($cfg.data)\server.err.log"
for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Milliseconds 250
  try { Invoke-RestMethod "$url/api/health" -TimeoutSec 1 | Out-Null; "GPU Queue started: $url"; exit 0 } catch {}
}
"GPU Queue did not start; see $($cfg.data)\server.log and server.err.log"; exit 1
