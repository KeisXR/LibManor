import { ASSET_GENRES, GENRE_FREE, GENRE_LABEL, GENRE_UNSET, WORLD_GENRES } from "./types";
import { genreHref } from "./genreBrowseUtils";
import { SETTINGS_NAV_ITEMS } from "./settingsNav";
import { isStore } from "./distribution";
import type { RightPanelKind } from "./rightPanel";

/**
 * 検索ページの「画面と設定」。サイドバーの項目、各画面の中の項目、ジャンル、設定の節と行を、
 * 移動先と一緒に手で並べた索引。設定画面は開くまで DOM が無いので、画面から読み取らずにここへ書く。
 * `target` の id は `test/search.test.mjs` がソースに実在するか確かめる。詳しくは docs/design/README.md の「検索」。
 */

/** その項目が画面に出る条件。満たさないときも結果には出し、注記を付けて `fallback` へ移る。 */
export type AppSearchRequirement = "builtinBrowser" | "extension" | "unityBridge" | "mcpEnabled";

export interface AppSearchEntry {
  /** 一意な鍵。 */
  key: string;
  title: string;
  /** どこにあるか。サイドバーの項目名から順に。 */
  path: readonly string[];
  /** 検索だけに使う別の言い方。説明文を丸ごと入れると、ありふれた語でも当たるので入れない。 */
  keywords?: readonly string[];
  href: string;
  /** 移ったあとに見せる要素の id。無ければページの先頭。 */
  target?: string;
  /** `target` が出ていないとき（条件を満たさない・まだ無い）に見せる親の id。 */
  fallback?: string;
  requires?: AppSearchRequirement;
  /** 右パネルのタブを開く項目（画面遷移ではなく右パネルを開く）。`RIGHT_PANEL_OPEN_EVENT` の `kind` に渡す。 */
  panelTab?: RightPanelKind;
}

/** 今の状態。分からないときは null（注記を出さない）。 */
export interface AppSearchContext {
  builtinBrowser: boolean;
  extension: boolean | null;
  unityBridge?: boolean | null;
  mcpEnabled?: boolean | null;
}

const SIDEBAR = "サイドバー";
const IMPORT = "インポート";
const PURCHASES = "購入履歴";
const LOG = "ログ";
const SETTINGS = "設定";
export const WINDOWS_AV_SCAN_LABEL = "Windows のセキュリティ製品による追加検査（AMSI）";

/** 設定の節の見出しと別の言い方。並びと id は `SETTINGS_NAV_ITEMS`。 */
const SETTINGS_SECTIONS: Record<string, { title: string; keywords: readonly string[] }> = {
  "settings-general": { title: "一般", keywords: ["起動と常駐", "デザイン", "見出し画像", "ヒーロー", "常駐", "自動起動"] },
  "settings-library": { title: "ライブラリ", keywords: ["ライブラリとダウンロード", "保存先", "自動整理", "リモート", "アセットの更新", "更新設定"] },
  "settings-booth": { title: "BOOTH の読み込み方", keywords: ["拡張機能", "内蔵ブラウザ", "両方", "読み込み方", "ペアリング", "拡張機能（推奨）", "内蔵ブラウザ（代替手段）", "両方（上級者向け）"] },
  "settings-unity": { title: "Unity", keywords: ["unitypackage", "Unityで開く", "エディタ拡張"] },
  "settings-security": { title: "セキュリティ", keywords: ["アセットの検査", "パッケージ検査", "セキュリティチェック"] },
  "settings-ai-agent": { title: "AI エージェント", keywords: ["MCP", "AI エージェント連携", "Claude Code", "Cursor", "権限"] },
  "settings-knowledge": { title: "対応表", keywords: ["対応表を編集", "同梱の対応表", "別名", "素体", "共通素体", "アバターを追加"] },
  "settings-data": { title: "アプリ情報", keywords: ["アプリ情報とデータ", "バージョン情報", "バージョン", "アップデート", "ライセンス", "使い方", "デバッグ", "メンテナンス"] },
};

function sectionTitle(id: string): string {
  return SETTINGS_SECTIONS[id]?.title ?? id;
}

