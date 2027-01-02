# Windows PowerShell 5.1+. Defaults to inventory only. Never follow links or
# move ZIPs, the latest trial, SDKs, worktrees, source trees or live app data.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateRange(2, 99999)][int]$KeepFrom,
    [Parameter(Mandatory)][string]$Destination,
    [switch]$IncludeEarlyTrials,
    [switch]$Apply
)

$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\dist-artifacts'))
$target = [IO.Path]::GetFullPath($Destination).TrimEnd('\')
$sourceDrive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($root))
if ($target -notmatch '^[A-Za-z]:\\[^:]+$' -or $target.StartsWith($sourceDrive.Name, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Choose a new directory on a different local drive.'
}
$drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($target))
if ($drive.DriveType -ne 'Fixed') { throw 'Archive drive must be local and fixed.' }

function Assert-BuildDirectory([string]$Path) {
    $item = [IO.DirectoryInfo]::new($Path)
    while ($item) {
        if ($item.Exists -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Link in path: $($item.FullName)"
        }
        $item = $item.Parent
    }
}

function Get-TrialInventory([IO.DirectoryInfo]$Top) {
    $pending = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
    $pending.Push($Top)
    while ($pending.Count) {
        $folder = $pending.Pop()
        foreach ($item in $folder.EnumerateFileSystemInfos()) {
            if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
                $item.Name -match '^(\.git|\.env.*|ProjectSettings|UserSettings)$|\.(sqlite.*|db|log|csproj|lnk|unitypackage|prefab)$' -or
                ($item -is [IO.FileInfo] -and $item.Extension -eq '.unity')) {
                throw "Unexpected item in build: $($item.FullName)"
            }
            if ($item -is [IO.DirectoryInfo]) { $pending.Push($item) }
            $item
        }
    }
}

function Get-TrialDigest([string]$Path) {
    $file = [IO.File]::OpenRead($Path)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($sha.ComputeHash($file)).Replace('-', '') }
    finally { $file.Dispose(); $sha.Dispose() }
}

function Assert-TrialIdle([string]$Folder) {
    $prefix = $Folder + '\'
    foreach ($process in Get-Process -Name LibManor,LibManor.Host,WorkspaceTests -ErrorAction SilentlyContinue) {
        if (!$process.Path -or $process.Path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
            throw "Cannot verify idle build: $Folder"
        }
    }
}

Assert-BuildDirectory $root
Assert-BuildDirectory $target
if (Test-Path -LiteralPath $target) { throw 'Archive destination already exists. Choose a new one.' }
# Publishing can be redirected. Only look for the retained build there.
# The inventory and all removals remain limited to dist-artifacts.
$keepName = "LibManor-2.2.2-WinUI-Classic-$KeepFrom-x64"
$keep = Join-Path $root $keepName
if (![IO.Directory]::Exists($keep) -and [IO.File]::Exists((Join-Path $root 'winui-output.txt'))) {
    $oldEncoding = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        $outputRoot = node (Join-Path $PSScriptRoot 'output-root.mjs')
        if ($LASTEXITCODE -ne 0 -or $outputRoot -isnot [string]) { throw 'Invalid WinUI output directory.' }
    } finally { [Console]::OutputEncoding = $oldEncoding }
    $keep = Join-Path $outputRoot $keepName
}
function Assert-RetainedTrial {
    Assert-BuildDirectory $keep
    foreach ($name in 'LibManor.exe','LibManor.dll','LibManor.Host.exe') {
        $file = [IO.FileInfo]::new((Join-Path $keep $name))
        if (!$file.Exists -or !$file.Length -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "The build to keep must exist: $keep"
        }
    }
}
Assert-RetainedTrial
Write-Output "Keeping $keep"

