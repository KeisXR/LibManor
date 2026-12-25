import extensionManifest from "../../extension/manifest.json";
import type {
  LocalHistoryInitPreview,
  LocalHistoryUnityExtension,
  LocalHistoryRecoveryStatus,
  LocalHistoryStatus,
  LocalHistoryStoresReply,
  LocalHistoryTrackedReply,
  TrackedProjectRecord,
} from "../localHistory";
import type {
  VisualCacheClearResult,
  VisualSettings,
  VisualStorageBreakdown,
  VisualTimelineReply,
} from "../localHistoryVisuals";

const DEFAULT_PREVIEW_VISUAL_SETTINGS: VisualSettings = {
  enabled: true,
  captureInactiveAvatars: false,
  workingBackupLimit: 100,
  debounceSeconds: 3,
  minIntervalSeconds: 30,
  evalMode: "saved_assets",
  warnBytes: 500 * 1024 * 1024,
  maxBytes: 1024 * 1024 * 1024,
  maxCaptureDurationMs: 500,
  keepProtectedAndStarred: true,
};

const EMPTY_PREVIEW_VISUAL_STORAGE: VisualStorageBreakdown = {
  historyBodyBytes: 0,
  autoCaptureBytes: 0,
  manualPhotoBytes: 0,
  cacheBytes: 0,
  totalVisualBytes: 0,
  recordCount: 0,
  autoCaptureCount: 0,
  manualPhotoCount: 0,
  reclaimableVisualOnlyBytes: 0,
  reclaimableVisualOnlyCount: 0,
  overWarnLimit: false,
  overMaxLimit: false,
};

let enabled = false;
let trackedProjects: TrackedProjectRecord[] = [];
let previewVisualSettings: VisualSettings = { ...DEFAULT_PREVIEW_VISUAL_SETTINGS };

const DISABLED_ERR =
  "ローカル履歴はオフです。設定の「Unity」→「ローカル履歴（試験的）」をオンにしてください";

export function resetPreviewLocalHistory() {
  enabled = false;
  trackedProjects = [];
  previewVisualSettings = { ...DEFAULT_PREVIEW_VISUAL_SETTINGS };
}

export function previewLocalHistoryDispatch(
  command: string,
  args: Record<string, unknown>,
  defaultRoot = "",
): { value: unknown } | null {
  const standardHistoryRoot = "C:\\preview\\local-history";
  const historyRoot = defaultRoot || standardHistoryRoot;
  switch (command) {
    case "local_history_status":
    case "local_history_set_enabled": {
      if (command === "local_history_set_enabled") enabled = Boolean(args.enabled);
      return {
        value: {
          supported: true,
          enabled,
          historyRoot,
          standardHistoryRoot,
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
    case "local_history_unity_extension": {
      if (!enabled) throw new Error(DISABLED_ERR);
      return {
        value: { enabled: true, status: "missing", version: null, supportsHistory: false, supportsVisuals: false, bundledVersion: extensionManifest.version } satisfies LocalHistoryUnityExtension,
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
          historyRoot: customRoot ?? historyRoot,
          estimatedBytes: 128 * 1024 * 1024,
          estimatedFiles: 420,
          destinationFreeBytes: 80 * 1024 * 1024 * 1024,
          unityRunning: false,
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
    case "local_history_cancel_export":
    case "local_history_move_store": {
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
    case "local_history_visual_list": {
      if (!enabled) throw new Error(DISABLED_ERR);
      const storePath = String(args.storePath ?? "");
      return {
        value: {
          storePath,
          storeId: null,
          avatars: [],
          items: [],
          selectedAvatarId: typeof args.avatarId === "string" ? args.avatarId : null,
          settings: { ...previewVisualSettings },
          storage: { ...EMPTY_PREVIEW_VISUAL_STORAGE },
          warnings: [],
        } satisfies VisualTimelineReply,
      };
    }
    case "local_history_visual_settings": {
      if (!enabled) throw new Error(DISABLED_ERR);
      const patch = args.patch && typeof args.patch === "object"
        ? (args.patch as Partial<VisualSettings> & {
            autoCaptureEnabled?: boolean;
            limitBytes?: number;
            maxFreezeMs?: number;
          })
        : null;
      if (patch) {
        previewVisualSettings = {
          ...previewVisualSettings,
          ...(typeof (patch.enabled ?? patch.autoCaptureEnabled) === "boolean"
            ? { enabled: Boolean(patch.enabled ?? patch.autoCaptureEnabled) }
            : {}),
          ...(typeof patch.captureInactiveAvatars === "boolean"
            ? { captureInactiveAvatars: patch.captureInactiveAvatars }
            : {}),
          ...(typeof patch.workingBackupLimit === "number" ? { workingBackupLimit: patch.workingBackupLimit } : {}),
          ...(typeof patch.debounceSeconds === "number" ? { debounceSeconds: patch.debounceSeconds } : {}),
          ...(typeof patch.minIntervalSeconds === "number"
            ? { minIntervalSeconds: patch.minIntervalSeconds }
            : {}),
          ...(patch.evalMode ? { evalMode: patch.evalMode } : {}),
          ...(typeof patch.warnBytes === "number" ? { warnBytes: patch.warnBytes } : {}),
          ...(typeof (patch.maxBytes ?? patch.limitBytes) === "number"
            ? { maxBytes: Number(patch.maxBytes ?? patch.limitBytes) }
            : {}),
          ...(typeof (patch.maxCaptureDurationMs ?? patch.maxFreezeMs) === "number"
            ? { maxCaptureDurationMs: Number(patch.maxCaptureDurationMs ?? patch.maxFreezeMs) }
            : {}),
          ...(typeof patch.keepProtectedAndStarred === "boolean"
            ? { keepProtectedAndStarred: patch.keepProtectedAndStarred }
            : {}),
        };
      }
      return { value: { ...previewVisualSettings } satisfies VisualSettings };
    }
    case "local_history_visual_storage": {
      if (!enabled) throw new Error(DISABLED_ERR);
      return { value: { ...EMPTY_PREVIEW_VISUAL_STORAGE } satisfies VisualStorageBreakdown };
    }
    case "local_history_visual_clear_cache": {
      if (!enabled) throw new Error(DISABLED_ERR);
      return {
        value: {
          removedThumbBytes: 0,
          removedMirrorBytes: 0,
          removedFiles: 0,
        } satisfies VisualCacheClearResult,
      };
    }
    case "local_history_visual_ensure_full_cache": {
      if (!enabled) throw new Error(DISABLED_ERR);
      return {
        value: {
          fullBodyPath: null,
          facePath: null,
          manualPath: null,
        },
      };
    }
    case "local_history_visual_compare":
    case "local_history_visual_set_star":
    case "local_history_visual_attach_photo":
    case "local_history_visual_update_avatar":
    case "local_history_visual_request_recapture": {
      if (!enabled) throw new Error(DISABLED_ERR);
      throw new Error("ブラウザ見本ではビジュアル履歴の実ファイル操作は実行できません");
    }
    default:
      return null;
  }
}