function setting(
  section: string,
  key: string,
  title: string,
  keywords: readonly string[],
  extra: Partial<Pick<AppSearchEntry, "target" | "fallback" | "requires">> = {},
): AppSearchEntry {
  return {
    key: `setting:${key}`,
    title,
    path: [SETTINGS, sectionTitle(section)],
    keywords,
    href: "#/settings",
    target: extra.target ?? key,
    fallback: extra.fallback ?? section,
    ...(extra.requires ? { requires: extra.requires } : {}),
  };
}

const NAV_ENTRIES: AppSearchEntry[] = [
  { key: "nav:avatars", title: "アバター", path: [SIDEBAR], keywords: ["所持アバター", "アバター一覧"], href: "#/" },
  { key: "nav:assets", title: "アセット", path: [SIDEBAR], keywords: ["アセット一覧", "ジャンル"], href: "#/assets" },
  { key: "nav:worlds", title: "ワールド", path: [SIDEBAR], keywords: ["ワールド一覧", "ジャンル"], href: "#/worlds" },
  { key: "nav:sets", title: "マイセット", path: [SIDEBAR], keywords: ["セット", "セット一覧", "改変セット", "汎用セット", "派生フォルダ"], href: "#/sets" },
  { key: "nav:projects", title: "プロジェクト", path: [SIDEBAR], keywords: ["Unity", "ALCOM", "VCC", "Unity プロジェクト", "プロジェクトを開く"], href: "#/projects" },
  { key: "nav:local-history", title: "改変履歴", path: [SIDEBAR], keywords: ["ローカル履歴", "履歴", "タイムライン", "2時点比較", "アルバム", "バックアップ", "バックアップ先を変更", "履歴を移動", "保存先", "復元", "自動撮影"], href: "#/local-history" },
  { key: "nav:purchases", title: PURCHASES, path: [SIDEBAR], keywords: ["注文", "買った"], href: "#/purchases" },
  { key: "nav:log", title: LOG, path: [SIDEBAR], keywords: ["記録", "分類記録", "アセット更新記録"], href: "#/classification-log" },
  { key: "nav:import", title: IMPORT, path: [SIDEBAR], keywords: ["読み込み", "取り込み"], href: "#/import" },
  { key: "nav:settings", title: SETTINGS, path: [SIDEBAR], keywords: ["環境設定", "オプション"], href: "#/settings" },
];

