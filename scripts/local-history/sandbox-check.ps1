# Run inside a disposable offline Windows Sandbox with read-only C:\Input
# (setup.exe, probe.exe and this script) and an empty writable C:\Results.
param([switch]$Standard)
$ErrorActionPreference = 'Stop'
Start-Transcript -Path C:\Results\verification.log
try {
    if (Get-Command git.exe -ErrorAction SilentlyContinue) { throw "System Git found" }
    if (Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue) { throw "Network enabled" }
    $destination = if ($Standard) { 'C:\HistoryStandard' } else { 'C:\HistoryPreview' }
    $app = if ($Standard) { 'LibManor.exe' } else { 'LibManorPreview.exe' }
    if (Test-Path -LiteralPath $destination) { throw "Destination exists" }
    $setup = Start-Process -FilePath C:\Input\setup.exe -ArgumentList "/S /D=$destination" -PassThru -Wait -WindowStyle Hidden
    Write-Output "Installer exit $($setup.ExitCode)"
    if ($setup.ExitCode -ne 0) { throw "Installation failed" }
    if (!(Test-Path -LiteralPath (Join-Path $destination $app))) { throw "App missing" }
    $git = Join-Path $destination 'git'
    if ($Standard) {
        $editor = Join-Path $destination 'unity-package\app.vrclibman.unity\Editor'
        foreach ($script in 'HistoryCoordinator','VisualHistoryCapture','VisualHistorySync','VisualHistorySnapshot') {
            if (!(Test-Path -LiteralPath (Join-Path $editor "$script.cs"))) { throw "Missing $script.cs" }
        }
        if (!(Select-String -LiteralPath "$git\NOTICE.txt" -SimpleMatch 'KeisXR/libmanor-history-engine/tree/')) {
            throw "Missing engine source link"
        }
    }
    $manifest = Get-Content "$git\manifest.json" -Raw | ConvertFrom-Json
    $expected = 'git.exe','libiconv-2.dll','libpcre2-8-0.dll','libintl-8.dll','zlib1.dll','libwinpthread-1.dll'
    if (Compare-Object $expected $manifest.files.name) { throw "Unexpected file list" }
    foreach ($item in $manifest.files) {
        if ((Get-FileHash -LiteralPath (Join-Path $git $item.name)).Hash -ne $item.sha256) { throw "Hash mismatch" }
    }
    Get-Content "$git\NOTICE.txt"
    if (!(Test-Path "$git\licenses\Git-GPLv2.txt")) { throw "Missing Git license" }
    $env:Path = "$env:SystemRoot\System32;$env:SystemRoot"
    $env:LIBMANOR_GIT = $null
    & C:\Input\probe.exe --git-exe "$git\git.exe" --work-dir C:\ProbeData
    if ($LASTEXITCODE -ne 0) { throw "Offline probe failed" }
    Write-Output 'PASS'
} finally {
    Stop-Transcript
}
