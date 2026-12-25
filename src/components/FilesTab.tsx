import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { api, chooseFolder, revealInFolder } from "../api";
import {
  FILE_KIND_LABEL,
  extensionOf,
  UNITY_OPEN_AVAILABLE,
  baseName,
  fileKind,
  isZipPath,
  joinPath,
  parentOf,
  pathBreadcrumbs,
  zipChildren,
  zipParent,
  zipUnityPackages,
} from "../fileBrowser";
import { useShell } from "../App";
import { copyWithFeedback } from "../clipboard";
import { openProductByBoothId } from "../productNavigation";
import { matchesSearch } from "../searchUtils";
import { contextMenuProps, useContextMenu, type ContextMenuEntry } from "./ContextMenu";
import { UnityOpenButton, useUnityOpen, type UnityOpenTarget } from "./UnityOpenDialog";
import { BulkInspection, InspectButton, useFileInspection, type InspectionControl } from "./FileInspection";
import { boothIdFromPath, displayEntry, isInsideRoot, isUnityLooseName } from "../unityOpen";
import type { FileKind } from "../fileBrowser";
import type { RightPanelValue } from "./RightPanel";
import { formatBytes } from "../media";
import type { DirListing, FileLabel, ZipListing } from "../types";
import { errorText } from "../ui";

type Location = { kind: "dir"; path: string } | { kind: "zip"; path: string; inner: string };

interface UnityHooks {
  inspection: InspectionControl;
  canUnity: (path: string) => boolean;
  openInUnity: (target: UnityOpenTarget) => Promise<void>;
  notify: (message: string) => void;
  fail: (message: string) => void;
}

/** Where the tab was, for this session only. Paths are never written to settings. */
let remembered: Location | null = null;
/** 外部（商品カード等）から要求された `filesRequest.nonce` のうち処理済みの番号。再マウント時の二重読込を防ぐ。 */
let handledFilesNonce = 0;

function sameLocation(a: Location | null, b: Location | null): boolean {
  if (!a || !b || a.kind !== b.kind || a.path !== b.path) return false;
  return a.kind === "dir" || (b.kind === "zip" && a.inner === b.inner);
}

function KindGlyph({ kind }: { kind: FileKind }) {
  switch (kind) {
    case "dir":
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <path d="M1.5 3.5h4l1.2 1.5h5.8v6.5h-11z" />
        </svg>
      );
    case "zip":
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <path d="M3 1.5h8v11H3zM7 1.5v1.5M7 4v1.5M7 6.5V8M6 9.5h2v1.5H6z" />
        </svg>
      );
    case "unitypackage":
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <path d="M7 1.5 12 4.2v5.6L7 12.5 2 9.8V4.2zM2 4.2 7 7l5-2.8M7 7v5.5" />
        </svg>
      );
    case "link":
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <path d="M6 8 8 6M5 6.5 3.5 8a2 2 0 0 0 2.8 2.8L7.8 9.3M9 7.5 10.5 6a2 2 0 0 0-2.8-2.8L6.2 4.7" />
        </svg>
      );
    default:
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <path d="M3 1.5h5l3 3v8H3zM8 1.5v3h3" />
        </svg>
      );
  }
}

function UpGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M6 10.5v-9M2 5.5l4-4 4 4" />
    </svg>
  );
}

function BackGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M10 6H2M5.5 2.5 2 6l3.5 3.5" />
    </svg>
  );
}

function ForwardGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M2 6h8M6.5 2.5 10 6l-3.5 3.5" />
    </svg>
  );
}

