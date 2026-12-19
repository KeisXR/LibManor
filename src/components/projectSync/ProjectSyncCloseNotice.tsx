import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../api";
import { openSettingsSection } from "../../anchorScroll";
import { useModalFocus } from "../../keyboard";
import { CLOSE_NOTICE_ONCE, CLOSE_NOTICE_TITLE, closeNoticeText } from "../../projectSyncBackground";
import { errorText } from "../../ui";

/**
 * 「プロジェクト同期」がオンで同期中に、バックグラウンド動作がオフのまま初めてウィンドウを閉じたときの案内
 * （Rust の `project_sync/background.rs` が 1 回だけ閉じるのを止めて `project-sync-close-notice` を送る）。
 * 「このまま閉じる」はもう一度閉じ（案内済みなので、いつもどおり終了する）、「設定を開く」は起動と常駐の設定へ移る。
 * 機能がオンのときだけ聞く。
 */
export function ProjectSyncCloseNotice({ enabled }: { enabled: boolean }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!enabled) {
      // 機能をオフにしたら、出ている案内も閉じる。
      setOpen(false);
      return;
    }
    let alive = true;
    const stop = api.onProjectSyncEvent("project-sync-close-notice", () => {
      if (alive) setOpen(true);
    });
    return () => {
      alive = false;
      stop();
    };
  }, [enabled]);
  const close = useCallback(() => setOpen(false), []);
  if (!open || typeof document === "undefined") return null;
  return <CloseNoticeBox onClose={close} />;
}

function CloseNoticeBox({ onClose }: { onClose: () => void }) {
  const panel = useRef<HTMLElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  useModalFocus(panel);
  useEffect(() => {
    panel.current?.focus();
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  async function closeAnyway() {
    setClosing(true);
    setError(null);
    try {
      await api.projectSyncCloseWindow();
    } catch (err) {
      setError(errorText(err));
      setClosing(false);
    }
  }

  return createPortal(
    <div
      className="preview-overlay unity-open-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        ref={panel}
        className="panel unity-open-dialog project-sync-close-notice"
        id="project-sync-close-notice"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-sync-close-notice-title"
        tabIndex={-1}
      >
        <h2 id="project-sync-close-notice-title">{CLOSE_NOTICE_TITLE}</h2>
        <p>{closeNoticeText()}</p>
        <p className="meta">{CLOSE_NOTICE_ONCE}</p>
        {error && <p className="note-strong error-text" role="alert">{error}</p>}
        <div className="row-actions">
          <button className="button secondary" type="button" id="project-sync-close-anyway" disabled={closing} onClick={() => void closeAnyway()}>
            このまま閉じる
          </button>
          <button
            className="button primary"
            type="button"
            id="project-sync-close-settings"
            disabled={closing}
            onClick={() => {
              onClose();
              openSettingsSection("settings-startup");
            }}
          >
            設定を開く
          </button>
        </div>
      </section>
    </div>,
    document.body,
  );
}
