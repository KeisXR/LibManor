import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, openBoothLink, revealInFolder } from "../api";
import { useShell } from "../App";
import { useAssetSets } from "../assetSets";
import type { SetController } from "../assetSetTypes";
import { classificationLogHref } from "../classificationLog";
import { copyWithFeedback } from "../clipboard";
import { isZipPath } from "../fileBrowser";
import { ownString } from "../lookup";
import type { NoticeAction, NotifyOptions } from "../notice";
import { GENRE_LABEL, genresForKind } from "../types";
import type { GenreKind, ItemView } from "../types";
import { errorText } from "../ui";
import { isUnityOpenableName } from "../unityOpen";
import { useGenreMove, useRegisterOwnedBody, useUnpinProduct } from "../useGenreMove";
import { resolveSetTarget, selectDropTrayDestinations, setTargetLabel } from "./AssetSetActions";
import { useContextMenu, type ContextMenuEntry } from "./ContextMenu";
import { ProductEditDialog } from "./ProductEditDialog";
import { useRightPanelPreviewOptional } from "./RightPanel";
import type { UnityOpenTarget } from "./UnityOpenDialog";

export interface UnityOpenCandidate {
  path: string;
  label: string;
}

export interface FileInspectCandidate {
  path: string;
  label: string;
}

/**
 * 商品カード内の `downloads` と `localFiles` から、2段階検査付きの `openInUnity` へ渡せる候補を重複なく集める。
 */
export function collectUnityOpenCandidates(item: Pick<ItemView, "downloads" | "localFiles">): UnityOpenCandidate[] {
  const seen = new Set<string>();
  const result: UnityOpenCandidate[] = [];
  const push = (path: string | null | undefined, label: string) => {
    if (!path || seen.has(path)) return;
    seen.add(path);
    result.push({ path, label });
  };

  for (const file of item.downloads) {
    const path =
      file.state === "local" && file.localPath
        ? file.localPath
        : file.state === "remote" && file.remotePath
          ? file.remotePath
          : null;
    if (!path) continue;
    if (!isUnityOpenableName(path) && !isUnityOpenableName(file.filename)) continue;
    const label = file.variation ? `${file.filename}（${file.variation}）` : file.filename;
    push(path, label);
  }

  for (const file of item.localFiles) {
    if (file.isDir || !isUnityOpenableName(file.filename)) continue;
    push(file.path, file.filename);
  }

  return result;
}

/**
 * 右パネルのファイルタブで開けるフォルダ・zip パスを集める。
 */
export function collectFileInspectCandidates(item: Pick<ItemView, "downloads" | "localFiles">): FileInspectCandidate[] {
  const seen = new Set<string>();
  const result: FileInspectCandidate[] = [];
  const push = (path: string | null | undefined, label: string) => {
    if (!path || seen.has(path)) return;
    seen.add(path);
    result.push({ path, label });
  };

  for (const file of item.downloads) {
    const path =
      file.state === "local" && file.localPath
        ? file.localPath
        : file.state === "remote" && file.remotePath
          ? file.remotePath
          : null;
    if (path && isZipPath(path)) {
      const label = file.variation ? `${file.filename}（${file.variation}）` : file.filename;
      push(path, label);
    }
  }

  for (const file of item.localFiles) {
    if (file.isDir || isZipPath(file.path)) {
      push(file.path, file.filename);
    }
  }

  return result;
}

/**
 * ローカル保存済みのファイル／フォルダパスを 1 件返す（なければ null）。
 */
export function firstSavedLocalPath(item: Pick<ItemView, "downloads" | "localFiles">): string | null {
  for (const file of item.downloads) {
    if (file.state === "local" && file.localPath) return file.localPath;
  }
  if (item.localFiles.length > 0 && item.localFiles[0]?.path) {
    return item.localFiles[0].path;
  }
  return null;
}

export interface ProductContextMenuDeps {
  item: ItemView;
  genreKind?: GenreKind;
  setAvatarId?: string;
  onPreview?: () => void;
  onEdit: () => void;
  openInUnity?: (target: UnityOpenTarget) => Promise<void>;
  openFilesAt?: (path: string) => void;
  assetSets: SetController | null;
  moveProduct: (boothId: string, kind: GenreKind, genre: string) => void | Promise<void>;
  onRegisterBody: () => void | Promise<void>;
  unpinProduct: (boothId: string) => void | Promise<void>;
  onExclude: () => void | Promise<void>;
  notify: (message: string, action?: NoticeAction | (() => void), options?: NotifyOptions) => void;
  fail: (message: string) => void;
}

