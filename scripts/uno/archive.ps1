# Package one freshly published, unsigned Windows trial for local validation.
# Do not point this at a working copy or a directory containing personal data.
param([Parameter(Mandatory = $true)][string]$Folder)
$ErrorActionPreference = 'Stop'
$source = Get-Item -LiteralPath $Folder
if (!$source.PSIsContainer -or ($source.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Specify a trial publish directory.'
}
$root = (Get-Item -LiteralPath $PSScriptRoot).Parent.Parent.FullName
Push-Location -LiteralPath $root
try {
    node scripts/check-release-version.mjs --uno-trial $source.FullName
    if ($LASTEXITCODE -ne 0) { throw 'Trial verification failed.' }
} finally { Pop-Location }

function Get-TrialFiles([IO.DirectoryInfo]$Directory) {
    foreach ($item in $Directory.EnumerateFileSystemInfos()) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Links are not supported.' }
        if ($item -is [IO.DirectoryInfo]) { Get-TrialFiles $item }
        elseif ($item.Extension -eq '.pdb') { continue }
        elseif ($item.Extension -in '.sqlite', '.sqlite-wal', '.sqlite-shm', '.db', '.log', '.env') {
            throw 'Unexpected data file. Publish to a new directory before archiving.'
        } else { $item }
    }
}

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$files = @(Get-TrialFiles $source | Sort-Object FullName)
$hashes = @{}
$path = $source.FullName + '.zip'
$archive = [IO.Compression.ZipFile]::Open($path, [IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($file in $files) {
        $name = $source.Name + '/' + $file.FullName.Substring($source.FullName.Length + 1).Replace('\','/')
        $hashes.Add($name, (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash)
        $null = [IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $archive, $file.FullName, $name, [IO.Compression.CompressionLevel]::Optimal)
    }
} finally { $archive.Dispose() }

# Verify the decompressed bytes without a second installation on disk.
$check = [IO.Compression.ZipFile]::OpenRead($path)
try {
    foreach ($entry in $check.Entries) {
        $stream = $entry.Open()
        try { $actual = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash }
        finally { $stream.Dispose() }
        if ($hashes[$entry.FullName] -ne $actual) { throw "Archive mismatch: $($entry.FullName)" }
        $hashes.Remove($entry.FullName)
    }
    if ($hashes.Count) { throw 'Incomplete archive.' }
} finally { $check.Dispose() }
Write-Output "Verified $($files.Count) files. Unsigned local trial only."
Write-Output (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
Write-Output $path
