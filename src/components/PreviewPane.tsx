import { ownString } from "../lookup";
import { useEffect, useState } from "react";
import { api, isTauri, onUnityIndexChanged, openBoothLink } from "../api";
import { copyToClipboard, copyWithFeedback } from "../clipboard";
import { useOptionalShell } from "../App";
import { openSettingsSection } from "../anchorScroll";
import { isZipPath, parentOf } from "../fileBrowser";
import { filePresence, mediaSrc } from "../media";
import { PREVIEW_SETTLE_MS, shouldRequestLargePreview } from "../previewPane";
import { GENRE_LABEL } from "../types";
import type { ItemView, ProductInstallPlace } from "../types";
import { FileMark } from "../ui";
import { contextMenuProps, useContextMenu, type ContextMenuEntry } from "./ContextMenu";

type Phase = "idle" | "adult" | "settling" | "loading" | "ready" | "fallback";

/**
 * 商品が入っていると分かった Unity プロジェクト（docs/unity-projects.md の段階 2）。調べたプロジェクトだけで、
 * 1 つも無ければ行ごと出さない（「入っていない」とは言わない）。
 */
function UnityInstalls({ boothId }: { boothId: string }) {
  const contextMenu = useContextMenu();
  const [places, setPlaces] = useState<ProductInstallPlace[]>([]);
  useEffect(() => {
    let cancelled = false;
    setPlaces([]);
    const load = () =>
      api.productUnityInstalls(boothId).then(
        (value) => {
          if (!cancelled) setPlaces(value);
        },
        () => {},
      );
    void load();
    // プロジェクトを調べ直したら、行も読み直す。
    const stop = onUnityIndexChanged(() => void load());
    return () => {
      cancelled = true;
      stop();
    };
  }, [boothId]);
  if (places.length === 0) return null;
  return (
    <div>
      <dt>プロジェクト</dt>
      <dd className="preview-projects">
        {places.map((place, index) => {
          const href = `#/projects/${encodeURIComponent(place.projectId)}`;
          return (
            <span key={place.projectId}>
              {index > 0 && "、"}
              <a
                href={href}
                {...contextMenuProps(
                  contextMenu,
                  (): ContextMenuEntry[] => [
                    {
                      label: "プロジェクトを開く",
                      restoreFocus: false,
                      onSelect: () => {
                        window.location.hash = href;
                      },
                    },
                    {
                      label: "プロジェクト名をコピー",
                      onSelect: () => {
                        void copyToClipboard(place.name).catch(() => {});
                      },
                    },
                  ],
                  { label: `${place.name}の操作` },
                )}
              >
                {place.name}
              </a>
              {place.verdict === "partial" && <span className="badge">一部導入済み</span>}
            </span>
          );
        })}
      </dd>
    </div>
  );
}

export function useLargePreview(item: ItemView | null, enabled: boolean) {
  const boothId = item?.boothId ?? null;
  const isAdult = item?.isAdult ?? false;
  const showAdultImages = useOptionalShell()?.showAdultImages === true;
  const allowed = shouldRequestLargePreview(isAdult, showAdultImages);
  const [picture, setPicture] = useState<{ id: string; path: string | null; phase: Phase } | null>(null);

  useEffect(() => {
    if (!enabled || !boothId) return;
    if (!allowed) {
      setPicture(null);
      return;
    }
    const handle = { cancelled: false, timer: 0 };
    setPicture({ id: boothId, path: null, phase: "settling" });
    void api.cacheProductPreview(boothId, false, true).then(
      (cached) => {
        if (handle.cancelled) return;
        if (cached) {
          setPicture({ id: boothId, path: cached, phase: "ready" });
          return;
        }
        handle.timer = window.setTimeout(() => {
          if (handle.cancelled) return;
          setPicture({ id: boothId, path: null, phase: "loading" });
          void api.cacheProductPreview(boothId, true, true).then(
            (path) => {
              if (handle.cancelled) return;
              setPicture({ id: boothId, path, phase: path ? "ready" : "fallback" });
            },
            () => {
              if (!handle.cancelled) setPicture({ id: boothId, path: null, phase: "fallback" });
            },
          );
        }, PREVIEW_SETTLE_MS);
      },
      () => {
        if (!handle.cancelled) setPicture({ id: boothId, path: null, phase: "fallback" });
      },
    );
    return () => {
      handle.cancelled = true;
      window.clearTimeout(handle.timer);
    };
  }, [enabled, boothId, allowed]);

  const current = picture && picture.id === boothId ? picture : null;
  const phase: Phase = !allowed ? "adult" : !enabled || !boothId ? "idle" : (current?.phase ?? "settling");
  return {
    largePath: allowed ? current?.path ?? null : null,
    phase,
  };
}

function located(stored: string | null): string | null {
  if (!stored) return null;
  if (!isTauri()) return stored;
  return mediaSrc(stored, null);
}

function PreviewVisual({
  name,
  largePath,
  thumbPath,
  thumbUrl,
}: {
  name: string;
  largePath: string | null;
  thumbPath: string | null;
  thumbUrl: string | null;
}) {
  const [largeFailed, setLargeFailed] = useState(false);
  const [thumbFailed, setThumbFailed] = useState(false);
  useEffect(() => {
    setLargeFailed(false);
    setThumbFailed(false);
  }, [largePath, thumbPath, thumbUrl, name]);
  const large = largeFailed ? null : located(largePath);
  const thumb = thumbFailed ? null : mediaSrc(thumbPath, thumbUrl);
  const src = large ?? thumb;
  const usingLarge = src != null && src === large;
  if (!src) {
    const letter = name.trim().slice(0, 1) || "?";
    return (
      <div className="preview-frame" aria-hidden="true">
        <span className="preview-letter">{letter}</span>
      </div>
    );
  }
  return (
    <div className="preview-frame">
      <img
        src={src}
        alt=""
        draggable={false}
        referrerPolicy="no-referrer"
        onError={() => {
          if (usingLarge) setLargeFailed(true);
          else setThumbFailed(true);
        }}
      />
    </div>
  );
}

