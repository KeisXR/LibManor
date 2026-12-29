// A local Windows build. Deliberately separate from the signed release channels.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

export function previewConfig() {
  const config = JSON.parse(readFileSync(resolve(root, "src-tauri/tauri.conf.json"), "utf8"));
  config.identifier = "app.libmanor.preview";
  config.productName = "LibManor Preview";
  config.mainBinaryName = "LibManorPreview";
  config.app.windows[0].title = config.productName;
  config.bundle.publisher = config.productName;
  config.bundle.windows.nsis.installerHooks = null; // Remove the stable-only install guard in the Tauri merge patch.
  config.bundle.createUpdaterArtifacts = false;
  config.plugins.updater = { pubkey: "", endpoints: [] };
  config.plugins["deep-link"].desktop.schemes = ["libmanor-preview"];
  config.bundle.resources = {
    ...config.bundle.resources,
    "../dist-artifacts/bundled-extension/": null,
    "../dist-artifacts/libmanor-unity/": null,
    "../dist-artifacts/preview-unity/": "unity-package/",
    "../dist-artifacts/preview-extension/": "extension/",
  };
  const stage = "node scripts/stage-extension.mjs --channel preview --dest dist-artifacts/preview-extension && node scripts/stage-unity.mjs preview";
  config.build.beforeBuildCommand = stage + " && npm run build:frontend";
  config.build.beforeDevCommand = stage + " && npm run dev";
  return config;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("このテスト版は Windows x64 専用です。");
  }
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(TAURI_SIGNING_|TAURI_UPDATER_|TAURI_CONFIG$|LIBMANOR_CHANNEL$)/i.test(key)) delete env[key];
  }
  const result = spawnSync(process.execPath, [
    resolve(root, "node_modules/@tauri-apps/cli/tauri.js"),
    "build", "--ci", "--bundles", "nsis", "--config", JSON.stringify(previewConfig()),
  ], { cwd: root, stdio: "inherit", env });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
