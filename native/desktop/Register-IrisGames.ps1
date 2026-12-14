# Register the custom scheme only for this account. Never change HTTPS defaults.
param([Parameter(Mandatory = $true)][string]$Executable)

$ErrorActionPreference = 'Stop'
$file = Get-Item -LiteralPath $Executable
if ($file.PSIsContainer -or $file.Name -ne 'iris-games-desktop.exe') {
    throw 'Select iris-games-desktop.exe.'
}
$key = 'HKCU:\Software\Classes\iris-games'
$command = '"{0}" --url "%1"' -f $file.FullName

if (Test-Path -LiteralPath $key) {
    $old = (Get-Item -LiteralPath "$key\shell\open\command").GetValue('')
    if ($old -eq $command) { return }
    throw 'An existing iris-games handler is already registered.'
}

New-Item -Path $key -Value 'URL:Iris Games' | Out-Null
New-ItemProperty -LiteralPath $key -Name 'URL Protocol' -Value '' -PropertyType String | Out-Null
New-Item -Path "$key\shell\open\command" -Force -Value $command | Out-Null
