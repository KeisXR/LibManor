#!/usr/bin/env bash
# Run the Apple Silicon desktop app. Use --build-only to skip launching it.
set -euo pipefail

launch=()
case "$*" in
  "") command=(run --project native/LibManor/LibManor.csproj --no-launch-profile) ;;
  --live) command=(run --project native/LibManor/LibManor.csproj --no-launch-profile); launch=(-- --live) ;;
  --build-only) command=(build native/LibManor/LibManor.csproj) ;;
  *) echo 'Usage: bash scripts/uno/run.sh [--build-only|--live]' >&2; exit 2 ;;
esac

cd "$(dirname "$0")/../.."
if [[ -x dist-artifacts/uno-tools/dotnet/dotnet ]]; then
  export DOTNET_ROOT="$PWD/dist-artifacts/uno-tools/dotnet"
  export DOTNET_CLI_HOME="$PWD/dist-artifacts/uno-tools"
  export PATH="$DOTNET_ROOT:$PATH"
fi
if ! dotnet --list-sdks | grep '^10\.' >/dev/null; then
  echo 'Install the .NET 10 SDK for Apple Silicon.' >&2
  exit 1
fi

# Use Python from the Xcode command line tools to read the configured Cargo output path.
library=$(
  cargo rustc --manifest-path native/core/Cargo.toml --lib --crate-type cdylib --target aarch64-apple-darwin \
    --message-format=json-render-diagnostics |
    python3 -c '
import json, os, sys
for message in map(json.loads, sys.stdin):
    if message["reason"] == "compiler-artifact" and message["target"]["name"] == "libmanor_core":
        for filename in message["filenames"]:
            if os.path.basename(filename) == "liblibmanor_core.dylib":
                print(filename)
'
)
if [[ ! -f "$library" ]]; then
  echo 'Cargo did not produce liblibmanor_core.dylib.' >&2
  exit 1
fi
host=$(
  cargo build --manifest-path src-tauri/Cargo.toml --features uno-host --bin libmanor-uno-host \
    --target aarch64-apple-darwin --message-format=json-render-diagnostics |
    python3 -c '
import json, sys
for message in map(json.loads, sys.stdin):
    if message["reason"] == "compiler-artifact" and message["target"]["name"] == "libmanor-uno-host":
        print(message["executable"])
'
)
[[ -x "$host" ]] || { echo 'Cargo did not produce the Uno host.' >&2; exit 1; }
exec dotnet "${command[@]}" -f net10.0-desktop -r osx-arm64 "-p:LibManorCorePath=$library" "-p:LibManorHostPath=$host" ${launch[@]+"${launch[@]}"}
