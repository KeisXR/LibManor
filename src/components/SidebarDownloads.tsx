import { useEffect, useRef, useState } from "react";
import { useShell } from "../App";
import { openBoothLink } from "../api";
import { copyWithFeedback } from "../clipboard";
import { downloadDetail, downloadPercent, downloadsLabel, isDownloadActive, overallDownload, type DownloadEntry } from "../downloads";
import { openProductByBoothId } from "../productNavigation";
import { useDownloads } from "../useDownloads";
import { isUnityOpenableName } from "../unityOpen";
import { errorText, ProgressTrack } from "../ui";
import { contextMenuProps, useContextMenu, type ContextMenuEntry } from "./ContextMenu";
import { DownloadIcon } from "./navIcons";

/**
 * サイドバー下部の「ダウンロード」。押すと、受け取り中と終わったファイルの一覧を上に開く。
 * 一覧はアプリを閉じるまで残り、「完了した項目を消す」「失敗した項目を消す」で片付ける。
 */
export function SidebarDownloads({ compact }: { compact: boolean }) {
  const { fail, notify } = useShell();
  const contextMenu = useContextMenu();
  const { board, active, start, clearFinished, clearFailed, removeEntry, reveal, openInUnity } = useDownloads();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (target?.closest?.(".context-menu, [role='menu']")) return;
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  useEffect(() => {
    if (board.entries.length === 0) setOpen(false);
  }, [board.entries.length]);

  const label = board.entries.length ? downloadsLabel(board) : "ダウンロード";
  const doneCount = board.entries.filter((entry) => entry.phase === "done").length;
  const failedCount = board.entries.filter((entry) => entry.phase === "error").length;
  const failed = failedCount > 0;
  const overall = overallDownload(board);

  const retryEntry = (entry: DownloadEntry) =>
    start({
      boothId: entry.boothId,
      variation: entry.variation,
      filename: entry.filename,
      title: entry.title,
      ...(entry.accountId ? { accountId: entry.accountId } : {}),
      ...(entry.generation !== undefined && entry.generation !== null
        ? { generation: entry.generation }
        : {}),
      ...(entry.downloadableId ? { downloadableId: entry.downloadableId } : {}),
    });

  const buildButtonMenu = (): ContextMenuEntry[] => [
    {
      label: open ? "ダウンロード一覧を閉じる" : "ダウンロード一覧を開く",
      restoreFocus: false,
      onSelect: () => setOpen((value) => !value),
    },
    { kind: "separator" },
    {
      label: "完了した項目を消す",
      disabled: doneCount === 0,
      onSelect: clearFinished,
    },
    {
      label: "失敗した項目を消す",
      disabled: failedCount === 0,
      onSelect: clearFailed,
    },
  ];

  const buildEntryMenu = (entry: DownloadEntry): ContextMenuEntry[] => {
    const canRemove = entry.phase === "done" || entry.phase === "error";
    const donePath = entry.phase === "done" && entry.path ? entry.path : null;
    const boothId = entry.boothId.trim();
    return [
      donePath && openInUnity && isUnityOpenableName(donePath)
        ? {
            label: "Unityで開く",
            restoreFocus: false,
            onSelect: () => {
              setOpen(false);
              void openInUnity({ path: donePath, boothId: entry.boothId });
            },
          }
        : null,
      donePath
        ? {
            label: "保存先フォルダを開く",
            onSelect: () => reveal(donePath),
          }
        : null,
      boothId
        ? {
            label: "アプリ内で商品を開く",
            restoreFocus: false,
            onSelect: () => {
              setOpen(false);
              void openProductByBoothId(entry.boothId, fail);
            },
          }
        : null,
      boothId
        ? {
            label: "BOOTH の商品ページを開く",
            onSelect: () => {
              void openBoothLink(`https://booth.pm/ja/items/${encodeURIComponent(boothId)}`).catch(
                (err: unknown) => fail(errorText(err)),
              );
            },
          }
        : null,
      entry.phase === "error"
        ? {
            label: "再試行",
            onSelect: () => retryEntry(entry),
          }
        : null,
      { kind: "separator" },
      {
        label: "ファイル名をコピー",
        onSelect: () => copyWithFeedback(entry.filename, "ファイル名をコピーしました", notify, fail),
      },
      entry.phase === "error" && entry.message.trim().length > 0
        ? {
            label: "エラー内容をコピー",
            onSelect: () => copyWithFeedback(entry.message, "エラー内容をコピーしました", notify, fail),
          }
        : null,
      canRemove ? { kind: "separator" } : null,
      canRemove
        ? {
            label: "一覧から消す",
            restoreFocus: false,
            onSelect: () => removeEntry(entry.key),
          }
        : null,
    ];
  };

  return (
    <div className="sidebar-downloads account-menu" ref={rootRef}>
      <button
        type="button"
        className={compact ? `rail-icon-button${active > 0 || failed ? " attention" : ""}` : "sidebar-asset-update sidebar-downloads-button"}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={compact ? label : undefined}
        title={compact ? label : "ダウンロードの一覧を開く"}
        onClick={() => setOpen((value) => !value)}
        {...contextMenuProps(contextMenu, buildButtonMenu, { label: "ダウンロード" })}
      >
        <DownloadIcon />
        {!compact && <span className="sidebar-asset-update-label">{label}</span>}
        {compact && active > 0 && <span className="sidebar-downloads-badge" aria-hidden="true">{active}</span>}
      </button>
      {!compact && active > 0 && (
        <div className="sidebar-asset-progress">
          <ProgressTrack current={overall.current} total={overall.total} label={label} />
        </div>
      )}
      {open && (
        <div className={compact ? "account-popover download-popover compact" : "account-popover download-popover"} role="dialog" aria-label="ダウンロード">
          <div className="download-popover-head">
            <strong>ダウンロード</strong>
            <div className="download-popover-head-actions">
              <button type="button" disabled={doneCount === 0} onClick={clearFinished}>
                完了した項目を消す
              </button>
              {failedCount > 0 && (
                <button type="button" onClick={clearFailed}>
                  失敗した項目を消す
                </button>
              )}
            </div>
          </div>
          {!board.entries.length && <p className="meta">起動後のダウンロードはありません。</p>}
          <ul className="download-popover-list">
            {board.entries.map((entry) => (
              <li
                key={entry.key}
                className={`download-popover-item ${entry.phase}`}
                {...contextMenuProps(contextMenu, () => buildEntryMenu(entry), { label: entry.filename })}
              >
                <span className="download-popover-name" title={entry.filename}>{entry.filename}</span>
                {entry.variation && <span className="meta download-popover-variation">{entry.variation}</span>}
                <span className={entry.phase === "error" ? "meta error-text" : "meta"}>{downloadDetail(entry)}</span>
                {isDownloadActive(entry) && (
                  <ProgressTrack
                    current={downloadPercent(entry) ?? 0}
                    total={downloadPercent(entry) === null ? 0 : 100}
                    label={`${entry.filename}: ${downloadDetail(entry)}`}
                  />
                )}
                {(entry.phase === "done" && entry.path) || entry.boothId || entry.phase === "error" ? (
                  <div className="download-popover-actions">
                    {entry.phase === "done" && entry.path && openInUnity && isUnityOpenableName(entry.path) && (
                      <button
                        type="button"
                        className="download-popover-reveal download-popover-unity"
                        onClick={() => {
                          setOpen(false);
                          void openInUnity({ path: entry.path!, boothId: entry.boothId });
                        }}
                      >
                        Unityで開く
                      </button>
                    )}
                    {entry.phase === "done" && entry.path && (
                      <button type="button" className="download-popover-reveal" onClick={() => reveal(entry.path!)}>
                        保存先を開く
                      </button>
                    )}
                    {entry.phase === "error" && (
                      <button
                        type="button"
                        className="download-popover-retry"
                        onClick={() => retryEntry(entry)}
                      >
                        再試行
                      </button>
                    )}
                    {entry.boothId && (
                      <button
                        type="button"
                        className="download-popover-reveal"
                        onClick={() => {
                          setOpen(false);
                          void openProductByBoothId(entry.boothId, fail);
                        }}
                      >
                        商品を開く
                      </button>
                    )}
                    {entry.phase === "error" && (
                      <button
                        type="button"
                        className="download-popover-dismiss"
                        aria-label={`${entry.filename} を一覧から消す`}
                        onClick={() => removeEntry(entry.key)}
                      >
                        消す
                      </button>
                    )}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
