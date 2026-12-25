import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { openSettingsSection } from "../anchorScroll";
import { api, listenProgress, openLocal } from "../api";
import {
  buildAssetSetPreparePayload,
  mergeSetPackageChecks,
  normalizeAssetSetImportPlan,
  recommendedSelection,
  stoppedBatchMessage,
  type AssetSetImportPackageMeta,
} from "../assetSetImport";
import { useModalFocus } from "../keyboard";
import { formatBytes } from "../media";
import type { NoticeAction } from "../notice";
import type {
  AssetSetImportPrepareFile,
  PackageCheck,
  PreparedUnityPackage,
  UnityInstance,
  UnityLaunchMode,
  UnityPackageFinding,
  UnityPackageList,
  UnityProject,
  UnityTarget,
} from "../types";
import { openProductByBoothId } from "../productNavigation";
import { ProgressTrack, errorText } from "../ui";
import {
  SetPlanView,
  SetReviewView,
  type SetPlanDialogState,
  type SetReviewDialogState,
  type UnitySetOpenTarget,
} from "./AssetSetImportViews";
import "../assetSetImport.css";
import {
  AV_SCAN_LABELS,
  UNITY_MISSING,
  UNITY_NOT_SET,
  canAutoLaunchPrepared,
  createUnityRequestId,
  destinationFolder,
  displayEntry,
  initialInspectSelection,
  inspectDisplayOrder,
  isOutsideLibraryError,
  isUnityLooseName,
  isUnityNotRunning,
  isUnityPackageName,
  launchedMessage,
  missingNeedsText,
  needsUnityTarget,
  normalizePreparedPackages,
  onlyEntry,
  preferredUnityInstance,
  sanitizeDisplayText,
  selectableListing,
  selectedEntries,
  selectedInspectIndices,
  selectionNeedsConfirmation,
  takeWindowsAvHint,
  unityEditorReady,
  unityInstanceDetail,
  unityOpenPlan,
  validateLaunchResult,
} from "../unityOpen";

export type { UnitySetOpenTarget };

interface SetImportContext {
  setState: SetPlanDialogState;
  files: AssetSetImportPrepareFile[];
  packageMeta: AssetSetImportPackageMeta[];
  target: UnityTarget | null;
}

type DialogState =
  | SetPlanDialogState
  | SetReviewDialogState
  | { step: "choose"; list: UnityPackageList; boothId: string | null; checked: Set<string>; mode: UnityLaunchMode; missing: boolean }
  | { step: "setup"; list: UnityPackageList; boothId: string | null; entries: string[]; missing: boolean }
  | { step: "loose"; list: UnityPackageList; boothId: string | null; entries: string[]; mode: UnityLaunchMode; missing: boolean }
  | {
      step: "target";
      list: UnityPackageList;
      boothId: string | null;
      entries: string[];
      instances: UnityInstance[];
      chosen: string | null;
      preferredWindow: string | null;
      mode: UnityLaunchMode;
    }
  | {
      step: "working";
      phase: "check" | "prepare" | "launch";
      back?: { list: UnityPackageList; boothId: string | null; entries: string[]; mode: UnityLaunchMode };
      setBack?: SetPlanDialogState;
      message: string;
      current?: number;
      total?: number;
      /** Rust の進捗の文言（件数やファイル名を含む）。画面の「…」は足さない。 */
      fromProgress?: boolean;
    }
  | {
      step: "notRunning";
      message: string;
      projects: UnityProject[];
      list: UnityPackageList;
      entries: string[];
      boothId: string | null;
      mode: UnityLaunchMode;
      openingProjectId?: string | null;
      launchError?: string | null;
      setContext?: SetImportContext;
    }
  | {
      step: "launching";
      project: UnityProject;
      alreadyOpen: boolean;
      projects: UnityProject[];
      list: UnityPackageList;
      entries: string[];
      boothId: string | null;
      mode: UnityLaunchMode;
      setContext?: SetImportContext;
    }
  | {
      step: "review";
      list: UnityPackageList;
      boothId: string | null;
      entries: string[];
      target: UnityTarget | null;
      check: PackageCheck;
      /** 渡すもの。同梱版は外して始める。 */
      keep: Set<string>;
      mode: UnityLaunchMode;
    }
  | {
      step: "inspect";
      showAvHint: boolean;
      requestId: string;
      operationId: string;
      list: UnityPackageList;
      boothId: string | null;
      entries: string[];
      packages: PreparedUnityPackage[];
      /** 渡すパッケージの 0 始まり番号。stop は含まれない。 */
      selected: Set<number>;
      mode: UnityLaunchMode;
      target: UnityTarget | null;
      destination?: string;
      setContext?: SetImportContext;
    }
  | {
      step: "waiting";
      wait: "busy" | "checking" | "pending" | "delayed" | "manual";
      showAvHint: boolean;
      requestId: string;
      operationId: string;
      list: UnityPackageList;
      boothId: string | null;
      entries: string[];
      packages: PreparedUnityPackage[];
      /** 選択済みの 0 始まり番号（昇順）。 */
      selectedIndices: number[];
      /** 先頭から渡し終えた件数。再開時は selectedIndices.slice(sentCount) を渡す。 */
      sentCount: number;
      /** 人の確認を経て開始した受け渡しか。 */
      confirmed: boolean;
      mode: UnityLaunchMode;
      target: UnityTarget | null;
      destination?: string;
      setContext?: SetImportContext;
    };

function targetOf(instance: UnityInstance): UnityTarget {
  return { window: instance.window, pid: instance.pid };
}

function setSyntheticList(set: UnitySetOpenTarget, packageMeta: readonly AssetSetImportPackageMeta[]): UnityPackageList {
  return {
    path: `set:${set.setId}`,
    kind: "zip",
    truncated: false,
    packages: packageMeta.map((meta) => ({ entry: meta.key, name: meta.entryName, size: 0 })),
  };
}

function filesFromPackageMeta(packageMeta: readonly AssetSetImportPackageMeta[]): AssetSetImportPrepareFile[] {
  const files: AssetSetImportPrepareFile[] = [];
  for (const meta of packageMeta) {
    const last = files[files.length - 1];
    if (last && last.boothId === meta.boothId && last.path === meta.path) {
      last.entries.push(meta.entry);
    } else {
      files.push({ boothId: meta.boothId, path: meta.path, entries: [meta.entry] });
    }
  }
  return files;
}

function candidateProjectsForSet(
  projects: readonly UnityProject[],
  avatarIds: readonly string[],
): { preferred: UnityProject[]; fallback: UnityProject[] } {
  const usable = projects.filter((project) => !project.hidden && project.state === "ok");
  if (avatarIds.length === 0) {
    return { preferred: [], fallback: usable };
  }
  const avatarSet = new Set(avatarIds);
  const matched = usable.filter((project) => project.avatars.some((avatar) => avatarSet.has(avatar.id)));
  return { preferred: matched, fallback: matched.length > 0 ? matched : usable };
}

export interface UnityOpenTarget {
  /** zip か .unitypackage（または mp3・png など）の絶対パス。ライブラリかリモートライブラリの中のもの。 */
  path: string;
  /** 取り出し先 `unity-import/<商品ID>/` に使う。分からなければ null。 */
  boothId?: string | null;
  /** 圧縮ファイルの中の 1 件だけを開くとき、圧縮ファイル内のパス。 */
  entry?: string;
  /** "system" のときは OS の関連付けで開く意図を尊重し、既定 Unity の選択を省いて検査後に開く。 */
  mode?: UnityLaunchMode;
}

export function openUnitySettings() {
  openSettingsSection("settings-unity");
}

/**
 * いま進んでいる「Unityで開く」の流れ。`useUnityOpen` はアプリ全体用とボタンごとに別々にあるので、
 * 同時に 2 つのダイアログが出ないよう、ここで 1 つに限る。`busy` が false を返す持ち主は終わったとみなす。
 */
let unityOpenOwner: { id: symbol; busy: () => boolean } | null = null;

const INLINE_PATH_LIMIT = 5;
const AV_HINT = "設定の「セキュリティ」で、Windows のセキュリティ製品による追加検査をオンにできます。";

// 表示上のまとまりだけを選ぶ。未知の要確認項目は必ず最初から見せる。
const EDITOR_FINDINGS = new Set(["editor_script", "assembly_editor", "edit_callback", "build_callback"]);

export function InspectFindings({ findings }: { findings: UnityPackageFinding[] }) {
  const urgent = findings.filter(f => f.review && !EDITOR_FINDINGS.has(f.kind));
  const editor = findings.filter(f => f.review && EDITOR_FINDINGS.has(f.kind));
  const info = findings.filter(f => !f.review);
  const list = (items: UnityPackageFinding[]) => (
    <ul className="unity-inspect-findings">
      {items.map((finding, index) => (
        <InspectFindingItem key={`${finding.kind}:${index}`} finding={finding} />
      ))}
    </ul>
  );
  return (
    <>
      {urgent.length > 0 && list(urgent)}
      {editor.length > 0 && (
        <details className="unity-inspect-more">
          <summary className="warn-text">要確認 ・ 編集・ビルド時のコード <span className="label-detail">{editor.length} 種類</span></summary>
          {list(editor)}
        </details>
      )}
      {info.length > 0 && (
        <details className="unity-inspect-more">
          <summary>参考情報 <span className="label-detail">{info.length} 種類</span></summary>
          {list(info)}
        </details>
      )}
    </>
  );
}

