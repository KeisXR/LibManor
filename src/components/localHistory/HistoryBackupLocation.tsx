import { useEffect, useRef, useState } from "react";
import { chooseHistoryMoveDestination } from "../../api";
import { normalizeHistoryPathKey } from "../../localHistory";
import { errorText } from "../../ui";
import { SettingsLink } from "../SettingsLink";

// 保存先ごとにマウントし、選びかけの移動先を別プロジェクトに持ち越さない。
export function HistoryBackupLocation({ store, busy, blockedReason, onMove }: {
  store: string;
  busy: boolean;
  blockedReason: string | null;
  onMove: (parent: string) => Promise<void>;
}) {
  const [parent, setParent] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState("");
  const section = useRef<HTMLElement>(null);
  const disabled = busy || picking || !!blockedReason;

  useEffect(() => {
    section.current?.scrollIntoView?.({ block: "nearest" });
  }, [parent, error]);

  // Windows 版の移動処理は選択した親フォルダの下に同名のフォルダを作る。
  // ここで組み立てるのは表示用のパスだけ。実際の検査と移動は Rust が行う。
  const folder = store.split(/[\\/]/).filter(Boolean).pop();
  const destination = parent && parent.replace(/[\\/]+$/, "") + "\\" + folder;
  const unchanged = destination && normalizeHistoryPathKey(destination) === normalizeHistoryPathKey(store);

  async function choose() {
    setPicking(true);
    setError("");
    try {
      const selected = await chooseHistoryMoveDestination();
      if (selected) setParent(selected);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setPicking(false);
    }
  }

  async function move() {
    if (!parent || disabled || unchanged) return;
    setError("");
    try {
      await onMove(parent);
    } catch (err) {
      setError(errorText(err));
    }
  }

  return (
    <section ref={section} className="lhv-backup-location lhv-settings-stack" aria-label="バックアップ先">
      <div className="project-sync-row-head">
        <div className="lhv-backup-path">
          <h3>{parent ? "現在のバックアップ先" : "バックアップ先"}</h3>
          <p className="project-sync-path">{store}</p>
        </div>
        {!blockedReason && (
          <button className="button secondary" type="button" disabled={disabled} onClick={() => void choose()}>
            {parent ? "選び直す…" : "保存先を変更…"}
          </button>
        )}
      </div>
      {blockedReason ? <p className="meta">{blockedReason}</p> : parent ? (
        <>
          <div className="lhv-backup-path" aria-live="polite">
            <h3>移動後のバックアップ先</h3>
            <p className="project-sync-path">{destination}</p>
          </div>
          {unchanged ? (
            <p className="error-text" role="alert">現在と同じ保存先です。別のフォルダを選んでください。</p>
          ) : (
            <>
              <p>改変履歴・作業中のバックアップ・画像をコピーして検証し、保存先を切り替えてから元の履歴フォルダを削除します。</p>
              <p className="meta">移動前に Unity を閉じてください。プロジェクト本体は移動しません。</p>
            </>
          )}
          <div className="row-actions">
            <button className="button primary" type="button" disabled={disabled || !!unchanged}
              onClick={() => void move()}>
              この場所に移動
            </button>
            <button className="button secondary" type="button" disabled={disabled}
              onClick={() => { setParent(null); setError(""); }}>
              キャンセル
            </button>
          </div>
        </>
      ) : (
        <p className="meta">
          このプロジェクトの改変履歴・作業中のバックアップ・画像をまとめて移動します。{" "}
          <SettingsLink section="settings-unity-history-root" className="text-link">共通の保存先を変更・一括移動</SettingsLink>
        </p>
      )}
      {error && <p className="error-text" role="alert">{error}</p>}
    </section>
  );
}