const PAGE_ENTRIES: AppSearchEntry[] = [
  { key: "panel:files", title: "ファイル（右パネル）", path: ["右パネル"], keywords: ["ファイルブラウザ", "ファイルタブ", "zip", "フォルダ", "ローカルのファイルを見る", "手元のファイルを見る"], href: "#/", panelTab: "files" },
  { key: "panel:sets", title: "セット（右パネル）", path: ["右パネル"], keywords: ["マイセット", "セットタブ", "改変セット"], href: "#/sets", panelTab: "sets" },
  { key: "import:booth", title: "BOOTH からの取得", path: [IMPORT], keywords: ["1. BOOTH から読み込む", "BOOTH の更新", "BOOTH", "読み込み", "取り込み", "受信", "新しい商品"], href: "#/import", target: "import-booth" },
  { key: "import:walk", title: "新しい商品を取り込む・すべて再取得", path: [IMPORT, "BOOTH からの取得"], keywords: ["ライブラリ全取得", "全取得", "商品情報を取得", "ギフト", "無料ダウンロード", "新着", "差分"], href: "#/import", target: "import-library-walk", fallback: "import-booth" },
  { key: "import:browser", title: "内蔵ブラウザを開く", path: [IMPORT, "BOOTH からの取得"], keywords: ["ブラウザを開く", "ライブラリを開く", "ログイン"], href: "#/import", target: "import-builtin-browser", fallback: "import-booth", requires: "builtinBrowser" },
  { key: "import:asset-updates", title: "持っているアセットの更新を確認", path: [IMPORT, "BOOTH からの取得"], keywords: ["アセットの更新", "更新確認", "新版", "更新チェック"], href: "#/import", target: "import-asset-updates", fallback: "import-booth" },
  { key: "import:free", title: "無料 URL を追加", path: [IMPORT, "BOOTH からの取得"], keywords: ["ライブラリにない無料商品を追加", "無料商品", "URL"], href: "#/import", target: "import-free-product", fallback: "import-booth" },
  { key: "import:files", title: "PC のファイルを紐づける", path: [IMPORT], keywords: ["3. 手元のファイル", "PC のファイルを結び付ける", "結び付ける", "フォルダを調べる", "スキャン", "照合", "商品未設定のファイル"], href: "#/import", target: "import-existing-files" },
  { key: "import:existing", title: "別のフォルダから取り込む", path: [IMPORT, "PC のファイルを紐づける"], keywords: ["ダウンロード済みファイルを登録", "取り込み元を選ぶ", "Downloads", "zip", "unitypackage"], href: "#/import", target: "import-register-existing", fallback: "import-existing-files" },
  { key: "import:unlinked", title: "商品未設定のファイル", path: [IMPORT, "PC のファイルを紐づける"], keywords: ["未紐づけ", "未紐付け", "未設定ファイル", "紐づける", "結び付ける"], href: "#/import", target: "import-unlinked-files", fallback: "import-existing-files" },
  { key: "import:classification", title: "分類", path: [IMPORT], keywords: ["2. 分類", "未分類を分類", "まとめて分類", "古い分類", "再分類", "中止", "中断"], href: "#/import", target: "import-classification" },
  { key: "import:exclusions", title: "商品を管理・除外", path: [IMPORT, "管理・詳細"], keywords: ["商品の管理", "除外", "除外を解除", "非表示", "未分類の商品"], href: "#/import", target: "import-exclusions", fallback: "import-manage" },
  { key: "import:reclassify", title: "すべて再分類", path: [IMPORT, "管理・詳細"], keywords: ["再分類", "分類し直す"], href: "#/import", target: "import-reclassify-all", fallback: "import-other" },
  { key: "import:json", title: "JSON ファイルから読み込む", path: [IMPORT, "管理・詳細"], keywords: ["JSON", "書き出したファイル"], href: "#/import", target: "import-json", fallback: "import-other" },
  { key: "import:thumbnails", title: "サムネイルを保存", path: [IMPORT, "管理・詳細"], keywords: ["サムネイル", "キャッシュ", "画像保存"], href: "#/import", target: "import-thumbnails", fallback: "import-other" },
  { key: "import:pairing", title: "ペアリングコード（インポート）", path: [IMPORT, "管理・詳細"], keywords: ["ペアリング", "拡張機能", "コードをコピー"], href: "#/import", target: "import-pairing-code", fallback: "import-other", requires: "extension" },
  { key: "import:extension", title: "拡張機能の使い方・受信履歴", path: [IMPORT, "管理・詳細"], keywords: ["拡張機能", "Chrome", "Edge", "受信履歴"], href: "#/import", target: "import-extension-help", fallback: "import-other", requires: "extension" },

  { key: "purchases:history", title: "履歴", path: [PURCHASES], keywords: ["注文一覧", "購入履歴"], href: "#/purchases" },
  { key: "purchases:summary", title: "アバター別", path: [PURCHASES], keywords: ["集計", "アバターごと", "購入履歴"], href: "#/purchases/summary" },
  { key: "purchases:read", title: "購入履歴を読み込む", path: [PURCHASES], keywords: ["注文の詳細"], href: "#/purchases", target: "purchase-read" },
  { key: "purchases:prices", title: "金額を表示", path: [PURCHASES], keywords: ["価格", "代金"], href: "#/purchases", target: "purchase-show-prices" },
  { key: "purchases:search", title: "購入履歴の検索と絞り込み", path: [PURCHASES, "履歴"], keywords: ["注文番号", "ラベル", "年"], href: "#/purchases", target: "purchase-search" },
  { key: "purchases:labels", title: "ラベルを管理", path: [PURCHASES, "履歴"], keywords: ["ラベル", "ギフト", "贈ったギフト", "ギフト（贈った）"], href: "#/purchases", target: "purchase-labels" },

  { key: "log:classification", title: "分類記録", path: [LOG], keywords: ["分類の履歴", "元に戻す", "Undo"], href: "#/classification-log" },
  { key: "log:unresolved", title: "未収録の名前", path: [LOG, "分類記録"], keywords: ["対応表に無い名前", "Issue"], href: "#/classification-log", target: "classification-unresolved" },
  { key: "log:asset-update", title: "アセット更新", path: [LOG], keywords: ["アセット更新記録", "更新の履歴"], href: "#/asset-update-log" },
  { key: "log:asset-pending", title: "未確認の更新", path: [LOG, "アセット更新"], keywords: ["確認済みにする", "更新あり"], href: "#/asset-update-log", target: "asset-update-pending", fallback: "asset-update-history" },
  { key: "log:asset-history", title: "検出履歴", path: [LOG, "アセット更新"], keywords: ["更新の履歴"], href: "#/asset-update-log", target: "asset-update-history" },
];

