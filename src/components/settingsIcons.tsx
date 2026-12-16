/**
 * 設定画面のカテゴリ一覧用アイコン。左サイドバー（`navIcons.tsx`）とジャンル列（`genreIcons.tsx`）と同じ 18px グリッド・線幅 1.5・
 * `currentColor` で描き、ホバー・選択中・ダークモードに追従する。装飾なので `aria-hidden`。
 */
import type { ReactNode } from "react";

export type SettingsIconName =
  | "general"
  | "library"
  | "booth"
  | "unity"
  | "security"
  | "aiAgent"
  | "knowledge"
  | "data";

const PATHS: Record<SettingsIconName, ReactNode> = {
  // スライダー：一般設定（起動と常駐・デザイン）
  general: (
    <>
      <path d="M3 5.2h12M3 12.8h12" />
      <circle cx="6.5" cy="5.2" r="1.8" />
      <circle cx="11.5" cy="12.8" r="1.8" />
    </>
  ),
  // フォルダ：ライブラリ
  library: (
    <path d="M2.2 4.6c0-.7.5-1.2 1.2-1.2h3.4l1.5 1.7h6.3c.7 0 1.2.5 1.2 1.2v7.3c0 .7-.5 1.2-1.2 1.2H3.4c-.7 0-1.2-.5-1.2-1.2z" />
  ),
  // 地球・ブラウザ：BOOTH
  booth: (
    <>
      <circle cx="9" cy="9" r="6.2" />
      <path d="M3 9h12M9 2.8a9 9 0 0 1 0 12.4M9 2.8a9 9 0 0 0 0 12.4" />
    </>
  ),
  // 立方体：Unity 連携
  unity: (
    <>
      <path d="M9 2.2 15 5.4v7.2L9 15.8 3 12.6V5.4z" />
      <path d="M3 5.4 9 8.6l6-3.2M9 8.6v7.2" />
    </>
  ),
  security: (
    <>
      <path d="M9 2 15 4.3v4.1c0 3.6-2.5 6.1-6 7.6-3.5-1.5-6-4-6-7.6V4.3z" />
      <path d="m6.3 8.8 1.8 1.8 3.6-3.8" />
    </>
  ),
  // ターミナルとコード：AI エージェント連携
  aiAgent: (
    <>
      <rect x="2.4" y="3.2" width="13.2" height="11.6" rx="2" />
      <path d="m5.5 6.8 2.4 2.2-2.4 2.2M9.5 11.2h3" />
    </>
  ),
  // 一覧と結び付け：対応表
  knowledge: (
    <>
      <path d="M3.2 4.8h11.6M3.2 9h11.6M3.2 13.2h7.4" />
    </>
  ),
  // 情報マーク：アプリ情報
  data: (
    <>
      <circle cx="9" cy="9" r="6.2" />
      <path d="M9 8.2v3.6M9 5.8h.01" />
    </>
  ),
};

export function SettingsIcon({ name }: { name: SettingsIconName }) {
  return (
    <svg className="nav-icon genre-icon" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" focusable="false">
      {PATHS[name]}
    </svg>
  );
}