/** `（商品名）` after a folder or file name. Display only; the name on disk is unchanged. */
function NameNote({ label, onOpenProduct }: { label?: FileLabel; onOpenProduct?: (boothId: string) => void }) {
  if (!label) return null;
  const clickable = Boolean(onOpenProduct && label.boothId);
  return (
    <>
      {clickable ? (
        <button
          type="button"
          className="text-link files-note files-note-link"
          title={`${label.title} の商品画面を開く`}
          onClick={() => onOpenProduct?.(label.boothId!)}
        >
          （{label.title}）
        </button>
      ) : (
        <span className="meta files-note" title={label.title}>
          （{label.title}）
        </span>
      )}
      {label.adult && <span className="badge adult">R-18</span>}
    </>
  );
}

function EntryLabel({ kind, name, detail, label }: { kind: FileKind; name: string; detail: string; label?: FileLabel }) {
  return (
    <>
      <span className={`files-icon files-icon-${kind}`}>
        <KindGlyph kind={kind} />
      </span>
      <span className="files-text">
        <span className="files-name-line">
          <span className="files-name">{name}</span>
          <NameNote label={label} />
        </span>
        <span className="meta files-detail">{detail}</span>
      </span>
    </>
  );
}

function sizeText(kind: FileKind, size: number | null, name: string): string {
  const label = kind === "zip" ? extensionOf(name) : FILE_KIND_LABEL[kind];
  if (kind === "dir" || kind === "link" || size == null) return label;
  return `${label}・${formatBytes(size)}`;
}

/**
 * Right panel file tab: a small read-only explorer. Opens the library folder by default; the
 * path box can point anywhere, still read only. Zip files show their index without extracting.
 */
