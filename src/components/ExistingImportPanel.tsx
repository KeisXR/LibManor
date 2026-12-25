import { useMemo, useState } from "react";
import { openBoothLink, revealInFolder, type ExistingImportChoice, type ExistingImportEntry, type ExistingImportMode, type ExistingImportPreview } from "../api";
import { useShell } from "../App";
import { copyWithFeedback } from "../clipboard";
import { formatBytes } from "../media";
import { selectMatchedExisting } from "../existingImport";
import { errorText } from "../ui";
import { contextMenuProps, useContextMenu, type ContextMenuEntry } from "./ContextMenu";

const PAGE = 50;

/** 取り込んだ直後の結果。パネルの上にそのまま出す（通知の帯にはしない）。 */
export interface ExistingImportResult {
  registered: number;
  mode: ExistingImportMode;
  errors: string[];
}

const MODE_VERB: Record<ExistingImportMode, string> = {
  register: "登録",
  move: "ライブラリへ移動",
  copy: "ライブラリへコピー",
};

const MODES: readonly { value: ExistingImportMode; label: string; help: string; needsLibrary: boolean }[] = [
  { value: "move", label: "ライブラリへ移動", help: "保存先フォルダの商品別フォルダへ移し、元の場所からはなくなります。", needsLibrary: true },
  { value: "register", label: "元の場所のまま登録", help: "ファイルは動かしません。", needsLibrary: false },
  { value: "copy", label: "ライブラリへコピー", help: "保存先フォルダへコピーし、元のファイルも残します。", needsLibrary: true },
];

function choiceKey(choice: ExistingImportChoice): string {
  return JSON.stringify([choice.boothId, choice.variation, choice.filename]);
}

