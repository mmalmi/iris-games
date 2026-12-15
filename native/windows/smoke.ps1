# Run the packaged app in a hidden window with temporary game storage.
param([string]$Directory = (Join-Path $PSScriptRoot 'dist'))

$ErrorActionPreference = 'Stop'
$env:SDL_AUDIO_DRIVER = 'dummy'
$dir = (Resolve-Path -LiteralPath $Directory).Path
$exe = Join-Path $dir 'iris-games-desktop.exe'
foreach ($required in @('iris-games-desktop.exe', 'SDL3.dll', 'IrisGames.ico', 'SDL-LICENSE.txt', 'THIRD_PARTY.txt')) {
    $path = Join-Path $dir $required
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "Missing packaged file: $path"
    }
}
Write-Output "PASS Windows package layout ($dir)"

function Test-Player([string]$Arguments, [int]$Expected) {
    $player = New-Object System.Diagnostics.Process
    $player.StartInfo.FileName = $exe
    $player.StartInfo.Arguments = $Arguments
    $player.StartInfo.UseShellExecute = $false
    $player.StartInfo.RedirectStandardError = $true
    $player.StartInfo.WorkingDirectory = [IO.Path]::GetDirectoryName($exe)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    try {
        if (!$player.Start()) { throw 'Windows could not start the player' }
        $errorText = $player.StandardError.ReadToEndAsync()
        $peak = 0L
        while (!$player.WaitForExit(25)) {
            if ($clock.Elapsed.TotalSeconds -ge 45) {
                $player.Kill()
                throw 'Smoke check timed out'
            }
            $player.Refresh()
            if (!$player.HasExited) { $peak = [Math]::Max($peak, $player.PeakWorkingSet64) }
        }
        if ($player.ExitCode -ne $Expected) {
            throw "Unexpected exit $($player.ExitCode). $($errorText.Result)"
        }
        Write-Output ("PASS {0} ({1} ms, peak working set {2:n1} MiB)" -f $Arguments, $clock.ElapsedMilliseconds, ($peak / 1MB))
    } finally {
        $player.Dispose()
    }
}

Test-Player '--smoke' 0
Test-Player '--url file:///invalid' 1
Test-Player 'iris-games://open/../../games' 1