$plans = @()
$bytes = [int64]0
foreach ($dir in [IO.DirectoryInfo]::new($root).EnumerateDirectories()) {
    $workspaceTest = $false
    $earlyTrial = $false
    if ($dir.Name -match '^classic(\d+)-(check|workspace2?)$') {
        if ([int]$Matches[1] -ge $KeepFrom) { continue }
        $workspaceTest = $Matches[2] -like 'workspace*'
    } elseif ($dir.Name -match '^LibManor-2\.2\.2-WinUI-Classic(?:-(\d+)(?:-r2)?)?-x64$') {
        if ([int]$Matches[1] -ge $KeepFrom -or ![IO.File]::Exists($dir.FullName + '.zip')) { continue }
    } elseif ($IncludeEarlyTrials -and $dir.Name -match '^LibManor-2\.2\.2-(trial-local-x64|Windows-x64-trial|WinUI-B-x64|WinUI-trial-x64)$') {
        # These pre-Classic local builds were not all packaged as ZIPs.
        $earlyTrial = $true
    } elseif ($dir.Name -notmatch '^((saved|fork|choices|queue|files|design|parity|ux|uno-ui)-check|design-narrow|uno-b-ui)$') {
        continue
    }
    Assert-BuildDirectory $dir.FullName
    Assert-TrialIdle $dir.FullName
    $markers = if ($workspaceTest) { 'WorkspaceTests.exe','WorkspaceTests.dll' } else { 'LibManor.exe','LibManor.dll','LibManor.Host.exe' }
    foreach ($name in $markers) {
        if (![IO.File]::Exists((Join-Path $dir.FullName $name))) { throw "Not a trial output: $dir" }
    }
    $entries = @(Get-TrialInventory $dir)
    if ($earlyTrial) {
        foreach ($name in $markers) {
            $version = [Diagnostics.FileVersionInfo]::GetVersionInfo((Join-Path $dir.FullName $name))
            if ($version.ProductName -ne 'LibManor' -or $version.ProductVersion -notmatch '^2\.2\.2(?:\+[0-9a-f]+)?$') {
                throw "Unexpected early trial binary: $dir\$name"
            }
        }
        if ($entries | Where-Object { $_ -is [IO.FileInfo] -and $_.Extension -eq '.zip' }) {
            throw "Unexpected archive in early trial: $dir"
        }
    }
    $files = @($entries | Where-Object { $_ -is [IO.FileInfo] })
    $size = ($files | Measure-Object Length -Sum).Sum
    $bytes += $size
    $plans += [pscustomobject]@{ Path=$dir.FullName; Destination=(Join-Path $target $dir.Name); Entries=$entries; Size=$size; Files=$files.Count }
}
$before = $sourceDrive.AvailableFreeSpace
$plans | Select-Object Path,Files,Size | Format-Table -AutoSize
Write-Output ("{0} folders, {1:N2} GiB. Source free: {2:N2} GiB." -f $plans.Count,($bytes/1GB),($before/1GB))
if (!$Apply -or !$plans.Count) { return }
if ($drive.AvailableFreeSpace -lt $bytes + 1GB) { throw 'Insufficient free space on archive drive.' }
$null = [IO.Directory]::CreateDirectory($target)
Assert-BuildDirectory $target
$manifest = [IO.StreamWriter]::new((Join-Path $target 'SHA256SUMS.txt'), $false, [Text.UTF8Encoding]::new($false))
try {
    foreach ($plan in $plans) {
        $from = [IO.Path]::GetFullPath($plan.Path)
        $to = [IO.Path]::GetFullPath($plan.Destination)
        if ([IO.Path]::GetDirectoryName($from) -ne $root -or [IO.Path]::GetDirectoryName($to) -ne $target) {
            throw 'A folder is outside its designated root.'
        }
        Assert-BuildDirectory $from
        Assert-TrialIdle $from
        $null = [IO.Directory]::CreateDirectory($to)
        Assert-BuildDirectory $to
        foreach ($item in $plan.Entries) {
            $relative = $item.FullName.Substring($from.Length + 1)
            $copy = Join-Path $to $relative
            if ($item -is [IO.DirectoryInfo]) {
                $null = [IO.Directory]::CreateDirectory($copy)
                continue
            }
            [IO.File]::Copy($item.FullName, $copy, $false)
            $hash = Get-TrialDigest $copy
            if ((Get-TrialDigest $item.FullName) -ne $hash) { throw "Checksum mismatch: $relative" }
            $manifest.WriteLine("$hash  " + $copy.Substring($target.Length + 1))
        }
        $manifest.Flush()
        # Re-scan before removal. New files and changed entries must stay on G:.
        Assert-RetainedTrial
        Assert-BuildDirectory $from
        Assert-TrialIdle $from
        if (@(Get-TrialInventory ([IO.DirectoryInfo]::new($from))).Count -ne $plan.Entries.Count) {
            throw 'Source changed while copying.'
        }
        foreach ($file in $plan.Entries) {
            if ($file -is [IO.DirectoryInfo]) { continue }
            $now = [IO.FileInfo]::new($file.FullName)
            if (!$now.Exists -or $now.Length -ne $file.Length -or $now.LastWriteTimeUtc -ne $file.LastWriteTimeUtc) {
                throw "Source changed: $now"
            }
        }
        foreach ($file in $plan.Entries) {
            if ($file -is [IO.FileInfo]) { Remove-Item -LiteralPath $file.FullName -Force }
        }
        foreach ($child in ($plan.Entries | Where-Object { $_ -is [IO.DirectoryInfo] } | Sort-Object { $_.FullName.Length } -Descending)) {
            [IO.Directory]::Delete($child.FullName, $false)
        }
        [IO.Directory]::Delete($from, $false)
        Write-Output ("Archived {0} ({1} files)" -f $from,$plan.Files)
    }
} finally { $manifest.Dispose() }
$after = $sourceDrive.AvailableFreeSpace
Write-Output ("Source free: {0:N2} GiB ({1:+0.00;-0.00;0.00} GiB)." -f ($after/1GB),(($after-$before)/1GB))
