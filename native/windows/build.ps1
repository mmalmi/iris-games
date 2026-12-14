$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$native = Split-Path $PSScriptRoot
$target = 'x86_64-pc-windows-msvc'
$targetRoot = if ($env:CARGO_TARGET_DIR) { [IO.Path]::GetFullPath($env:CARGO_TARGET_DIR) } else { Join-Path $native 'target' }
$env:CARGO_TARGET_DIR = $targetRoot
$env:CARGO_BUILD_JOBS = '3'
$env:CARGO_INCREMENTAL = '0'
$rust = & rustc -Vv
if ($LASTEXITCODE -or $rust -notcontains "host: $target" -or $rust -notcontains 'commit-hash: b940084d7eb6a299eb4bfeb8e34901bc051e7ac4') {
    throw 'Install Rust 1.99.0 for Windows x64 MSVC with the wasm32-unknown-unknown target.'
}

# SDL's official VC archive includes a matching import library and DLL.
$cache = Join-Path $targetRoot 'windows-sdk'
$null = New-Item -ItemType Directory -Force $cache
$archive = Join-Path $cache 'SDL3-devel-3.4.22-VC.zip'
if (!(Test-Path -LiteralPath $archive)) {
    & curl.exe -fsSL --retry 2 --max-time 180 -o $archive 'https://github.com/libsdl-org/SDL/releases/download/release-3.4.22/SDL3-devel-3.4.22-VC.zip'
    if ($LASTEXITCODE) { throw 'SDL download failed' }
}
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne '8e2abf2c6a0d91593b1cc9af6da5368f916da7fc8defae1bb1921247ba30954b') {
    throw 'SDL archive failed verification'
}
& tar.exe -xf $archive -C $cache 'SDL3-3.4.22/lib/x64/SDL3.dll' 'SDL3-3.4.22/lib/x64/SDL3.lib' 'SDL3-3.4.22/LICENSE.txt'
if ($LASTEXITCODE) { throw 'SDL extraction failed' }
$sdl = Join-Path $cache 'SDL3-3.4.22/lib/x64'
$env:VCPKGRS_DISABLE = '1'
$cargoHome = if ($env:CARGO_HOME) { [IO.Path]::GetFullPath($env:CARGO_HOME) } else { Join-Path $env:USERPROFILE '.cargo' }
$env:CARGO_ENCODED_RUSTFLAGS = @(
    '-Ctarget-feature=+crt-static'
    '-Clink-arg=/Brepro'
    '-Clink-arg=/DEBUG:NONE'
    '-Clink-arg=/OPT:REF'
    '-Clink-arg=/OPT:ICF'
    "-Lnative=$sdl"
    "--remap-path-prefix=$native=/iris-games/native"
    "--remap-path-prefix=$cargoHome=/cargo"
    "--remap-path-prefix=$targetRoot=/target"
) -join [char]31
Set-Location $native
# Compile a small icon and version resource with the selected Windows SDK.
$kits = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows Kits\Installed Roots').KitsRoot10
$rc = Join-Path $kits 'bin\10.0.26100.0\x64\rc.exe'
$manifest = Get-Content -LiteralPath 'desktop\Cargo.toml' -Raw
if ($manifest -notmatch '(?m)^version = "(\d+\.\d+\.\d+)"') { throw 'Missing package version' }
$version = $Matches[1] + '.0'
$resource = Join-Path $cache 'IrisGames.res'
$template = Get-Content -LiteralPath "$PSScriptRoot\IrisGames.rc.in" -Raw
$source = $template.Replace('@FILE_VERSION@', $version.Replace('.', ',')).Replace('@VERSION@', $version)
Set-Content -LiteralPath "$cache\IrisGames.rc" -Encoding ASCII -Value $source
& $rc /nologo /fo $resource /i $PSScriptRoot "$cache\IrisGames.rc"
if ($LASTEXITCODE) { throw 'Compiling Windows resources failed' }
# Cargo tracks the link argument. Include the resource hash in its path so
# changing the icon or the version also invalidates a cached executable.
$hash = (Get-FileHash -LiteralPath $resource -Algorithm SHA256).Hash
$resource = (Move-Item -LiteralPath $resource -Destination "$cache\$hash.res" -Force -PassThru).FullName

& cargo rustc --release --locked --target $target --package iris-games-desktop --bin iris-games-desktop -- `
    '-Clink-arg=/SUBSYSTEM:WINDOWS' '-Clink-arg=/ENTRY:mainCRTStartup' "-Clink-arg=$resource"
if ($LASTEXITCODE) { throw 'Windows player build failed' }

# Only these five files belong in the Windows release.
$dist = Join-Path $PSScriptRoot 'dist'
$files = @('iris-games-desktop.exe', 'SDL3.dll', 'IrisGames.ico', 'SDL-LICENSE.txt', 'THIRD_PARTY.txt')
$null = New-Item -ItemType Directory -Force $dist
foreach ($item in Get-ChildItem -LiteralPath $dist -Force) {
    if ($item.Name -cnotin $files -or $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Unexpected content in native/windows/dist. Build in a clean checkout.'
    }
}
Copy-Item -LiteralPath "$targetRoot\$target\release\iris-games-desktop.exe" -Destination $dist -Force
Copy-Item -LiteralPath "$sdl\SDL3.dll" -Destination $dist -Force
Copy-Item -LiteralPath "$cache\SDL3-3.4.22\LICENSE.txt" -Destination "$dist\SDL-LICENSE.txt" -Force
Copy-Item -LiteralPath "$PSScriptRoot\IrisGames.ico" -Destination $dist -Force
& python.exe -X utf8 macos/tools/notices.py "$dist\THIRD_PARTY.txt" $target iris-games-desktop
if ($LASTEXITCODE) { throw 'Bundling license notices failed' }
foreach ($name in $files) {
    $file = Get-Item -LiteralPath "$dist\$name"
    if (!$file.Length) { throw "Invalid package file $name" }
    $digest = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
    Write-Output "$digest  $name"
}
