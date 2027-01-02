# Run the unpackaged Windows x64 app. Use -BuildOnly to skip launching it.
param([switch]$BuildOnly, [switch]$Live)

$ErrorActionPreference = 'Stop'
$root = (Get-Item -LiteralPath $PSScriptRoot).Parent.Parent.FullName
$localSdk = Join-Path $root 'dist-artifacts/uno-tools/dotnet'
$oldPath = $env:PATH
$oldDotnetRoot = $env:DOTNET_ROOT
$oldCliHome = $env:DOTNET_CLI_HOME
$oldEncoding = [Console]::OutputEncoding
Push-Location -LiteralPath $root
try {
    if (Test-Path -LiteralPath (Join-Path $localSdk 'dotnet.exe')) {
        $env:DOTNET_ROOT = $localSdk
        $env:DOTNET_CLI_HOME = Join-Path $root 'dist-artifacts/uno-tools'
        $env:PATH = "$localSdk;$oldPath"
    }
    $dotnet = (Get-Command dotnet.exe -CommandType Application | Select-Object -First 1).Source
    if (-not (& $dotnet --list-sdks | Select-String '^10\.')) {
        throw 'Install the .NET 10 SDK for Windows x64.'
    }

    # Cargo reports the actual output path, including a custom target-dir.
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $libraries = @(
        cargo.exe rustc --manifest-path native/core/Cargo.toml --lib --crate-type cdylib --message-format=json-render-diagnostics |
            ForEach-Object {
                $message = ConvertFrom-Json -InputObject $_
                if ($message.reason -eq 'compiler-artifact' -and $message.target.name -eq 'libmanor_core') {
                    $message.filenames | Where-Object { [IO.Path]::GetFileName($_) -eq 'libmanor_core.dll' }
                }
            }
    )
    if ($LASTEXITCODE -ne 0) { throw "Cargo failed ($LASTEXITCODE)." }
    if ($libraries.Count -ne 1 -or !(Test-Path -LiteralPath $libraries[0] -PathType Leaf)) {
        throw 'Cargo did not produce libmanor_core.dll.'
    }

    $hosts = @(
        cargo.exe build --manifest-path src-tauri/Cargo.toml --features uno-host --bin libmanor-uno-host --message-format=json-render-diagnostics |
            ForEach-Object {
                $message = ConvertFrom-Json -InputObject $_
                if ($message.reason -eq 'compiler-artifact' -and $message.target.name -eq 'libmanor-uno-host') {
                    $message.executable
                }
            }
    )
    if ($LASTEXITCODE -ne 0 -or $hosts.Count -ne 1 -or !(Test-Path -LiteralPath $hosts[0] -PathType Leaf)) { throw 'Cargo did not produce the Uno host.' }
    $project = 'native/LibManor/LibManor.csproj'
    $options = @(
        '-f', 'net10.0-windows10.0.26100', '-r', 'win-x64',
        '-p:Platform=x64', '-p:WindowsPackageType=None', '-p:WindowsAppSDKSelfContained=true',
        "-p:LibManorCorePath=$($libraries[0])", "-p:LibManorHostPath=$($hosts[0])"
    )
    if ($BuildOnly) {
        & $dotnet build $project @options
    } else {
        $launch = @()
        if ($Live) { $launch = @('--', '--live') }
        & $dotnet run --project $project --no-launch-profile @options @launch
    }
    if ($LASTEXITCODE -ne 0) { throw "dotnet failed ($LASTEXITCODE)." }
} finally {
    [Console]::OutputEncoding = $oldEncoding
    $env:PATH = $oldPath
    $env:DOTNET_ROOT = $oldDotnetRoot
    $env:DOTNET_CLI_HOME = $oldCliHome
    Pop-Location
}