/**
 * 商品カード向けコンテキストメニュー項目を構築する。
 */
export function buildProductContextMenuEntries(deps: ProductContextMenuDeps): ContextMenuEntry[] {
  const {
    item,
    genreKind,
    setAvatarId,
    onPreview,
    onEdit,
    openInUnity,
    openFilesAt,
    assetSets,
    moveProduct,
    onRegisterBody,
    unpinProduct,
    onExclude,
    notify,
    fail,
  } = deps;

  const unityCandidates = openInUnity ? collectUnityOpenCandidates(item) : [];
  const savedPath = firstSavedLocalPath(item);
  const inspectCandidates = openFilesAt ? collectFileInspectCandidates(item) : [];

  const unityEntry: ContextMenuEntry =
    openInUnity && unityCandidates.length === 1
      ? {
          id: "unity-open",
          label: "Unityで開く",
          restoreFocus: false,
          onSelect: () => {
            void openInUnity({ path: unityCandidates[0]!.path, boothId: item.boothId });
          },
        }
      : openInUnity && unityCandidates.length > 1
        ? {
            id: "unity-open-menu",
            label: "Unityで開く",
            children: unityCandidates.map((candidate, index) => ({
              id: `unity-open-${index}`,
              label: candidate.label,
              restoreFocus: false,
              onSelect: () => {
                void openInUnity({ path: candidate.path, boothId: item.boothId });
              },
            })),
          }
        : null;

  const revealEntry: ContextMenuEntry = savedPath
    ? {
        id: "reveal-folder",
        label: "保存先フォルダを開く",
        onSelect: () => {
          void revealInFolder(savedPath).catch((err: unknown) =>
            fail(`保存先を開けませんでした: ${errorText(err)}`),
          );
        },
      }
    : null;

  const inspectEntry: ContextMenuEntry =
    openFilesAt && inspectCandidates.length === 1
      ? {
          id: "inspect-files",
          label: "ファイルタブで見る",
          onSelect: () => openFilesAt(inspectCandidates[0]!.path),
        }
      : openFilesAt && inspectCandidates.length > 1
        ? {
            id: "inspect-files-menu",
            label: "ファイルタブで見る",
            children: inspectCandidates.map((candidate, index) => ({
              id: `inspect-files-${index}`,
              label: candidate.label,
              onSelect: () => openFilesAt(candidate.path),
            })),
          }
        : null;

  const editingTarget = assetSets?.editing ?? null;
  const editingResolved = assetSets && editingTarget ? resolveSetTarget(assetSets.sets, editingTarget) : null;
  const editingIncluded = editingResolved
    ? editingResolved.entries.some((entry) => entry.boothId === item.boothId)
    : false;
  const setDestinations = assetSets
    ? selectDropTrayDestinations({
        sets: assetSets.sets,
        avatars: assetSets.avatars,
        editing: assetSets.editing,
        item,
        avatarId: setAvatarId,
        limit: 6,
      })
    : [];

  const assetSetEntries: ContextMenuEntry[] = assetSets
    ? [
        editingTarget && editingResolved
          ? {
              id: "set-editing-toggle",
              label: editingIncluded
                ? `「${setTargetLabel(editingResolved)}」から外す`
                : `「${setTargetLabel(editingResolved)}」に追加`,
              onSelect: () => assetSets.toggle(item, editingTarget),
            }
          : null,
        {
          id: "set-add-menu",
          label: "マイセットに追加",
          children: [
            ...setDestinations.map((dest) => ({
              id: `set-dest-${dest.key}`,
              label: dest.name,
              hint: dest.sub,
              checked: dest.included,
              onSelect: () => assetSets.toggle(item, dest.target),
            })),
            setDestinations.length > 0 ? { kind: "separator" as const, id: "set-sep" } : null,
            {
              id: "set-choose",
              label: assetSets.sets.length > 0 ? "ほかのセットから選ぶ…" : "新規セットを作成して追加…",
              restoreFocus: false,
              onSelect: () => assetSets.choose(item),
            },
          ],
        },
      ]
    : [];

  const currentKind: GenreKind = genreKind ?? (item.category === "world" ? "world" : "asset");
  const otherKind: GenreKind = currentKind === "world" ? "asset" : "world";
  const compatibleAvatars = item.compatibleAvatars ?? [];

  const classificationEntries: ContextMenuEntry[] =
    item.category !== "avatar"
      ? [
          {
            id: "change-genre",
            label: "ジャンルを変更",
            children: [
              { kind: "heading", id: `heading-${currentKind}`, label: currentKind === "world" ? "ワールド" : "アセット" },
              ...genresForKind(currentKind).map((value) => ({
                id: `genre-${currentKind}-${value}`,
                label: ownString(GENRE_LABEL, value) ?? value,
                checked: item.genre === value,
                onSelect: () => void moveProduct(item.boothId, currentKind, value),
              })),
              { kind: "separator", id: `sep-kind-${otherKind}` },
              {
                kind: "heading",
                id: `heading-${otherKind}`,
                label: otherKind === "world" ? "ワールドへ移動" : "アセットへ移動",
              },
              ...genresForKind(otherKind).map((value) => ({
                id: `genre-${otherKind}-${value}`,
                label: ownString(GENRE_LABEL, value) ?? value,
                onSelect: () => void moveProduct(item.boothId, otherKind, value),
              })),
            ],
          },
          compatibleAvatars.length > 0
            ? {
                id: "compatible-avatars",
                label: "対応アバターを見る",
                children: compatibleAvatars.map((avatar) => ({
                  id: `avatar-${avatar.id}`,
                  label: avatar.displayName,
                  onSelect: () => {
                    window.location.hash = `#/avatar/${encodeURIComponent(avatar.id)}`;
                  },
                })),
              }
            : null,
          {
            id: "organize-more",
            label: "整理・その他",
            children: [
              currentKind !== "world"
                ? {
                    id: "register-owned-body",
                    label: "アバター本体として登録",
                    restoreFocus: false,
                    onSelect: () => void onRegisterBody(),
                  }
                : null,
              item.classificationPinned
                ? {
                    id: "unpin-product",
                    label: "自動分類に戻す",
                    onSelect: () => void unpinProduct(item.boothId),
                  }
                : null,
              {
                id: "classification-log",
                label: "分類記録を見る",
                onSelect: () => {
                  window.location.hash = classificationLogHref(item.boothId);
                },
              },
            ],
          },
        ]
      : [];

  const externalEntries: ContextMenuEntry[] = [
    item.url
      ? {
          id: "open-booth",
          label: "BOOTH で開く",
          onSelect: () => void openBoothLink(item.url),
        }
      : null,
    item.url
      ? {
          id: "copy-booth-url",
          label: "BOOTH URL をコピー",
          onSelect: () => copyWithFeedback(item.url, "URL をコピーしました", notify, fail),
        }
      : null,
    {
      id: "copy-menu",
      label: "コピー",
      children: [
        {
          id: "copy-title",
          label: "商品名をコピー",
          onSelect: () => copyWithFeedback(item.title, "商品名をコピーしました", notify, fail),
        },
        {
          id: "copy-booth-id",
          label: "商品ID をコピー",
          onSelect: () => copyWithFeedback(item.boothId, "商品IDをコピーしました", notify, fail),
        },
      ],
    },
  ];

  return [
    onPreview
      ? {
          id: "preview",
          label: "プレビューで見る",
          onSelect: onPreview,
        }
      : null,
    {
      id: "edit-classification",
      label: "分類を編集…",
      restoreFocus: false,
      onSelect: onEdit,
    },
    { kind: "separator", id: "sep-unity" },
    unityEntry,
    revealEntry,
    inspectEntry,
    { kind: "separator", id: "sep-sets" },
    ...assetSetEntries,
    { kind: "separator", id: "sep-classify" },
    ...classificationEntries,
    { kind: "separator", id: "sep-external" },
    ...externalEntries,
    { kind: "separator", id: "sep-danger" },
    {
      id: "exclude-product",
      label: "管理対象から除外",
      danger: true,
      onSelect: () => void onExclude(),
    },
  ];
}

