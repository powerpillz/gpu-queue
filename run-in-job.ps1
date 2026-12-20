# Runs opencode inside a Windows Job Object, so that:
#  - everything it starts (including Start-Process / background processes) is killed when the run ends;
#  - the whole job has a hard memory limit (allocations past it fail).
# Called by worker.js. Arguments come in env vars so nothing gets re-split by the shell:
#   GPUQ_EXE (path), GPUQ_ARGS (JSON array), GPUQ_JOB_MEM_MB (limit for the whole job).
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class GpuqJob {
  [StructLayout(LayoutKind.Sequential)] struct BASIC {
    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
    public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct IO { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct EXT {
    public BASIC Basic; public IO Io; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr a, string n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref EXT i, uint l);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  static IntPtr job;
  public static void Enter(ulong memBytes) {
    job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Exception("CreateJobObject failed: " + Marshal.GetLastWin32Error());
    EXT e = new EXT();
    e.Basic.LimitFlags = 0x2000 | 0x200; // KILL_ON_JOB_CLOSE | JOB_MEMORY
    e.JobMemoryLimit = new UIntPtr(memBytes);
    if (!SetInformationJobObject(job, 9, ref e, (uint)Marshal.SizeOf(typeof(EXT))))
      throw new Exception("SetInformationJobObject failed: " + Marshal.GetLastWin32Error());
    if (!AssignProcessToJobObject(job, GetCurrentProcess()))
      throw new Exception("AssignProcessToJobObject failed: " + Marshal.GetLastWin32Error());
  }
}
'@
[GpuqJob]::Enter([uint64]$env:GPUQ_JOB_MEM_MB * 1MB)
# (PowerShell 5.1 emits a JSON array as ONE object; ForEach-Object unrolls it.)
$argList = @(ConvertFrom-Json $env:GPUQ_ARGS | ForEach-Object { $_ })
# Start the child directly (not with `&`) so its stdout/stderr go straight to our inherited handles:
# PowerShell 5.1 would otherwise re-encode the output and could mangle UTF-8 in the JSON events.
function Format-WinArg([string]$a) {
  if ($a -and $a -notmatch '[\s"]') { return $a }
  return '"' + (($a -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
}
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $env:GPUQ_EXE
$psi.Arguments = ($argList | ForEach-Object { Format-WinArg ([string]$_) }) -join ' '
$psi.UseShellExecute = $false
$psi.WorkingDirectory = (Get-Location).Path
$p = [System.Diagnostics.Process]::Start($psi)
$p.WaitForExit()
exit $p.ExitCode