function genreEntries(kind: "asset" | "world"): AppSearchEntry[] {
  const base = kind === "asset" ? "#/assets" : "#/worlds";
  const page = kind === "asset" ? "アセット" : "ワールド";
  const genres: readonly string[] = kind === "asset" ? ASSET_GENRES : WORLD_GENRES;
  return [...genres, GENRE_FREE, GENRE_UNSET].map((genre) => ({
    key: `genre:${kind}:${genre}`,
    title: GENRE_LABEL[genre] ?? genre,
    path: [page, "ジャンル"],
    href: genreHref(base, genre),
  }));
}

const SETTING_ENTRIES: AppSearchEntry[] = [
  ...SETTINGS_NAV_ITEMS.map(({ id, label }) => ({
    key: `setting-section:${id}`,
    title: sectionTitle(id),
    path: [SETTINGS],
    keywords: [label, ...(SETTINGS_SECTIONS[id]?.keywords ?? [])],
    href: "#/settings",
    target: id,
  })),
  setting("settings-general", "settings-startup", "起動と常駐", ["バックグラウンド", "常駐", "トレイ", "自動起動"]),
  setting("settings-general", "settings-background", "バックグラウンドで動作", ["常駐", "トレイ", "メニューバー", "閉じても動かす", "起動と常駐"]),
  setting("settings-general", "settings-launch-at-login", "ログイン時に起動", ["自動起動", "スタートアップ", "起動と常駐"]),
  setting("settings-general", "settings-design", "デザイン", ["見た目", "見出し画像", "ヒーロー"]),
  setting("settings-general", "settings-adult-images", "年齢制限のある商品の画像を表示する", ["R-18", "R18", "成人向け", "サムネイル", "プレビュー", "デザイン"]),
  setting("settings-general", "settings-avatar-hero", "アバター詳細の見出し画像", ["ヒーロー", "ヒーロー画像", "見出し", "画像なし", "旧デザイン", "デザイン"]),
  setting("settings-library", "settings-library-folder", "ライブラリのフォルダ", ["保存先", "移動先", "スキャン", "ライブラリとダウンロード"]),
  setting("settings-library", "settings-remote-library", "リモートライブラリ", ["ネットワークドライブ", "NAS", "共有フォルダ"]),
  setting("settings-library", "settings-remote-auto-sync", "リモートへ自動同期", ["同期", "自動コピー", "Nextcloud"]),
  setting("settings-library", "settings-remote-about", "リモートライブラリについて", ["同期", "競合"]),
  setting("settings-library", "settings-route-downloads", "ダウンロードを自動整理", ["自動整理", "振り分け", "ダウンロードフォルダ"]),
  setting("settings-library", "settings-route-about", "自動整理について詳しく", ["自動整理"]),
  setting("settings-library", "settings-asset-updates", "アセットの更新", ["更新確認", "アセットの更新設定", "更新設定"]),
  setting("settings-library", "settings-asset-updates-all", "全商品をまとめて確認対象にする", ["更新確認", "確認対象", "アセットの更新"]),
  setting("settings-library", "settings-asset-updates-auto", "1日1回の自動確認", ["自動確認", "更新確認", "アセットの更新"]),
  setting("settings-library", "settings-asset-updates-add", "確認対象に追加", ["更新確認", "商品を選択", "アセットの更新"]),
  setting("settings-library", "settings-asset-updates-check", "今すぐ確認", ["更新確認", "アセットの更新"]),
  setting("settings-unity", "settings-unity-editor", "既定の Unity", ["Unity のバージョン", "エディタ", "Unityで開く"]),
  setting("settings-unity", "settings-unity-detect", "Unity を探す", ["Unity Hub", "参照", "検出"]),
  setting("settings-unity", "settings-unity-bridge", "Unity の中から使う", ["エディタ拡張", "Tools", "ALCOM", "ユーザーパッケージ"]),
  setting("settings-unity", "settings-unity-bridge-folder", "エディタ拡張のフォルダ", ["ALCOM", "ユーザーパッケージ", "Unity 拡張", "フォルダを表示"], { requires: "unityBridge", fallback: "settings-unity-bridge" }),
  setting("settings-unity", "settings-unity-bridge-auto-thumb", "アップロード時にサムネイルを自動取得", ["サムネイル", "サムネ", "エディタ拡張", "アップロード", "プロジェクト"], { requires: "unityBridge", fallback: "settings-unity-bridge" }),
  setting("settings-unity", "settings-unity-bridge-code", "Unity 接続用のコード", ["接続用のコード", "作り直す", "トークン", "Unity 拡張"], { requires: "unityBridge", fallback: "settings-unity-bridge" }),
  setting("settings-unity", "settings-unity-bridge-about", "Unity ウィンドウでできること", ["Unity の窓でできること", "エディタ拡張", "サムネイルを撮影", "サムネを撮影", "Tools"], { requires: "unityBridge", fallback: "settings-unity-bridge" }),
  setting("settings-unity", "settings-unity-project-sync", "プロジェクト同期", ["同期", "Git", "Git LFS", "Forgejo", "試験的", "ペアリングコード", "合言葉", "接続の文字列", "接続文字列"]),
  setting("settings-unity", "settings-unity-local-history", "改変履歴", ["ローカル履歴", "履歴", "バックアップ", "復元", "救出", "独立救出", "復旧", "自動撮影", "保存先", "移動", "容量", "キャッシュ", "スナップショット", "試験的"]),
  setting("settings-unity", "settings-unity-history-root", "改変履歴のバックアップ先", ["既定のバックアップ先", "保存先", "全プロジェクト", "共通", "標準", "変更", "一括移動", "まとめて移動"], { fallback: "settings-unity-local-history" }),
  setting("settings-security", "settings-security-inspection", "アセットの事前検査", ["Unity", "静的検査", "静的解析", "スクリプト", "DLL"]),
  ...(typeof navigator !== "undefined" && navigator.userAgent?.includes("Windows")
    ? [setting("settings-security", "settings-unity-av-scan", WINDOWS_AV_SCAN_LABEL, ["Microsoft Defender", "マルウェア", "ウイルス", "スキャン"])]
    : []),
  setting("settings-security", "settings-security-confirmation", "インポート時の確認レベル", ["Unity", "厳格", "標準", "最小限", "警告"]),
  setting("settings-security", "settings-security-prefetch", "バックグラウンドでの先読み", ["検査記録", "キャッシュ", "再検査", "比較"]),
  setting("settings-ai-agent", "settings-ai-agent-enable", "AI エージェント連携", ["MCP", "Claude Code", "Cursor", "エージェント"]),
  setting("settings-ai-agent", "settings-ai-agent-permissions", "AI エージェントの権限", ["MCP", "権限", "許可", "制限"], { requires: "mcpEnabled", fallback: "settings-ai-agent" }),
  setting("settings-ai-agent", "settings-ai-agent-clients", "AI エージェントへの登録", ["MCP の設定", "SKILL", "Codex", "Claude Desktop", "Gemini", "Copilot"], { requires: "mcpEnabled", fallback: "settings-ai-agent" }),
  setting("settings-ai-agent", "settings-ai-agent-config", "AI エージェント接続用のコード", ["MCP", "接続用のコード", "作り直す", "トークン"], { requires: "mcpEnabled", fallback: "settings-ai-agent" }),
  setting("settings-ai-agent", "settings-ai-agent-about", "AI エージェントに渡すもの", ["MCP", "プライバシー", "渡す範囲"], { requires: "mcpEnabled", fallback: "settings-ai-agent" }),
  { key: "agent-perm:page", title: "AI エージェントの権限を管理", path: [SETTINGS, "AI エージェント", "AI エージェントの権限"], keywords: ["MCP", "権限管理", "許可", "制限"], href: "#/settings/agent-permissions" },
  { key: "agent-perm:library", title: "ライブラリの閲覧（AI エージェント）", path: [SETTINGS, "AI エージェントの権限"], keywords: ["MCP", "検索", "アバター", "search_library"], href: "#/settings/agent-permissions", target: "agent-perm-library", fallback: "agent-perm-read" },
  { key: "agent-perm:files", title: "ローカルファイル・パスの閲覧（AI エージェント）", path: [SETTINGS, "AI エージェントの権限"], keywords: ["MCP", "パス", "product_files", "手元ファイル・パスの閲覧", "手元"], href: "#/settings/agent-permissions", target: "agent-perm-files", fallback: "agent-perm-read" },
  { key: "agent-perm:unity-project", title: "Unity プロジェクト情報の閲覧（AI エージェント）", path: [SETTINGS, "AI エージェントの権限"], keywords: ["MCP", "unity_project", "導入済み"], href: "#/settings/agent-permissions", target: "agent-perm-unity-project", fallback: "agent-perm-read" },
  { key: "agent-perm:download", title: "BOOTH からのダウンロード（AI エージェント）", path: [SETTINGS, "AI エージェントの権限"], keywords: ["MCP", "download_file", "自動ダウンロード", "確認なし"], href: "#/settings/agent-permissions", target: "agent-perm-download", fallback: "agent-perm-actions" },
  { key: "agent-perm:unity-import", title: "Unity へのインポート（AI エージェント）", path: [SETTINGS, "AI エージェントの権限"], keywords: ["MCP", "import_to_unity", "取り込み", "Unityで開く"], href: "#/settings/agent-permissions", target: "agent-perm-unity-import", fallback: "agent-perm-actions" },
  { key: "agent-perm:adult", title: "R-18 の商品を含める（AI エージェント）", path: [SETTINGS, "AI エージェントの権限"], keywords: ["MCP", "R18", "年齢制限", "成人向け"], href: "#/settings/agent-permissions", target: "agent-perm-adult", fallback: "agent-perm-scope" },
  { key: "agent-perm:presets", title: "まとめて変更（AI エージェントの権限）", path: [SETTINGS, "AI エージェントの権限"], keywords: ["MCP", "既定に戻す", "すべて制限する", "プリセット"], href: "#/settings/agent-permissions", target: "agent-perm-presets", fallback: "agent-perm-scope" },
  { key: "agent-perm:about", title: "常に渡さないもの（AI エージェントの権限）", path: [SETTINGS, "AI エージェントの権限"], keywords: ["MCP", "プライバシー", "除外", "購入金額"], href: "#/settings/agent-permissions", target: "agent-perm-about", fallback: "agent-perm-scope" },
  setting("settings-booth", "settings-extension-pairing", "ペアリングコード", ["拡張機能をつなぐ", "Chrome Web Store", "Chrome ウェブストア", "Edge", "手動インストール", "同梱版", "接続できない", "コードをコピー", "コードを作り直す"], { requires: "extension" }),
  setting("settings-booth", "settings-booth-interval", "BOOTH へのアクセス速度", ["アクセス間隔", "間隔", "速度", "ライブラリ全取得", "速さ"], { requires: "builtinBrowser" }),
  setting("settings-booth", "settings-browser-troubleshooting", "内蔵ブラウザのトラブルシューティング", ["診断情報", "ログ"], { requires: "builtinBrowser" }),
  setting("settings-booth", "settings-booth-link-target", "商品ページを開くブラウザ", ["リンク", "既定のブラウザ", "内蔵ブラウザ"], { requires: "builtinBrowser" }),
  setting("settings-booth", "settings-force-dark", "強制ダークモード", ["ダーク", "ダークテーマ", "暗い", "反転"], { requires: "builtinBrowser" }),
  setting("settings-booth", "settings-force-dark-about", "強制ダークモードについて", ["ダーク"], { requires: "builtinBrowser" }),
  setting("settings-booth", "settings-auto-register", "取得したアセットの自動登録", ["自動登録", "購入完了", "ダウンロード完了"], { requires: "builtinBrowser" }),
  setting("settings-booth", "settings-booth-accounts", "BOOTH アカウント", ["複数アカウント", "アカウント追加", "既定のアカウント", "色分け", "サブアカウント"], { requires: "builtinBrowser" }),
  setting("settings-booth", "settings-clear-browser-data", "内蔵ブラウザの閲覧データを削除", ["ログアウト", "Cookie", "閲覧データ"], { requires: "builtinBrowser" }),
  setting("settings-knowledge", "settings-catalog", "同梱の対応表", ["対応表を更新", "出典", "利用規約", "アプリ情報とデータ"]),
  setting("settings-data", "settings-help", "使い方", ["使い方ガイド", "ヘルプ", "セットアップを再表示", "初回セットアップ", "アプリ情報とデータ"]),
  setting("settings-data", "settings-version", "バージョン", ["版", "拡張機能のバージョン", "バージョン情報", "アプリ情報とデータ"]),
  setting("settings-data", "settings-license", "ライセンス", ["ソースコード", "MPL", "第三者のライセンス", "GitHub"]),
  ...(isStore() ? [] : [setting("settings-data", "settings-check-update-on-startup", "起動時にアップデートを確認", ["アップデート", "更新"])]),
  setting("settings-data", "settings-app-update", "アプリの更新", isStore() ? ["アップデート", "Microsoft Store"] : ["アップデート", "更新を確認", "再起動して更新"]),
  setting("settings-data", "settings-privacy", "プライバシー", ["送信", "個人情報"]),
  setting("settings-data", "settings-debug", "デバッグ・メンテナンス", ["デバッグ", "メンテナンス", "分類改善"]),
  setting("settings-data", "settings-classification-feedback", "分類改善用データ", ["JSON", "書き出し", "その他", "未分類", "デバッグ"], { fallback: "settings-debug" }),
  setting("settings-data", "settings-maintenance", "メンテナンス", ["初期データを追加", "対応表を再適用", "デバッグ"], { fallback: "settings-debug" }),
];