async function restoreExcludedProduct(
  boothId: string,
  notify: (message: string, action?: NoticeAction | (() => void), options?: NotifyOptions) => void,
  fail: (message: string) => void,
  refresh: () => void,
): Promise<void> {
  try {
    await api.setProductExcluded(boothId, false);
    notify("除外を元に戻しました");
    refresh();
  } catch (err) {
    fail(errorText(err));
  }
}

function OwnedBodyNameDialog({
  candidates,
  suggestedName,
  busy,
  onSubmit,
  onClose,
}: {
  candidates: string[];
  suggestedName: string;
  busy: boolean;
  onSubmit: (name: string) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(suggestedName);

  useEffect(() => {
    setDraft(suggestedName);
  }, [suggestedName]);

  useEffect(() => {
    const node = dialogRef.current;
    if (!node) return;
    if (typeof node.showModal === "function" && !node.open) {
      node.showModal();
    }
    inputRef.current?.focus();
    return () => {
      if (node.open && typeof node.close === "function") {
        node.close();
      }
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="product-edit-dialog"
      aria-label="アバター名"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onClose={onClose}
    >
      <div className="stack">
        <h2 style={{ margin: 0 }}>アバター本体として登録</h2>
        <p className="meta">アバター名を確認してください。</p>
        {candidates.length > 0 && (
          <div className="genre-move-list">
            {candidates.map((name) => (
              <button
                key={name}
                className="button secondary"
                type="button"
                disabled={busy}
                onClick={() => onSubmit(name)}
              >
                {name}
              </button>
            ))}
          </div>
        )}
        <label className="field">
          <span>アバター名</span>
          <input
            ref={inputRef}
            value={draft}
            maxLength={80}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter" && draft.trim() && !busy) {
                event.preventDefault();
                onSubmit(draft);
              }
            }}
          />
        </label>
        <div className="row-actions">
          <button className="button primary" type="button" disabled={busy || !draft.trim()} onClick={() => onSubmit(draft)}>
            登録
          </button>
          <button className="button secondary" type="button" disabled={busy} onClick={onClose}>
            キャンセル
          </button>
        </div>
      </div>
    </dialog>
  );
}