function InspectFindingItem({ finding }: { finding: UnityPackageFinding }) {
  const shown = finding.paths.slice(0, INLINE_PATH_LIMIT);
  const rest = finding.paths.slice(INLINE_PATH_LIMIT);
  const omitted = Math.max(0, finding.count - finding.paths.length);
  return (
    <li className="unity-inspect-finding">
      <span className={finding.review ? "unity-inspect-finding-head warn-text" : "unity-inspect-finding-head"}>
        {finding.review ? "要確認" : "情報"} ・ {sanitizeDisplayText(finding.label)} {finding.count} 件
      </span>
      {shown.length > 0 && (
        <ul className="unity-inspect-paths">
          {shown.map((path, index) => (
            <li key={`${index}:${path}`}>
              <code className="unity-inspect-path">{sanitizeDisplayText(path)}</code>
            </li>
          ))}
        </ul>
      )}
      {rest.length > 0 && (
        <details className="unity-inspect-more">
          <summary>残りのパスを表示 <span className="label-detail">{rest.length} 件</span></summary>
          <ul className="unity-inspect-paths">
            {rest.map((path, index) => (
              <li key={`${index}:${path}`}>
                <code className="unity-inspect-path">{sanitizeDisplayText(path)}</code>
              </li>
            ))}
          </ul>
        </details>
      )}
      {omitted > 0 && <p className="meta unity-inspect-reason">ほか {omitted} 件</p>}
    </li>
  );
}

interface LaunchBatchArgs {
  gen: number;
  requestId: string;
  operationId: string;
  list: UnityPackageList;
  boothId: string | null;
  entries: string[];
  packages: PreparedUnityPackage[];
  selectedIndices: number[];
  sentCount: number;
  confirmed: boolean;
  mode: UnityLaunchMode;
  target: UnityTarget | null;
  destination?: string;
  setContext?: SetImportContext;
}

/**
 * 「Unityで開く」の流れ。1 件で既定の Unity があればダイアログなしで開き、
 * 2 件以上なら選ぶダイアログ、既定の Unity が無ければ設定への誘導と関連付けで開く案内を出す。
 * 準備後は必ず事前検査を受け、要確認・停止が含まれるときは独立した検査結果画面で確認する。
 * 呼び出し側は `dialog` をどこかに置くだけでよい（body へ portal で出す）。
 */
