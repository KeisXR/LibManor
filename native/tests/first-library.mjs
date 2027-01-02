// node native/tests/first-library.mjs
// A7 first launch. Import the JSON, then scan the Wardrobe directory.
// No host, database, download IDs or Unity project are needed to create it.
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";

// A single stored text entry, with a fixed ZIP date and no executable content.
function storedZip(filename, text) {
  const name = Buffer.from(filename);
  const payload = Buffer.from(text);
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0x800, 6);
  header.writeUInt16LE(0x5821, 12);
  header.writeUInt32LE(crc32(payload), 14);
  header.writeUInt32LE(payload.length, 18);
  header.writeUInt32LE(payload.length, 22);
  header.writeUInt16LE(name.length, 26);

  const record = Buffer.alloc(46);
  record.writeUInt32LE(0x02014b50);
  record.writeUInt16LE(20, 4);
  header.copy(record, 6, 4, 30);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(record.length + name.length, 12);
  end.writeUInt32LE(header.length + name.length + payload.length, 16);
  return Buffer.concat([header, name, payload, record, name, end]);
}

const readmeZip = title => storedZip("README.txt", title + "\n照合用の見本です。\n");
// --unity exercises the explorer shortcuts with two distinguishable OBJ
// entries. Register the red edition and leave the blue and Lite files absent.
// With --unity --editions, register Blue/Palette.zip as the blue variation too.
const unity = process.argv.includes("--unity");
const modelZip = filename => storedZip(filename, "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
const root = await mkdtemp(join(tmpdir(), "LibManor-First-"));
const json = join(root, "Library.json");
const wardrobe = join(root, "Wardrobe");
await mkdir(wardrobe);

const common = { shop: "夜空縫製所", isFree: false, isAdult: false };
const avatar = "プルミシエル";
const products = [{
  ...common,
  boothId: "999970001",
  title: "オリジナル3Dモデル「プルミシエル」-Plumiciel-",
  boothCategoryId: 208,
  boothCategoryName: "3Dキャラクター",
  descriptionSnippet: "プルミシエルのオリジナル3Dモデルです。",
}];

// All three outfits match 星空. Only the first two belong to the owned
// avatar and have matching files. The third is a negative control.
for (const [boothId, target, title, filename] of [
  ["999970011", avatar, "星空のコート", "Starlight_Coat.zip"],
  ["999970012", avatar, "星空のワンピース", "Starlight_Dress.zip"],
  ["999970013", "ネルフロスト", "星空のジャケット", "Starlight_Jacket.zip"],
]) {
  const zip = unity && boothId === "999970011" ? modelZip("Coat.obj") : readmeZip(title);
  products.push({
    ...common, boothId,
    title: "【" + target + "対応】" + title,
    boothCategoryId: 209,
    boothCategoryName: "3D衣装",
    descriptionSnippet: "対応アバター\n" + target + "\n基本仕様\n衣装です。",
    files: [{ filename, sizeBytes: zip.length }],
  });
  if (target === avatar) await writeFile(join(wardrobe, filename), zip, { flag: "wx" });
}

// Keep A7's two matching outfits unchanged. Add an ambiguous edition and an
// unrelated file for the Windows review dialog only when requested.
if (unity || process.argv.includes("--review")) {
  const zip = unity ? modelZip("Palette_Red.obj") : readmeZip("配色の選択");
  if (unity) products[1].files.push({ filename: "Starlight_Coat_Lite.zip", variation: "Lite", sizeBytes: 211 });
  for (const variation of ["青", "赤"])
    products[1].files.push({ filename: "Palette.zip", variation, sizeBytes: zip.length });
  await writeFile(join(wardrobe, "Palette.zip"), zip, { flag: "wx" });
  if (unity && process.argv.includes("--editions")) {
    const blue = join(root, "Blue");
    await mkdir(blue);
    // Keep both editions the same size. Only the chosen variation and the
    // freshly resolved file should decide which model reaches the preview.
    await writeFile(join(blue, "Palette.zip"), modelZip("Palette_Sky.obj"), { flag: "wx" });
  }
  await writeFile(join(wardrobe, "Unrelated.zip"), readmeZip("対象外"), { flag: "wx" });
}
const library = { format: "vrclibman.booth-export", version: 1, products };
await writeFile(json, JSON.stringify(library, null, 2) + "\n", { flag: "wx" });
console.log(JSON.stringify({ root, json, wardrobe }));
