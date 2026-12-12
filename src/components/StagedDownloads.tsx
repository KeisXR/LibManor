import type { StagedDownload } from "../types";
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
  if (staged.length === 0) return null;
  const ready = staged.filter((item) => item.ready).length;
  return (
    <div className="import-subpanel staged-panel">
      <div className="import-preview-head">
        <h3>ダウンロードフォルダに残っているファイル</h3>
        {ready > 1 && (
          <button className="button primary" type="button" disabled={busy} onClick={onMoveAll}>
            すべて移す（{ready} 件）
          </button>
        )}
      </div>
      <p className="meta">ダウンロードしたあと、まだライブラリへ移していないファイルです。</p>
      <ul className="staged-rows">
        {staged.map((item) => (
          <li key={item.path} className="staged-row">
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
        ))}
      </ul>
    </div>
  );
}
