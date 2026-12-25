import { openSettingsSection } from "../anchorScroll";
import { revealInFolder } from "../api";
import { useShell } from "../App";
import { copyWithFeedback } from "../clipboard";
import type { StagedDownload } from "../types";
import { errorText } from "../ui";
import { contextMenuProps, useContextMenu, type ContextMenuEntry } from "./ContextMenu";
import { SettingsLink } from "./SettingsLink";

/** 移せない理由が設定で直せるものか（ライブラリのフォルダが無い・見つからない）。 */
function fixableInSettings(reason: string): boolean {
  return /ライブラリのフォルダ/.test(reason);
}

/**
 * `Downloads/VRCLibMan` に残っているファイル。移せるものには大きめの「移す」ボタンを付け、
 * 移せないものはボタンを出さずに理由を出す（押しても失敗するだけなので）。
 */
export function StagedDownloads({
  staged,
  busy,
  onMove,
  onMoveAll,
}: {
  staged: readonly StagedDownload[];
  busy: boolean;
  onMove: (path: string) => void;
  onMoveAll: () => void;
}) {
  const contextMenu = useContextMenu();
  const { notify, fail } = useShell();
  if (staged.length === 0) return null;
  const ready = staged.filter((item) => item.ready).length;
  return (
    <div className="import-subpanel staged-panel">
      <div className="import-preview-head">
        <h3>ダウンロードフォルダに残っているファイル</h3>
        {ready > 1 && (
          <button className="button primary" type="button" disabled={busy} onClick={onMoveAll}>
            すべて移す <span className="label-detail">{ready} 件</span>
          </button>
        )}
      </div>
      <p className="meta">ダウンロードしたあと、まだライブラリへ移していないファイルです。</p>
      <ul className="staged-rows">
        {staged.map((item) => {
          const buildMenu = (): ContextMenuEntry[] => [
            item.ready && {
              label: "このファイルを移す",
              disabled: busy,
              onSelect: () => onMove(item.path),
            },
            !item.ready && fixableInSettings(item.reason) && {
              label: "設定を開く",
              restoreFocus: false,
              onSelect: () => openSettingsSection("settings-library"),
            },
            {
              label: "保存先フォルダを開く",
              onSelect: () => void revealInFolder(item.path).catch((err: unknown) => fail(errorText(err))),
            },
            { kind: "separator" },
            {
              label: "ファイル名をコピー",
              onSelect: () => copyWithFeedback(item.filename, "ファイル名をコピーしました", notify, fail),
            },
            {
              label: "フルパスをコピー",
              onSelect: () => copyWithFeedback(item.path, "フルパスをコピーしました", notify, fail),
            },
          ];
          return (
            <li
              key={item.path}
              className="staged-row"
              {...contextMenuProps(contextMenu, buildMenu, { label: item.filename })}
            >
            <span className="staged-row-main" title={item.path}>
              <strong>{item.title || `商品 ${item.boothId}`}</strong>
              <span className="meta">{item.filename}</span>
              <span className={item.ready ? "meta" : "meta staged-reason"}>{item.reason}</span>
            </span>
            {item.ready ? (
              <button className="button secondary" type="button" disabled={busy} onClick={() => onMove(item.path)}>
                このファイルを移す
              </button>
            ) : (
              fixableInSettings(item.reason) && <SettingsLink section="settings-library">設定を開く</SettingsLink>
            )}
          </li>
          );
        })}
      </ul>
    </div>
  );
}
