// Both the pinned and the temporary path build use the same feature table.
export function historyManifest(base, additions) {
  const header = /^\[features\]\r?\n/m;
  if (!header.test(base)) return base + "\n" + additions;
  const sections = additions.split(/(?=^\[)/m);
  const index = sections.findIndex(section => header.test(section));
  if (index === -1) throw new Error("history.toml に [features] がありません");
  const [features] = sections.splice(index, 1);
  return base.replace(header, () => features.trimEnd() + "\n") + "\n" + sections.join("");
}