function genreLabel(genre: string | null): string {
  if (!genre) return "未設定";
  return ownString(GENRE_LABEL, genre) ?? genre;
}

function preferredFilesTabPath(item: ItemView): { path: string; isZip: boolean } | null {
  for (const file of item.downloads) {
    const path = file.localPath || file.remotePath;
    if (path && isZipPath(path)) return { path, isZip: true };
  }
  for (const file of item.localFiles) {
    if (!file.isDir && isZipPath(file.path)) return { path: file.path, isZip: true };
  }
  for (const file of item.downloads) {
    const path = file.localPath || file.remotePath;
    if (path) {
      const folder = parentOf(path);
      if (folder) return { path: folder, isZip: false };
    }
  }
  for (const file of item.localFiles) {
    const folder = file.isDir ? file.path : parentOf(file.path);
    if (folder) return { path: folder, isZip: false };
  }
  return null;
}

export function PreviewPane({
  details,
  item,
  largePath,
  phase,
  onOpenFiles,
  emptyText = "商品を選ぶと、ここに画像を表示します。",
}: {
  item: ItemView | null;
  largePath: string | null;
  phase: Phase;
  onOpenFiles?: (path: string) => void;
  emptyText?: string;
  details?: React.ReactNode;
}) {
  const contextMenu = useContextMenu();
  const shell = useOptionalShell();
  const copy = (text: string, label: string) => {
    if (shell) copyWithFeedback(text, label, shell.notify, shell.fail);
    else void copyToClipboard(text).catch(() => {});
  };
  const filesTarget = item ? preferredFilesTabPath(item) : null;
  const paneMenuProps = item
    ? contextMenuProps(
        contextMenu,
        (): ContextMenuEntry[] => [
          phase === "adult" && {
            label: "画像の表示設定を開く",
            onSelect: () => openSettingsSection("settings-adult-images"),
          },
          item.url
            ? {
                label: "BOOTH で開く",
                restoreFocus: false,
                onSelect: () => {
                  void openBoothLink(item.url);
                },
              }
            : null,
          onOpenFiles && filesTarget
            ? {
                label: "ファイルタブで見る",
                restoreFocus: false,
                onSelect: () => onOpenFiles(filesTarget.path),
              }
            : null,
          { kind: "separator" },
          {
            label: "商品名をコピー",
            onSelect: () => copy(item.title, "商品名をコピーしました"),
          },
          item.url
            ? {
                label: "BOOTH URL をコピー",
                onSelect: () => copy(item.url, "URL をコピーしました"),
              }
            : null,
          item.shop
            ? {
                label: "ショップ名をコピー",
                onSelect: () => copy(item.shop, "ショップ名をコピーしました"),
              }
            : null,
          {
            label: "商品ID をコピー",
            onSelect: () => copy(item.boothId, "商品ID をコピーしました"),
          },
        ],
        { label: `${item.title}の操作` },
      )
    : undefined;
  return (
    <section className="panel preview-pane" id="asset-preview" aria-label="プレビュー" {...paneMenuProps}>
      {item == null ? (
        details ?? <p className="meta">{emptyText}</p>
      ) : (
        <>
          <PreviewVisual
            name={item.title}
            largePath={phase === "adult" ? null : largePath}
            thumbPath={phase === "adult" ? null : item.thumbnailPath}
            thumbUrl={phase === "adult" ? null : item.thumbnailUrl}
          />
          {phase === "adult" && (
            <div className="preview-adult">
              <p className="meta">年齢制限のある商品の画像は非表示です。</p>
              <button className="button" type="button" onClick={() => openSettingsSection("settings-adult-images")}>
                画像の表示設定を開く
              </button>
            </div>
          )}
          {phase === "loading" && <p className="meta">読み込み中</p>}
          {phase === "fallback" && (item.thumbnailPath || item.thumbnailUrl) && (
            <p className="meta">大きい画像は表示できないため、小さい画像を出しています。</p>
          )}
          <h2>
            {item.title}
            {item.unpublished && <span className="badge">非公開</span>}
            {item.isFree && <span className="badge">無料</span>}
            {item.isAdult && <span className="badge adult">R-18</span>}
          </h2>
          <dl className="preview-facts">
            <div>
              <dt>ショップ</dt>
              <dd>{item.shop || "未設定"}</dd>
            </div>
            <div>
              <dt>ジャンル</dt>
              <dd>{genreLabel(item.genre)}</dd>
            </div>
            <div>
              <dt>ファイル</dt>
              <dd>
                <FileMark presence={filePresence(item.downloads, item.localFileCount)} />
              </dd>
            </div>
            <UnityInstalls boothId={item.boothId} />
          </dl>
          {details}
          <div className="row-actions">
            <button className="button" type="button" onClick={() => void openBoothLink(item.url)}>
              BOOTH
            </button>
            {onOpenFiles && filesTarget && (
              <button className="button secondary" type="button" onClick={() => onOpenFiles(filesTarget.path)}>
                ファイルタブで見る
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