/**
 * 商品カード用の右クリックメニューフック。
 * `buildEntries` を `contextMenuProps` や独自の `onContextMenu`/`onKeyDown` へ渡し、
 * `dialog` をカード内に描画すると「分類を編集…」「アバター本体として登録」が安全に開ける。
 */
export function useProductContextMenu({
  item,
  genreKind,
  setAvatarId,
  onPreview,
}: {
  item: ItemView;
  genreKind?: GenreKind;
  setAvatarId?: string;
  onPreview?: () => void;
}): {
  contextMenu: ReturnType<typeof useContextMenu>;
  buildEntries: () => ContextMenuEntry[];
  dialog: ReactNode;
} {
  const { refresh, notify, fail, openInUnity } = useShell();
  const contextMenu = useContextMenu();
  const assetSets = useAssetSets();
  const rightPanel = useRightPanelPreviewOptional();
  const moveProduct = useGenreMove();
  const registerBody = useRegisterOwnedBody();
  const unpinProduct = useUnpinProduct();
  const [editing, setEditing] = useState(false);
  const [naming, setNaming] = useState<{ candidates: string[]; suggestedName: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const closeEditor = useCallback(() => setEditing(false), []);
  const closeNaming = useCallback(() => setNaming(null), []);

  const handleRegisterBody = useCallback(
    async (name?: string) => {
      if (busy) return;
      setBusy(true);
      try {
        const result = await registerBody(item.boothId, name);
        if (!result) return;
        if (result.kind === "needsName") {
          setNaming({ candidates: result.candidates, suggestedName: result.suggestedName });
          return;
        }
        setNaming(null);
      } finally {
        setBusy(false);
      }
    },
    [busy, item.boothId, registerBody],
  );

  const handleExclude = useCallback(async () => {
    try {
      await api.setProductExcluded(item.boothId, true);
      notify(`「${item.title}」を管理対象から除外しました`, () =>
        void restoreExcludedProduct(item.boothId, notify, fail, refresh),
      );
      refresh();
    } catch (err) {
      fail(errorText(err));
    }
  }, [fail, item.boothId, item.title, notify, refresh]);

  const buildEntries = useCallback(
    () =>
      buildProductContextMenuEntries({
        item,
        genreKind,
        setAvatarId,
        onPreview,
        onEdit: () => setEditing(true),
        openInUnity,
        openFilesAt: rightPanel?.openFilesAt,
        assetSets,
        moveProduct,
        onRegisterBody: () => handleRegisterBody(),
        unpinProduct,
        onExclude: handleExclude,
        notify,
        fail,
      }),
    [
      assetSets,
      fail,
      genreKind,
      handleExclude,
      handleRegisterBody,
      item,
      moveProduct,
      notify,
      onPreview,
      openInUnity,
      rightPanel,
      setAvatarId,
      unpinProduct,
    ],
  );

  const dialog = (
    <>
      {editing && <ProductEditDialog boothId={item.boothId} onClose={closeEditor} />}
      {naming && (
        <OwnedBodyNameDialog
          candidates={naming.candidates}
          suggestedName={naming.suggestedName}
          busy={busy}
          onSubmit={(name) => void handleRegisterBody(name)}
          onClose={closeNaming}
        />
      )}
    </>
  );

  return { contextMenu, buildEntries, dialog };
}
