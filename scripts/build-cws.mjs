import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageExtension } from "./stage-extension.mjs";

function checkTree(dir) {
  if (!lstatSync(dir).isDirectory()) throw Error("リンクは収録できません: " + dir);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) checkTree(join(dir, entry.name));
    else if (!entry.isFile()) throw Error("通常ファイル以外は収録できません: " + entry.name);
  }
}

export function buildCws(output = "dist-artifacts/cws") {
  checkTree("extension");
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  mkdirSync(output, { recursive: true });
  const tmp = mkdtempSync(join(output, ".build-"));
  try {
    const dest = join(tmp, "stage");
    stageExtension({ channel: "libmanor", dest });
    const file = join(dest, "manifest.json");
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    delete manifest.key;
    writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
    const python = process.platform === "win32" ? "python" : "python3";
    execFileSync(python, ["-B", "scripts/cws_zip.py", dest, version, output], { stdio: "inherit" });
    const listing = readFileSync("docs/chrome-web-store/listing.md", "utf8").replaceAll("\r\n", "\n");
    const description = listing.match(/^## 詳細説明\n([\s\S]*?)^## /m)?.[1].trim();
    if (!description || Array.from(description).length < 25) throw Error("ストアの詳細説明は25文字以上必要です");
    writeFileSync(join(output, "description-ja.txt"), description + "\n");
    return join(output, "LibManor-" + version + "-chrome.zip");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) buildCws();