export function useUnityOpen({ notify, fail }: { notify: (message: string, action?: NoticeAction) => void; fail: (message: string) => void }) {
  const [dialog, renderDialog] = useState<DialogState | null>(null);
  const running = useRef(false);
  const self = useRef(Symbol("unity-open")).current;
  const dialogRef = useRef(dialog);
  const missingRef = useRef(false);
  // React が次に描画するまでの間にも、再入・キャンセルの判断は最新の状態で行う。
  const setDialog = useCallback((update: React.SetStateAction<DialogState | null>) => {
    const next = typeof update === "function" ? update(dialogRef.current) : update;
    dialogRef.current = next;
    renderDialog(next);
  }, []);
  /** キャンセル・やり直し・再開始ごとに進める世代番号。旧応答からの起動や画面復帰を防ぐ。 */
  const generationRef = useRef(0);
  /** 準備中または保留中の操作に紐づく requestId。閉じたとき・戻ったとき・終了時に放棄する。 */
  const activeRequestRef = useRef<string | null>(null);

  const isCurrent = useCallback((gen: number) => generationRef.current === gen, []);

  const cancelPendingRequest = useCallback((requestId?: string | null) => {
    const targetId = requestId ?? activeRequestRef.current;
    if (targetId && activeRequestRef.current === targetId) {
      activeRequestRef.current = null;
    }
    if (targetId) {
      void api.cancelUnityPackages(targetId).catch(() => {});
    }
  }, []);

  useEffect(
    () => () => {
      generationRef.current += 1;
      const pending = activeRequestRef.current;
      activeRequestRef.current = null;
      if (pending) void api.cancelUnityPackages(pending).catch(() => {});
      if (unityOpenOwner?.id === self) unityOpenOwner = null;
    },
    [self],
  );

  const preparingNow = dialog?.step === "working" && dialog.phase === "prepare";

  useEffect(() => {
    if (!preparingNow) return;
    let alive = true;
    let stop = () => {};
    void listenProgress((progress) => {
      if (!alive || progress.job !== "unity-prepare" || progress.state !== "running") return;
      setDialog((current) =>
        current?.step === "working" && current.phase === "prepare"
          ? {
              ...current,
              message: progress.message || current.message,
              current: progress.current,
              total: progress.total,
              fromProgress: Boolean(progress.message) || current.fromProgress,
            }
          : current,
      );
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stop = unlisten;
    });
    return () => {
      alive = false;
      stop();
    };
  }, [preparingNow, setDialog]);

  const launchFrom = useCallback(
    async ({
      gen,
      requestId,
      operationId,
      list,
      boothId,
      entries,
      packages,
      selectedIndices,
      sentCount,
      confirmed,
      mode,
      target,
      destination,
      setContext,
    }: LaunchBatchArgs) => {
      const total = selectedIndices.length;
      const remaining = selectedIndices.slice(sentCount);
      if (remaining.length === 0) {
        throw new Error("渡す Unity パッケージがありません");
      }
      setDialog({
        step: "working",
        phase: "launch",
        message:
          total > 1
            ? mode === "system"
              ? `関連付けで開いています（${sentCount + 1}/${total}）`
              : `Unity に渡しています（${sentCount + 1}/${total}）`
            : mode === "system"
              ? "関連付けで開いています"
              : "Unity に渡しています",
      });
      const rawResult = await api.launchUnityPackages(operationId, remaining, confirmed, mode, target);
      if (!isCurrent(gen)) return;
      const result = validateLaunchResult(rawResult, remaining.length);
      if (!result) {
        throw new Error("Unity への受け渡し結果を正しく確認できませんでした");
      }
      const done = sentCount + result.launched;
      if (done < total) {
        setDialog({
          step: "waiting",
          wait: result.launched === 0 ? "busy" : mode === "system" ? "manual" : "checking",
          showAvHint: takeWindowsAvHint(packages),
          requestId,
          operationId,
          list,
          boothId,
          entries,
          packages,
          selectedIndices,
          sentCount: done,
          confirmed,
          mode,
          target,
          destination,
          setContext,
        });
        return;
      }
      if (activeRequestRef.current === requestId) activeRequestRef.current = null;
      setDialog(null);
      const message = destination
        ? `${launchedMessage(total, mode)}。取り込むと ${displayEntry(destinationFolder(destination))} に入ります`
        : launchedMessage(total, mode);
      if (takeWindowsAvHint(packages)) {
        notify(`${message}。${AV_HINT}`, {
          label: "追加検査の設定",
          run: () => openSettingsSection("settings-unity-av-scan"),
        });
      } else notify(message);
    },
    [isCurrent, notify, setDialog],
  );

  const handleFailure = useCallback(
    async (
      gen: number,
      requestId: string | null,
      err: unknown,
      context: {
        list: UnityPackageList;
        entries: string[];
        boothId: string | null;
        mode: UnityLaunchMode;
        setContext?: SetImportContext;
      },
    ) => {
      if (!isCurrent(gen)) return;
      cancelPendingRequest(requestId);
      const message = errorText(err);
      // Unity が起動していないとき、商品を入れられそうなプロジェクト（対応アバターに結び付けたもの、
      // ワールドの商品ならワールドのプロジェクト）があれば、それを開く操作を出す。
      // 開いたあとに自動では渡さない（起動に時間がかかり、いつ受け取れるかを外から確かめられないため）。
      const projects = isUnityNotRunning(message)
        ? context.setContext
          ? context.setContext.setState.linkedProjects
          : context.boothId
            ? (await api.productUnityProjects(context.boothId).catch(() => [])).filter((project) => project.state === "ok")
            : []
        : [];
      if (!isCurrent(gen)) return;
      if (projects.length > 0) {
        setDialog({
          step: "notRunning",
          message,
          projects,
          list: context.list,
          entries: context.entries,
          boothId: context.boothId,
          mode: context.mode,
          openingProjectId: null,
          launchError: null,
          setContext: context.setContext,
        });
      } else {
        setDialog(null);
        fail(sanitizeDisplayText(message));
      }
    },
    [cancelPendingRequest, fail, isCurrent, setDialog],
  );

  const run = useCallback(
    async (
      list: UnityPackageList,
      entries: string[],
      boothId: string | null,
      mode: UnityLaunchMode,
      target: UnityTarget | null = null,
      asked = false,
      checked = false,
    ) => {
      if (running.current || entries.length === 0) return;
      const gen = ++generationRef.current;
      running.current = true;
      setDialog({
        step: "working",
        phase: "check",
        message: "渡す先と必要なファイルを確認しています",
        back: { list, boothId, entries, mode },
      });
      let requestId: string | null = null;
      try {
        if (mode === "unity" && !asked) {
          // Unity が 2 つ以上開いていると、-openfile ではどれに届くかを選べない。先に渡す先を選んでもらう。
          const instances = await api.unityInstances();
          if (!isCurrent(gen)) return;
          if (instances.length === 1) target = targetOf(instances[0]!);
          if (needsUnityTarget(instances)) {
            const linkedProjects = boothId
              ? (await api.productUnityProjects(boothId).catch(() => [])).filter((project) => project.state === "ok")
              : [];
            if (!isCurrent(gen)) return;
            const preferredWindow = preferredUnityInstance(instances, linkedProjects);
            setDialog({
              step: "target",
              list,
              boothId,
              entries,
              instances,
              chosen: preferredWindow,
              preferredWindow,
              mode,
            });
            return;
          }
        }
        if (mode === "unity" && list.kind !== "loose" && list.kind !== "looseZip" && !checked) {
          // 渡す先のプロジェクトが決まるとき、もう入っている・足りないものがある・要らない同梱版がある、と
          // 分かっていれば知らせる（止めはしない）。前に調べた結果と、いまの vpm-manifest.json から決まる。
          const check = await api.unityPackageCheck(list.path, entries, boothId, target).catch(() => null);
          if (!isCurrent(gen)) return;
          if (check) {
            const bundled = new Set(check.bundled.map((item) => item.entry));
            const keep = new Set(entries.filter((entry) => !bundled.has(entry)));
            setDialog({ step: "review", list, boothId, entries, target, check, keep, mode });
            return;
          }
        }
        requestId = createUnityRequestId();
        activeRequestRef.current = requestId;
        setDialog({
          step: "working",
          phase: "prepare",
          back: { list, boothId, entries, mode },
          message:
            list.kind === "zip"
              ? "圧縮ファイルから取り出して検査しています"
              : list.kind === "loose" || list.kind === "looseZip"
                ? "Unity パッケージにして検査しています"
                : "パッケージを検査しています",
        });
        const rawPrepared = await api.prepareUnityPackages(list.path, entries, boothId, mode, target, requestId);
        if (!isCurrent(gen)) {
          // 準備中に閉じられた・別操作へ移ったあとの遅延応答は起動に使わず破棄する。
          void api.cancelUnityPackages(requestId).catch(() => {});
          return;
        }
        const prepared = normalizePreparedPackages(rawPrepared);
        if (!prepared || prepared.packages.length !== (list.kind === "looseZip" ? 1 : entries.length)) {
          throw new Error("検査結果を正しく確認できませんでした。安全のため受け渡しを中止しました");
        }
        if (!canAutoLaunchPrepared(prepared)) {
          setDialog({
            step: "inspect",
            showAvHint: takeWindowsAvHint(prepared.packages),
            requestId,
            operationId: prepared.operationId,
            list,
            boothId,
            entries,
            packages: prepared.packages,
            selected: initialInspectSelection(prepared.packages),
            mode,
            target,
            destination: list.destination,
          });
          return;
        }
        const indices = prepared.packages.map((_, index) => index);
        await launchFrom({
          gen,
          requestId,
          operationId: prepared.operationId,
          list,
          boothId,
          entries,
          packages: prepared.packages,
          selectedIndices: indices,
          sentCount: 0,
          confirmed: false,
          mode,
          target,
          destination: list.destination,
        });
      } catch (err) {
        await handleFailure(gen, requestId, err, { list, entries, boothId, mode });
      } finally {
        if (isCurrent(gen)) running.current = false;
      }
    },
    [handleFailure, isCurrent, launchFrom, setDialog],
  );

  const launchInspected = useCallback(
    async (state: Extract<DialogState, { step: "inspect" }>) => {
      if (running.current) return;
      const indices = selectedInspectIndices(state.packages, state.selected);
      if (indices.length === 0) return;
      const confirmed = selectionNeedsConfirmation(state.packages, indices);
      const keptEntries =
        state.list.kind === "zip" && state.entries.length === state.packages.length
          ? indices.map((index) => state.entries[index]!).filter((entry) => entry !== undefined)
          : state.entries;
      const gen = ++generationRef.current;
      running.current = true;
      try {
        await launchFrom({
          gen,
          requestId: state.requestId,
          operationId: state.operationId,
          list: state.list,
          boothId: state.boothId,
          entries: keptEntries,
          packages: state.packages,
          selectedIndices: indices,
          sentCount: 0,
          confirmed,
          mode: state.mode,
          target: state.target,
          destination: state.destination,
          setContext: state.setContext,
        });
      } catch (err) {
        await handleFailure(gen, state.requestId, err, {
          list: state.list,
          entries: keptEntries,
          boothId: state.boothId,
          mode: state.mode,
          setContext: state.setContext,
        });
      } finally {
        if (isCurrent(gen)) running.current = false;
      }
    },
    [handleFailure, isCurrent, launchFrom],
  );

  const resume = useCallback(
    async (state: Extract<DialogState, { step: "waiting" }>) => {
      if (running.current || dialogRef.current !== state) return;
      const gen = ++generationRef.current;
      running.current = true;
      try {
        await launchFrom({
          gen,
          requestId: state.requestId,
          operationId: state.operationId,
          list: state.list,
          boothId: state.boothId,
          entries: state.entries,
          packages: state.packages,
          selectedIndices: state.selectedIndices,
          sentCount: state.sentCount,
          confirmed: state.confirmed,
          mode: state.mode,
          target: state.target,
          destination: state.destination,
          setContext: state.setContext,
        });
      } catch (err) {
        if (!isCurrent(gen)) return;
        cancelPendingRequest(state.requestId);
        setDialog(null);
        fail(
          sanitizeDisplayText(
            state.sentCount > 0
              ? stoppedBatchMessage("error", state.sentCount, state.selectedIndices.length, errorText(err))
              : errorText(err),
          ),
        );
      } finally {
        if (isCurrent(gen)) running.current = false;
      }
    },
    [cancelPendingRequest, fail, isCurrent, launchFrom, setDialog],
  );

  // 親の描画で notify / fail の参照が変わっても、完了待ちの時計はやり直さない。
  const waitHandlers = useRef({ resume, fail });
  useEffect(() => {
    waitHandlers.current = { resume, fail };
  }, [resume, fail]);

  useEffect(() => {
    if (dialog?.step !== "waiting" || dialog.wait === "busy" || dialog.wait === "manual") return;
    const state = dialog;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = () => !stopped && dialogRef.current === state;
    // 拡張が古い・未導入の場合にも手動で続行できるようにする。時間だけで次を渡さない。
    const fallback = state.wait === "pending" ? setTimeout(() => {
      if (current()) setDialog({ ...state, wait: "delayed" });
    }, 15000) : undefined;
    async function check() {
      try {
        const status = await api.unityImportStatus(state.operationId, state.selectedIndices[state.sentCount]!);
        if (!current()) return;
        if (status === "completed") {
          await waitHandlers.current.resume(state);
        } else if (status === "failed" || status === "cancelled") {
          cancelPendingRequest(state.requestId);
          setDialog(null);
          waitHandlers.current.fail(stoppedBatchMessage(status, state.sentCount, state.selectedIndices.length));
        } else if (status === "pending") {
          if (state.wait === "checking") setDialog({ ...state, wait: "pending" });
          else timer = setTimeout(check, 850);
        } else {
          setDialog({ ...state, wait: "manual" });
        }
      } catch (err) {
        if (!current()) return;
        cancelPendingRequest(state.requestId);
        setDialog(null);
        waitHandlers.current.fail(sanitizeDisplayText(errorText(err)));
      }
    }
    void check();
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(fallback);
    };
  }, [dialog, cancelPendingRequest, setDialog]);

  const open = useCallback(
    async (target: UnityOpenTarget) => {
      if (running.current || dialogRef.current !== null) return;
      // ほかの場所の「Unityで開く」がまだ進んでいる（ダイアログが出ている）ときは始めない。
      if (unityOpenOwner && unityOpenOwner.id !== self && unityOpenOwner.busy()) return;
      unityOpenOwner = { id: self, busy: () => running.current || dialogRef.current !== null };
      missingRef.current = false;
      const gen = ++generationRef.current;
      running.current = true;
      let direct: { list: UnityPackageList; entries: string[]; boothId: string | null; mode: UnityLaunchMode } | null = null;
      const boothId = target.boothId ?? null;
      const selection = (listed: UnityPackageList) => {
        if (!selectableListing(listed)) {
          throw new Error("圧縮ファイルの一覧が不完全か、同じ名前の項目が重複しているため、渡すものを特定できません");
        }
        const list = target.entry != null ? onlyEntry(listed, target.entry) : listed;
        if (!list) throw new Error("選んだファイルが圧縮ファイルの中に見つかりません");
        return list;
      };
      try {
        if (target.mode === "system") {
          // ファイル名や「開く」から単体 .unitypackage を開く経路: 関連付けの意図を尊重しつつ必ず検査を通す。
          let listed: UnityPackageList;
          try {
            listed = await api.unityPackages(target.path, boothId);
          } catch (err) {
            if (!isCurrent(gen)) return;
            const message = errorText(err);
            if (isOutsideLibraryError(message)) {
              // 許可ルート外の登録済みファイルは Rust の汎用 open に委ねて保存先案内を受け取る（汎用 open は直接開かない）。
              try {
                await openLocal(target.path);
                if (isCurrent(gen)) fail(sanitizeDisplayText(message));
              } catch (localErr) {
                if (isCurrent(gen)) fail(sanitizeDisplayText(errorText(localErr)));
              }
              return;
            }
            fail(sanitizeDisplayText(message));
            return;
          }
          if (!isCurrent(gen)) return;
          const list = selection(listed);
          if (list.packages.length !== 1) {
            fail("関連付けで開くファイルを 1 件に特定できません");
            return;
          }
          direct = { list, entries: [list.packages[0]!.entry], boothId, mode: "system" };
        } else {
          const [listed, status] = await Promise.all([
            api.unityPackages(target.path, boothId),
            api.unityEditors().catch(() => null),
          ]);
          if (!isCurrent(gen)) return;
          const list = selection(listed);
          // 選んだ Unity へ直接渡すときは既定の Unity を使わない。既定が無くても Unity が 2 つ以上
          // 開いていれば、関連付けに回さず渡す先を選ばせる。
          const instances = await api.unityInstances().catch(() => []);
          if (!isCurrent(gen)) return;
          const ready = unityEditorReady(status) || needsUnityTarget(instances);
          const missing = Boolean(status?.selectedPath.trim() && status.selectedMissing);
          missingRef.current = missing;
          const plan = unityOpenPlan(list, ready);
          if (plan.kind === "none") {
            fail("この圧縮ファイルに Unity パッケージ（.unitypackage）や対応する素材（PNG・PSD・FBX など）が見つかりません");
          } else if (plan.kind === "direct") {
            direct = { list, entries: plan.entries, boothId, mode: "unity" };
          } else if (plan.kind === "loose") {
            setDialog({ step: "loose", list, boothId, entries: plan.entries, mode: ready ? "unity" : "system", missing });
          } else if (plan.kind === "setup") {
            setDialog({ step: "setup", list, boothId, entries: plan.entries, missing });
          } else {
            const checked = new Set(list.kind === "looseZip" ? list.packages.map((item) => item.entry) : []);
            setDialog({ step: "choose", list, boothId, checked, mode: ready ? "unity" : "system", missing });
          }
        }
      } catch (err) {
        if (isCurrent(gen)) fail(sanitizeDisplayText(errorText(err)));
      } finally {
        if (isCurrent(gen)) running.current = false;
      }
      if (direct && isCurrent(gen)) await run(direct.list, direct.entries, direct.boothId, direct.mode);
    },
    [fail, isCurrent, run, self, setDialog],
  );

  const fetchSetPlan = useCallback(
    async (
      gen: number,
      baseState: SetPlanDialogState,
      target: UnityTarget | null,
    ) => {
      try {
        const rawPlan = await api.planAssetSetImport(baseState.set.setId, target);
        if (!isCurrent(gen)) return;
        const plan = normalizeAssetSetImportPlan(rawPlan);
        if (!plan) {
          setDialog((current) =>
            current?.step === "setPlan"
              ? {
                  ...current,
                  loadingPlan: false,
                  plan: null,
                  planError: "セットの受け渡し候補を正しく確認できませんでした",
                  selected: new Set<string>(),
                }
              : current,
          );
          return;
        }
        setDialog((current) =>
          current?.step === "setPlan"
            ? {
                ...current,
                loadingPlan: false,
                plan,
                planError: null,
                selected: recommendedSelection(plan),
              }
            : current,
        );
      } catch (err) {
        if (!isCurrent(gen)) return;
        setDialog((current) =>
          current?.step === "setPlan"
            ? {
                ...current,
                loadingPlan: false,
                plan: null,
                planError: errorText(err),
                selected: new Set<string>(),
              }
            : current,
        );
      }
    },
    [isCurrent, setDialog],
  );

  const openSet = useCallback(
    async (targetSet: UnitySetOpenTarget) => {
      if (running.current || dialogRef.current !== null) return;
      if (unityOpenOwner && unityOpenOwner.id !== self && unityOpenOwner.busy()) return;
      unityOpenOwner = { id: self, busy: () => running.current || dialogRef.current !== null };
      const gen = ++generationRef.current;
      running.current = true;
      setDialog({
        step: "working",
        phase: "check",
        message: "起動中の Unity とセットの候補を確認しています",
      });
      try {
        const [instances, status, projectList] = await Promise.all([
          api.unityInstances().catch(() => []),
          api.unityEditors().catch(() => null),
          api.unityProjects().catch(() => null),
        ]);
        if (!isCurrent(gen)) return;
        const { preferred, fallback } = candidateProjectsForSet(projectList?.projects ?? [], targetSet.avatarIds);
        const preferredWindow = instances.length >= 2 ? preferredUnityInstance(instances, preferred) : null;
        const chosenWindow = instances.length === 1 ? instances[0]!.window : preferredWindow;
        const chosenInstance = instances.find((item) => item.window === chosenWindow) ?? null;
        const initialTarget = chosenInstance ? targetOf(chosenInstance) : null;
        const editorReady = unityEditorReady(status) || instances.length > 0;
        const editorMissing = Boolean(status?.selectedPath.trim() && status.selectedMissing);
        missingRef.current = editorMissing;
        const nextState: SetPlanDialogState = {
          step: "setPlan",
          set: targetSet,
          instances,
          chosenWindow,
          preferredWindow,
          linkedProjects: fallback,
          editorReady,
          editorMissing,
          plan: null,
          loadingPlan: true,
          planError: null,
          selected: new Set(),
          openingProjectId: null,
          launchNotice: null,
          launchError: null,
        };
        setDialog(nextState);
        await fetchSetPlan(gen, nextState, initialTarget);
      } catch (err) {
        if (isCurrent(gen)) {
          setDialog(null);
          fail(sanitizeDisplayText(errorText(err)));
        }
      } finally {
        if (isCurrent(gen)) running.current = false;
      }
    },
    [fail, fetchSetPlan, isCurrent, self, setDialog],
  );

  const selectSetTarget = useCallback(
    async (state: SetPlanDialogState, windowId: string) => {
      if (running.current || dialogRef.current !== state) return;
      const instance = state.instances.find((item) => item.window === windowId);
      if (!instance) return;
      const gen = ++generationRef.current;
      running.current = true;
      const nextState: SetPlanDialogState = {
        ...state,
        chosenWindow: instance.window,
        loadingPlan: true,
        planError: null,
        launchNotice: null,
        launchError: null,
      };
      setDialog(nextState);
      try {
        await fetchSetPlan(gen, nextState, targetOf(instance));
      } finally {
        if (isCurrent(gen)) running.current = false;
      }
    },
    [fetchSetPlan, isCurrent, setDialog],
  );

  const refreshSetPlan = useCallback(
    async (state: SetPlanDialogState) => {
      if (running.current || dialogRef.current !== state) return;
      const gen = ++generationRef.current;
      running.current = true;
      setDialog({
        ...state,
        loadingPlan: true,
        planError: null,
        launchError: null,
      });
      try {
        const [instances, status, projectList] = await Promise.all([
          api.unityInstances().catch(() => []),
          api.unityEditors().catch(() => null),
          api.unityProjects().catch(() => null),
        ]);
        if (!isCurrent(gen)) return;
        const { preferred, fallback } = candidateProjectsForSet(projectList?.projects ?? [], state.set.avatarIds);
        const preferredWindow = instances.length >= 2 ? preferredUnityInstance(instances, preferred) : null;
        const keptWindow =
          state.chosenWindow && instances.some((item) => item.window === state.chosenWindow)
            ? state.chosenWindow
            : null;
        const chosenWindow =
          instances.length === 1 ? instances[0]!.window : (keptWindow ?? preferredWindow);
        const chosenInstance = instances.find((item) => item.window === chosenWindow) ?? null;
        const target = chosenInstance ? targetOf(chosenInstance) : null;
        const editorReady = unityEditorReady(status) || instances.length > 0;
        const editorMissing = Boolean(status?.selectedPath.trim() && status.selectedMissing);
        missingRef.current = editorMissing;
        const nextState: SetPlanDialogState = {
          ...state,
          instances,
          chosenWindow,
          preferredWindow,
          linkedProjects: fallback,
          editorReady,
          editorMissing,
          loadingPlan: true,
          planError: null,
          openingProjectId: null,
          launchNotice: instances.length > 0 ? null : state.launchNotice,
        };
        setDialog(nextState);
        await fetchSetPlan(gen, nextState, target);
      } catch (err) {
        if (isCurrent(gen)) {
          setDialog((current) =>
            current?.step === "setPlan"
              ? { ...current, loadingPlan: false, planError: errorText(err) }
              : current,
          );
        }
      } finally {
        if (isCurrent(gen)) running.current = false;
      }
    },
    [fetchSetPlan, isCurrent, setDialog],
  );

  const runSetImport = useCallback(
    async (
      setState: SetPlanDialogState,
      files: AssetSetImportPrepareFile[],
      packageMeta: AssetSetImportPackageMeta[],
      target: UnityTarget | null,
      checked = false,
    ) => {
      if (running.current || files.length === 0 || packageMeta.length === 0) return;
      const gen = ++generationRef.current;
      running.current = true;
      const list = setSyntheticList(setState.set, packageMeta);
      const entries = packageMeta.map((meta) => meta.key);
      const setContext: SetImportContext = { setState, files, packageMeta, target };
      let requestId: string | null = null;
      try {
        if (!checked) {
          setDialog({
            step: "working",
            phase: "check",
            message: "渡す先の依存関係を確認しています",
            setBack: setState,
          });
          const checkResults: { file: AssetSetImportPrepareFile; check: PackageCheck }[] = [];
          for (const file of files) {
            const check = await api.unityPackageCheck(file.path, file.entries, file.boothId, target).catch(() => null);
            if (!isCurrent(gen)) return;
            if (check) checkResults.push({ file, check });
          }
          const chosenInstance = setState.instances.find((item) => item.window === setState.chosenWindow) ?? null;
          const merged = mergeSetPackageChecks(
            checkResults,
            packageMeta,
            setState.plan?.projectName ?? chosenInstance?.project ?? null,
          );
          if (merged) {
            const bundledKeys = new Set(merged.bundled.map((item) => item.key));
            const keep = new Set(packageMeta.filter((meta) => !bundledKeys.has(meta.key)).map((meta) => meta.key));
            setDialog({
              step: "setReview",
              setState,
              target,
              files,
              packageMeta,
              merged,
              keep,
            });
            return;
          }
        }
        requestId = createUnityRequestId();
        activeRequestRef.current = requestId;
        setDialog({
          step: "working",
          phase: "prepare",
          setBack: setState,
          message: "セットのパッケージを取り出して検査しています",
        });
        const rawPrepared = await api.prepareAssetSetImport(setState.set.setId, target, requestId, files);
        if (!isCurrent(gen)) {
          void api.cancelUnityPackages(requestId).catch(() => {});
          return;
        }
        const prepared = normalizePreparedPackages(rawPrepared);
        const expectedCount = files.reduce((sum, file) => sum + file.entries.length, 0);
        if (!prepared || prepared.packages.length !== expectedCount) {
          throw new Error("検査結果を正しく確認できませんでした。安全のため受け渡しを中止しました");
        }
        if (!canAutoLaunchPrepared(prepared)) {
          setDialog({
            step: "inspect",
            showAvHint: takeWindowsAvHint(prepared.packages),
            requestId,
            operationId: prepared.operationId,
            list,
            boothId: null,
            entries,
            packages: prepared.packages,
            selected: initialInspectSelection(prepared.packages),
            mode: "unity",
            target,
            setContext,
          });
          return;
        }
        const indices = prepared.packages.map((_, index) => index);
        await launchFrom({
          gen,
          requestId,
          operationId: prepared.operationId,
          list,
          boothId: null,
          entries,
          packages: prepared.packages,
          selectedIndices: indices,
          sentCount: 0,
          confirmed: false,
          mode: "unity",
          target,
          setContext,
        });
      } catch (err) {
        await handleFailure(gen, requestId, err, {
          list,
          entries,
          boothId: null,
          mode: "unity",
          setContext,
        });
      } finally {
        if (isCurrent(gen)) running.current = false;
      }
    },
    [handleFailure, isCurrent, launchFrom, setDialog],
  );

  const close = useCallback(() => {
    const current = dialogRef.current;
    if (current?.step === "working" && current.phase === "launch") return;
    generationRef.current += 1;
    running.current = false;
    cancelPendingRequest();
    setDialog(null);
    if (current?.step === "waiting" && current.setContext) {
      notify(stoppedBatchMessage("manual_cancel", current.sentCount, current.selectedIndices.length));
    }
  }, [cancelPendingRequest, notify, setDialog]);

  const element: ReactNode = dialog ? (
    <UnityOpenDialog
      state={dialog}
      onClose={close}
      onToggle={(entry) =>
        setDialog((current) => {
          if (current?.step === "choose") {
            const checked = new Set(current.checked);
            if (checked.has(entry)) checked.delete(entry);
            else checked.add(entry);
            return { ...current, checked };
          }
          if (current?.step === "review") {
            const keep = new Set(current.keep);
            if (keep.has(entry)) keep.delete(entry);
            else keep.add(entry);
            return { ...current, keep };
          }
          return current;
        })
      }
      onToggleInspect={(index) =>
        setDialog((current) => {
          if (current?.step !== "inspect") return current;
          const pkg = current.packages[index];
          if (!pkg || pkg.action === "stop") return current;
          const selected = new Set(current.selected);
          if (selected.has(index)) selected.delete(index);
          else selected.add(index);
          return { ...current, selected };
        })
      }
      onBulkToggle={(entries, select) =>
        setDialog((current) => {
          if (current?.step !== "choose") return current;
          const checked = new Set(current.checked);
          for (const entry of entries) {
            if (select) checked.add(entry);
            else checked.delete(entry);
          }
          return { ...current, checked };
        })
      }
      onImport={(entries, mode) => {
        if (dialog.step === "choose" || dialog.step === "setup" || dialog.step === "loose")
          void run(dialog.list, entries, dialog.boothId, mode);
      }}
      onPickTarget={(window) =>
        setDialog((current) => (current?.step === "target" ? { ...current, chosen: window } : current))
      }
      onSendToTarget={() => {
        if (dialog.step !== "target") return;
        const instance = dialog.instances.find((item) => item.window === dialog.chosen);
        if (!instance) return;
        void run(dialog.list, dialog.entries, dialog.boothId, "unity", targetOf(instance), true);
      }}
      onResume={() => {
        if (dialog.step === "waiting") void resume(dialog);
      }}
      onSettings={() => {
        close();
        openUnitySettings();
      }}
      onSendReviewed={() => {
        if (dialog.step !== "review") return;
        const entries = dialog.entries.filter((entry) => dialog.keep.has(entry));
        void run(dialog.list, entries, dialog.boothId, "unity", dialog.target, true, true);
      }}
      onSendInspected={() => {
        if (dialog.step !== "inspect") return;
        void launchInspected(dialog);
      }}
      onBackToChoose={() => {
        if (dialogRef.current !== dialog || dialog.step === "waiting" || dialog.step === "choose" || dialog.step === "setup" || dialog.step === "setPlan") return;
        const setBack =
          dialog.step === "setReview"
            ? dialog.setState
            : dialog.step === "working"
              ? dialog.setBack
              : dialog.step === "inspect" || dialog.step === "notRunning" || dialog.step === "launching"
                ? dialog.setContext?.setState
                : undefined;
        if (setBack) {
          generationRef.current += 1;
          running.current = false;
          cancelPendingRequest();
          setDialog(setBack);
          return;
        }
        if (dialog.step === "setReview") return;
        const previous = dialog.step === "working" ? dialog.back : dialog;
        if (!previous || previous.list.packages.length < 2) return;
        generationRef.current += 1;
        running.current = false;
        cancelPendingRequest();
        setDialog({
          step: "choose",
          list: previous.list,
          boothId: previous.boothId,
          checked: new Set(previous.entries),
          mode: previous.mode,
          missing: missingRef.current,
        });
      }}
      onSelectSetTarget={(windowId) => {
        if (dialog.step === "setPlan") void selectSetTarget(dialog, windowId);
      }}
      onRefreshSetPlan={() => {
        if (dialog.step === "setPlan") void refreshSetPlan(dialog);
      }}
      onToggleSetKey={(key) =>
        setDialog((current) => {
          if (current?.step === "setPlan") {
            const selected = new Set(current.selected);
            if (selected.has(key)) selected.delete(key);
            else selected.add(key);
            return { ...current, selected };
          }
          if (current?.step === "setReview") {
            const keep = new Set(current.keep);
            if (keep.has(key)) keep.delete(key);
            else keep.add(key);
            return { ...current, keep };
          }
          return current;
        })
      }
      onSelectSetRecommended={() =>
        setDialog((current) =>
          current?.step === "setPlan" && current.plan
            ? { ...current, selected: recommendedSelection(current.plan) }
            : current,
        )
      }
      onClearSetSelection={() =>
        setDialog((current) =>
          current?.step === "setPlan" ? { ...current, selected: new Set<string>() } : current,
        )
      }
      onStartSetImport={() => {
        if (dialog.step !== "setPlan" || !dialog.plan) return;
        const instance = dialog.instances.find((item) => item.window === dialog.chosenWindow) ?? null;
        if (dialog.instances.length >= 2 && !instance) return;
        const payload = buildAssetSetPreparePayload(dialog.plan, dialog.selected);
        if (payload.packageCount === 0) return;
        void runSetImport(dialog, payload.files, payload.packageMeta, instance ? targetOf(instance) : null, false);
      }}
      onSendSetReviewed={() => {
        if (dialog.step !== "setReview") return;
        const keptMeta = dialog.packageMeta.filter((meta) => dialog.keep.has(meta.key));
        if (keptMeta.length === 0) return;
        const keptFiles = filesFromPackageMeta(keptMeta);
        void runSetImport(dialog.setState, keptFiles, keptMeta, dialog.target, true);
      }}
      onOpenProjectInSetPlan={(project) => {
        if (dialog.step !== "setPlan") return;
        const gen = generationRef.current;
        setDialog({ ...dialog, openingProjectId: project.id, launchError: null, launchNotice: null });
        void api.openUnityProject(project.id).then(
          (result) => {
            if (!isCurrent(gen)) return;
            if (result.alreadyOpen) {
              const latest = dialogRef.current;
              if (latest?.step === "setPlan") void refreshSetPlan(latest);
              return;
            }
            setDialog((current) =>
              current?.step === "setPlan" && current.openingProjectId === project.id
                ? {
                    ...current,
                    openingProjectId: null,
                    launchNotice: `${project.name} を起動しています。起動が完了したら「起動中を再確認」を押してください。`,
                  }
                : current,
            );
          },
          (err: unknown) => {
            if (!isCurrent(gen)) return;
            setDialog((current) =>
              current?.step === "setPlan"
                ? { ...current, openingProjectId: null, launchError: errorText(err) }
                : current,
            );
          },
        );
      }}
      onOpenNeedProduct={(boothId) => {
        close();
        void openProductByBoothId(boothId, fail);
      }}
      onSendAfterLaunch={() => {
        if (dialog.step !== "launching") return;
        if (dialog.setContext) {
          const ctx = dialog.setContext;
          const launchedProject = dialog.project;
          void api
            .unityInstances()
            .catch(() => [])
            .then((instances) => {
              const matched =
                instances.length === 1
                  ? instances[0]!
                  : instances.find(
                      (item) =>
                        item.project.trim().toLowerCase() === launchedProject.name.trim().toLowerCase(),
                    ) ?? null;
              const nextTarget = matched ? targetOf(matched) : ctx.target;
              const nextSetState: SetPlanDialogState = {
                ...ctx.setState,
                instances: instances.length > 0 ? instances : ctx.setState.instances,
                chosenWindow: matched ? matched.window : ctx.setState.chosenWindow,
              };
              void runSetImport(nextSetState, ctx.files, ctx.packageMeta, nextTarget, false);
            });
          return;
        }
        void run(dialog.list, dialog.entries, dialog.boothId, dialog.mode);
      }}
      onOpenProject={(project) => {
        if (dialog.step !== "notRunning") return;
        const gen = generationRef.current;
        const { list, entries, boothId, mode, projects, setContext } = dialog;
        setDialog({ ...dialog, openingProjectId: project.id, launchError: null });
        void api.openUnityProject(project.id).then(
          (result) => {
            if (!isCurrent(gen)) return;
            // 待っている間に閉じた・ほかの操作へ進んだときは開き直さない（失敗のときと同じ）。
            setDialog((current) =>
              current?.step === "notRunning" && current.openingProjectId === project.id
                ? {
                    step: "launching",
                    project,
                    alreadyOpen: result.alreadyOpen,
                    projects,
                    list,
                    entries,
                    boothId,
                    mode,
                    setContext,
                  }
                : current,
            );
          },
          (err: unknown) => {
            if (!isCurrent(gen)) return;
            setDialog((current) =>
              current?.step === "notRunning"
                ? { ...current, openingProjectId: null, launchError: errorText(err) }
                : current,
            );
          },
        );
      }}
    />
  ) : null;

  return { open, openSet, dialog: element, busy: dialog?.step === "working" };
}

