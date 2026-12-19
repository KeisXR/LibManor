import { useEffect, useRef } from "react";
import { api, isTauri } from "./api";
import { productName } from "./desktopProduct";
import type { ProjectSyncRow, ProjectSyncSnapshot } from "./projectSyncProjects";

/**
 * 「プロジェクト同期」と、ウィンドウを閉じたとき・OS の通知を押したとき（docs/project-sync.md の段階 5）。
 * 閉じたときの動きそのもの（`presence.rs`）は変えず、バックグラウンド動作がオフなら閉じると同期も止まることを伝える。
 */

/** タブに常に出す注意（バックグラウンド動作がオフで、同期がオンのプロジェクトがあるとき）。 */
export function closeStopsSyncNote(): string {
  return `設定の「バックグラウンドで動作」がオフなので、ウィンドウを閉じると ${productName} が終了し、同期も止まります。閉じたあとも同期を続けるときは、「バックグラウンドで動作」をオンにしてください。`;
}

/** 初めて閉じたときの案内。 */
export const CLOSE_NOTICE_TITLE = "ウィンドウを閉じると、プロジェクト同期も止まります";
export function closeNoticeText(): string {
  return `いまは設定の「バックグラウンドで動作」がオフなので、閉じると ${productName} が終了し、同期がオンのプロジェクトの同期も止まります。閉じたあとも同期を続けるときは、設定の「起動と常駐」で「バックグラウンドで動作」をオンにしてください。`;
}
export const CLOSE_NOTICE_ONCE = "この案内は 1 回だけ表示します。次からは、閉じるとそのまま終了します。";

/** 閉じると同期が止まることをタブに出すか。バックグラウンド動作がオフで、同期がオンのプロジェクトが 1 つでもあるとき。 */
export function closeStopsSync(snap: ProjectSyncSnapshot | null, rows: ProjectSyncRow[]): boolean {
  if (!snap || snap.backgroundMode) return false;
  return snap.projects.length > 0 || rows.some((row) => row.enabled);
}

/**
 * 押された OS の通知の行き先。Rust（`project_sync/notify.rs`）が組み立てるが、画面でも形を確かめ、
 * 「プロジェクト同期」のタブとその行（`#/project-sync/item/<符号化したパス>`）のほかへは移らない。
 */
export function projectSyncRoute(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return /^#\/project-sync(?:\/item\/[A-Za-z0-9\-_.!~*'()%]+)?$/.test(value) ? value : null;
}

/**
 * OS の通知を押したときの行き先を、画面を作った直後と、Rust が知らせたときに 1 回だけ受け取って移る。
 * 機能がオンのときだけ聞く（オフの人には何も足さない）。窓を作り直したときも、作った直後に受け取る。
 * いま表示中の行き先と同じなら（同じ hash を入れ直しても `hashchange` が起きないので）`onRepeat` を呼ぶ
 * （`useExtensionRoute` と同じ。タブがその行をもう一度見せ、競合なら競合の画面を開き直す）。
 */
export function useProjectSyncRoute(enabled: boolean, onRepeat?: () => void): void {
  const repeat = useRef(onRepeat);
  repeat.current = onRepeat;
  useEffect(() => {
    if (!enabled || !isTauri()) return;
    let alive = true;
    const take = () => {
      api.projectSyncTakeRoute().then(
        (value) => {
          const route = projectSyncRoute(value);
          if (!alive || !route) return;
          if (route === window.location.hash) repeat.current?.();
          else window.location.hash = route;
        },
        () => undefined,
      );
    };
    take();
    const stop = api.onProjectSyncEvent("project-sync-open-route", take);
    return () => {
      alive = false;
      stop();
    };
  }, [enabled]);
}