/** 並びは同じ重みのときの順。ジャンルは「その他」「ツール」のようなありふれた名前が多いので最後にする。 */
export const APP_SEARCH_ENTRIES: readonly AppSearchEntry[] = [
  ...NAV_ENTRIES,
  ...PAGE_ENTRIES,
  ...SETTING_ENTRIES,
  ...genreEntries("asset"),
  ...genreEntries("world"),
];

/**
 * 画面と設定の照合用にそろえる。NFKC（全角英数・半角カナ）と大文字小文字に加え、
 * ひらがなをカタカナに寄せる（「だーく」で「ダーク」を探せる）。
 */
export function foldAppSearchText(text: string): string {
  return text
    .normalize("NFKC")
    .toLocaleLowerCase("ja")
    .replace(/[ぁ-ゖ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0x60));
}

function appTokens(query: string): string[] {
  return foldAppSearchText(query).trim().split(/\s+/).filter((token) => token.length > 0);
}

/**
 * ライブラリの検索と同じく、空白で区切った語をすべて含む項目（AND）。題が検索語とちょうど同じもの、
 * 題に含まれる語の多いものの順に先へ出し、同じなら索引の並び（サイドバー → 画面 → 設定 → ジャンル）のまま返す。
 * 空の検索語は何も返さない。
 */
