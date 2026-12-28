# Fails unless every .ppu under -UnitsDir was compiled with -Ur, i.e. the tree was built with RELEASE=1.
# The FPC makefiles add -O2 only together with -Ur (RELEASE=1); without it the RTL and packages are silently unoptimized.
# The -O level itself is not stored in a .ppu, so this catches a lost RELEASE=1, not a different OPT.
# Layout (compiler/entfile.pas, fppu.pas writeextraheader): 40-byte header, then the ibextraheader entry -
# size:longint, type:byte, id:byte=242, version:longint, realsize:byte, moduleflags:set (mf_release = bit 4).
param([Parameter(Mandatory = $true)][string]$UnitsDir)

$ErrorActionPreference = 'Stop'
$files = @(Get-ChildItem -LiteralPath $UnitsDir -Recurse -File -Filter '*.ppu')
if ($files.Count -eq 0) {
    Write-Host "[fpc-check-release] Error: no .ppu files under $UnitsDir"
    exit 1
}

$bad = New-Object System.Collections.Generic.List[string]
foreach ($file in $files) {
    $head = New-Object byte[] 52
    $stream = [System.IO.File]::OpenRead($file.FullName)
    try { $read = $stream.Read($head, 0, 52) } finally { $stream.Dispose() }

    if ($read -lt 52 -or [System.Text.Encoding]::ASCII.GetString($head, 0, 3) -ne 'PPU' -or $head[45] -ne 242) {
        Write-Host "[fpc-check-release] Error: unknown .ppu layout, update this script: $($file.FullName)"
        exit 1
    }
    if (($head[51] -band 0x10) -eq 0) { $bad.Add($file.FullName) }
}

if ($bad.Count -gt 0) {
    Write-Host "[fpc-check-release] Error: $($bad.Count) of $($files.Count) units were built without RELEASE=1 (no -O2):"
    $bad | Select-Object -First 10 | ForEach-Object { Write-Host "  $_" }
    exit 1
}

Write-Host "[fpc-check-release] OK: $($files.Count) units, all built with RELEASE=1."
exit 0
