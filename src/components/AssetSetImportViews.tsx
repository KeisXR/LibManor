import { useEffect, useMemo, useState } from "react";
import {
  ASSET_SET_IMPORT_STATUS_LABEL,
  ASSET_SET_IMPORT_STATUS_ORDER,
  assetSetImportEntryKey,
  buildAssetSetPreparePayload,
  hasAmbiguousCandidates,
  hasDuplicateEntryNames,
  recommendedSelection,
  summarizeAssetSetPlan,
  type AssetSetImportPackageMeta,
  type MergedSetPackageCheck,
} from "../assetSetImport";
import type {
  AssetSetImportPlan,
  AssetSetImportPrepareFile,
  AssetSetImportStatus,
  UnityInstance,
  UnityProject,
  UnityTarget,
} from "../types";
import {
  UNITY_MISSING,
  UNITY_NOT_SET,
  displayEntry,
  missingNeedsText,
  sanitizeDisplayText,
  unityInstanceDetail,
} from "../unityOpen";

export interface UnitySetOpenTarget {
  setId: string;
  setName: string;
  avatarIds: string[];
  recordedFilesByBoothId?: Record<string, string[]>;
  duplicateBoothIds?: string[];
}

export interface SetPlanDialogState {
  step: "setPlan";
  set: UnitySetOpenTarget;
  instances: UnityInstance[];
  chosenWindow: string | null;
  preferredWindow: string | null;
  linkedProjects: UnityProject[];
  editorReady: boolean;
  editorMissing: boolean;
  plan: AssetSetImportPlan | null;
  loadingPlan: boolean;
  planError: string | null;
  selected: Set<string>;
  openingProjectId?: string | null;
  launchNotice?: string | null;
  launchError?: string | null;
}

export interface SetReviewDialogState {
  step: "setReview";
  setState: SetPlanDialogState;
  target: UnityTarget | null;
  files: AssetSetImportPrepareFile[];
  packageMeta: AssetSetImportPackageMeta[];
  merged: MergedSetPackageCheck;
  keep: Set<string>;
}

type StatusFilter = "all" | "selected" | AssetSetImportStatus;

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function statusBadgeClass(status: AssetSetImportStatus): string {
  switch (status) {
    case "review":
      return "badge attention";
    case "installed":
      return "badge unity-set-status-installed";
    case "ready":
      return "badge unity-set-status-ready";
    case "missing":
      return "badge unity-set-status-missing";
    case "unknown":
      return "badge unity-set-status-unknown";
  }
}