function UnityOpenDialog({
  state,
  onClose,
  onToggle,
  onToggleInspect,
  onBulkToggle,
  onImport,
  onPickTarget,
  onSendToTarget,
  onResume,
  onSettings,
  onOpenProject,
  onSendAfterLaunch,
  onBackToChoose,
  onOpenNeedProduct,
  onSendReviewed,
  onSendInspected,
  onSelectSetTarget,
  onRefreshSetPlan,
  onToggleSetKey,
  onSelectSetRecommended,
  onClearSetSelection,
  onStartSetImport,
  onSendSetReviewed,
  onOpenProjectInSetPlan,
}: {
  state: DialogState;
  onClose: () => void;
  onToggle: (entry: string) => void;
  onToggleInspect: (index: number) => void;
  onBulkToggle: (entries: string[], select: boolean) => void;
  onImport: (entries: string[], mode: UnityLaunchMode) => void;
  onPickTarget: (window: string) => void;
  onSendToTarget: () => void;
  onResume: () => void;
  onSettings: () => void;
  onOpenProject: (project: UnityProject) => void;
  onSendAfterLaunch: () => void;
  onBackToChoose: () => void;
  onOpenNeedProduct: (boothId: string) => void;
  onSendReviewed: () => void;
  onSendInspected: () => void;
  onSelectSetTarget: (window: string) => void;
  onRefreshSetPlan: () => void;
  onToggleSetKey: (key: string) => void;
  onSelectSetRecommended: () => void;
  onClearSetSelection: () => void;
  onStartSetImport: () => void;
  onSendSetReviewed: () => void;
  onOpenProjectInSetPlan: (project: UnityProject) => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const [packageQuery, setPackageQuery] = useState("");
  const working = state.step === "working";
  const workingPhase = state.step === "working" ? state.phase : "";
  const lockClose = state.step === "working" && state.phase === "launch";
  const choosePath = state.step === "choose" ? state.list.path : "";
  useEffect(() => {
    setPackageQuery("");
  }, [state.step, choosePath]);
  // Tab で背後の画面へ出ない。閉じたら押したボタンへフォーカスを戻す。
  useModalFocus(panel);
  useEffect(() => {
    const target =
      panel.current?.querySelector<HTMLElement>("[data-initial-focus]:not([disabled])") ??
      panel.current?.querySelector<HTMLElement>("input:not([disabled]), button:not([disabled])");
    if (target) {
      target.focus({
        preventScroll: state.step === "inspect" || state.step === "setPlan" || state.step === "setReview",
      });
    } else panel.current?.focus();
  }, [state.step, workingPhase]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || lockClose) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose, lockClose]);
  if (typeof document === "undefined") return null;

  let body: ReactNode;
  if (state.step === "setPlan") {
    body = (
      <SetPlanView
        state={state}
        onSelectTarget={onSelectSetTarget}
        onRefreshPlan={onRefreshSetPlan}
        onOpenProject={onOpenProjectInSetPlan}
        onSettings={onSettings}
        onToggleKey={onToggleSetKey}
        onSelectRecommended={onSelectSetRecommended}
        onClearSelection={onClearSetSelection}
        onOpenProduct={onOpenNeedProduct}
        onStartImport={onStartSetImport}
        onClose={onClose}
      />
    );
  } else if (state.step === "setReview") {
    body = (
      <SetReviewView
        state={state}
        onToggleKeep={onToggleSetKey}
        onOpenProduct={onOpenNeedProduct}
        onSendReviewed={onSendSetReviewed}
        onBack={onBackToChoose}
        onClose={onClose}
      />
    );
  } else if (state.step === "working") {
    const canBack = Boolean(state.setBack) || Boolean(state.back && state.back.list.packages.length >= 2);
    body = (
      <>
        <h2 id="unity-open-title">{state.setBack ? "マイセットを Unity に渡す" : "Unityで開く"}</h2>
        <p className="meta" role="status">
          {sanitizeDisplayText(state.message)}
          {state.fromProgress ? "" : "…"}
        </p>
        <ProgressTrack current={state.current ?? 0} total={state.total ?? 0} label={sanitizeDisplayText(state.message)} />
        {state.phase !== "launch" && (
          <div className="row-actions">
            {canBack && (
              <button className="button secondary" type="button" onClick={onBackToChoose}>
                戻る
              </button>
            )}
            <button className="button secondary" type="button" data-initial-focus="true" onClick={onClose}>
              中止
            </button>
          </div>
        )}
      </>
    );
  } else if (state.step === "inspect") {
    const { packages, selected, mode, list } = state;
    const stopCount = packages.filter((pkg) => pkg.action === "stop").length;
    const reviewCount = packages.filter((pkg) => pkg.action === "review").length;
    const highReview = packages.some((pkg) => pkg.level === "high" && pkg.action === "review");
    const selectableCount = packages.length - stopCount;
    const selectedIndices = selectedInspectIndices(packages, selected);
    const selectedHasReview = selectionNeedsConfirmation(packages, selectedIndices);
    const canBack = Boolean(state.setContext) || list.packages.length >= 2;
    const heading =
      selectableCount === 0
        ? mode === "system"
          ? "関連付けで開けません"
          : "Unity に渡せません"
        : mode === "system"
          ? "関連付けで開く前に"
          : "Unity に渡す前に";
    const summary =
      stopCount > 0 && reviewCount > 0
        ? `選択した ${packages.length} 件のうち、${stopCount} 件は渡せず、${reviewCount} 件は確認が必要です。`
        : stopCount > 0
          ? packages.length === 1
            ? packages[0].avScan === "detected" || packages[0].avScan === "blocked"
              ? "Windows のセキュリティ製品による追加検査で受け渡しを停止しました。"
              : "このパッケージは中身や配置先を正しく確認できなかったため渡せません。"
            : `選択した ${packages.length} 件のうち、${stopCount} 件は渡せません。`
          : packages.length === 1
            ? "このパッケージには確認が必要な項目が含まれています。"
            : `選択した ${packages.length} 件のうち、${reviewCount} 件に確認が必要な項目が含まれています。`;
    const primaryLabel = selectedHasReview
      ? mode === "system"
        ? "内容を確認して関連付けで開く"
        : "内容を確認して Unity に渡す"
      : mode === "system"
        ? "関連付けで開く"
        : "Unity に渡す";
    body = (
      <>
        <h2 id="unity-open-title">{heading}</h2>
        <div className="unity-inspect-body" role="region" aria-label="検査の詳細" tabIndex={0}>
          <p className="meta">{summary}</p>
          {state.showAvHint && <p className="meta">{AV_HINT}</p>}
          {highReview && (
            <p className="meta warn-text">
              高リスクのパッケージは初期選択から外しています。所見と配布元の説明を確認し、必要なものだけを選んでください。
            </p>
          )}
          <ul className="unity-open-list unity-inspect-list" aria-label="検査結果">
            {inspectDisplayOrder(packages).map((index) => {
              const pkg = packages[index];
              const isStop = pkg.action === "stop";
              const isReview = pkg.action === "review";
              const isChecked = !isStop && selected.has(index);
              const displayName = displayEntry(pkg.name);
              const reason = sanitizeDisplayText(pkg.reason);
              const pkgMeta = state.setContext?.packageMeta[index];
              return (
                <li key={`${index}:${pkg.name}`} className={isStop ? "is-stop" : undefined}>
                  <div className="unity-inspect-row-head">
                    <label className="unity-open-choice">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        disabled={isStop}
                        aria-describedby={`unity-inspect-status-${index}`}
                        onChange={() => onToggleInspect(index)}
                      />
                      <span className="download-name" title={displayName}>
                        {displayName}
                      </span>
                    </label>
                    <span className="unity-inspect-meta">
                      {pkgMeta && (
                        <span className="unity-set-order-badge" title={`送信順 ${index + 1} 番目`}>
                          #{index + 1}
                        </span>
                      )}
                      {isStop ? (
                        <span className="badge unity-inspect-stop">渡せません</span>
                      ) : isReview ? (
                        <span className="badge attention">要確認</span>
                      ) : (
                        <span className="badge">追加確認なし</span>
                      )}
                      <span className="meta">{formatBytes(pkg.size)}</span>
                    </span>
                  </div>
                  <div className="unity-inspect-details">
                    {pkgMeta && (
                      <span className="unity-set-pkg-context">
                        {displayEntry(pkgMeta.title)}
                        {pkgMeta.entry !== "" ? ` ・ ${displayEntry(pkgMeta.fileName)}` : ""}
                      </span>
                    )}
                    <p className="meta unity-inspect-status" id={`unity-inspect-status-${index}`}>
                      <span className={pkg.level === "high" ? "error-text" : undefined}>
                        {pkg.level === "high" ? "高リスク" : pkg.level === "notice" ? "注意" : "情報"}
                      </span>
                      <span className={pkg.coverage === "partial" ? "warn-text" : undefined}>
                        {pkg.coverage === "partial" ? "検査範囲に未確認の部分あり" : "対象範囲の検査完了"}
                      </span>
                      <span>追加検査 {AV_SCAN_LABELS[pkg.avScan]}</span>
                    </p>
                    {reason && (
                      <p className={isStop ? "meta error-text unity-inspect-reason" : "meta unity-inspect-reason"}>
                        {reason}
                      </p>
                    )}
                    <InspectFindings findings={pkg.findings} />
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="meta unity-inspect-note">
            配置先や C# のソース、関連設定を実行せずに調べます。DLL・ネイティブプラグインの内部は静的解析の対象外です。
            検査を完了しても安全は保証されません。取り込む項目は Unity の Import 画面でも確認してください。
          </p>
        </div>
        <div className="row-actions">
          {selectableCount > 0 && (
            <button
              className="button primary"
              type="button"
              disabled={selectedIndices.length === 0}
              onClick={onSendInspected}
            >
              {primaryLabel}
              {packages.length > 1 && selectedIndices.length > 0 && <span className="label-detail"> {selectedIndices.length} 件</span>}
            </button>
          )}
          {canBack && (
            <button className="button secondary" type="button" onClick={onBackToChoose}>
              戻る
            </button>
          )}
          <button className="button secondary" type="button" data-initial-focus="true" onClick={onClose}>
            中止
          </button>
        </div>
      </>
    );
  } else if (state.step === "review") {
    const { check, entries, keep, list } = state;
    const bundled = new Map(check.bundled.map((item) => [item.entry, item.name]));
    const chosen = entries.filter((entry) => keep.has(entry));
    const needs = missingNeedsText(check.missing);
    const productNeeds = check.missing.filter((need) => need.kind === "product");
    const canBack = list.packages.length >= 2;
    body = (
      <>
        <h2 id="unity-open-title">{displayEntry(check.projectName)} に渡す前に</h2>
        {check.installed && (
          <p className="meta">
            この商品は、このプロジェクトにもう入っています（前回のスキャン結果）。もう一度渡すと、Unity の Import 画面で同じファイルを上書きするかを選べます。
          </p>
        )}
        {needs.packages && (
          <p className="note note-strong unity-open-needs">
            このプロジェクトに無いもの: {sanitizeDisplayText(needs.packages)}。無いまま取り込むと、マテリアルがピンク色になったり、コンポーネントが「Missing」になったりします。ALCOM で追加してから取り込んでください。
          </p>
        )}
        {needs.versions && (
          <p className="note note-strong unity-open-needs">
            このプロジェクトの {sanitizeDisplayText(needs.versions)} には、このパッケージが使っているファイルがありません。入っているバージョンが違う可能性があります。商品の説明で必要なバージョンを確認し、ALCOM でそのバージョンに変更してから取り込んでください。
          </p>
        )}
        {productNeeds.length > 0 && (
          <p className="note note-strong unity-open-needs">
            {productNeeds.map((need, index) => (
              <span key={`${need.boothId ?? need.name}:${index}`}>
                {index > 0 && "、"}
                {need.boothId ? (
                  <button
                    className="text-link unity-open-need-link"
                    type="button"
                    onClick={() => onOpenNeedProduct(need.boothId!)}
                  >
                    「{displayEntry(need.name)}」
                  </button>
                ) : (
                  `「${displayEntry(need.name)}」`
                )}
              </span>
            ))}{" "}
            のファイルを使っています。このプロジェクトには入っていないので、先に取り込んでください。
          </p>
        )}
        {bundled.size > 0 && (
          <ul className="file-list unity-open-list" aria-label="渡す Unity パッケージ">
            {entries.map((entry) => {
              const item = list.packages.find((pkg) => pkg.entry === entry);
              const owner = bundled.get(entry);
              return (
                <li key={entry} className={owner ? "unity-open-bundled" : undefined}>
                  <label className="unity-open-choice">
                    <input type="checkbox" checked={keep.has(entry)} onChange={() => onToggle(entry)} />
                    <span className="download-name" title={displayEntry(entry) || undefined}>{displayEntry(item?.name ?? entry)}</span>
                  </label>
                  {owner && (
                    <span className="meta">
                      このプロジェクトには {displayEntry(owner)} が入っています。同じものを重ねて取り込むとシェーダーが壊れることがあるので、取り込む必要はありません。
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <p className="meta">渡すのは止めません。Unity の Import 画面で中身を確認してから取り込めます。</p>
        <div className="row-actions">
          <button className="button primary" type="button" disabled={chosen.length === 0} onClick={onSendReviewed}>
            {check.installed ? "もう一度 Unity に渡す" : "Unity に渡す"}
            {entries.length > 1 && chosen.length > 0 ? <span className="label-detail"> {chosen.length} 件</span> : null}
          </button>
          {canBack && (
            <button className="button secondary" type="button" onClick={onBackToChoose}>
              戻る
            </button>
          )}
          <button className="button secondary" type="button" onClick={onClose}>
            キャンセル
          </button>
        </div>
      </>
    );
  } else if (state.step === "notRunning") {
    const canBack = Boolean(state.setContext) || state.list.packages.length >= 2;
    body = (
      <>
        <h2 id="unity-open-title">Unity が起動していません</h2>
        <p className="meta">
          ここから候補のプロジェクトを開けます。選んだファイルはそのまま引き継ぎます。
        </p>
        {state.launchError && <p className="meta warn-text" role="alert">{sanitizeDisplayText(state.launchError)}</p>}
        <ul className="file-list unity-open-list">
          {state.projects.map((project) => (
            <li key={project.id}>
              <span className="download-name" title={displayEntry(project.path)}>{displayEntry(project.name)}</span>
              <button
                className="button primary"
                type="button"
                disabled={state.openingProjectId != null}
                onClick={() => onOpenProject(project)}
              >
                {state.openingProjectId === project.id ? "起動しています…" : project.running === "open" ? "開いています" : "開く"}
              </button>
            </li>
          ))}
        </ul>
        <div className="row-actions">
          {canBack && (
            <button className="button secondary" type="button" disabled={state.openingProjectId != null} onClick={onBackToChoose}>
              戻る
            </button>
          )}
          <button className="button secondary" type="button" onClick={onClose}>
            キャンセル
          </button>
        </div>
      </>
    );
  } else if (state.step === "launching") {
    const canBack = Boolean(state.setContext) || state.list.packages.length >= 2;
    body = (
      <>
        <h2 id="unity-open-title">{state.alreadyOpen ? "プロジェクトは開いています" : "Unity の起動を待っています"}</h2>
        <p className="meta">
          {state.alreadyOpen
            ? `${displayEntry(state.project.name)} はすでに Unity で開いています。準備ができたら「Unity に渡す」を押してください。`
            : `${displayEntry(state.project.name)} を Unity で開いています。起動したら「Unity に渡す」を押してください。`}
        </p>
        {state.entries.length > 1 && (
          <p className="meta">{state.entries.length} 件のファイルを選択中です。</p>
        )}
        <div className="row-actions">
          <button className="button primary" type="button" onClick={onSendAfterLaunch}>
            Unity に渡す{state.entries.length > 1 ? <span className="label-detail"> {state.entries.length} 件</span> : null}
          </button>
          {canBack && (
            <button className="button secondary" type="button" onClick={onBackToChoose}>
              戻る
            </button>
          )}
          <button className="button secondary" type="button" onClick={onClose}>
            キャンセル
          </button>
        </div>
      </>
    );
  } else if (state.step === "target") {
    const { instances, chosen, entries, preferredWindow, list } = state;
    const canBack = list.packages.length >= 2;
    body = (
      <>
        <h2 id="unity-open-title">どの Unity に渡しますか</h2>
        <p className="meta">
          Unity が {instances.length} つ開いています。{entries.length > 1 ? `${entries.length} 件のファイルを` : "ファイルを"}
          渡すプロジェクトを選んでください。
        </p>
        <ul className="file-list unity-open-list" role="radiogroup" aria-label="渡す先の Unity">
          {instances.map((instance) => {
            const detail = unityInstanceDetail(instance);
            const isPreferred = preferredWindow === instance.window;
            return (
              <li key={instance.window}>
                <label className="unity-open-choice">
                  <input
                    type="radio"
                    name="unity-open-target"
                    checked={chosen === instance.window}
                    onChange={() => onPickTarget(instance.window)}
                  />
                  <span className="download-name" title={displayEntry(instance.editorPath || "") || undefined}>
                    {displayEntry(instance.project)}
                  </span>
                  {isPreferred && <span className="badge">紐づけたプロジェクト</span>}
                </label>
                {detail && <span className="meta">{sanitizeDisplayText(detail)}</span>}
              </li>
            );
          })}
        </ul>
        <div className="row-actions">
          <button className="button primary" type="button" disabled={chosen == null} onClick={onSendToTarget}>
            この Unity に渡す
          </button>
          {canBack && (
            <button className="button secondary" type="button" onClick={onBackToChoose}>
              戻る
            </button>
          )}
          <button className="button secondary" type="button" onClick={onClose}>
            キャンセル
          </button>
        </div>
      </>
    );
  } else if (state.step === "waiting") {
    const remainingIndices = state.selectedIndices.slice(state.sentCount);
    const currentIndex = state.sentCount > 0 ? state.selectedIndices[state.sentCount - 1]! : null;
    const currentMeta = currentIndex !== null ? state.setContext?.packageMeta[currentIndex] : undefined;
    body = (
      <>
        <h2 id="unity-open-title">{state.wait === "busy" ? "Unity が処理中です" : "Import の完了を待っています"}</h2>
        {state.wait === "busy" ? (
          <p className="meta">次のパッケージはまだ渡していません。Unity の処理が終わってから、もう一度お試しください。</p>
        ) : (
          <>
            <p className="meta">
              {state.sentCount} / {state.selectedIndices.length} 件目を渡しました。
              {currentMeta ? `${displayEntry(currentMeta.title)} ／ ` : ""}
              {displayEntry(state.packages[currentIndex!]!.name)}
            </p>
            {state.wait !== "manual" && (
              <p className="meta">Unity 拡張から完了通知が届くと、次のパッケージを自動で渡します。</p>
            )}
            {(state.wait === "manual" || state.wait === "delayed") && (
              <p className="meta">{state.wait === "delayed" && "通知が届かない場合は、"}Unity で Import とコンパイルが完了したことを確認してから、次へ進んでください。キャンセルや失敗の場合はここで中止してください。</p>
            )}
          </>
        )}
        <p className="meta">
          残り {remainingIndices.length} 件（ここでキャンセルすると残りは渡さず停止します
          {state.sentCount > 0 ? `。すでに渡した ${state.sentCount} 件は Unity 側に残ります` : ""}）
        </p>
        {state.showAvHint && <p className="meta">{AV_HINT}</p>}
        <ul className="file-list unity-open-list">
          {remainingIndices.map((pkgIndex, offset) => {
            const item = state.packages[pkgIndex]!;
            const meta = state.setContext?.packageMeta[pkgIndex];
            return (
              <li key={pkgIndex}>
                <span className="download-name">
                  {meta ? `${state.sentCount + offset + 1}. ${displayEntry(meta.title)} ／ ` : ""}
                  {displayEntry(item.name)}
                </span>
                <span className="meta">{formatBytes(item.size)}</span>
              </li>
            );
          })}
        </ul>
        <div className="row-actions">
          {state.wait !== "checking" && state.wait !== "pending" && (
            <button className="button primary" type="button" onClick={onResume}>
              {state.wait === "busy" ? "もう一度渡す" : "Import の完了を確認して次へ"}
            </button>
          )}
          <button className="button secondary" type="button" onClick={onClose}>
            キャンセル
          </button>
        </div>
      </>
    );
  } else if (state.step === "loose") {
    const item = state.list.packages[0]!;
    const destination = displayEntry(state.list.destination ?? "");
    body = (
      <>
        <h2 id="unity-open-title">Unity に渡すファイル</h2>
        <ul className="file-list unity-open-list">
          <li>
            <span className="download-name">{displayEntry(item.name)}</span>
            <span className="meta">{formatBytes(item.size)}</span>
          </li>
        </ul>
        <p className="meta unity-open-label">Unity の中で入る場所</p>
        <p className="unity-open-destination" title={destination}>{destination}</p>
        <p className="meta">
          Unity パッケージにして Unity に渡します。Unity の Import 画面で確認してから取り込まれます。
          同じファイルをもう一度渡しても、同じ場所のものとして扱われ、重複して増えることはありません。
        </p>
        {state.mode === "system" && <p className="meta warn-text">{state.missing ? UNITY_MISSING : UNITY_NOT_SET}</p>}
        <div className="row-actions">
          {state.mode === "unity" ? (
            <button className="button primary" type="button" onClick={() => onImport(state.entries, "unity")}>
              Unity に渡す
            </button>
          ) : (
            <>
              <button className="button primary" type="button" onClick={onSettings}>
                設定を開く
              </button>
              <button className="button secondary" type="button" onClick={() => onImport(state.entries, "system")}>
                関連付けで開く
              </button>
            </>
          )}
          <button className="button secondary" type="button" onClick={onClose}>
            キャンセル
          </button>
        </div>
      </>
    );
  } else if (state.step === "setup") {
    const item = state.list.packages[0]!;
    body = (
      <>
        <h2 id="unity-open-title">Unityで開く</h2>
        <ul className="file-list unity-open-list">
          <li>
            <span className="download-name">{displayEntry(item.name)}</span>
            <span className="meta">{formatBytes(item.size)}</span>
          </li>
        </ul>
        <p className="meta warn-text">{state.missing ? UNITY_MISSING : UNITY_NOT_SET}</p>
        <div className="row-actions">
          <button className="button primary" type="button" onClick={onSettings}>
            設定を開く
          </button>
          <button className="button secondary" type="button" onClick={() => onImport(state.entries, "system")}>
            関連付けで開く
          </button>
          <button className="button secondary" type="button" onClick={onClose}>
            キャンセル
          </button>
        </div>
      </>
    );
  } else {
    const { list, checked, mode } = state;
    const materials = list.kind === "looseZip";
    const label = materials ? "ファイル" : "パッケージ";
    const searchLabel = materials ? "ファイル名で検索" : "パッケージ名で検索";
    const chosen = selectedEntries(list, checked);
    const needle = packageQuery.trim().toLowerCase();
    const filtered = needle
      ? list.packages.filter(
          (item) =>
            item.name.toLowerCase().includes(needle) ||
            item.entry.toLowerCase().includes(needle),
        )
      : list.packages;
    const filteredEntries = filtered.map((item) => item.entry);
    const filteredCheckedCount = filteredEntries.filter((entry) => checked.has(entry)).length;
    const allFilteredChecked = filteredEntries.length > 0 && filteredCheckedCount === filteredEntries.length;
    body = (
      <>
        <h2 id="unity-open-title">Unity に渡す{label}</h2>
        {materials ? (
          <>
            <p className="meta">選んだファイルを 1 つのパッケージにまとめます。Unity の Import 画面で確認してから取り込めます。</p>
            <p className="meta unity-open-label">Unity の中で入る場所（圧縮ファイル内のフォルダを保持）</p>
            <p className="unity-open-destination" title={displayEntry(list.destination ?? "")}>{displayEntry(list.destination ?? "")}</p>
          </>
        ) : (
          <p className="meta">
            圧縮ファイルの中に {list.packages.length} 件あります。選んだものを 1 件ずつ Unity に渡します。各 Import の完了を確認してから次へ進みます。
          </p>
        )}
        <div className="unity-open-toolbar">
          <input
            className="search unity-open-search"
            type="search"
            aria-label={searchLabel}
            placeholder={searchLabel}
            value={packageQuery}
            onChange={(event) => setPackageQuery(event.target.value)}
          />
          <div className="unity-open-bulk">
            <button
              className="button secondary"
              type="button"
              disabled={filteredEntries.length === 0 || allFilteredChecked}
              onClick={() => onBulkToggle(filteredEntries, true)}
            >
              {needle ? `絞り込んだ ${filteredEntries.length} 件を選択` : "すべて選択"}
            </button>
            <button
              className="button secondary"
              type="button"
              disabled={filteredCheckedCount === 0}
              onClick={() => onBulkToggle(filteredEntries, false)}
            >
              {needle ? "絞り込んだ分の選択を解除" : "選択を解除"}
            </button>
          </div>
        </div>
        {needle && (
          <p className="meta">
            {list.packages.length} 件中 {filtered.length} 件を表示
          </p>
        )}
        <ul className="file-list unity-open-list" aria-label={materials ? "圧縮ファイル内のファイル" : "Unity パッケージ"}>
          {filtered.map((item) => (
            <li key={item.entry}>
              <label className="unity-open-choice">
                <input type="checkbox" checked={checked.has(item.entry)} onChange={() => onToggle(item.entry)} />
                <span className="download-name" title={displayEntry(item.entry)}>{displayEntry(item.name)}</span>
              </label>
              <span className="meta">{formatBytes(item.size)}</span>
            </li>
          ))}
        </ul>
        {filtered.length === 0 && <p className="meta">該当する{label}はありません。</p>}
        {chosen.length > filteredCheckedCount && (
          <p className="meta" role="status">
            {materials ? "検索で隠れている選択済みのファイルが" : "検索で隠れている選択済みのパッケージが"} {chosen.length - filteredCheckedCount} 件あります。これも Unity に渡します。
          </p>
        )}
        {mode === "system" && <p className="meta warn-text">{state.missing ? UNITY_MISSING : UNITY_NOT_SET}</p>}
        <div className="row-actions">
          <button className="button primary" type="button" disabled={chosen.length === 0} onClick={() => onImport(chosen, mode)}>
            Unity に渡す{chosen.length ? <span className="label-detail"> {chosen.length} 件</span> : null}
          </button>
          {mode === "system" && (
            <button className="button secondary" type="button" onClick={onSettings}>
              設定を開く
            </button>
          )}
          <button className="button secondary" type="button" onClick={onClose}>
            キャンセル
          </button>
        </div>
      </>
    );
  }

  return createPortal(
    <div
      className="preview-overlay unity-open-overlay"
      // The dialog is portaled, but React still bubbles its clicks to the row that opened it.
      onClick={(event) => event.stopPropagation()}
      onMouseDown={(event) => {
        if (!lockClose && event.target === event.currentTarget) onClose();
      }}
    >
      <section
        ref={panel}
        className={
          state.step === "setPlan" || state.step === "setReview"
            ? "panel unity-open-dialog unity-set-dialog"
            : state.step === "inspect"
              ? "panel unity-open-dialog unity-inspect-dialog"
              : "panel unity-open-dialog"
        }
        role="dialog"
        aria-modal="true"
        aria-labelledby="unity-open-title"
        aria-busy={working}
        tabIndex={-1}
      >
        {body}
      </section>
    </div>,
    document.body,
  );
}

/**
 * 「Unityで開く」ボタン。行の操作（.row-actions）にそのまま置ける。ダイアログは body に出す。
 * 通知はアプリ上部の帯に出す。`onFail` を渡すと、失敗だけをその場（ファイルタブなど）に出せる。
 */
export function UnityOpenButton({
  target,
  notify,
  fail,
  className,
  label = "Unityで開く",
}: {
  target: UnityOpenTarget;
  notify: (message: string) => void;
  fail: (message: string) => void;
  className?: string;
  label?: string;
}) {
  const unity = useUnityOpen({ notify, fail });
  return (
    <>
      <button
        className={className}
        type="button"
        disabled={unity.busy}
        title={
          isUnityLooseName(target.path)
            ? "Unity パッケージにして Unity に渡します。入る場所は次の画面で確認できます"
            : "Unity パッケージを開きます。パッケージのない圧縮ファイルでは PNG などの素材を選んでまとめて渡せます"
        }
        onClick={(event) => {
          event.stopPropagation();
          void unity.open(target);
        }}
      >
        {label}
      </button>
      {unity.dialog}
    </>
  );
}

/**
 * ダウンロード完了の通知に付ける操作。通知に操作ボタンを付けられるようになったら
 * （`notify(message, action)`）、ここで作ったものを渡す。
 */
export function unityNoticeAction(
  open: (target: UnityOpenTarget) => Promise<void>,
  target: UnityOpenTarget,
): { label: string; run: () => void } {
  return { label: "Unityで開く", run: () => void open(target) };
}

/**
 * ファイル名や「開く」ボタンから手元ファイルを開く共通フック。
 * 単体の `.unitypackage` は OS の関連付け意図を尊重しつつ必ず事前検査経由（`mode: "system"`）で開き、
 * それ以外のファイル・フォルダは従来どおり `openLocal` を使う。
 */
export function useOpenLocalFile({
  notify,
  fail,
  openInUnity,
}: {
  notify: (message: string) => void;
  fail: (message: string) => void;
  openInUnity?: (target: UnityOpenTarget) => Promise<void>;
}) {
  const localUnity = useUnityOpen({ notify, fail });
  const openFile = useCallback(
    (file: { path: string; isDir?: boolean }, boothId: string | null = null) => {
      if (!file.isDir && isUnityPackageName(file.path)) {
        const launcher = openInUnity ?? localUnity.open;
        void launcher({ path: file.path, boothId, mode: "system" });
        return;
      }
      void openLocal(file.path).catch((err: unknown) => fail(errorText(err)));
    },
    [fail, localUnity.open, openInUnity],
  );
  return { openFile, dialog: openInUnity ? null : localUnity.dialog };
}
