import { useEffect, useState } from "react";
import { api, revealInFolder } from "../api";
import type { UnityBridgeStatus } from "../types";
import { errorText } from "../ui";
import type { NotifyOptions } from "../notice";
import { SettingRow } from "./SettingRow";
import { confirmAction } from "../confirm";
import { productName, unityProductName } from "../desktopProduct";

/**
 * 設定の「Unity」節の中の「Unity の中から使う」（docs/unity-projects.md の段階 4）。
 * オンにすると、同梱のエディタ拡張をフォルダに用意し、Unity の窓からの問い合わせを受ける。
 */
export function UnityBridgeSettings({ onNotify, onFail }: { onNotify: (message: string, action?: undefined, options?: NotifyOptions) => void; onFail: (message: string) => void }) {
  const [status, setStatus] = useState<UnityBridgeStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    api.unityBridgeStatus().then((next) => { if (live) setStatus(next); }, (err) => onFail(errorText(err)));
    return () => { live = false; };
  }, [onFail]);

  async function toggle(enabled: boolean) {
    setBusy(true);
    try {
      setStatus(await api.setUnityBridge(enabled));
    } catch (err) {
      onFail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function toggleAutoThumb(enabled: boolean) {
    setBusy(true);
    try {
      setStatus(await api.setUnityBridgeAutoThumb(enabled));
    } catch (err) {
      onFail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function regenerate() {
    if (!await confirmAction("接続用のコードを作り直します。開いている Unity のウィンドウは、次の操作から新しいコードを使います。")) return;
    setBusy(true);
    try {
      await api.regenerateUnityBridgeToken();
      onNotify("接続用のコードを作り直しました");
    } catch (err) {
      onFail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <SettingRow
        id="settings-unity-bridge"
        label="Unity の中から使う"
        badge={<span className="badge">ローカルのみ</span>}
        help={`Unity のメニュー「Tools > ${unityProductName()}」から、導入状況の確認やアセットの取り込みができます。対応する拡張では、シーンを開いたときや保存したときにアバターごとの画像を撮影し、この PC に保存します。`}
        note={status?.enabled ? "このアプリを起動している間だけ使えます。" : undefined}
      >
        <label className="switch-label"><input aria-label="Unity の中から使う" role="switch" type="checkbox" disabled={busy || status == null} checked={status?.enabled ?? false} onChange={(e) => void toggle(e.target.checked)} /></label>
      </SettingRow>
      {status?.enabled && <div className="settings-sub-panel">
        {status.error && <p className="note-strong error-text" role="alert">{status.error}</p>}
        {status.folder && (
          <SettingRow
            id="settings-unity-bridge-folder"
            label="エディタ拡張のフォルダ"
            help={`「プロジェクト」画面のメニューから直接追加できます（まとめて追加も可）。ALCOM で手動追加するときはこのフォルダを指定します（v${status.version}）。`}
            note={status.folder}
          >
            <button className="button secondary" type="button" onClick={() => void revealInFolder(status.folder).catch((err: unknown) => onFail(errorText(err)))}>フォルダを表示</button>
          </SettingRow>
        )}
        {status.folder && (
          <details className="settings-details" id="settings-unity-bridge-alcom">
            <summary>ALCOM での追加と、取り込み手順のバージョンが異なるとき</summary>
            <p>ALCOM の「パッケージ&テンプレート」→「ユーザーパッケージ」→「パッケージを登録」で、このフォルダを選びます。そのあと、プロジェクトの「管理」で「{unityProductName()}」を追加してください。</p>
            <p>{productName} を更新すると、このフォルダも新しいバージョンになります。プロジェクト画面から直接追加した場合は、Unity を閉じてこの設定を開き、プロジェクトを開き直してください。</p>
            <p>ALCOM や VCC で導入した拡張は自動で置き換わりません。Unity を閉じ、パッケージ管理画面で対象プロジェクトの「{unityProductName()}」を更新してください。バージョン番号が同じでも通信手順が異なる場合は、ALCOM で上のフォルダを登録し、プロジェクトの「管理」で「{unityProductName()}」のメニューから「パッケージを入れ直す」を選び、適用してください。</p>
            <p>更新後は Unity の「Tools &gt; {unityProductName()}」で「再読み込み」を押し、一覧が表示されることを確認してください。</p>
          </details>
        )}
        <SettingRow
          id="settings-unity-bridge-auto-thumb"
          label="アップロード時にサムネイルを自動取得"
          help="Unity で VRChat にアップロードしたとき、サムネイル画像を自動でプロジェクト一覧に反映します。手動で設定したサムネイルは上書きしません。"
        >
          <label className="switch-label">
            <input
              aria-label="アップロード時にサムネイルを自動取得"
              role="switch"
              type="checkbox"
              disabled={busy || status == null}
              checked={status?.autoThumb ?? false}
              onChange={(e) => void toggleAutoThumb(e.target.checked)}
            />
          </label>
        </SettingRow>
        <SettingRow id="settings-unity-bridge-code" label="接続用のコード" help="Unity のウィンドウは、このアプリが用意したコードで接続します。作り直すと、開いている Unity のウィンドウは次の操作から新しいコードを使います。">
          <button className="button secondary" type="button" disabled={busy} onClick={() => void regenerate()}>接続用のコードを作り直す</button>
        </SettingRow>
        <details className="settings-details" id="settings-unity-bridge-about">
          <summary>Unity ウィンドウでできること</summary>
          <p>入っている商品のバージョン・改変の通知、紐づけたアバターの未導入アセットを Unity 内で確認できます。</p>
          <p>「サムネイルを撮影」を押すと、いまのシーンをプロジェクト一覧のサムネイル（4:3）として送れます。</p>
          <p>「取り込む…」でパッケージを選ぶと、足りないシェーダーやツールを確認してから Unity の Import 画面を開きます。実際の取り込みは Import 画面で判断できます。</p>
          <p>ファイルのダウンロードは {productName} 本体で行います（ブラウザや他アプリからは使えません）。</p>
        </details>
      </div>}
    </>
  );
}
