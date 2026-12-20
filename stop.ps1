# Stop GPU Queue. A running job is killed and goes back to the queue (it restarts from scratch next time).
$root = $PSScriptRoot
$cfg = node -e "const c=require(process.argv[1]);console.log(JSON.stringify({port:c.port,data:c.dataDir}))" "$root\config.js" | ConvertFrom-Json
if (-not $cfg) { "Could not read the settings (is Node 24+ on PATH?)"; exit 1 }
$pidFile = Join-Path $cfg.data 'server.pid'
try {
  Invoke-RestMethod "http://127.0.0.1:$($cfg.port)/api/shutdown" -Method Post -ContentType 'application/json' -Body '{}' -TimeoutSec 5 | Out-Null
  Start-Sleep 1
} catch {}
if (Test-Path $pidFile) {
  $p = [int](Get-Content $pidFile)
  # Fallback: kill the server and everything it started (opencode); the job is requeued on next start.
  if (Get-Process -Id $p -ErrorAction SilentlyContinue) { taskkill /PID $p /T /F | Out-Null }
  Remove-Item $pidFile -ErrorAction SilentlyContinue
}
"GPU Queue stopped"
