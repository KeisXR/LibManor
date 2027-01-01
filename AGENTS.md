# AGENTS.md

LibManor を変更するときは、このファイルを先に読む。ここには**壊してはいけない境界条件・安全上の契約・非目標**だけを簡潔に置き、UI の配置・操作フロー・デザイン値・過去の経緯は `docs/` を正本とする。

## ドキュメントの参照先

画面の詳細や機能仕様を変更するときは該当する `docs/` を読み、このファイルに実装の細部を重ねて書かない。

- 開発・テスト・計測: [開発ガイド](docs/development.md) / [検証記録](docs/verification.md)
- デザイン・トークン・動き・用語: [デザインガイド](docs/design/README.md)（`src/styles.css` 変更時は `docs/design/tokens.css` も揃える。画面・エラー・通知の日本語は [画面の言葉と用語ガイドライン](docs/design/README.md#画面の言葉と用語ガイドライン) に従う）
- ブラウザ・右パネル・拡張: [内蔵ブラウザ](docs/builtin-browser.md) / [右パネル](docs/right-panel.md) / [拡張の仕様](docs/browser-extension.md) / [通信の復旧](docs/communication-recovery.md)。拡張連携の設計・レビューでは [UX の確認項目](docs/extension-ux-review.md) を参照し、関連する取りこぼしや操作の行き止まりを先に指摘する。
- 購入・分類・更新・マイセット: [購入履歴](docs/purchase-history.md) / [購入した対応版](docs/purchased-editions.md) / [分類記録](docs/classification-log.md) / [アセット更新記録](docs/asset-update-log.md) / [マイセット](docs/asset-sets.md) / [アバターからマイセット作成](docs/avatar-to-set.md)
- Unity・セキュリティ・MCP・配布: [Unity プロジェクト連携](docs/unity-projects.md) / [アセットの事前検査](docs/asset-security.md) / [AI エージェント連携](docs/mcp.md) / [エージェントの設定](docs/agent-setup.md) / [配布とアプリ内更新](docs/updater.md) / [Microsoft Store 配布](docs/msstore.md) / [Linux でのビルド](docs/linux.md)
- 既定オフの試験的機能: [プロジェクト同期](docs/project-sync.md)（同期エンジン vcc-git-sync を使う） / [改変履歴の修復と救出](docs/local-history-recovery.md)（ローカルの改変履歴・自動バックアップ）

## プロダクトと非目標

持っている VRChat / BOOTH のアバターと対応アセット（衣装・髪・ギミック・ワールド等）をローカルで整理・閲覧するデスクトップアプリ。現行の製品名は LibManor、識別子は `app.libmanor.desktop`、UI は日本語、ライセンスは MPL-2.0（`LICENSE` と `THIRD_PARTY_NOTICES.md` を同梱）。

**続けて作らないもの（非目標）:**

- BOOTH 商品の購入代行、一括または無人の自動ダウンロード
- Unity プロジェクトへの自動配置（「Unityで開く」は選んだパッケージを Import 画面に渡すところまで）
- クラウド同期（ファイル共有はローカルフォルダ管理と手動・片方向リモートコピーのみ）
- Linux AppImage の公式配布・更新（セルフビルドは [Linux でのビルド](docs/linux.md) を参照。公式配布は Windows x64 と Apple Silicon Mac のみ）
- ALCOM / VCC の領分（Unity プロジェクト作成、VPM パッケージの追加・更新、バックアップ・移行）
- アプリ内への複数 AI エージェント組み込み、および言語モデル（ローカル・クラウド問わず）による商品分類
- 一次情報（作者の明記）に基づかない共通素体の推測グループ化

例外として、既定オフの試験的機能「プロジェクト同期」（利用者が自分で用意したサーバーとの間の同期。[プロジェクト同期](docs/project-sync.md)）と「改変履歴」（ローカルでのプロジェクト自動バックアップ・見た目比較・復元。[改変履歴の修復と救出](docs/local-history-recovery.md)）は、上の「クラウド同期」および「ALCOM / VCC の領分」の明示した例外とする。

## セキュリティ・外部通信・データの境界

- **認証情報とセッション分離**: BOOTH のパスワードは取得・保存しない。内蔵ブラウザのログイン状態はメイン画面とは別の専用 WebView データストアに分離し、外部ページ（`booth-tab-N`）には Tauri capability もカメラ・マイク等の権限も与えない。
- **Cookie の利用範囲**: 内蔵ブラウザの Cookie を Rust 側で読むのは、利用者が明示的に 1 件の「ダウンロード」を実行した最初の `https://booth.pm/downloadables/{番号}` 要求だけに限定し、リダイレクト先へ再送しない。公開の商品 JSON・サムネイル・プレビュー取得には Cookie も `adult` クッキーも送らない。拡張は Cookie の値を読まず、アプリにも送らない。ログイン状態を使う取得（`credentials: "include"`）は、利用者が始めた購入ライブラリ・購入履歴・注文詳細の読み込み（`walker.js`）だけに限り、それ以外の取得は `credentials: "omit"` にする。`chrome.storage.local` は `TRUSTED_CONTEXTS` のみに制限する。
- **WebView の公開範囲と CSP**: `tauri.conf.json` の asset scope は、画面が画像を読む `$APPDATA/thumbs/**`・`$APPDATA/previews/**`・`$APPDATA/hero_images/**`・`$APPDATA/project_thumbs/**`・`$APPDATA/local_history_visual_cache/**` だけにする（外部ページタブにも asset プロトコルが登録されるため、広げると `library.sqlite` 等が読まれる）。メイン画面と操作バーの CSP（インラインスクリプト・`eval` 禁止、画像は自身・asset・`booth.pm` / `pximg.net` のみ）と `src/media.ts` の `remoteImageUrl` は同じ範囲を保つ。
- **ローカル HTTP 受信口（`127.0.0.1:17321`）**: ループバックのみで待ち受ける。拡張向けルートは `chrome-extension://` Origin 検証・固定（同梱版 `ljogdbanapchdibbojckfaifjceffigj` と Chrome Web Store 版 `gngehcinnoepbclfdenmnicbdbhpchol` は固定先が異なっても許可）と Bearer 認証を必須とし、Bearer は `POST /pair` で渡す 128 ビットの接続鍵（設定 `extension_key`。ペアリングコードの作り直しで消し、画面・記録・診断に出さない）か、古い拡張のためのペアリングコード（`extension_token`）とする。拡張は接続鍵を送る前に `POST /extension/hello` で受信口に `HMAC-SHA256(接続鍵, "vrclibman-extension-server-proof-v1" || nonce)` を返させて確かめ、一度鍵を受け取ったあとはペアリングコードを送らない（コードを Bearer に送るのは、まだ鍵を受け取っていない間に `/pair` が 404 の古いアプリだけ）。`/mcp/` と `/unity/*` は `Origin` ヘッダのある要求をすべて 403 で拒否し、それぞれ独立したトークンの Bearer 認証と有効化設定を通す。`--mcp` と Unity エディタ拡張は、Bearer を送る前に `POST /mcp/hello`・`/unity/hello` で受信口に `HMAC-SHA256(トークン, 面ごとのラベル || クライアントの nonce)` を返させて確かめ、合わなければトークンを送らない（hello はトークン・鍵を受け取りも返しもせず、Origin の条件・有効化設定・本文上限を他のルートと共有し、失敗回数の締め出しには数えない。40 ビットのペアリングコードそのものには hello を作らない）。
- **ファイル操作と OS 保護**: ライブラリへの配置・コピーは既存ファイルを上書きしない操作で行い、ステージング検査では所定ディレクトリ外・`..`・シンボリックリンクを拒否する。Windows で取得・移動するファイルには `Zone.Identifier`（`ZoneId=3`）を付与・継承する。手元ファイルを開く `open_local_path` は登録済みパスに限定し、実行可能形式は直接起動せず保存先フォルダの表示に留める。
- **プライバシーとアクセス負荷**: 分類は端末内の規則だけで行い、商品情報を外部へ送らない。診断ログ・分類改善用 JSON にトークン、Cookie、ローカルパス、R-18 本文、クエリを含めない。BOOTH へのページ巡回・公開 JSON 取得は並列化せず、設定された間隔と 429 / 503 の停止規則を守る。

## アーキテクチャと実装の契約

- **責務の分離**: フロントエンド（React + TypeScript）、ブラウザ拡張、Unity エディタ拡張（C#）は表示と操作の薄い層に留め、インポート・正規化・名前解決・分類・ファイル突合・Unity 導入判定・SQLite 操作の業務規則は Rust に一元化する（`npm run dev` 用の `src/preview/` はブラウザ確認用の見本であり、実機検証の代替にはしない）。
- **データベースとスキーマ移行**: アプリデータは `library.sqlite`（`rusqlite` bundled、`tauri-plugin-sql` 不使用）、再生成可能な Unity パッケージ索引はローカルデータの `unity-index.sqlite` に分離する。`library.sqlite` の構造を変えるときは必ず新しいマイグレーションを足して `db::SCHEMA_VERSION`（現在 19）を同じ番号に上げる（`SCHEMA` 定数の書き換えだけでは既存 DB に反映されない）。`db` モジュールは `src-tauri/src/db/` 配下に分野別分割を維持し、変更系は `&mut Connection`、起動時の初期投入（`finish_open`）は 1 トランザクションで行う。
- **非同期・ロック・WebView2 の制約**: DB の `MutexGuard` を `.await` の間や重い I/O・ウィンドウ生成中に保持しない。DB を読むだけのコマンドは `#[tauri::command(async)]` にして UI スレッドの停止を防ぐ。Windows の WebView2 は同期 IPC コールバック内でウィンドウを作ると応答不能になるため、ブラウザ窓の生成・操作は非同期コマンドから UI スレッドへディスパッチする。ネイティブ子 WebView は HTML より前面に描かれるため、メニューやダイアログが重なる間は矩形判定（`BROWSER_PANEL_COVER_SELECTORS`）で隠す。
- **設定・確認・進捗・エラー文言**: 設定変更は `update_settings` で変更分だけを直列送信（`inSettingsOrder`）する。確認ダイアログは `window.confirm` を直接呼ばず `src/confirm.ts` の `confirmAction` を `await` する（Tauri 環境で Promise 化されるため）。長時間ジョブの進捗は `ProgressGuard` で終了まで保証し、件数（`current / total`）を含める。画面テキスト・通知・エラー文言は [画面の言葉と用語ガイドライン](docs/design/README.md#画面の言葉と用語ガイドライン) に沿って、定着したカタカナ・漢字語を使った自然な日本語で返す（過度な和語言い換えや設計書・内部用語の直出しをしない）。
- **Unity 連携の安全境界**: プロジェクトフォルダには原則書き込まない（利用者操作による `Packages/manifest.json` への同梱エディタ拡張参照追加のみ例外）。プロジェクト起動は `ProjectVersion.txt` と完全一致する版の Unity のみで行う（意図しないプロジェクト変換を防ぐため）。導入済み判定は GUID（単体ファイル zip は名前＋サイズ）の一致に基づき、渡した履歴だけで導入済みにしない。
- **同梱物のバージョン一致**: 拡張の版はアプリの版と同じ番号にし、同梱の Unity パッケージ（`app.vrclibman.unity`）も含めて `scripts/check-release-version.mjs` で一致を保つ。外部ネットワークから別版の拡張を取得しない。`release.yml` と `finalize-updater.yml` の Action は GitHub 公式の `actions/*` を含めてコミット SHA で固定し、checkout は認証情報を残さない。

## 分類・知識の基本原則

- 分類順序は「公開終了判定 → 所持確定済みの本体 → BOOTH カテゴリ・タグ（`booth_category.rs`）→ タイトル・説明・ファイル名の規則（`classifier.rs` / `compat.rs`）→ バッチ末の再解決」とし、手動ロック（`category_locked` / `genre_locked` / `links_locked`）された項目は自動分類や再インポートで上書きしない。
- 共通素体（`base_bodies`）は作者の一次情報で明記された関係だけを結び、髪は共通素体対応を継承しない。同梱シード（`src-tauri/knowledge/seed.json`）を更新するときは `revision` を上げ、利用者が削除した行を勝手に復活させない。

## 検証と変更時のルール

- 通常の開発・検証・ビルドは **LibManor**（`src-tauri/tauri.conf.json`）を使う。旧版 VRCLibMan・中継版・Preview はその版や移行を検証するときだけ[明示的に選ぶ](docs/libmanor-implementation.md#ビルドの分離)。互換用の識別子や保存パスは一括置換しない。
- 実機では製品名と起動したプロセスの実行元を照合し、作業中のビルドで確認する。版番号だけでは旧版構成やインストール版と区別できない。[開発実行と画面見本](docs/development.md#開発実行と画面見本)を参照。

- Rust の規則を変えたら `cargo test`、画面・拡張・CSS を変えたら `npm test`（必要に応じてレイアウト・拡張 UI テストも）を実行する。
- 単体テストやブラウザ見本（`npm run dev`）だけで完了とせず、作業環境で動かせる変更は実機（`npm run tauri dev`、ファイル配置・同梱リソース・スキーム・Unity 取り出しに関わる変更はビルド成果物）で動作を確認する。環境上確認できない項目（Mac / Linux 実機、BOOTH 購入完了ページ等）は「未確認」と明記して報告する。
- **応答・提案・ドキュメントの日本語**: ユーザーへの説明・提案・レビューでも、過度な和語言い換えや不自然な硬い言い回し（「先方」「〜し得る」「無彩色」の多用、お役所・報告書風の文体など）を避け、普段の自然な日本語で書く。UI 文言の基準は [画面の言葉と用語ガイドライン](docs/design/README.md#画面の言葉と用語ガイドライン) を参照する。
- `.env` や認証情報、BOOTH 商品ページの全文フィクスチャをリポジトリに置かない。Git のユーザー設定は変えず、コミットは依頼されたときだけ作る。

## 主要ディレクトリの地図

| 場所 | 役割 |
| --- | --- |
| `src/` | React フロントエンド（`pages/` 各画面、`components/` 共通部品、`preview/` Tauri 外確認用の見本） |
| `src/styles.css` | アプリ全体のスタイル正本（トークン写しは `docs/design/tokens.css`、朱アクセントは専用ブロックに集約） |
| `src-tauri/src/commands.rs` | Tauri コマンド入口（引数名は `src/api.ts` と一致させる） |
| `src-tauri/src/db/` | SQLite スキーマ・マイグレーション（`schema.rs`）、設定、商品、分類記録、知識、購入履歴等の永続化 |
| `src-tauri/src/classifier.rs` / `booth_category.rs` / `compat.rs` / `resolve.rs` | ルールベース分類、対応アバター抽出、名前解決 |
| `src-tauri/src/view.rs` | 画面・拡張サイドパネル・Unity 連携向けの表示モデル組み立て |
| `src-tauri/src/browser*.rs` | 内蔵ブラウザ、タブ・別窓・右パネル配置（`browser_surface.rs`）、強制ダークモード |
| `src-tauri/src/local_import.rs` / `extension_*.rs` | ローカル HTTP 受信口とブラウザ拡張連携（インポート・状態照会・サイドパネル・購入履歴） |
| `src-tauri/src/unity*.rs` / `unity-package/` | Unity 検出、「Unityで開く」、プロジェクト一覧、GUID 索引（`unity_index*.rs`）、Unity エディタ拡張（`/unity/*`） |
| `src-tauri/src/mcp_api.rs` / `mcp_stdio.rs` / `agent_setup.rs` | `--mcp` サーバー中継、権限検査、外部 AI エージェント設定の登録 |
| `extension/` | Chrome / Edge 拡張（Manifest V3: `background.js`, `popup.js`, `sidepanel.js`, `pagecards.js`, `walker.js` 等） |
| `test/` | フロントエンド・拡張・レイアウト・分類連携の自動テスト |
| `docs/` | 機能別仕様書・デザインガイド・検証記録 |