export function FilesTab({ panel }: { panel?: RightPanelValue } = {}) {
  const [location, setLocation] = useState<Location | null>(remembered);
  const [dir, setDir] = useState<DirListing | null>(null);
  const [zip, setZip] = useState<ZipListing | null>(null);
  const [roots, setRoots] = useState<{ library: string | null; remote: string | null }>({ library: null, remote: null });
  const [draft, setDraft] = useState(remembered?.path ?? "");
  const [filter, setFilter] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<{ items: Location[]; index: number }>(() =>
    remembered ? { items: [remembered], index: 0 } : { items: [], index: -1 },
  );
  const request = useRef(0);
  const inspectionPaths = useMemo(() => {
    if (zip) return [zip.path];
    if (!dir) return [];
    return dir.entries.filter(entry => ["unitypackage", "zip"].includes(fileKind(entry.name, entry.kind)))
      .map(entry => joinPath(dir.path, entry.name));
  }, [dir, zip]);
  const inspection = useFileInspection(inspectionPaths);
  useEffect(() => { inspection.dismiss(); }, [dir, zip]);

  const recordHistory = useCallback((next: Location, mode: "push" | "replace" | "none") => {
    if (mode === "none") return;
    setHistory((current) => {
      if (mode === "replace" || current.index < 0) {
        return { items: [next], index: 0 };
      }
      if (sameLocation(current.items[current.index] ?? null, next)) return current;
      const head = current.items.slice(0, current.index + 1);
      const items = [...head, next].slice(-50);
      return { items, index: items.length - 1 };
    });
  }, []);

  const load = useCallback(
    async (target: Location, historyMode: "push" | "replace" | "none" = "push") => {
      const ticket = ++request.current;
      setBusy(true);
      try {
        if (target.kind === "dir") {
          const listing = await api.listDirectory(target.path);
          if (ticket !== request.current) return;
          const next: Location = { kind: "dir", path: listing.path };
          remembered = next;
          setLocation(next);
          setDir(listing);
          setZip(null);
          setRoots({ library: listing.library, remote: listing.remote });
          setDraft(listing.path);
          setFilter("");
          recordHistory(next, historyMode);
        } else {
          const listing = await api.listZipEntries(target.path);
          if (ticket !== request.current) return;
          const next: Location = { kind: "zip", path: listing.path, inner: target.inner };
          remembered = next;
          setLocation(next);
          setZip(listing);
          setRoots({ library: listing.library, remote: listing.remote });
          setDraft(listing.path);
          setFilter("");
          recordHistory(next, historyMode);
        }
        setError("");
      } catch (err) {
        if (ticket === request.current) setError(errorText(err));
      } finally {
        if (ticket === request.current) setBusy(false);
      }
    },
    [recordHistory],
  );

  const openZipInner = useCallback(
    (inner: string, historyMode: "push" | "none" = "push") => {
      setLocation((current) => {
        if (!current || current.kind !== "zip") return current;
        const next: Location = { ...current, inner };
        remembered = next;
        recordHistory(next, historyMode);
        return next;
      });
      setFilter("");
      setError("");
    },
    [recordHistory],
  );

  useEffect(() => {
    const requested = panel?.filesRequest;
    if (requested && requested.nonce > handledFilesNonce) {
      handledFilesNonce = requested.nonce;
      const typed = requested.path.trim();
      void load(isZipPath(typed) ? { kind: "zip", path: typed, inner: "" } : { kind: "dir", path: typed }, "push");
      return;
    }
    void load(remembered ?? { kind: "dir", path: "" }, "replace");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  useEffect(() => {
    const requested = panel?.filesRequest;
    if (!requested || requested.nonce <= handledFilesNonce) return;
    handledFilesNonce = requested.nonce;
    const typed = requested.path.trim();
    void load(isZipPath(typed) ? { kind: "zip", path: typed, inner: "" } : { kind: "dir", path: typed }, "push");
  }, [panel?.filesRequest, load]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const typed = draft.trim();
    void load(isZipPath(typed) ? { kind: "zip", path: typed, inner: "" } : { kind: "dir", path: typed });
  };

  const navigateHistory = (delta: -1 | 1) => {
    const nextIndex = history.index + delta;
    const target = history.items[nextIndex];
    if (!target) return;
    setHistory((current) => ({ ...current, index: nextIndex }));
    if (target.kind === "zip" && location?.kind === "zip" && target.path === location.path && zip) {
      remembered = target;
      setLocation(target);
      setFilter("");
      setError("");
      return;
    }
    void load(target, "none");
  };

  const goUp = () => {
    if (!location) return;
    if (location.kind === "zip") {
      const inner = zipParent(location.inner);
      if (inner != null) {
        openZipInner(inner, "push");
        return;
      }
      const folder = parentOf(location.path);
      if (folder) void load({ kind: "dir", path: folder });
      return;
    }
    if (dir?.parent) void load({ kind: "dir", path: dir.parent });
  };

  const pickFolder = () => {
    void chooseFolder("ファイルタブで見るフォルダを選ぶ").then(
      (path) => {
        if (path) void load({ kind: "dir", path });
      },
      (err: unknown) => setError(errorText(err)),
    );
  };

  const reveal = (path: string) => {
    void revealInFolder(path).catch((err: unknown) => setError(errorText(err)));
  };

  const openProduct = useCallback((boothId: string) => {
    void openProductByBoothId(boothId, (message) => setError(message));
  }, []);

  const canGoBack = history.index > 0;
  const canGoForward = history.index >= 0 && history.index < history.items.length - 1;
  const canGoUp = location?.kind === "zip" || Boolean(dir?.parent);
  const inZip = location?.kind === "zip" && zip != null;
  const insideLibrary = dir?.insideLibrary ?? false;
  const { notify, openInUnity: shellOpenInUnity } = useShell();
  const unityFail = useCallback((message: string) => setError(message), []);
  const localUnity = useUnityOpen({ notify, fail: unityFail });
  const openInUnity = shellOpenInUnity ?? localUnity.open;
  /** Rust refuses files outside the library and the remote library, so the button is not offered there. */
  const canUnity = (path: string) =>
    UNITY_OPEN_AVAILABLE && (isInsideRoot(path, roots.library) || isInsideRoot(path, roots.remote));
  const unity = { canUnity, openInUnity, notify, fail: unityFail, inspection: inspection.control };

  const dirCrumbs = useMemo(() => (dir ? pathBreadcrumbs(dir.path) : []), [dir]);
  const zipParentCrumbs = useMemo(() => {
    if (!inZip || !zip) return [];
    const folder = parentOf(zip.path);
    return folder ? pathBreadcrumbs(folder) : [];
  }, [inZip, zip]);
  const zipInnerCrumbs = useMemo(() => {
    if (!inZip || location?.kind !== "zip" || !location.inner) return [];
    const parts = location.inner.split("/").filter(Boolean);
    let current = "";
    return parts.map((part) => {
      current = current ? `${current}/${part}` : part;
      return { label: part, inner: current };
    });
  }, [inZip, location]);

  return (
    <div className="files-tab" aria-busy={busy}>
      <form className="files-path" onSubmit={submit}>
        <button
          className="right-panel-icon"
          type="button"
          aria-label="戻る"
          title="戻る"
          disabled={!canGoBack || busy}
          onClick={() => navigateHistory(-1)}
        >
          <BackGlyph />
        </button>
        <button
          className="right-panel-icon"
          type="button"
          aria-label="進む"
          title="進む"
          disabled={!canGoForward || busy}
          onClick={() => navigateHistory(1)}
        >
          <ForwardGlyph />
        </button>
        <button
          className="right-panel-icon"
          type="button"
          aria-label="上の階層へ"
          title="上の階層へ"
          disabled={!canGoUp || busy}
          onClick={goUp}
        >
          <UpGlyph />
        </button>
        <input
          className="search"
          type="text"
          value={draft}
          spellCheck={false}
          autoComplete="off"
          aria-label="表示するフォルダのパス"
          placeholder="フォルダのパス"
          onChange={(event) => setDraft(event.target.value)}
        />
        <button className="button" type="submit" disabled={busy}>
          移動
        </button>
      </form>
      <div className="row-actions files-places">
        <button className="button" type="button" disabled={busy} onClick={() => void load({ kind: "dir", path: "" })}>
          ライブラリ
        </button>
        {roots.remote && (
          <button className="button" type="button" disabled={busy} onClick={() => void load({ kind: "dir", path: roots.remote! })}>
            リモート
          </button>
        )}
        <button className="button" type="button" disabled={busy} onClick={pickFolder}>
          フォルダを選ぶ…
        </button>
        {dir && !inZip && (
          <button className="button" type="button" disabled={busy} onClick={() => reveal(dir.path)}>
            フォルダを表示
          </button>
        )}
        {location && (
          <button className="button" type="button" disabled={busy} onClick={() => void load(location, "none")}>
            再読み込み
          </button>
        )}
      </div>
      {(dirCrumbs.length > 0 || (inZip && zip)) && (
        <nav className="files-breadcrumbs" aria-label="現在の場所">
          {inZip && zip ? (
            <>
              {zipParentCrumbs.map((crumb, index) => (
                <span key={crumb.path} className="files-crumb-item">
                  {index > 0 && <span className="files-crumb-sep" aria-hidden="true">›</span>}
                  <button
                    type="button"
                    className="files-crumb"
                    disabled={busy}
                    onClick={() => void load({ kind: "dir", path: crumb.path })}
                  >
                    {crumb.label}
                  </button>
                </span>
              ))}
              <span className="files-crumb-item">
                {zipParentCrumbs.length > 0 && <span className="files-crumb-sep" aria-hidden="true">›</span>}
                <button
                  type="button"
                  className={zipInnerCrumbs.length === 0 ? "files-crumb active" : "files-crumb"}
                  aria-current={zipInnerCrumbs.length === 0 ? "location" : undefined}
                  disabled={busy}
                  onClick={() => openZipInner("")}
                >
                  {displayEntry(baseName(zip.path))}
                </button>
              </span>
              {zipInnerCrumbs.map((crumb, index) => {
                const isLast = index === zipInnerCrumbs.length - 1;
                return (
                  <span key={crumb.inner} className="files-crumb-item">
                    <span className="files-crumb-sep" aria-hidden="true">›</span>
                    <button
                      type="button"
                      className={isLast ? "files-crumb active" : "files-crumb"}
                      aria-current={isLast ? "location" : undefined}
                      disabled={busy}
                      onClick={() => openZipInner(crumb.inner)}
                    >
                      {displayEntry(crumb.label)}
                    </button>
                  </span>
                );
              })}
            </>
          ) : (
            dirCrumbs.map((crumb, index) => {
              const isLast = index === dirCrumbs.length - 1;
              return (
                <span key={crumb.path} className="files-crumb-item">
                  {index > 0 && <span className="files-crumb-sep" aria-hidden="true">›</span>}
                  <button
                    type="button"
                    className={isLast ? "files-crumb active" : "files-crumb"}
                    aria-current={isLast ? "location" : undefined}
                    disabled={busy}
                    onClick={() => void load({ kind: "dir", path: crumb.path })}
                  >
                    {crumb.label}
                  </button>
                </span>
              );
            })
          )}
        </nav>
      )}
      {(dir || inZip) && (
        <input
          className="search files-filter"
          type="search"
          value={filter}
          aria-label="フォルダ内を絞り込む"
          placeholder="この中を絞り込む"
          onChange={(event) => setFilter(event.target.value)}
        />
      )}
      {error && (
        <p className="meta warn-text files-error" role="alert">
          {error}
        </p>
      )}
      {inspection.panel}
      {inZip && location.kind === "zip" ? (
        <ZipView
          zip={zip}
          inner={location.inner}
          filter={filter}
          onOpen={(inner) => openZipInner(inner, "push")}
          onReveal={() => reveal(zip.path)}
          unity={unity}
        />
      ) : dir ? (
        <>
          <p className="meta files-where">
            {insideLibrary ? "ライブラリの中" : "ライブラリの外"}・読み取りのみ
          </p>
          {dir.label && (
            <p className="files-where files-name-line">
              <span className="files-name">{baseName(dir.path)}</span>
              <NameNote label={dir.label} onOpenProduct={openProduct} />
            </p>
          )}
          <DirView
            listing={dir}
            filter={filter}
            busy={busy}
            onOpen={(target) => void load(target)}
            onReveal={reveal}
            onOpenProduct={openProduct}
            unity={unity}
          />
        </>
      ) : !error && busy ? (
        <p className="meta">読み込み中…</p>
      ) : null}
      {!shellOpenInUnity && localUnity.dialog}
    </div>
  );
}

function DirView({
  listing,
  filter,
  busy,
  onOpen,
  onReveal,
  onOpenProduct,
  unity,
}: {
  listing: DirListing;
  filter: string;
  busy: boolean;
  onOpen: (target: Location) => void;
  onReveal: (path: string) => void;
  onOpenProduct: (boothId: string) => void;
  unity: UnityHooks;
}) {
  const contextMenu = useContextMenu();
  const entries = useMemo(() => {
    if (!filter.trim()) return listing.entries;
    return listing.entries.filter((entry) =>
      matchesSearch([entry.name, entry.label?.title ?? ""].join("\n"), filter),
    );
  }, [listing.entries, filter]);

  if (listing.entries.length === 0) return <p className="meta">このフォルダは空です。</p>;
  if (entries.length === 0) return <p className="meta">条件に合う項目はありません。</p>;
  const targets = entries.filter(entry => ["unitypackage", "zip"].includes(fileKind(entry.name, entry.kind)))
    .map(entry => joinPath(listing.path, entry.name)).filter(unity.canUnity);
  return (
    <>
      {targets.length > 1 && <BulkInspection key={listing.path} paths={targets} onSaved={unity.inspection.refresh} />}
      <ul className="file-list files-list" aria-label="フォルダの中身">
        {entries.map((entry) => {
          const kind = fileKind(entry.name, entry.kind);
          const path = joinPath(listing.path, entry.name);
          const detail = kind === "link" ? "リンク（たどりません）" : sizeText(kind, entry.size, entry.name);
          const opens = kind === "dir" || kind === "zip";
          const canInspectRow = (kind === "unitypackage" || kind === "zip") && unity.canUnity(path);
          const canUnityRow =
            (kind === "unitypackage" || kind === "zip" || (kind === "file" && isUnityLooseName(entry.name))) &&
            unity.canUnity(path);
          const buildRowMenu = (): ContextMenuEntry[] => {
            if (kind === "link") {
              return [
                { label: "保存先フォルダを開く", onSelect: () => onReveal(path) },
                { kind: "separator" },
                {
                  label: "ファイル名をコピー",
                  onSelect: () => copyWithFeedback(entry.name, "ファイル名をコピーしました", unity.notify, unity.fail),
                },
                {
                  label: "フルパスをコピー",
                  onSelect: () => copyWithFeedback(path, "フルパスをコピーしました", unity.notify, unity.fail),
                },
              ];
            }
            return [
              kind === "dir" && {
                label: "開く",
                disabled: busy,
                onSelect: () => onOpen({ kind: "dir", path }),
              },
              kind === "zip" && {
                label: "中身を見る",
                disabled: busy,
                onSelect: () => onOpen({ kind: "zip", path, inner: "" }),
              },
              canUnityRow && {
                label: "Unityで開く",
                restoreFocus: false,
                onSelect: () => void unity.openInUnity({ path, boothId: boothIdFromPath(path) }),
              },
              canInspectRow && {
                label: "静的検査の詳細を見る",
                restoreFocus: false,
                onSelect: () => unity.inspection.open(path),
              },
              Boolean(entry.label?.boothId) && {
                label: "商品を開く",
                restoreFocus: false,
                onSelect: () => onOpenProduct(entry.label!.boothId!),
              },
              { label: "保存先フォルダを開く", onSelect: () => onReveal(path) },
              { kind: "separator" },
              {
                label: "ファイル名をコピー",
                onSelect: () => copyWithFeedback(entry.name, "ファイル名をコピーしました", unity.notify, unity.fail),
              },
              {
                label: "フルパスをコピー",
                onSelect: () => copyWithFeedback(path, "フルパスをコピーしました", unity.notify, unity.fail),
              },
            ];
          };
          return (
            <li
              className={`files-row files-row-${kind}`}
              key={entry.name}
              {...contextMenuProps(contextMenu, buildRowMenu, { label: entry.name })}
            >
              {opens ? (
                <button
                  className="files-entry"
                  type="button"
                  disabled={busy}
                  title={kind === "zip" ? "圧縮ファイルの中身を見る（展開しません）" : "開く"}
                  onClick={() => onOpen(kind === "zip" ? { kind: "zip", path, inner: "" } : { kind: "dir", path })}
                >
                  <EntryLabel kind={kind} name={entry.name} detail={detail} label={entry.label} />
                </button>
              ) : (
                <div className="files-entry">
                  <EntryLabel kind={kind} name={entry.name} detail={detail} label={entry.label} />
                </div>
              )}
              {kind !== "link" && (
                <div className="row-actions">
                  {entry.label?.boothId && (
                    <button type="button" onClick={() => onOpenProduct(entry.label!.boothId!)}>
                      商品を開く
                    </button>
                  )}
                  {canInspectRow && (
                    <InspectButton control={unity.inspection} path={path} />
                  )}
                  {canUnityRow && (
                    <UnityOpenButton
                      target={{ path, boothId: boothIdFromPath(path) }}
                      notify={unity.notify}
                      fail={unity.fail}
                    />
                  )}
                  <button type="button" onClick={() => onReveal(path)}>
                    保存先を開く
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {listing.truncated && <p className="meta">項目が多いため、先頭の一部だけを表示しています。</p>}
    </>
  );
}

function ZipView({
  zip,
  inner,
  filter,
  onOpen,
  onReveal,
  unity,
}: {
  zip: ZipListing;
  inner: string;
  filter: string;
  onOpen: (inner: string) => void;
  onReveal: () => void;
  unity: UnityHooks;
}) {
  const contextMenu = useContextMenu();
  const allChildren = useMemo(() => zipChildren(zip.entries, inner), [zip.entries, inner]);
  const children = useMemo(() => {
    if (!filter.trim()) return allChildren;
    return allChildren.filter((child) => matchesSearch(child.name, filter));
  }, [allChildren, filter]);
  const targets = useMemo(() => new Set(zipUnityPackages(zip.entries).map((entry) => entry.path)), [zip.entries]);
  const canUnity = !zip.truncated && unity.canUnity(zip.path) && targets.size > 0;
  const boothId = boothIdFromPath(zip.path);
  return (
    <>
      <div className="files-zip-head">
        <div>
          <p className="meta">圧縮ファイルの中身（展開していません）</p>
          {inner ? <p className="meta files-zip-inner">圧縮ファイル内: {displayEntry(inner)}</p> : null}
        </div>
        <div className="row-actions">
          {unity.canUnity(zip.path) && <InspectButton control={unity.inspection} path={zip.path} />}
          {canUnity && (
            <UnityOpenButton className="button" target={{ path: zip.path, boothId }} notify={unity.notify} fail={unity.fail} />
          )}
          <button className="button" type="button" onClick={onReveal}>
            圧縮ファイルの保存先を開く
          </button>
        </div>
      </div>
      {allChildren.length === 0 ? (
        <p className="meta">中身がありません。</p>
      ) : children.length === 0 ? (
        <p className="meta">条件に合う項目はありません。</p>
      ) : (
        <ul className="file-list files-list" aria-label="圧縮ファイルの中身">
          {children.map((child) => {
            const kind = fileKind(child.name, child.dir ? "dir" : "file");
            const detail = sizeText(kind, child.size, child.name);
            const canUnityChild = !child.dir && canUnity && targets.has(child.path);
            const childLabel = displayEntry(child.name);
            const buildZipMenu = (): ContextMenuEntry[] => [
              child.dir && {
                label: "フォルダを開く",
                onSelect: () => onOpen(child.path),
              },
              canUnityChild && {
                label: "Unityで開く",
                restoreFocus: false,
                onSelect: () => void unity.openInUnity({ path: zip.path, boothId, entry: child.path }),
              },
              { kind: "separator" },
              {
                label: "名前をコピー",
                onSelect: () => copyWithFeedback(child.name, "名前をコピーしました", unity.notify, unity.fail),
              },
              {
                label: "圧縮ファイル内のパスをコピー",
                onSelect: () => copyWithFeedback(child.path, "圧縮ファイル内のパスをコピーしました", unity.notify, unity.fail),
              },
            ];
            return (
              <li
                className={`files-row files-row-${kind}`}
                key={child.path}
                {...contextMenuProps(contextMenu, buildZipMenu, { label: childLabel })}
              >
                {child.dir ? (
                  <button className="files-entry" type="button" title="開く" onClick={() => onOpen(child.path)}>
                    <EntryLabel kind={kind} name={childLabel} detail={detail} />
                  </button>
                ) : (
                  <div className="files-entry">
                    <EntryLabel kind={kind} name={childLabel} detail={detail} />
                  </div>
                )}
                {canUnityChild && (
                  <div className="row-actions">
                    <UnityOpenButton
                      target={{ path: zip.path, boothId, entry: child.path }}
                      notify={unity.notify}
                      fail={unity.fail}
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {zip.truncated && <p className="meta">一覧が不完全なため、表示中の項目はここから Unity に渡せません。</p>}
    </>
  );
}