export function SetPlanView({
  state,
  onSelectTarget,
  onRefreshPlan,
  onOpenProject,
  onSettings,
  onToggleKey,
  onSelectRecommended,
  onClearSelection,
  onOpenProduct,
  onStartImport,
  onClose,
}: {
  state: SetPlanDialogState;
  onSelectTarget: (window: string) => void;
  onRefreshPlan: () => void;
  onOpenProject: (project: UnityProject) => void;
  onSettings: () => void;
  onToggleKey: (key: string) => void;
  onSelectRecommended: () => void;
  onClearSelection: () => void;
  onOpenProduct: (boothId: string) => void;
  onStartImport: () => void;
  onClose: () => void;
}) {
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [query, setQuery] = useState("");

  useEffect(() => {
    setFilter("all");
    setQuery("");
  }, [state.set.setId]);

  const plan = state.plan;
  const summary = useMemo(() => (plan ? summarizeAssetSetPlan(plan) : null), [plan]);
  const recommended = useMemo(() => (plan ? recommendedSelection(plan) : new Set<string>()), [plan]);
  const payload = useMemo(
    () => (plan ? buildAssetSetPreparePayload(plan, state.selected) : null),
    [plan, state.selected],
  );
  const duplicateBoothSet = useMemo(
    () => new Set(state.set.duplicateBoothIds ?? []),
    [state.set.duplicateBoothIds],
  );
  const chosenInstance = useMemo(
    () => state.instances.find((item) => item.window === state.chosenWindow) ?? null,
    [state.instances, state.chosenWindow],
  );
  const needsTargetPick = state.instances.length >= 2 && !chosenInstance;
  const cannotSendWithoutEditor = state.instances.length === 0 && !state.editorReady;

  const indexedItems = useMemo(() => {
    if (!plan) return [];
    const needle = query.trim().toLowerCase();
    return plan.items
      .map((item, itemIndex) => {
        let selectedInItem = 0;
        let entryCount = 0;
        item.files.forEach((file, fileIndex) => {
          file.entries.forEach((_, entryIndex) => {
            entryCount += 1;
            if (state.selected.has(assetSetImportEntryKey(itemIndex, fileIndex, entryIndex))) {
              selectedInItem += 1;
            }
          });
        });
        return { item, itemIndex, selectedInItem, entryCount };
      })
      .filter(({ item, selectedInItem }) => {
        if (filter === "selected") {
          if (selectedInItem === 0) return false;
        } else if (filter !== "all" && item.status !== filter) {
          return false;
        }
        if (!needle) return true;
        const recorded = state.set.recordedFilesByBoothId?.[item.boothId] ?? [];
        const haystack = [
          item.title,
          item.boothId,
          item.reason,
          ...recorded,
          ...item.files.flatMap((file) => [file.name, ...file.entries.flatMap((entry) => [entry.name, entry.entry])]),
        ]
          .join("\n")
          .toLowerCase();
        return haystack.includes(needle);
      });
  }, [plan, filter, query, state.selected, state.set.recordedFilesByBoothId]);

  const visibleSelectedCount = useMemo(
    () => indexedItems.reduce((sum, row) => sum + row.selectedInItem, 0),
    [indexedItems],
  );
  const hiddenSelectedCount = Math.max(0, state.selected.size - visibleSelectedCount);
  const isAtRecommended = sameSet(state.selected, recommended);
  const displayProjectName = plan?.projectName ?? chosenInstance?.project ?? null;

  return (
    <>
      <h2 id="unity-open-title">マイセットを Unity に渡す</h2>
      <p className="meta unity-set-head-meta">
        {displayEntry(state.set.setName)}
        {displayProjectName ? ` ・ 対象プロジェクト: ${displayEntry(displayProjectName)}` : ""}
      </p>

      <div className="unity-set-body" role="region" aria-label="マイセットの受け渡し対象" tabIndex={0}>
        <section className="unity-set-target-box" aria-label="渡す先の Unity">
          <div className="unity-set-target-head">
            <p className="unity-set-target-title">渡す先の Unity</p>
            <button
              type="button"
              className="button secondary"
              disabled={state.loadingPlan}
              onClick={onRefreshPlan}
            >
              起動中を再確認
            </button>
          </div>

          {state.instances.length >= 2 ? (
            <>
              <p className="meta">
                {needsTargetPick
                  ? `Unity が ${state.instances.length} つ起動しています。渡す先を選ぶと導入済みの判定が表示されます。`
                  : `Unity が ${state.instances.length} つ起動しています。渡す先を切り替えると導入済みの判定を更新します。`}
              </p>
              <ul className="file-list unity-set-target-list" role="radiogroup" aria-label="起動中の Unity">
                {state.instances.map((instance) => {
                  const detail = unityInstanceDetail(instance);
                  const isPreferred = state.preferredWindow === instance.window;
                  return (
                    <li key={instance.window}>
                      <label className="unity-open-choice">
                        <input
                          type="radio"
                          name="unity-set-target"
                          checked={state.chosenWindow === instance.window}
                          disabled={state.loadingPlan}
                          onChange={() => onSelectTarget(instance.window)}
                        />
                        <span className="download-name" title={displayEntry(instance.editorPath || "") || undefined}>
                          {displayEntry(instance.project)}
                        </span>
                        {isPreferred && <span className="badge">紐づけたプロジェクト</span>}
                      </label>
                      {detail && <span className="meta">{sanitizeDisplayText(detail)}</span>}
                    </li>
                  );
                })}
              </ul>
            </>
          ) : state.instances.length === 1 && chosenInstance ? (
            <div className="unity-set-target-current">
              <span className="unity-set-target-name">{displayEntry(chosenInstance.project)}</span>
              <span className="badge">起動中</span>
              {unityInstanceDetail(chosenInstance) && (
                <span className="meta">{sanitizeDisplayText(unityInstanceDetail(chosenInstance))}</span>
              )}
            </div>
          ) : (
            <>
              <p className="meta">
                起動中の Unity を確認できませんでした。対象プロジェクトの導入済み判定を使うには、Unity を起動して「起動中を再確認」を押してください。
              </p>
              {cannotSendWithoutEditor && (
                <div className="unity-set-target-actions">
                  <p className="meta warn-text">{state.editorMissing ? UNITY_MISSING : UNITY_NOT_SET}</p>
                  <button type="button" className="button secondary" onClick={onSettings}>
                    設定を開く
                  </button>
                </div>
              )}
              {state.launchNotice && (
                <p className="meta" role="status">
                  {sanitizeDisplayText(state.launchNotice)}
                </p>
              )}
              {state.launchError && (
                <p className="meta error-text" role="alert">
                  {sanitizeDisplayText(state.launchError)}
                </p>
              )}
              {state.linkedProjects.length > 0 && (
                <ul className="file-list unity-set-target-list" aria-label="候補の Unity プロジェクト">
                  {state.linkedProjects.slice(0, 5).map((project) => (
                    <li key={project.id}>
                      <span className="download-name" title={displayEntry(project.path)}>
                        {displayEntry(project.name)}
                      </span>
                      <button
                        type="button"
                        className="button secondary"
                        disabled={state.openingProjectId != null}
                        onClick={() => onOpenProject(project)}
                      >
                        {state.openingProjectId === project.id ? "起動しています…" : "開く"}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </section>

        {state.loadingPlan && (
          <p className="meta" role="status">
            セットのファイルと導入状況を確認しています…
          </p>
        )}

        {state.planError && (
          <p className="meta error-text" role="alert">
            {sanitizeDisplayText(state.planError)}
          </p>
        )}

        {!state.loadingPlan && plan && summary && payload && (
          <>
            {plan.items.length === 0 ? (
              <p className="meta">このセットに受け渡し対象の商品はありません。</p>
            ) : (
              <>
                <div className="unity-set-summary-bar">
                  <div className="unity-set-filters" role="group" aria-label="状態で絞り込み">
                    <button
                      type="button"
                      className={`unity-set-filter-btn${filter === "all" ? " is-active" : ""}`}
                      aria-pressed={filter === "all"}
                      onClick={() => setFilter("all")}
                    >
                      すべて {summary.totalItems}
                    </button>
                    {ASSET_SET_IMPORT_STATUS_ORDER.map((status) => {
                      const count = summary.counts[status];
                      if (count === 0) return null;
                      return (
                        <button
                          key={status}
                          type="button"
                          className={`unity-set-filter-btn${filter === status ? " is-active" : ""}`}
                          aria-pressed={filter === status}
                          onClick={() => setFilter(status)}
                        >
                          {ASSET_SET_IMPORT_STATUS_LABEL[status]} {count}
                        </button>
                      );
                    })}
                    {payload.productCount > 0 && (
                      <button
                        type="button"
                        className={`unity-set-filter-btn${filter === "selected" ? " is-active" : ""}`}
                        aria-pressed={filter === "selected"}
                        onClick={() => setFilter("selected")}
                      >
                        選択中 {payload.productCount}
                      </button>
                    )}
                  </div>

                  <div className="unity-open-toolbar">
                    <input
                      className="search unity-open-search"
                      type="search"
                      aria-label="商品名・ファイル名で検索"
                      placeholder="商品名・ファイル名で検索"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                    />
                    <div className="unity-open-bulk">
                      <button
                        type="button"
                        className="button secondary"
                        disabled={summary.recommendedPackages === 0 || isAtRecommended}
                        onClick={onSelectRecommended}
                      >
                        推奨を選択 <span className="label-detail">{summary.recommendedPackages}</span>
                      </button>
                      <button
                        type="button"
                        className="button secondary"
                        disabled={state.selected.size === 0}
                        onClick={onClearSelection}
                      >
                        選択を解除
                      </button>
                    </div>
                  </div>
                </div>

                {duplicateBoothSet.size > 0 && (
                  <p className="meta">
                    セット内の複数の場所にある商品（{duplicateBoothSet.size}件）は 1 件にまとめて表示しています。
                  </p>
                )}

                {hiddenSelectedCount > 0 && (
                  <p className="meta" role="status">
                    絞り込みで表示していない選択済みのパッケージが {hiddenSelectedCount} 件あります。これらも送信順どおりに Unity に渡します。
                  </p>
                )}

                {payload.duplicateCount > 0 && (
                  <p className="meta warn-text" role="status">
                    同じパッケージが重複して選ばれています（{payload.duplicateCount}件）。重複分は 1 回だけ Unity に渡します。
                  </p>
                )}

                {indexedItems.length === 0 ? (
                  <p className="meta">該当する商品はありません。</p>
                ) : (
                  <ul className="unity-set-items" aria-label="セット内の商品とパッケージ候補">
                    {indexedItems.map(({ item, itemIndex, selectedInItem, entryCount }) => {
                      const recorded = state.set.recordedFilesByBoothId?.[item.boothId] ?? [];
                      const recordedLower = new Set(recorded.map((name) => name.trim().toLowerCase()));
                      const availableNamesLower = new Set(item.files.map((file) => file.name.trim().toLowerCase()));
                      const hasUnmatchedRecorded =
                        item.files.length > 0 &&
                        recorded.some((name) => !availableNamesLower.has(name.trim().toLowerCase()));
                      const ambiguous = hasAmbiguousCandidates(item);
                      const duplicateEntryNames = hasDuplicateEntryNames(item);
                      const isMuted = item.status === "installed" || item.status === "missing";
                      const title = displayEntry(item.title || `商品 #${item.boothId}`);
                      const reason = sanitizeDisplayText(item.reason);

                      const filesContent = (
                        <div className="unity-set-files">
                          {item.files.map((file, fileIndex) => {
                            const isRecordedFile = recordedLower.has(file.name.trim().toLowerCase());
                            const hasArchiveEntries = file.entries.some((entry) => entry.entry !== "");
                            const showFileHead = item.files.length > 1 || hasArchiveEntries || isRecordedFile;
                            return (
                              <div key={`${fileIndex}:${file.path}`} className="unity-set-file-group">
                                {showFileHead && (
                                  <div className="unity-set-file-head">
                                    <span className="unity-set-file-name" title={displayEntry(file.name)}>
                                      {displayEntry(file.name)}
                                    </span>
                                    {isRecordedFile && <span className="badge">指定ファイル</span>}
                                  </div>
                                )}
                                <ul className="unity-set-entry-list">
                                  {file.entries.map((entry, entryIndex) => {
                                    const key = assetSetImportEntryKey(itemIndex, fileIndex, entryIndex);
                                    const checked = state.selected.has(key);
                                    const order = payload.orderByKey.get(key);
                                    const entryName = displayEntry(entry.name || file.name);
                                    const showSubPath =
                                      entry.entry !== "" &&
                                      (duplicateEntryNames ||
                                        (entry.entry.includes("/") && entry.entry !== entry.name));
                                    return (
                                      <li key={key} className="unity-set-entry-row">
                                        <label className="unity-set-entry-label">
                                          <input
                                            type="checkbox"
                                            checked={checked}
                                            onChange={() => onToggleKey(key)}
                                          />
                                          <span className="unity-set-entry-text">
                                            <span className="unity-set-entry-name">{entryName}</span>
                                            {showSubPath && (
                                              <span className="unity-set-entry-path">
                                                {displayEntry(entry.entry)}
                                              </span>
                                            )}
                                          </span>
                                        </label>
                                        {checked && order !== undefined && (
                                          <span className="unity-set-order-badge" title={`送信順 ${order} 番目`}>
                                            #{order}
                                          </span>
                                        )}
                                      </li>
                                    );
                                  })}
                                </ul>
                              </div>
                            );
                          })}
                        </div>
                      );

                      return (
                        <li
                          key={`${itemIndex}:${item.boothId}`}
                          className={`unity-set-item${isMuted ? " is-muted" : ""}`}
                          data-set-import-status={item.status}
                          data-booth-id={item.boothId}
                        >
                          <div className="unity-set-item-head">
                            <div className="unity-set-item-title-wrap">
                              <span className={statusBadgeClass(item.status)}>
                                {ASSET_SET_IMPORT_STATUS_LABEL[item.status]}
                              </span>
                              <span className="unity-set-item-title">{title}</span>
                              {duplicateBoothSet.has(item.boothId) && (
                                <span className="badge">重複を集約</span>
                              )}
                            </div>
                            {(item.status === "missing" || item.files.length === 0) && (
                              <button
                                type="button"
                                className="text-link unity-open-need-link"
                                onClick={() => onOpenProduct(item.boothId)}
                              >
                                商品を見る
                              </button>
                            )}
                          </div>

                          {reason && (
                            <p
                              className={
                                item.status === "review"
                                  ? "meta warn-text unity-set-item-reason"
                                  : "meta unity-set-item-reason"
                              }
                            >
                              {reason}
                            </p>
                          )}

                          {recorded.length > 0 && (
                            <div className="unity-set-recorded">
                              <span>セットの指定ファイル:</span>
                              {recorded.map((name) => (
                                <span key={name} className="unity-set-recorded-chip">
                                  {displayEntry(name)}
                                </span>
                              ))}
                              {hasUnmatchedRecorded && (
                                <span className="warn-text">指定したファイルの一部が候補にありません</span>
                              )}
                            </div>
                          )}

                          {ambiguous && item.files.length > 0 && (
                            <p className="meta warn-text unity-set-item-reason">
                              候補が複数あるか確認が必要です。必要な .unitypackage を選んでください。
                            </p>
                          )}

                          {item.files.length === 0 ? (
                            <p className="meta unity-set-item-reason">
                              渡せる .unitypackage がありません。未取得ファイルの自動ダウンロードは行いません。
                            </p>
                          ) : item.status === "installed" ? (
                            <details
                              className="unity-set-installed-more"
                              open={selectedInItem > 0 ? true : undefined}
                            >
                              <summary>
                                もう一度渡すパッケージを選ぶ <span className="label-detail">{entryCount} 件
                                {selectedInItem > 0 ? ` ・ 選択中 ${selectedInItem} 件` : ""}</span>
                              </summary>
                              {filesContent}
                            </details>
                          ) : (
                            filesContent
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}

                {payload.packageCount > 0 && (
                  <details className="unity-set-queue" open={payload.packageCount <= 4}>
                    <summary>
                      送信順 <span className="label-detail">{payload.productCount} 商品・{payload.packageCount} パッケージ</span> — 1 件ずつ完了を待って渡します
                    </summary>
                    <ol className="unity-set-queue-list">
                      {payload.packageMeta.map((meta, index) => (
                        <li key={`${index}:${meta.key}`}>
                          {displayEntry(meta.title)} ／ {displayEntry(meta.entryName)}
                          {meta.entry !== "" ? `（${displayEntry(meta.fileName)}）` : ""}
                        </li>
                      ))}
                    </ol>
                  </details>
                )}

                <p className="unity-set-note">
                  選んだパッケージは受け渡し前に 1 件ずつ静的検査を行います。要確認や停止の項目がある場合は、次の画面で内容を確認してから渡します。
                  途中でキャンセル・失敗した場合は残りの受け渡しを停止し、すでに渡した分は自動では戻りません。
                  実ファイルの変更・アバターへの自動配置・未取得ファイルの自動ダウンロードは行いません。
                </p>
              </>
            )}
          </>
        )}
      </div>

      <div className="unity-set-foot">
        <span className="unity-set-foot-summary">
          {needsTargetPick
            ? "渡す先の Unity を選んでください"
            : payload
              ? `選択中: ${payload.productCount}商品・${payload.packageCount}パッケージ`
              : "確認中…"}
        </span>
        <div className="row-actions">
          <button
            className="button primary"
            type="button"
            disabled={
              state.loadingPlan ||
              !payload ||
              payload.packageCount === 0 ||
              needsTargetPick ||
              cannotSendWithoutEditor
            }
            onClick={onStartImport}
          >
            検査して Unity に渡す{payload && payload.packageCount > 0 ? <span className="label-detail"> {payload.packageCount} 件</span> : null}
          </button>
          <button className="button secondary" type="button" data-initial-focus="true" onClick={onClose}>
            キャンセル
          </button>
        </div>
      </div>
    </>
  );
}

export function SetReviewView({
  state,
  onToggleKeep,
  onOpenProduct,
  onSendReviewed,
  onBack,
  onClose,
}: {
  state: SetReviewDialogState;
  onToggleKeep: (key: string) => void;
  onOpenProduct: (boothId: string) => void;
  onSendReviewed: () => void;
  onBack: () => void;
  onClose: () => void;
}) {
  const { merged, packageMeta, keep } = state;
  const bundledByKey = new Map(merged.bundled.map((item) => [item.key, item.owner]));
  const selectedBoothIds = new Set(packageMeta.map((meta) => meta.boothId));
  const kept = packageMeta.filter((meta) => keep.has(meta.key));
  const needs = missingNeedsText(merged.missing);
  const productNeeds = merged.missing.filter((need) => need.kind === "product");

  return (
    <>
      <h2 id="unity-open-title">{displayEntry(merged.projectName)} に渡す前に</h2>
      <div className="unity-set-body" role="region" aria-label="依存関係と確認事項" tabIndex={0}>
        {needs.packages && (
          <p className="note note-strong unity-open-needs">
            このプロジェクトに無いもの: {sanitizeDisplayText(needs.packages)}。無いまま取り込むと、マテリアルがピンク色になったり、コンポーネントが「Missing」になったりします。ALCOM で追加してから取り込んでください。
          </p>
        )}
        {needs.versions && (
          <p className="note note-strong unity-open-needs">
            このプロジェクトの {sanitizeDisplayText(needs.versions)} には、選択したパッケージが使っているファイルがありません。入っているバージョンが違う可能性があります。商品の説明で必要なバージョンを確認し、ALCOM でそのバージョンに変更してから取り込んでください。
          </p>
        )}
        {productNeeds.length > 0 && (
          <p className="note note-strong unity-open-needs">
            {productNeeds.map((need, index) => (
              <span key={`${need.boothId ?? need.name}:${index}`}>
                {index > 0 && "、"}
                {need.boothId ? (
                  <button
                    className="text-link unity-open-need-link"
                    type="button"
                    onClick={() => onOpenProduct(need.boothId!)}
                  >
                    「{displayEntry(need.name)}」
                  </button>
                ) : (
                  `「${displayEntry(need.name)}」`
                )}
                {need.boothId && selectedBoothIds.has(need.boothId) ? "（このセットの選択に含まれています）" : ""}
              </span>
            ))}{" "}
            のファイルを使っています。このプロジェクトには入っていないので、先に取り込んでください。
          </p>
        )}
        {bundledByKey.size > 0 && (
          <ul className="file-list unity-open-list" aria-label="渡す Unity パッケージ">
            {packageMeta.map((meta) => {
              const owner = bundledByKey.get(meta.key);
              return (
                <li key={meta.key} className={owner ? "unity-open-bundled" : undefined}>
                  <label className="unity-open-choice">
                    <input
                      type="checkbox"
                      checked={keep.has(meta.key)}
                      onChange={() => onToggleKeep(meta.key)}
                    />
                    <span className="download-name" title={displayEntry(meta.entry || meta.fileName)}>
                      {displayEntry(meta.title)} ／ {displayEntry(meta.entryName)}
                    </span>
                  </label>
                  {owner && (
                    <span className="meta">
                      このプロジェクトには {displayEntry(owner)} が入っています。同じものを重ねて取り込むとシェーダーが壊れることがあるので、取り込む必要はありません。
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <p className="meta">
          渡すのは止めません。このあと静的検査を行い、Unity の Import 画面で中身を確認してから取り込めます。
        </p>
      </div>
      <div className="row-actions">
        <button className="button primary" type="button" disabled={kept.length === 0} onClick={onSendReviewed}>
          検査して Unity に渡す{kept.length > 0 ? <span className="label-detail"> {kept.length} 件</span> : null}
        </button>
        <button className="button secondary" type="button" onClick={onBack}>
          戻る
        </button>
        <button className="button secondary" type="button" data-initial-focus="true" onClick={onClose}>
          キャンセル
        </button>
      </div>
    </>
  );
}
