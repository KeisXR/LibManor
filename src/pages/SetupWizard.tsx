import { useEffect, useId, useRef, useState } from "react";
import { api, chooseFolder, isTauri, openExternal } from "../api";
import { howToUseUrl } from "../helpLinks";
import { productName } from "../desktopProduct";
import { useShell } from "../App";
import { AV_SCAN_PRIVACY, CONFIRMATION_LIMITS, ImportConfirmation } from "../components/ImportConfirmation";
import { claimWindowsAvHint } from "../unityOpen";
import { BoothImportSettings } from "../components/BoothImportSettings";
import { useModalFocus } from "../keyboard";
import { isProgressEnded } from "../progress";
import type { ProgressBoard } from "../progress";
import type { LibraryStats, Settings } from "../types";
import { errorText } from "../ui";

type Step = "intro" | (typeof SETUP_STEPS)[number];

/**
 * セットアップの手順の通し番号（紹介の画面は数えない）。
 * 初期設定の 4 画面を終えると、そのままインポート画面の初回 2 ステップガイド（取り込み・ファイル登録）へ進む。
 */
export const SETUP_STEPS = ["extension", "storage", "security", "presence"] as const;

export function setupStepLabel(step: (typeof SETUP_STEPS)[number]): string {
  return `初回セットアップ · ${SETUP_STEPS.indexOf(step) + 1} / ${SETUP_STEPS.length}`;
}

function runningJob(progress: ProgressBoard, job: string) {
  const entry = progress.jobs[job];
  return entry && !isProgressEnded(entry) ? entry : null;
}

/** 分類（「まとめて分類」や、全取得のあとの自動の分類）が走っているか。 */
export function classificationRunning(progress: ProgressBoard): boolean {
  return runningJob(progress, "extract") !== null;
}

export interface SetupLanding {
  hash: string;
  /** 移った画面の中でスクロール・タブ切替を行う節の id。 */
  section?: string;
  message: string;
}

/**
 * セットアップを終えたあとに開く画面。商品が無ければインポート画面の初回ガイドへ、
 * 未分類が残っていれば分類へ、そうでなければ探す画面（持っているアバターがあればアバター、無ければアセット）へ移る。
 */
export function setupLanding(stats: LibraryStats | null, classifying: boolean): SetupLanding {
  if (!stats || stats.products === 0) {
    return {
      hash: "#/import",
      section: "import-booth",
      message: "初期設定を保存しました。「1. BOOTH の商品をまとめて取り込む」から始められます",
    };
  }
  if (stats.unextracted > 0 && !classifying) {
    return {
      hash: "#/import",
      section: "import-classification",
      message: `セットアップを終えました。未分類の商品が ${stats.unextracted} 件あります。「まとめて分類」を押すと、一覧に出ます`,
    };
  }
  const hash = stats.ownedAvatars > 0 ? "#/" : "#/assets";
  if (classifying) return { hash, message: "セットアップを終えました。分類を続けています。終わった商品から一覧に出ます" };
  return stats.ownedAvatars > 0
    ? { hash, message: "セットアップを終えました。アバターを選ぶと、対応する衣装や髪を探せます" }
    : { hash, message: "セットアップを終えました。アセットをジャンルごとに探せます" };
}

