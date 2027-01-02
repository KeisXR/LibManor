// Keep build products separate from the SDK, caches and staged extensions.
// The local override is intentionally ignored by Git.
import { readFileSync } from "node:fs";
import { join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(import.meta.url);
const repo = fileURLToPath(new URL("../../", import.meta.url));
export function outputRoot(artifacts = join(repo, "dist-artifacts")) {
  let path;
  try {
    path = readFileSync(join(artifacts, "winui-output.txt"), "utf8").trim();
  } catch (error) {
    if (error.code === "ENOENT") return artifacts;
    throw error;
  }
  if (!/^[a-z]:[\\/]/i.test(path) || /[<>:"|?*\x00-\x1f]/.test(path.slice(2)) ||
      path.split(/[\\/]/).slice(1).some(part => part.endsWith(".") || part.endsWith(" ")) ||
      win32.normalize(path) === win32.parse(path).root) {
    throw new Error("winui-output.txt にローカルの出力先フォルダーの絶対パスを1行で指定してください。");
  }
  return win32.normalize(path);
}

if (process.argv[1] && resolve(process.argv[1]) === here) console.log(outputRoot());
