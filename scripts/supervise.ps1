<#
.SYNOPSIS
    PowerShell supervisor loop for Night Shift.
.DESCRIPTION
    Launches npm start (with optional arguments like --chaos), catches any non-zero exit code
    (including process kills / exit code 137), waits briefly, and relaunches until the 6.5-hour
    runtime budget is spent or exit code is 0 (clean completion).
#>

param(
    [string[]]$ArgsPass = @()
)

$maxRuntimeSeconds = [int](6.5 * 3600)
$stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
$restartDelaySeconds = 10

Write-Host "Starting Night Shift PowerShell Supervisor Loop..." -ForegroundColor Cyan

while ($stopwatch.Elapsed.TotalSeconds -lt $maxRuntimeSeconds) {
    Write-Host "Launching Night Shift (Elapsed: $([math]::Round($stopwatch.Elapsed.TotalMinutes, 1)) minutes)..." -ForegroundColor Green
    
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = "npm.cmd"
    $psi.Arguments = "start -- " + ($ArgsPass -join " ")
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $false
    $psi.RedirectStandardError = $false

    $process = [System.Diagnostics.Process]::Start($psi)
    $process.WaitForExit()

    $exitCode = $process.ExitCode
    Write-Host "Night Shift exited with code $exitCode." -ForegroundColor Yellow

    if ($exitCode -eq 0) {
        Write-Host "Night Shift completed cleanly with exit code 0." -ForegroundColor Green
        break
    }

    Write-Host "Relaunching in $restartDelaySeconds seconds..." -ForegroundColor Cyan
    Start-Sleep -Seconds $restartDelaySeconds
}

Write-Host "Night Shift supervisor loop finished." -ForegroundColor Cyan
