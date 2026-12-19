import { useEffect, useRef } from "react";
import { api, isTauri, listenExtensionUnityOpen } from "./api";

/**
 * 拡張・Unity 連携の「アプリで開く」で届く行き先。Rust が登録済みの商品またはプロジェクトから組み立てるが、
 * 画面でも形を確かめ、アセット・ワールド・インポート（未分類等）の個別商品、アバター、プロジェクト詳細以外へは移らない。
 */
export function extensionRoute(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return /^#\/(?:assets|worlds|import)\/item\/\d{4,12}$/.test(value) ||
    /^#\/avatar\/[^/#?\s]+$/.test(value) ||
    /^#\/projects\/[0-9a-f]{16}$/.test(value)
    ? value
    : null;
}

/**
 * 届いた行き先を今の画面へどう当てるか。今と同じ hash を入れ直しても `hashchange` が起きないので、
 * そのときは移らずに「同じ行き先がもう一度届いた」と知らせる（インポートの分類編集を開き直すため）。
 */
export function extensionRouteAction(route: string, currentHash: string): "navigate" | "repeat" {
  return route === currentHash ? "repeat" : "navigate";
}

/**
 * 起動した直後と、頼まれたときに、行き先を 1 回だけ受け取ってその画面へ移る。
 * いま表示中の行き先と同じなら `onRepeat` を呼ぶ。
 */
export function useExtensionRoute(onRepeat?: () => void): void {
  const repeat = useRef(onRepeat);
  repeat.current = onRepeat;
  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    let stop = () => undefined as void;
    const take = () => {
      api.takeExtensionRoute().then(
        (value) => {
          const route = extensionRoute(value);
          if (!alive || !route) return;
          if (extensionRouteAction(route, window.location.hash) === "repeat") repeat.current?.();
          else window.location.hash = route;
        },
        () => undefined,
      );
    };
    take();
    import("@tauri-apps/api/event")
      .then(({ listen }) => listen("extension-open-product", take))
      .then((unlisten) => {
        if (alive) stop = unlisten;
        else unlisten();
      });
    return () => {
      alive = false;
      stop();
    };
  }, []);
}

/**
 * 起動した直後と、拡張のサイドパネルから「Unityで開く」を頼まれたときに、
 * 対象ファイルを 1 回だけ消費して本体の UnityOpenDialog を開く。
 */
export function useExtensionUnityOpen(
  openInUnity: (target: { path: string; boothId: string }) => Promise<void>,
): void {
  const openRef = useRef(openInUnity);
  openRef.current = openInUnity;
  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    let stop = () => undefined as void;
    const take = () => {
      api.takeExtensionUnityOpen().then(
        (target) => {
          if (!alive || !target || !target.path || !target.boothId) return;
          void openRef.current(target);
        },
        () => undefined,
      );
    };
    take();
    void listenExtensionUnityOpen(take).then((unlisten) => {
      if (alive) stop = unlisten;
      else unlisten();
    });
    return () => {
      alive = false;
      stop();
    };
  }, []);
}
