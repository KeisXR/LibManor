import type {
  LocalHistoryInitPreview,
  LocalHistoryRecoveryStatus,
  LocalHistoryStatus,
  LocalHistoryStoresReply,
  LocalHistoryTrackedReply,
  TrackedProjectRecord,
} from "../localHistory";

let enabled = false;
let trackedProjects: TrackedProjectRecord[] = [];

const DISABLED_ERR =
  "ローカル履歴はオフです。設定の「Unity」→「ローカル履歴（試験的）」をオンにしてください";

export function resetPreviewLocalHistory() {
  enabled = false;
  trackedProjects = [];
}

export function previewLocalHistoryDispatch(
  command: string,
  args: Record<string, unknown>,
): { value: unknown } | null {
  switch (command) {
    case "local_history_status":
      return {
        value: {
          supported: true,
          enabled,
          historyRoot: "C:\\preview\\local-history",
          standaloneRecovery: false,
        } satisfies LocalHistoryStatus,
      };
    case "local_history_set_enabled": {
      enabled = Boolean(args.enabled);
      return {
        value: {
          supported: true,
          enabled,
          historyRoot: "C:\\preview\\local-history",
          standaloneRecovery: false,
        } satisfies LocalHistoryStatus,
      };
    }
    case "local_history_cancel_job":
      return { value: false };
    case "local_history_recovery_status":
      return {
        value: {
          supported: true,
          standaloneMode: false,
          dbError: null,
          historyRoot: "C:\\preview\\local-history",
        } satisfies LocalHistoryRecoveryStatus,
      };
    case "local_history_recovery_stores":
      return {
        value: {
          stores: [],
          unreadableStores: [],
        } satisfies LocalHistoryStoresReply,
      };
    case "local_history_recovery_points":
    case "local_history_recovery_describe":
    case "local_history_recovery_plan_export":
    case "local_history_recovery_export":
    case "local_history_recovery_resume_export":
    case "local_history_recovery_cancel_export":
      throw new Error("ブラウザ見本ではローカル履歴の実ファイル操作は実行できません");
    case "local_history_tracked_projects": {
      if (!enabled) throw new Error(DISABLED_ERR);
      return {
        value: {
          projects: trackedProjects.map((p) => ({ ...p })),
          unresolvedImports: [],
        } satisfies LocalHistoryTrackedReply,
      };
    }
    case "local_history_preview_init": {
      if (!enabled) throw new Error(DISABLED_ERR);
      const projectPath = String(args.projectPath ?? "");
      const customRoot = typeof args.customRoot === "string" && args.customRoot ? args.customRoot : null;
      return {
        value: {
          projectPath,
          displayName: projectPath.split(/[\\/]/).filter(Boolean).pop() ?? "Unity プロジェクト",
          targetFolders: ["Assets", "Packages", "ProjectSettings"],
          excludedItems: ["Library", "Temp", "Logs", "obj", "UserSettings", "ビルド生成物・履歴保存領域"],
          historyRoot: customRoot ?? "C:\\preview\\local-history",
          estimatedBytes: 128 * 1024 * 1024,
          estimatedFiles: 420,
          destinationFreeBytes: 80 * 1024 * 1024 * 1024,
          unityRunning: false,
          unityBridgeEnabled: true,
          hasGitDir: false,
          projectSyncConflict: null,
          unexpandedLfsError: null,
          existingStorePath: null,
          nonGuaranteedPaths: [
            "LibManor の「Unity で開く」ボタンからの直接起動（Unity 拡張の取り込みキューを経由しない経路）",
            "エクスプローラー等から .unitypackage を直接ダブルクリックして開く操作",
            "VCC / ALCOM など外部ツールからの VPM パッケージ追加・更新",
          ],
        } satisfies LocalHistoryInitPreview,
      };
    }
    case "local_history_set_project_state": {
      if (!enabled) throw new Error(DISABLED_ERR);
      const tid = String(args.trackingId ?? "");
      const action = String(args.action ?? "");
      const idx = trackedProjects.findIndex((p) => p.trackingId === tid);
      if (idx < 0) throw new Error("対象の履歴管理プロジェクトが見つかりません");
      const rec = trackedProjects[idx];
      if (action === "pause") rec.state = "paused";
      else if (action === "resume" || action === "relink") rec.state = "active";
      else if (action === "untrack") trackedProjects.splice(idx, 1);
      return { value: { ...rec } };
    }
    case "local_history_ack_import_alert": {
      if (!enabled) throw new Error(DISABLED_ERR);
      return { value: true };
    }
    case "local_history_start_project":
    case "local_history_stores":
    case "local_history_capture":
    case "local_history_points":
    case "local_history_describe":
    case "local_history_promote_backup":
    case "local_history_dismiss_backup_recovery":
    case "local_history_protect":
    case "local_history_logical_delete":
    case "local_history_diff":
    case "local_history_folder_size":
    case "local_history_project_size":
    case "local_history_reachability":
    case "local_history_plan_export":
    case "local_history_export":
    case "local_history_resume_export":
    case "local_history_cancel_export": {
      if (!enabled) {
        throw new Error(DISABLED_ERR);
      }
      if (command === "local_history_stores") {
        return {
          value: {
            stores: [],
            unreadableStores: [],
          } satisfies LocalHistoryStoresReply,
        };
      }
      throw new Error("ブラウザ見本ではローカル履歴の実ファイル操作は実行できません");
    }
    default:
      return null;
  }
}