export function SetupWizard({
  onDone,
  onDismiss,
  onRefresh,
  stats,
}: {
  onDone: () => void;
  onDismiss?: () => void;
  onRefresh: () => void;
  stats: LibraryStats | null;
}) {
  const { revision, notify, fail } = useShell();
  const [step, setStep] = useState<Step>("intro");
  const [backgroundChoice, setBackgroundChoice] = useState<"unset" | "on" | "off">("unset");
  const [loginChoice, setLoginChoice] = useState<"unset" | "on" | "off">("unset");
  const [importReady, setImportReady] = useState(false);
  const [message, setMessage] = useState("");
  const [browserEnabled, setBrowserEnabled] = useState(false);
  const [storageFolder, setStorageFolder] = useState("");
  const [routeChoice, setRouteChoice] = useState<"unset" | "on" | "off">("unset");
  const [security, setSecurity] = useState<Settings | null>(null);
  const [level, setLevel] = useState<Settings["importConfirmation"]>("standard");
  const [windowsAvScan, setWindowsAvScan] = useState(false);
  const [securityBusy, setSecurityBusy] = useState(false);
  const [storageBusy, setStorageBusy] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();

  useModalFocus(cardRef, true);

  useEffect(() => {
    const card = cardRef.current;
    if (!card || card.contains(document.activeElement)) return;
    // 最初のフォーカスは見出しに置く。カードの先頭にある閉じるボタンに入れると、
    // 起動直後の Enter／Space で確認なしにセットアップが終わってしまう。
    (titleRef.current ?? card).focus();
  }, [step]);

  useEffect(() => {
    let alive = true;
    void api.integrationStatus().then(
      (value) => {
        if (!alive) return;
        setBrowserEnabled(value.mode !== "extension");
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [revision, step]);

  // ファイルの置き場所の手順に入ったら、保存済みのフォルダと自動整理を読む。
  useEffect(() => {
    if (step !== "storage") return;
    let alive = true;
    void api.settings().then(
      (value) => {
        if (!alive) return;
        setStorageFolder(value.libraryFolder);
        setRouteChoice(value.routeDownloads ? "on" : "unset");
      },
      (err: unknown) => {
        if (alive) setMessage(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [step]);

  useEffect(() => {
    if (step !== "security") return;
    let alive = true;
    void api.settings().then((saved) => {
      if (!alive) return;
      setSecurity(saved);
      setLevel(saved.importConfirmation);
      setWindowsAvScan(saved.windowsAvScan);
    }, (err: unknown) => {
      if (alive) setMessage(errorText(err));
    });
    return () => { alive = false; };
  }, [step]);

  // 終了と起動の手順に入ったら、すでに有効化されている常駐・自動起動の設定を初期選択に反映する。
  useEffect(() => {
    if (step !== "presence") return;
    let alive = true;
    void api.settings().then(
      (value) => {
        if (!alive) return;
        if (value.backgroundMode) {
          setBackgroundChoice("on");
          setLoginChoice(value.launchAtLogin ? "on" : "off");
        }
      },
      (err: unknown) => {
        if (alive) setMessage(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [step]);

  function moveTo(next: Step) {
    setMessage("");
    setSecurity(null);
    setStep(next);
  }

  function startSetup() {
    // 1 画面目で拡張機能をペアリングした直後にアプリを閉じても、次回起動で既存ユーザー扱い
    // （skip_setup_for_existing_use）になって残りの手順が飛ばされないよう、進行中を明示記録する。
    void api.reopenSetup().catch(() => undefined);
    moveTo("extension");
  }

  async function pickStorage() {
    setMessage("");
    try {
      // 見本（ブラウザ確認用）ではフォルダを選べないので、見本のフォルダを使う。
      const folder = isTauri() ? await chooseFolder() : "C:\\Assets";
      if (folder) setStorageFolder(folder);
    } catch (err) {
      setMessage(errorText(err));
    }
  }

  async function finishStorage() {
    if (routeChoice === "unset" || storageBusy) return;
    setMessage("");
    setStorageBusy(true);
    try {
      const saved = await api.settings();
      const folder = storageFolder.trim();
      const patch: Partial<Settings> = {};
      if (folder && folder !== saved.libraryFolder) patch.libraryFolder = folder;
      const route = routeChoice === "on" && folder !== "";
      if (route !== saved.routeDownloads) patch.routeDownloads = route;
      if (Object.keys(patch).length > 0) {
        await api.updateSettings(patch);
        onRefresh();
      }
      // 商品がすでにあるとき（再表示など）だけ即スキャンする。0 件の初回は全取得の完了後に自動でスキャンされる。
      if (patch.libraryFolder && stats && stats.products > 0) {
        void api.scanLibrary(patch.libraryFolder).then(
          (report) => notify(`${report.indexed} 件を調べ、${report.linked} 件を商品と結び付けました`),
          (err: unknown) => fail(errorText(err)),
        );
      }
      moveTo("security");
    } catch (err) {
      setMessage(errorText(err));
    } finally {
      setStorageBusy(false);
    }
  }

  async function finishSecurity() {
    if (!security || securityBusy) return;
    setSecurityBusy(true);
    setMessage("");
    try {
      const patch: Partial<Settings> = {};
      if (level !== security.importConfirmation) patch.importConfirmation = level;
      if (security.windowsAvScanSupported && windowsAvScan !== security.windowsAvScan) {
        patch.windowsAvScan = windowsAvScan;
      }
      if (Object.keys(patch).length) {
        await api.updateSettings(patch);
        onRefresh();
      }
      if (security.windowsAvScanSupported) claimWindowsAvHint();
      moveTo("presence");
    } catch (err) {
      setMessage(errorText(err));
    } finally {
      setSecurityBusy(false);
    }
  }

  async function savePresence(backgroundMode: boolean, launchAtLogin: boolean) {
    await api.updateSettings({
      backgroundMode,
      launchAtLogin: backgroundMode && launchAtLogin,
    });
    await api.completeSetup();
    onDone();
  }

  async function finishPresence() {
    if (backgroundChoice === "unset" || loginChoice === "unset") return;
    setMessage("");
    try {
      await savePresence(backgroundChoice === "on", loginChoice === "on");
    } catch (err) {
      setMessage(errorText(err));
    }
  }

  async function chooseLater() {
    setMessage("");
    try {
      await api.completeSetup();
      onDone();
    } catch (err) {
      setMessage(errorText(err));
    }
  }

  async function dismissSetup() {
    setMessage("");
    try {
      await api.completeSetup();
      (onDismiss ?? onDone)();
    } catch (err) {
      setMessage(errorText(err));
    }
  }

  const presenceReady = backgroundChoice !== "unset" && loginChoice !== "unset";
  const hasProducts = Boolean(stats && stats.products > 0);

  return (
    <div className="setup-screen">
      <div
        ref={cardRef}
        className="setup-card panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="setup-card-head">
          <p className="meta">{step === "intro" ? "初回セットアップ" : setupStepLabel(step)}</p>
          <button className="button secondary setup-dismiss-button" type="button" disabled={securityBusy} onClick={() => void dismissSetup()}>
            セットアップを閉じる
          </button>
        </div>
        <h1 id={titleId} ref={titleRef} tabIndex={-1}>
          {step === "intro"
            ? `${productName} へようこそ`
            : step === "extension"
              ? "BOOTH の購入リストをどう取り込みますか？"
              : step === "storage"
                ? "ダウンロードしたファイルの置き場所"
                : step === "security" ? "Unity に渡す前のセキュリティ" : "終了と起動の設定"}
        </h1>
        {step === "intro" && <>
          <p>BOOTH の購入リストをもとに、手元のアセットをアバターごとに整理できるアプリです。最初に次の流れで準備します。</p>
          <div className="setup-flow-grid">
            <div className="setup-flow-card">
              <div className="setup-flow-head">
                <span className="setup-flow-num" aria-hidden="true">1</span>
                <strong>購入リストを取り込む</strong>
              </div>
              <p className="meta">BOOTH の商品情報だけを読み込みます（ファイル本体は落としません）。</p>
            </div>
            <div className="setup-flow-card">
              <div className="setup-flow-head">
                <span className="setup-flow-num" aria-hidden="true">2</span>
                <strong>手元のファイルと照合</strong>
              </div>
              <p className="meta">PC にある ZIP や unitypackage を、取り込んだ商品と結び付けます。</p>
            </div>
            <div className="setup-flow-card">
              <div className="setup-flow-head">
                <span className="setup-flow-num" aria-hidden="true">3</span>
                <strong>アバターごとに探す</strong>
              </div>
              <p className="meta">対応する衣装や髪を一覧で見て、そのまま Unity の Import 画面へ渡せます。</p>
            </div>
          </div>
          <p className="meta">まずは 1 の準備として、基本設定を {SETUP_STEPS.length} つ選びます。すべて設定画面からいつでも変えられます。</p>
          <div className="row-actions setup-actions">
            <button className="button primary" type="button" onClick={startSetup}>1 の準備へ進む</button>
            <button className="button secondary" type="button" onClick={() => void openExternal(howToUseUrl()).catch((err: unknown) => setMessage(errorText(err)))}>使い方ガイドを開く</button>
          </div>
          {message && <p className="note-strong error-text" role="alert">{message}</p>}
        </>}
        {step === "extension" && (
          <>
            <p>手順 1 の購入リストを読み込む方法を選びます。迷ったらおすすめの内蔵ブラウザが手軽です。</p>
            <BoothImportSettings
              requireChoice
              onChange={(mode) => {
                setBrowserEnabled(mode !== "extension");
                onRefresh();
              }}
              onFail={setMessage}
              onReady={setImportReady}
            />
            {message && <p className="note-strong error-text" role="alert">{message}</p>}
            <div className="row-actions setup-actions">
              <button className="button secondary" type="button" onClick={() => moveTo("intro")}>戻る</button>
              <button className="button primary" type="button" disabled={!importReady} onClick={() => moveTo("storage")}>次へ</button>
            </div>
          </>
        )}
        {step === "storage" && (
          <>
            <p>BOOTH から落とすファイルをまとめるフォルダを決めます。すでにアセットを入れているフォルダも選べます。</p>
            <p>ライブラリのフォルダ</p>
            <div className="inline-control setup-folder">
              <input aria-label="ライブラリのフォルダ" value={storageFolder} placeholder="未設定" readOnly />
              <button className="button secondary" type="button" disabled={storageBusy} onClick={() => void pickStorage()}>
                フォルダを選ぶ
              </button>
            </div>
            <p className="meta">ホームフォルダ全体やドライブ直下ではなく、アセット用のフォルダを選んでください。</p>
            <p>ダウンロードしたファイルの扱い</p>
            <div className="segment-control" role="group" aria-label="ダウンロードしたファイルの扱い">
              <button
                className="segment-button"
                type="button"
                aria-pressed={routeChoice === "on"}
                disabled={storageFolder.trim() === "" || storageBusy}
                onClick={() => setRouteChoice("on")}
              >
                ライブラリへ自動整理する
              </button>
              <button
                className="segment-button"
                type="button"
                aria-pressed={routeChoice === "off"}
                disabled={storageBusy}
                onClick={() => setRouteChoice("off")}
              >
                ダウンロード先に置いたままにする
              </button>
            </div>
            <p className="meta">
              自動整理をオンにすると、BOOTH から自分でダウンロードしたファイルだけを商品ごとのフォルダへ移します。
              {browserEnabled ? "置いたままにすると、商品カードからのダウンロードは使えません。" : ""}
            </p>
            <p className="meta">あとから「設定 → ライブラリ」で変更できます。</p>
            {message && <p className="note-strong error-text" role="alert">{message}</p>}
            <div className="row-actions setup-actions">
              <button className="button secondary" type="button" onClick={() => moveTo("extension")}>戻る</button>
              <button className="button secondary" type="button" disabled={storageBusy} onClick={() => moveTo("security")}>
                あとで設定する
              </button>
              <button className="button primary" type="button" disabled={routeChoice === "unset" || storageBusy} onClick={() => void finishStorage()}>
                次へ
              </button>
            </div>
          </>
        )}
        {step === "security" && <>
          {security && (
            <div className="setup-security">
              <strong>インポート時の確認レベル</strong>
              <p className="meta">{CONFIRMATION_LIMITS}</p>
              <ImportConfirmation windows={security.windowsAvScanSupported} value={level} onChange={setLevel} disabled={securityBusy} />
              {security.windowsAvScanSupported && <>
                <label className="setup-av switch-label">
                  <span className="setting-label-line">
                    <strong>Windows の追加検査（AMSI）</strong>
                    <span className="badge">推奨</span>
                  </span>
                  <span className="setup-av-state" aria-hidden="true">{windowsAvScan ? "オン" : "オフ"}</span>
                  <input type="checkbox" role="switch" aria-label="Windows の追加検査（AMSI）"
                    aria-describedby="setup-av-help setup-av-privacy" disabled={securityBusy}
                    checked={windowsAvScan} onChange={(e) => setWindowsAvScan(e.currentTarget.checked)} />
                </label>
                <p id="setup-av-help">Unity に渡す前に、Microsoft Defender などでスクリプトや DLL の中身を検査します。</p>
                <p className="note-strong" id="setup-av-privacy">{AV_SCAN_PRIVACY} ファイル名は匿名化しますが、中身はそのまま渡します。</p>
                <p className="meta">有効にする前に、購入した素材の利用規約と製品の設定をご確認ください。</p>
              </>}
              <p className="meta">「次へ」で保存します。あとから「設定 → セキュリティ」で変更できます。</p>
            </div>
          )}
          {message && <p className="note-strong error-text" role="alert">{message}</p>}
          <div className="row-actions setup-actions">
            <button className="button secondary" type="button" disabled={securityBusy} onClick={() => moveTo("storage")}>戻る</button>
            <button className="button primary" type="button" disabled={!security || securityBusy} onClick={() => void finishSecurity()}>次へ</button>
          </div>
        </>}
        {step === "presence" && (
          <>
            <p>最後に、ウィンドウを閉じたときの動きと自動起動を選びます。あとから「設定 → 一般」で変えられます。</p>
            <p>ウィンドウを閉じたとき</p>
            <div className="segment-control" role="group" aria-label="ウィンドウを閉じたときの動作">
              <button
                className="segment-button"
                type="button"
                aria-pressed={backgroundChoice === "on"}
                onClick={() => setBackgroundChoice("on")}
              >
                バックグラウンドで続ける
              </button>
              <button
                className="segment-button"
                type="button"
                aria-pressed={backgroundChoice === "off"}
                onClick={() => {
                  setBackgroundChoice("off");
                  setLoginChoice("off");
                }}
              >
                アプリを終了する
              </button>
            </div>
            <p className="meta">
              バックグラウンドで続けると、トレイまたはメニューバーから開き直せ、拡張からの受信や自動整理も続きます。
            </p>
            <p>PC にログインしたとき</p>
            <div className="segment-control" role="group" aria-label="PC にログインしたときの自動起動">
              <button
                className="segment-button"
                type="button"
                aria-pressed={loginChoice === "on"}
                disabled={backgroundChoice !== "on"}
                onClick={() => setLoginChoice("on")}
              >
                自動起動する
              </button>
              <button
                className="segment-button"
                type="button"
                aria-pressed={loginChoice === "off"}
                disabled={backgroundChoice === "unset"}
                onClick={() => setLoginChoice("off")}
              >
                自動起動しない
              </button>
            </div>
            <p className="meta">自動起動は、バックグラウンドで続ける場合に選べます。</p>
            <p className="meta">使い方ガイドとセットアップの再表示は「設定 → アプリ情報 → 使い方」から開けます。</p>
            {message && <p className="note-strong error-text" role="alert">{message}</p>}
            <div className="row-actions setup-actions">
              <button className="button secondary" type="button" onClick={() => moveTo("security")}>戻る</button>
              <button className="button secondary" type="button" onClick={() => void chooseLater()}>
                あとで設定する
              </button>
              <button className="button primary" type="button" disabled={!presenceReady} onClick={() => void finishPresence()}>
                {hasProducts ? "完了" : "完了して取り込みへ"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