/** 区切りを `/` にそろえ、Windows の `\\?\` 付きの形（Rust が返すパス）を普通の形に戻す。 */
function plainPath(path: string): string {
  return path
    .replace(/\\/g, "/")
    .replace(/^\/\/\?\/UNC\//i, "//")
    .replace(/^\/\/\?\//, "")
    .replace(/\/+$/, "");
}

/** 取り込み元のフォルダから見た、ファイルのあるサブフォルダ。直下か、取り込み元の外なら空。 */
export function subfolder(root: string, path: string): string {
  const file = plainPath(path);
  const base = plainPath(root);
  if (!base || !file.toLowerCase().startsWith(`${base.toLowerCase()}/`)) return "";
  const rest = file.slice(base.length + 1);
  const cut = rest.lastIndexOf("/");
  return cut < 0 ? "" : rest.slice(0, cut);
}

function MoreButton({ shown, total, onMore }: { shown: number; total: number; onMore: () => void }) {
  if (shown >= total) return null;
  return (
    <div className="exclusion-more">
      <button className="button secondary" type="button" onClick={onMore}>
        さらに表示 <span className="label-detail">残り {total - shown} 件</span>
      </button>
    </div>
  );
}

/**
 * 「別のフォルダから取り込む」の照合結果。結び付けられるファイルだけを前に出し、
 * もう登録済みのものと商品が分からないものは「対象外」に畳む。
 */
export function ExistingImportPanel({
  existingRoot,
  existingPreview,
  selectedExisting,
  setSelectedExisting,
  mode,
  setMode,
  libraryFolder,
  busy,
  result,
  onRegister,
  onClose,
}: {
  existingRoot: string;
  existingPreview: ExistingImportPreview;
  selectedExisting: Record<string, number>;
  setSelectedExisting: React.Dispatch<React.SetStateAction<Record<string, number>>>;
  mode: ExistingImportMode;
  setMode: (mode: ExistingImportMode) => void;
  libraryFolder: string;
  busy: boolean;
  result: ExistingImportResult | null;
  onRegister: () => void;
  onClose: () => void;
}) {
  const contextMenu = useContextMenu();
  const { notify, fail } = useShell();
  const [matchedLimit, setMatchedLimit] = useState(PAGE);
  const [reviewLimit, setReviewLimit] = useState(PAGE);
  const [otherLimit, setOtherLimit] = useState(PAGE);

  const groups = useMemo(() => {
    const matched: ExistingImportEntry[] = [];
    const review: ExistingImportEntry[] = [];
    const registered: ExistingImportEntry[] = [];
    const unmatched: ExistingImportEntry[] = [];
    for (const entry of existingPreview.entries) {
      if (entry.status === "matched") matched.push(entry);
      else if (entry.status === "review") review.push(entry);
      else if (entry.status === "registered") registered.push(entry);
      else unmatched.push(entry);
    }
    return { matched, review, registered, unmatched, others: [...registered, ...unmatched] };
  }, [existingPreview]);

  // 同じ配布ファイルを 2 か所から選ばないように、選択済みの候補がどの行のものかを覚える。
  const takenBy = useMemo(() => {
    const taken = new Map<string, string>();
    for (const entry of existingPreview.entries) {
      const index = selectedExisting[entry.path];
      const choice = index != null ? entry.choices[index] : undefined;
      if (choice) taken.set(choiceKey(choice), entry.path);
    }
    return taken;
  }, [existingPreview, selectedExisting]);

  const selectedCount = Object.keys(selectedExisting).length;
  const actionable = groups.matched.length + groups.review.length;
  const matchedSelected = groups.matched.filter((entry) => selectedExisting[entry.path] != null).length;
  const bulkSelectCount =
    Object.keys(selectMatchedExisting(existingPreview.entries, groups.matched, selectedExisting)).length - selectedCount;
  const needsLibrary = MODES.find((item) => item.value === mode)?.needsLibrary ?? false;
  const canRun = !busy && selectedCount > 0 && (!needsLibrary || Boolean(libraryFolder));

  function choose(path: string, index: number | null) {
    setSelectedExisting((prev) => {
      const next = { ...prev };
      if (index == null || index < 0) delete next[path];
      else next[path] = index;
      return next;
    });
  }

  function selectAllMatched() {
    setSelectedExisting((prev) => selectMatchedExisting(existingPreview.entries, groups.matched, prev));
  }

  function clearMatched() {
    setSelectedExisting((prev) => {
      const next = { ...prev };
      for (const entry of groups.matched) delete next[entry.path];
      return next;
    });
  }

  function clearMatchedByBoothId(boothId: string) {
    setSelectedExisting((prev) => {
      const next = { ...prev };
      for (const entry of groups.matched) {
        if (entry.choices[0]?.boothId === boothId) delete next[entry.path];
      }
      return next;
    });
  }

  function clearMatchedFrom(startIndex: number) {
    setSelectedExisting((prev) => {
      const next = { ...prev };
      for (let i = startIndex; i < groups.matched.length; i++) {
        delete next[groups.matched[i]!.path];
      }
      return next;
    });
  }

  function openBooth(boothId: string) {
    void openBoothLink(`https://booth.pm/ja/items/${boothId}`).catch((err: unknown) => fail(errorText(err)));
  }

  function reveal(path: string) {
    void revealInFolder(path).catch((err: unknown) => fail(errorText(err)));
  }

  return (
    <div className="import-subpanel existing-preview-panel">
      <div className="import-preview-head">
        <h3>見つかったファイル</h3>
        <button className="button secondary" type="button" disabled={busy} onClick={onClose}>
          閉じる
        </button>
      </div>
      <p className="meta existing-root" title={existingRoot}>
        {existingRoot}
      </p>

      {result && (
        <div className={result.errors.length ? "existing-result has-errors" : "existing-result"} role="status">
          <strong>
            {result.registered > 0
              ? `${result.registered} 件を${MODE_VERB[result.mode]}しました`
              : `${MODE_VERB[result.mode]}できたファイルはありません`}
            {result.errors.length > 0 && `（${result.errors.length} 件はできませんでした）`}
          </strong>
          {result.errors.length > 0 && (
            <ul>
              {result.errors.map((error) => (
                <li key={error}>{error}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      <p className="existing-summary">
        {existingPreview.entries.length === 0
          ? "このフォルダに対応ファイル（ZIP・7z・RAR・.unitypackage・OBJ・EXR・HDR・MP4）は見つかりませんでした。"
          : actionable === 0
            ? "新しく紐づけるファイルはありませんでした。"
            : `${existingPreview.entries.length} 件のうち、${actionable} 件を商品と紐づけられます。`}
        {existingPreview.truncated && " 数が多いため、途中までをスキャンしました。"}
      </p>

      {groups.matched.length > 0 && (
        <section className="existing-group" aria-labelledby="existing-matched-head">
          <div className="existing-group-head">
            <h4 id="existing-matched-head">
              商品が分かったファイル <span className="tab-count">{groups.matched.length}</span>
            </h4>
            {bulkSelectCount > 0 ? (
              <button className="button secondary" type="button" disabled={busy} onClick={selectAllMatched}>
                すべて選ぶ
              </button>
            ) : (
              matchedSelected > 0 && (
                <button className="button secondary" type="button" disabled={busy} onClick={clearMatched}>
                  すべて外す
                </button>
              )
            )}
          </div>
          <ul className="existing-rows">
            {groups.matched.slice(0, matchedLimit).map((entry, rowIndex) => {
              const choice = entry.choices[0]!;
              const owner = takenBy.get(choiceKey(choice));
              const blocked = owner != null && owner !== entry.path;
              const isSelected = selectedExisting[entry.path] != null;
              const folder = subfolder(existingRoot, entry.path);
              const hasSameProductSelected = groups.matched.some(
                (item) => item.choices[0]?.boothId === choice.boothId && selectedExisting[item.path] != null,
              );
              const hasRemainingSelected = groups.matched
                .slice(rowIndex)
                .some((item) => selectedExisting[item.path] != null);
              const buildMatchedMenu = (): ContextMenuEntry[] => [
                {
                  label: isSelected ? "選択を外す" : "選択する",
                  disabled: busy || blocked,
                  onSelect: () => choose(entry.path, isSelected ? null : 0),
                },
                {
                  label: "同じ商品の候補をすべて外す",
                  disabled: busy || !hasSameProductSelected,
                  onSelect: () => clearMatchedByBoothId(choice.boothId),
                },
                {
                  label: "残りの候補をすべて外す",
                  disabled: busy || !hasRemainingSelected,
                  onSelect: () => clearMatchedFrom(rowIndex),
                },
                { kind: "separator" },
                Boolean(choice.boothId) && {
                  label: "BOOTH の商品ページを開く",
                  restoreFocus: false,
                  onSelect: () => openBooth(choice.boothId),
                },
                {
                  label: "保存先フォルダを開く",
                  onSelect: () => reveal(entry.path),
                },
                { kind: "separator" },
                {
                  label: "ファイル名をコピー",
                  onSelect: () => copyWithFeedback(entry.filename, "ファイル名をコピーしました", notify, fail),
                },
                {
                  label: "フルパスをコピー",
                  onSelect: () => copyWithFeedback(entry.path, "フルパスをコピーしました", notify, fail),
                },
              ];
              return (
                <li key={entry.path} {...contextMenuProps(contextMenu, buildMatchedMenu, { label: entry.filename })}>
                  <label className={blocked ? "existing-row is-blocked" : "existing-row"} title={entry.path}>
                    <input
                      type="checkbox"
                      checked={isSelected}
                      disabled={busy || blocked}
                      onChange={(event) => choose(entry.path, event.target.checked ? 0 : null)}
                    />
                    <span className="existing-row-main">
                      <strong>{choice.title}</strong>
                      <span className="meta">
                        {entry.filename} ・{formatBytes(entry.size)}
                        {choice.variation && ` ・${choice.variation}`}
                        {folder && ` ・${folder}`}
                      </span>
                      {blocked && <span className="meta">同じファイルを別の場所で選んでいます</span>}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
          <MoreButton shown={matchedLimit} total={groups.matched.length} onMore={() => setMatchedLimit((n) => n + PAGE)} />
        </section>
      )}

      {groups.review.length > 0 && (
        <section className="existing-group" aria-labelledby="existing-review-head">
          <div className="existing-group-head">
            <h4 id="existing-review-head">
              どの商品か選んでください <span className="tab-count">{groups.review.length}</span>
            </h4>
          </div>
          <ul className="existing-rows">
            {groups.review.slice(0, reviewLimit).map((entry) => {
              const folder = subfolder(existingRoot, entry.path);
              const currentIndex = selectedExisting[entry.path];
              const boothId =
                (currentIndex != null ? entry.choices[currentIndex]?.boothId : undefined) ??
                entry.choices[0]?.boothId;
              const buildReviewMenu = (): ContextMenuEntry[] => [
                {
                  label: "選ばない（スキップ）",
                  checked: currentIndex == null,
                  disabled: busy,
                  onSelect: () => choose(entry.path, null),
                },
                {
                  label: "紐づけ先を選ぶ",
                  disabled: busy || entry.choices.length === 0,
                  children: entry.choices.map((choice, index) => {
                    const sizeDiffers = choice.sizeBytes != null && choice.sizeBytes !== entry.size;
                    const owner = takenBy.get(choiceKey(choice));
                    const taken = owner != null && owner !== entry.path;
                    const suffix = choice.registered
                      ? "（登録済み）"
                      : sizeDiffers
                        ? "（サイズが違う）"
                        : taken
                          ? "（ほかの行で選択中）"
                          : "";
                    return {
                      label: `${choice.title}${choice.variation ? ` / ${choice.variation}` : ""}${suffix}`,
                      checked: currentIndex === index,
                      disabled: busy || choice.registered || sizeDiffers || taken,
                      onSelect: () => choose(entry.path, index),
                    };
                  }),
                },
                { kind: "separator" },
                Boolean(boothId) && {
                  label: "BOOTH の商品ページを開く",
                  restoreFocus: false,
                  onSelect: () => openBooth(boothId!),
                },
                {
                  label: "保存先フォルダを開く",
                  onSelect: () => reveal(entry.path),
                },
                { kind: "separator" },
                {
                  label: "ファイル名をコピー",
                  onSelect: () => copyWithFeedback(entry.filename, "ファイル名をコピーしました", notify, fail),
                },
                {
                  label: "フルパスをコピー",
                  onSelect: () => copyWithFeedback(entry.path, "フルパスをコピーしました", notify, fail),
                },
              ];
              return (
                <li
                  key={entry.path}
                  className="existing-row is-choice"
                  title={entry.path}
                  {...contextMenuProps(contextMenu, buildReviewMenu, { label: entry.filename })}
                >
                  <span className="existing-row-main">
                    <strong>{entry.filename}</strong>
                    <span className="meta">
                      {formatBytes(entry.size)}
                      {folder && ` ・${folder}`}
                    </span>
                  </span>
                  <select
                    className="select-control"
                    aria-label={`${entry.filename} の商品`}
                    disabled={busy}
                    value={selectedExisting[entry.path] ?? -1}
                    onChange={(event) => choose(entry.path, Number(event.target.value))}
                  >
                    <option value={-1}>選ばない</option>
                    {entry.choices.map((choice, index) => {
                      const sizeDiffers = choice.sizeBytes != null && choice.sizeBytes !== entry.size;
                      const owner = takenBy.get(choiceKey(choice));
                      const taken = owner != null && owner !== entry.path;
                      return (
                        <option key={index} value={index} disabled={choice.registered || sizeDiffers || taken}>
                          {choice.title}
                          {choice.variation ? ` / ${choice.variation}` : ""}
                          {choice.registered
                            ? "（登録済み）"
                            : sizeDiffers
                              ? "（サイズが違う）"
                              : taken
                                ? "（ほかの行で選択中）"
                                : ""}
                        </option>
                      );
                    })}
                  </select>
                </li>
              );
            })}
          </ul>
          <MoreButton shown={reviewLimit} total={groups.review.length} onMore={() => setReviewLimit((n) => n + PAGE)} />
        </section>
      )}

      {groups.others.length > 0 && (
        <details className="settings-details existing-others">
          <summary>
            対象外 {groups.others.length} 件
            <span className="meta">
              （
              {[
                groups.registered.length > 0 && `もう登録してある ${groups.registered.length} 件`,
                groups.unmatched.length > 0 && `どの商品か分からない ${groups.unmatched.length} 件`,
              ]
                .filter(Boolean)
                .join("・")}
              ）
            </span>
          </summary>
          <p className="meta">
            どの商品か分からないファイルは、BOOTH の配布ファイル名と一致しなかったものです。商品をまだ取り込んでいないときは、先に BOOTH から読み込んでください。
          </p>
          <ul className="existing-rows is-quiet">
            {groups.others.slice(0, otherLimit).map((entry) => {
              const buildOtherMenu = (): ContextMenuEntry[] => [
                {
                  label: "保存先フォルダを開く",
                  onSelect: () => reveal(entry.path),
                },
                { kind: "separator" },
                {
                  label: "ファイル名をコピー",
                  onSelect: () => copyWithFeedback(entry.filename, "ファイル名をコピーしました", notify, fail),
                },
                {
                  label: "フルパスをコピー",
                  onSelect: () => copyWithFeedback(entry.path, "フルパスをコピーしました", notify, fail),
                },
              ];
              return (
                <li
                  key={entry.path}
                  className="existing-row"
                  title={entry.path}
                  {...contextMenuProps(contextMenu, buildOtherMenu, { label: entry.filename })}
                >
                  <span className="existing-row-main">
                    <strong>{entry.filename}</strong>
                    <span className="meta">
                      {entry.status === "registered" ? "もう登録してあります" : "どの商品か分かりません"} ・
                      {formatBytes(entry.size)}
                    </span>
                  </span>
                </li>
              );
            })}
          </ul>
          <MoreButton shown={otherLimit} total={groups.others.length} onMore={() => setOtherLimit((n) => n + PAGE)} />
        </details>
      )}

      {actionable > 0 && (
        <>
          <fieldset className="existing-mode" disabled={busy}>
            <legend>選んだファイルの扱い</legend>
            {MODES.map((item) => {
              const unavailable = item.needsLibrary && !libraryFolder;
              return (
                <label key={item.value} className={unavailable ? "existing-mode-option is-disabled" : "existing-mode-option"}>
                  <input
                    type="radio"
                    name="existing-mode"
                    value={item.value}
                    checked={mode === item.value}
                    disabled={unavailable}
                    onChange={() => setMode(item.value)}
                  />
                  <span>
                    <strong>{item.label}</strong>
                    <span className="meta">{item.help}</span>
                  </span>
                </label>
              );
            })}
          </fieldset>
          {!libraryFolder ? (
            <p className="meta">ライブラリへ移動・コピーするには、ライブラリのフォルダを設定してください。</p>
          ) : (
            needsLibrary && <p className="meta">保存先: {libraryFolder}（同じ名前のファイルは上書きしません）</p>
          )}
          <div className="row-actions">
            <button className="button primary" type="button" disabled={!canRun} onClick={onRegister}>
              {busy ? "処理中…" : `選んだ ${selectedCount} 件を${MODE_VERB[mode]}`}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