export function filterAppEntries(entries: readonly AppSearchEntry[], query: string): AppSearchEntry[] {
  const tokens = appTokens(query);
  if (tokens.length === 0) return [];
  const hits: { entry: AppSearchEntry; score: number; order: number }[] = [];
  entries.forEach((entry, order) => {
    const haystack = foldAppSearchText([entry.title, ...entry.path, ...(entry.keywords ?? [])].join("\n"));
    if (!tokens.every((token) => haystack.includes(token))) return;
    const title = foldAppSearchText(entry.title);
    const exact = title === tokens.join(" ") ? tokens.length + 1 : 0;
    hits.push({ entry, score: exact || tokens.filter((token) => title.includes(token)).length, order });
  });
  return hits.sort((a, b) => b.score - a.score || a.order - b.order).map((hit) => hit.entry);
}

/** 今の状態ではその項目が画面に出ないときの注記。出るとき、または分からないときは null。 */
export function appEntryNote(entry: AppSearchEntry, context: AppSearchContext): string | null {
  if (entry.requires === "builtinBrowser" && !context.builtinBrowser) return "内蔵ブラウザを有効にすると表示されます";
  if (entry.requires === "extension" && context.extension === false) return "読み込み方で拡張機能を選ぶと表示されます";
  if (entry.requires === "unityBridge" && context.unityBridge === false) return "「Unity の中から使う」をオンにすると表示されます";
  if (entry.requires === "mcpEnabled" && context.mcpEnabled === false) return "「AI エージェント連携」をオンにすると表示されます";
  return null;
}

/** 移る先の要素。画面に出ない項目は親（`fallback`）へ。 */
export function appEntryTargets(entry: AppSearchEntry, context: AppSearchContext): { target?: string; fallback?: string } {
  if (appEntryNote(entry, context)) return { target: entry.fallback };
  return { target: entry.target, fallback: entry.fallback };
}
