import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

// Only these siblings are read by the Uno host, native/core and tauri-build.
// In particular, never copy the whole dist-artifacts directory or Cargo cache.
const inputs = [
  "native/core/Cargo.toml", "native/core/src", "native/domain/Cargo.toml", "native/domain/src",
  "native/host/Cargo.toml", "native/host/src",
  "src/chromeWebStoreId.txt",
  "extension/auto-register.js", "extension/extract.js", "extension/purchase-extract.js",
  "extension/manifest.json", "LICENSE", "THIRD_PARTY_NOTICES.md",
  "dist-artifacts/bundled-extension", "dist-artifacts/libmanor-unity",
];

export function withHistoryStage(root, target, uno, build) {
  const path = relative(root, target);
  const external = uno && (isAbsolute(path) || path === ".." || path.startsWith(".." + sep));
  const parent = external ? target : root;
  if (external) mkdirSync(parent, { recursive: true });
  const scratch = mkdtempSync(join(parent, ".history-build-"));
  try {
    const workRoot = external ? scratch : root;
    const stage = external ? join(scratch, "src-tauri") : scratch;
    const source = join(root, "src-tauri");
    const ignored = new Set(["target", "gen", "Cargo.toml", "Cargo.lock", ".git"]);
    cpSync(source, stage, {
      recursive: true,
      filter: path => !ignored.has(relative(source, path)),
    });
    if (external) {
      for (const item of inputs)
        cpSync(join(root, item), join(scratch, item), { recursive: true });
      if (existsSync(join(root, "dist")))
        cpSync(join(root, "dist"), join(scratch, "dist"), { recursive: true });
    }
    return build(stage, workRoot);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
