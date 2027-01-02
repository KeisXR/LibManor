# WinUI 3 版と 2.x のコマンド対応表

Classic 83〜85 では既存のホスト操作を使って、アバターとプロジェクトの結び付け、選択商品の個別取得、版やセットの指定を引き継ぐプレビューを追加した。[操作手順](uno-migration.md#classic-83-で確認できる操作)と[検証記録](verification.md)を参照。

2027-01-01、Windows 試用版 Classic 256 の時点。複製後の保存済み絞り込みとサイドバーでの固定解除は既存の操作を使う。実装後の変更と試験は [検証記録](verification.md) を参照。[公開計画と作業 ID](winui3-replacement-plan.md) ／ [再現手順・実測](winui3-findings.md)

[Classic 255](uno-migration.md#classic-255-で確認できる操作) では一覧のメニュー作成に表示中の情報を使い、版を選んだ後に `files` で保存状況を照合する。Unity の検索は検出済みの候補を画面内で絞り込む。確定前の再検出とホスト操作は従来どおり。

[Classic 253](uno-migration.md#classic-253-で確認できる操作) のコピー（`registerFiles`）・移動（`moveFiles`）では `placementReceipts` を指定すると全件の登録と保存後の情報取得に成功した場合だけ `placements` に商品・ファイル名・版・保存先・更新情報が入る。旧呼び出しと Web には追加しない。Classic 254 の画面からはコピー・移動で常に保存先と各行の更新情報を渡す。操作の追加なし。

[Classic 252](uno-migration.md#classic-252-で確認できる操作) では、画面からの `download` と MCP の `download_file` を区別する。後者は `agentDownload` で一時番号と進捗を通知する。ホスト操作の追加なし。

[Classic 248](uno-migration.md#classic-248-で確認できる操作) では `registerFiles` で一括登録した候補を絞り込み、選んだ商品だけ `files` と `packages` で確認する。マイセットの使用ファイルの変更には既存の指定保存を使う。ホスト操作の追加なし。

[Classic 247](uno-migration.md#classic-247-で確認できる操作) では既存の `previewFiles`、`registerFiles` と `files` を使い、照合したファイルの登録結果から版を再確認して Unity の確認画面へ進める。ホスト操作の追加なし。

[Classic 245](uno-migration.md#classic-245-で確認できる操作) では既存の送信結果、照合、登録済みファイルの表示を利用する。プロジェクトごとの送信履歴の表示ではホストへの問い合わせを行わない。

[Classic 244](uno-migration.md#classic-244-で確認できる操作) の `inspect`・`inspectSet` で照合用の `deliveryKey` を検査したパッケージごとに返す。明示的な `projectScan` の `deliveryProducts` に商品 ID がある場合だけ、ホストが [導入状況の再照合](../src-tauri/src/uno_host/projects/delivery.rs) を行い、判定を `deliveryChecks` に付ける。通常の一覧取得や自動照合では省略する。

[Classic 243](uno-migration.md#classic-243-で確認できる操作) の `historyWork` に `describe`、`cancelExport`、`restoreTargets`、`retryRegistration` を追加。試用版の対象プロジェクトをホストで解決し、取り消しは中断中の ID と復元先、再登録は保存済みの復元記録を照合する。

[Classic 242](uno-migration.md#classic-242-で確認できる操作) の `historyWork` に [summary](../src-tauri/src/uno_host/history/work/summary.rs) を追加した。試用版の登録済みプロジェクトだけで、比較中の索引の版と世代から復元点を照合し、2.x と同じ `local_history_diff_native` で保存済みの内容を要約する。通常版の `projectHistory` は索引の読み取りだけを行う。

[Classic 241](uno-migration.md#classic-241-で確認できる操作) の行内比較は従来の `projectHistory` に保存先、索引の版、世代を指定する。横断検索からの Unity 操作、アルバムの絞り込み、派生フォルダー同期の確認も既存の操作を使う。

[Classic 240](uno-migration.md#classic-240-で確認できる操作) でアセット一覧から手元だけを選ぶ場合も、既存のファイル一覧と版の再確認を使う。購入履歴のギフト変更、プロジェクトとセットのメニューにも新しいホスト操作はない。

[Classic 239](uno-migration.md#classic-239-で確認できる操作) では [変更の種類](../native/domain/src/model.rs) を共通化した。ライブラリと購入履歴は同じ再取得フラグを使い、Unity 索引、静的検査索引、改変履歴、拡張接続は個別の更新を通知する。ホストのコマンド追加はない。

[Classic 238](uno-migration.md#classic-238-で確認できる操作) で `files` と `remoteFiles` が以前の未取得ファイルを `superseded` で区別する。ホストの実行環境は [native/host](../native/host/src/runtime.rs) が作り、Tauri 側も同じ Tokio ランタイムを使う。ジョブとダウンロードの進捗に関して WinUI 側は Tauri イベントの受信を必要としない。

[Classic 237](uno-migration.md#classic-237-で確認できる操作) で B4 の一覧・集計・金額表示・ラベル・ギフトの 8 操作が Tauri コマンド経由から共通 Rust 処理の呼び出しに変わった。注文の取得、参考価格の確認、ホスト起動は引き続き別の経路を使う。

Classic 236 で個別の分類編集からも既存の `markOwnedAvatar` を使う。保存していない分類の変更をこの操作で送信しない。ファイルタブとアセット一覧の変更に新しいホスト操作はない。

Classic 235 では商品の管理で既存の個別分類編集と除外解除を使う。非表示のプロジェクトも通常の登録解除と同じ確認と `projectRemove` を使う。書庫内の選択解除に新たなホスト操作はない。

Classic 224 で拡張・Unity・MCP の受信設定とソケットの開始・停止を [受信口の管理](../native/host/src/receiver.rs) に移した。接続を許可する操作の範囲は変わらない。HTTP の認証と個別の要求処理は [従来の受信処理](../src-tauri/src/local_import.rs) を使う。

Classic 223 で接続時の版確認、試用版で使える操作の一覧、復旧と受信開始時の制限を [接続ごとの判定](../native/host/src/session.rs) に移した。実行ファイルの版と履歴機能の情報は起動側で渡す。

Classic 222 で [通信と中止の振り分け](../native/host/src/lib.rs) を独立させた。操作名、プロトコルの版、接続の許可範囲は維持している。

Classic 221 ではアセットのメニューからも保存済みの候補に絞った配布ファイルの選択を使う。既存のホスト操作で対象と版を照合し、検査に進む。

Classic 220 ではプロジェクト詳細からも既存の保存先確認とコピーを使う。ホストの操作名や権限の追加はない。

Classic 219 では、ホストが処理に使う Tokio のハンドルをセッション開始時に取得する。ホスト操作の名前と権限は変更していない。Tauri のアプリ本体やイベント、プラグインとの接続は残っている。

Classic 218 は [配布ファイルの選択](uno-migration.md#classic-218-で確認できる操作) から既存の書庫一覧と検査を呼び出す。選択したパッケージだけを渡す場合も、検索に一致する全件を再照合する。

Classic 217 では既存の操作名を維持し、[ファイル一覧と Unity 用素材の準備](development.md#ファイルの配置と書庫)、エディター探索とプロジェクトの照合を共通 Rust に移した。

Classic 215 では、[横断検索の連携設定の案内とファイルタブの操作](uno-migration.md#classic-215-で確認できる操作)を変更。既存の操作名を維持し、書庫の読み取りと Unity の導入判定・保存を共通 Rust に移した。

Classic 159 では `packageCheck` で選んだ宛先の導入状況を確認する。単品とセットのどちらでも、導入済みの同梱版を静的検査の前に外せる。

[2.x の登録](../src-tauri/src/lib.rs#L421) 280 件を65組にまとめ、[連携ライブラリの分岐](../src-tauri/src/uno_host.rs#L205) 165 種類に同梱拡張の 3 操作、 [historyRecovery](../src-tauri/src/uno_host/startup.rs) と [cancel](../src-tauri/src/uno_host.rs#L1328) を加えた計 170 操作を照合した。2.x はモジュール名を除く末尾の関数名で一意。登録には特定の配布・機能設定だけで使うものも含む。既定オフの同期 44 件と Windows 改変履歴 50 件は末尾に分けた。

- 65 組から対象外 4 組を除いた 61 組のうち、業務操作に対応するものは 59 組。初回準備を含めると、Classic 132 の旧版コピーと Classic 137〜138 の引き継ぎ用 ZIP の検査・復元・作成で、61 組すべてに一部の実装がある。業務操作 170 種類の集計には初回準備を含めない。操作の完成度や公開判定は個別の検証記録を参照。
- ホスト操作はその目的に使える入口を示す。同一行の全コマンドと同等の動作を保証しない。たとえば `load` は商品・セット・アバター等をまとめ、`change_asset_set` は複数操作に分かれる。一部の差は C# で結果を絞り込む際に生じる。
- 「—」は対応する専用のホスト入口を確認できなかったもの。旧版用の処理や、他の操作で一部を代用できるものも含む。作業 ID は主な実装先を示す。優先度や公開時の対応範囲は計画書に従う。
- [試用版の制限](../native/host/src/session.rs) では通常起動時に151操作を許可し、ブラウザ拡張の受信を有効にすると18操作を追加する。MCP と Unity の受信は別々の明示操作で有効にする。DB を開けない場合の専用モードでは `historyRecovery` だけを公開する。`cancel` は別経路。`hello`・`shutdown`・`trialInspect`・`trialStart`・`trialTransferInspect`・`trialTransferRestore`・`trialTransferExport`・`trialSourceStatus`・`trialSourceAcknowledge`・`trialCompare`・`trialEditions`・`enableExtension`・`disableExtension` は接続や初期化なので表の数に含めない。
- [連携ホスト試験](../native/tests/host.mjs) が `invoke` で直接指定する業務操作は107種類。エラーを期待する試験も含む。表の末尾のスクリプトで未呼出名を確認できる。[試用版試験](../native/tests/trial.mjs) では別途、受信・ペアリング・分類・巡回・単品取得の中止・再起動後の固定解除などを通す。呼出件数は機能の完成度を表さない。

## 起動・環境・設定

| 機能・作業 | 2.x の登録名 | 対応するホスト操作 | 確認できた範囲と残作業 |
| --- | --- | --- | --- |
| 旧版移行 C4 | `library_migration_status` `migrate_library` `acknowledge_legacy_changes` `restart_after_migration` `close_migration_window` `libmanor_bridge_platform` `start_libmanor_migration` | `trialInspect` `trialStart` `trialSourceStatus` `trialSourceAcknowledge`（初回準備と再確認） | [2.x・VRCLibMan・Preview から選んで試用版に複製](uno-migration.md#classic-132-で確認できる操作)。[新規コピーに限り、コピー元の後日の DB 変更を検出して確認済みにする](uno-migration.md#classic-133-で確認できる操作)。正式版の移行、旧版からの更新開始は未移植 |
| 配布・更新 C4 | `edition_status` `edition_action` `updater_status` `open_store_listing` `check_app_update` `download_app_update` `install_app_update` | `trialTransferInspect` `trialTransferRestore` `trialTransferExport` `trialCompare` `trialEditions`（引き継ぎ・登録件数と配布元の確認） | [2.x 形式の引き継ぎ用 ZIP の作成・検査と初回復元](uno-migration.md#classic-138-で確認できる操作)。[登録件数の比較と復元後の案内](uno-migration.md#classic-179-で確認できる操作)。[PC 内の試用版の照合と起動先の確認](uno-migration.md#classic-182-で確認できる操作)。[PC 内の試用版に限り起動時の確認と版ごとの通知に対応](uno-migration.md#classic-185-で確認できる操作)。[通常版の登録を確認し、Store の製品ページまたは GitHub のリリース一覧へ案内](uno-migration.md#classic-211-で確認できる操作)。試用版に自動インストールはない。未対応は配布版間の切り替え、GitHub 版の署名検証・取得・再開・適用、通常版の起動時確認。A6 は独立配布 |
| MCP・クライアント C2 | `mcp_status` `set_mcp_settings` `regenerate_mcp_token` `agent_clients` `change_agent_config` `change_agent_skill` | `mcpStatus` `mcpSettings` `mcpRenew` `agentClients` `agentConfig` `agentSkill` | 権限、接続先、再発行、設定ファイル・スキルの登録と解除、専用ホストの --mcp 起動。個々の外部クライアント実機は未確認 |
| Unity エディタ拡張 C2 | `unity_bridge_status` `set_unity_bridge` `set_unity_bridge_auto_thumb` `regenerate_unity_bridge_token` `install_unity_bridge_to_project` `install_unity_bridge_to_all_projects` | `editorStatus` `editorEnable` `editorAutoThumb` `editorRenew` `editorInstall` `editorPlan` `editorApply` | 起動ごとの受信、撮影許可、再発行。対象を選んで同梱版を追加。別 OS の管理参照の修復は 1 件ずつ確認。現 OS の通常版や VPM 版を置換しない |
| 共通設定 A4 | `get_settings` `update_settings` | `status` `folder` `remote` `pinGenre` `routeDownloads` `inspectionSettings` | [保存先と共有フォルダーを直接入力](uno-migration.md#classic-203-で確認できる操作)。インポート時の確認レベルと Windows の追加検査、その他は設定の一部のみ。アプリデータ除外、差分適用、変更通知を共通化。[初回のみ 2.x の表示設定を反映](uno-migration.md#classic-226-で確認できる操作)し、以後は別 JSON |
| ページ間隔 B1 | `get_booth_page_interval` `set_booth_page_interval` | `status` `interval` | 標準と高速を選択。無効値の拒否と両画面の表示更新を確認 |
| セットアップ A2 | `setup_status` `complete_setup` `reopen_setup` | 試用版の表示設定・既存の設定用操作 | [初回の 4 手順](uno-migration.md#classic-71-で確認できる操作)、中断後の再開、明示的な終了と設定からの再表示、取り込み・分類・一覧への移動。2.x の完了フラグは変更しない |

## 取り込み・BOOTH・ブラウザ

| 機能・作業 | 2.x の登録名 | 対応するホスト操作 | 確認できた範囲と残作業 |
| --- | --- | --- | --- |
| JSON A2 | `import_export` | `jsonPreview` `json` | 件数・例・警告と取り込み。再取込、分類失敗、履歴を作らないことを確認 |
| 拡張の接続 B1 | `extension_link` `integration_status` `regenerate_extension_token` | `connect` `status` `renew` `pairingCode` | 起動中の受信に同意してから接続。[初回設定の接続表示とコードのコピー](uno-migration.md#classic-162-で確認できる操作)。版差、待機、ポート競合と受信停止を表示。ブラウザ拡張を止めても他の連携を維持する。最後の停止でポートを解放 |
| 外部から開く B1 | `take_extension_route` `take_extension_unity_open` | `pending` | 試用版同梱拡張の専用 URL からの起動確認と起動済みの受信に対応。実ブラウザでの起動、除外や未登録商品の行き先と受け渡し要求、再起動時の未処理分を確認 |
| 拡張の配布 B1 | `extension_package_status` `install_extension_package` | `extensionPackage` `prepareExtensionPackage` `revealExtensionPackage` | [初回セットアップ](uno-migration.md#classic-154-で確認できる操作)、設定、インポート管理でストア・同梱版・ZIP の案内。試用版専用の初回展開、欠損ファイルの復元、起動時の更新、新しい版の維持を確認。Chrome / Edge での読み込みと切替は未確認 |
| 取り込み方法（移植対象外） | `set_booth_import_mode` | — | BOOTH 連携は拡張経由に固定 |
| 取得した商品の分類 B1 | `browser_auto_pending` `product_avatar_suggestions` `product_genre_suggestion` `browser_auto_finish` | `classificationQueue` `classificationOptions` `confirmClassification` | 確認待ちの通知、候補、確定、再開。一般の編集と区別 |
| 無料商品 B1 | `add_free_product` `fetch_free_files` | `free` `fileCheck` `fetchFiles` | URL の登録と配布元の照会を分離。登録済みで配布情報がない商品も確認し直せる。実際の BOOTH での照会は未確認 |
| 内蔵ブラウザ（移植対象外） | `open_booth_browser` `browser_state` `browser_panel_snapshot` `browser_action` `save_browser_bookmark` `delete_browser_bookmark` `close_booth_browser` `booth_browser_log` | — | 起動、タブ、右パネル・別窓、ブックマーク、強制ダーク、終了と記録。Web 側へ権限を渡さない |
| 内蔵の BOOTH ページ（移植対象外） | `show_booth_library` `browse_booth_history` `import_booth_page` | — | ライブラリ・注文へ移動、表示中の1ページのみ取り込み |
| ライブラリ・注文巡回 B1 | `import_booth_library` `cancel_booth_library` `import_booth_purchases` `cancel_booth_purchases` | `library` `purchases` `cancel` | 拡張経由。全取込完了印、途中停止、進捗、履歴の全取得と新着を確認。内蔵経路は廃止予定 |
| 内蔵セッションと複数アカウント（移植対象外） | `clear_booth_session` `booth_accounts` `create_booth_account` `update_booth_account` `set_default_booth_account` `delete_booth_account` `booth_session_stored` `booth_account` | — | 分離した保存領域、追加・既定・切替・失効・消去、世代の違う結果の破棄 |
| 1件ダウンロード B1 | `download_booth_file` | `files` `download` | 接続・同意・配布 ID・保存実体・完了・整理を区別。直近 30 件を保持。再試行前に配布と整理待ちを確認。自動再送なし。[履歴と保存状況](uno-migration.md#classic-66-で確認できる操作)から保存済みファイルを直接選択。版名で内訳を絞り込み、元の画面に復帰。[複数選択からの検索と旧版表示](uno-migration.md#classic-114-で確認できる操作)。[設定からの候補復帰](uno-migration.md#classic-115-で確認できる操作)。[設定から失敗行に戻る操作と、完了後のファイルの再確認](uno-migration.md#classic-142-で確認できる操作) |
| 購入した配布の照会 B1 | `fetch_purchased_files` | `fileCheck` `fetchFiles` | 本人購入を確認した場合のみ拡張へ要求する。ギフト判定前は保留。失敗・空応答から再試行可能 |

## アバター・商品・分類

| 機能・作業 | 2.x の登録名 | 対応するホスト操作 | 確認できた範囲と残作業 |
| --- | --- | --- | --- |
| 集計・選択候補 B2 | `library_stats` `list_product_options` | `load` `managed` | 簡略一覧からの代替。管理対象、未分類件数、ファイル数を同じ条件で再計算 |
| 除外と復元 B2 | `list_managed_products` `set_product_excluded` | `managed` `exclude` | 一覧復帰と元ファイル保持。除外された項目の検索・移動も確認 |
| 一覧・アバター詳細 A3 | `list_avatars` `list_products_by_category` `list_products_by_genre` `get_avatar` | `load` `avatar` `files` `remoteFiles` `remoteHints` `projectContents` | [「+N」から対応先で絞り込み](uno-migration.md#classic-189-で確認できる操作)、本体商品のファイル数と既知の容量、個別の配布ファイル、対応アイテムの保存状態と前回の照合結果。購入版・共通素体・汎用・未設定・[ほかの衣装](uno-migration.md#classic-67-で確認できる操作)の判定を Rust で共有。検索結果とアバター詳細から商品を一覧内で開く。表示切り替えと履歴復帰時は表示中の商品と範囲選択の起点を保持。リストとグリッドの状態欄から配布ファイルと登録フォルダーを開き、版名と保存状態で絞り込める。ワールドのカードには版名、保存状態、更新、未取得の旧版を表示。[アセットの選択と詳細の開閉](uno-migration.md#classic-113-で確認できる操作)も参照。[対応アバターの選択・プレビュー画像メニュー](uno-migration.md#classic-140-で確認できる操作) |
| 商品編集 A3 | `product_for_edit` `update_product` | `product` `productUpdate` | カテゴリ・ジャンル・汎用・対応先・購入版を同じ画面で変更。編集開始時の状態を照合し、変更した項目だけを保存 |
| 商品から移動 B2 | `product_library_link` | `productLink` `pending` `load` | セット・ファイルタブ・ダウンロード履歴・使用ツールなどでホストが行き先を判定。購入履歴の明細は取得済みの判定を使う。アセットとワールドは[通常一覧の検索・選択を保ってリンク先を強調](uno-migration.md#classic-117-で確認できる操作)、本体は詳細、除外・未分類は管理画面へ |
| 分類履歴 B4 | `classification_log_runs` `classification_log_entries` `classification_log_search` `classification_unresolved_names` `undo_classification_entry` | `runs` `entries` `entrySearch` `unresolved` `undoEntry` | [実行別の変更一覧・商品検索・ID 絞り込み](uno-migration.md#classic-229-で確認できる操作)、詳細・未収録名・取消。検索上限、根拠、取消可能性と変更後の状態を明示。[商品メニュー・商品管理から直接絞り込み、履歴復帰](uno-migration.md#classic-231-で確認できる操作) |
| 対応表 B2 | `list_knowledge` `save_avatar` `save_base_body` `delete_base_body` `reresolve` | `knowledge` `avatarSave` `bodySave` `bodyDelete` `resolve` | 検索件数、絞り込みの保持、登録、素体ごとの所属の追加・移動・解除とタブ移動後の取り消し、再解決。関係は作者の明記に基づく |
| 手動移動・解除 A3 | `move_product_genre` `unpin_product_classification` | `classify` `classifyUndo` | アセットとワールドの間の移動、固定解除、単品の直後の取消。別商品や古い状態への取消を拒否。アセットの一括操作では変更予定と固定済みの対象外商品を表示 |
| 本体登録・復元 A3 | `restore_product_classification` `register_owned_body` | `owned` `ownedManual` `ownedRelease` `ownedUndo` | 直近の手動登録はホスト内のスナップショットで取消。登録した本体からの固定解除にも対応 |
| 分類改善・関連追加 B2 | `classification_feedback` `save_classification_feedback` `attach_product_to_avatar` | `attachProduct` `classificationFeedback` `saveClassificationFeedback` | アバター詳細から既存の対応を残して商品を追加。分類改善用データの対象選択、JSON の保存とコピー。自動送信なし |
| 削除・統合・画像 B2 | `delete_avatar` `set_avatar_hero_image` `clear_avatar_hero_image` `merge_avatars` `restore_seed` | `avatarHero` `avatarHeroImage` `avatarReview` `avatarDelete` `avatarMerge` `restoreSeed` | 見出し画像、影響件数を確認して統合・削除、初期データの明示復元 |
| 自動分類 B2 | `classification_status` `extract_products` `cancel_extract` | `status` `reclassify` `cancel` | 未分類・旧ルールのみ・全件・中止。旧ルールの件数と手動固定の保護、処理結果の内訳を確認 |
| 辞書と所持 B2 | `catalog_info` `refresh_avatar_catalog` `mark_owned_avatar` | `catalogInfo` `refreshAvatarCatalog` `markOwnedAvatar` | 設定で出典・件数・取得日を確認し、手動で対応表を更新。商品の管理から、対応表や既存のリンクを使って所持登録。本体の手動指定・取消は A3 |
| 商品検索 B2 | `search_product_ids` | `load` `searchProducts` | [横断検索](../native/LibManor/SearchPage.cs)で[説明とセット内の照合を共通 Rust に移し](../native/domain/src/search.rs)、説明・版名・ファイル・登録フォルダー・セット内を照合。[手元の検索結果を先に表示し、検索欄の ↓ で結果に移動](uno-migration.md#classic-227-で確認できる操作)。設定への移動、戻った位置を保持。[アセット一覧](../native/LibManor/ExplorerFiles.cs)ではファイル・版名・登録フォルダーの一致先に操作を限定。同名ファイルは各版名で検索でき、版が曖昧な場合は選択を求める。[複数名に一致した結果から同名の保存済み版を開く](uno-migration.md#classic-144-で確認できる操作)。直接操作では版と保存元を再確認 |
| 商品画像 B2 | `cache_thumbnails` `cache_product_preview` | `thumbnails` `productPreview` `fetchProductPreview` `adultImages` | 出典を照合した大画像、600 ms 停止後の取得、年齢制限の表示設定と非表示時の即時反映。試用版は受信開始まで保存済み画像のみ |

## セット・ファイル・購入

| 機能・作業 | 2.x の登録名 | 対応するホスト操作 | 確認できた範囲と残作業 |
| --- | --- | --- | --- |
| マイセット A3 | `list_asset_sets` `asset_set_items` `asset_set_diff` `change_asset_set` | `load` `create` `createEmpty` `add` `remove` `rename` `duplicate` `delete` `pin` `setFolder` `moveSetProduct` `copySetProduct` `setProductFiles` `undoSetChange` `setCover` `setFork` `setDiff` `setSync` `setDetach` | 一覧・右パネル・派生元で検索を共用。通常はピン優先と作成順、最近使った順は更新日時を使用。表紙・リストの選択を保存。商品メニューの候補は最大6件。追加先一覧は全件を対象にセット・フォルダ・アバター名で検索。単品の直接追加と[編集中の追加先での複数選択の差分確認](uno-migration.md#classic-140-で確認できる操作)。上部の編集バーと右パネルで追加先を共有し、編集中の追加・解除はバーから取り消せる。別セットへのコピー時に元のセクションの使用ファイル指定を維持。対象・配置・ファイル指定、表紙、派生元との双方向の部分反映。FaceEmo の記録を保持して編集。未対応形式は閲覧のみ |
| 改変アバター C2 | `pending_avatar_sets` `list_saved_avatars` `inspect_saved_avatar` `avatar_portraits` `set_avatar_portrait` `request_avatar_portrait` `prepare_saved_avatar_set` `dismiss_avatar_set` `create_avatar_set` | `savedAvatars` `savedAvatarInspect` `savedAvatarPortrait` `savedAvatarPrepare` `savedAvatarDismiss` `savedAvatarCreate` `editorCapture` `editorDrafts` `editorDismiss` `editorCreate` | 保存済みのシーン・Prefab、使用商品とツール、画像、撮影要求、編集中のセット提案と採用・破棄。Unity 2022.3 と 6 の実エディタから隔離したポートへの通信を確認。実アバターの描画と撮影は未確認 |
| セットの一括導入 B3 | `plan_asset_set_import` `prepare_asset_set_import` | `setImportPlan` `inspectSet` | [導入状況・選択中の商品による絞り込み、指定ファイルと同名候補、未取得の商品への移動](uno-migration.md#classic-72-で確認できる操作)、検査と順次送信。[同じ宛先で候補・送信順の位置と追加表示を復元](uno-migration.md#classic-229-で確認できる操作)。実際の Unity 側の引き渡しは別途確認 |
| リモート B2 | `probe_remote_files` `probe_remote_products` `pull_remote_file` `push_remote_file` `remote_sync_status` `retry_remote_sync` | `remote` `remoteHints` `remoteFiles` `pull` `push` `compareRemote` | 見えている商品から所在を確認し、リモートのファイルを Unity に直接渡す。明示的なコピー・再確認・内容照合にも対応。同名を上書きしない。全商品の一括判定、自動同期とその再試行は提供しない |
| 既存ファイル A4 | `list_unlinked_files` `link_file` `scan_library` `preview_existing_import` `register_existing_import` | `scan` `previewFiles` `registerFiles` `moveFiles` `unlinked` `link` `local` `packages` `inspect` | [スキャンの件数表示・照合](uno-migration.md#classic-190-で確認できる操作)、ファイルごとの版選択、[一致分の登録後に残りの版を選択](uno-migration.md#classic-153-で確認できる操作)、参照・コピー・確認後の移動、未照合の候補指定・商品検索・手動照合・照合後の Unity 操作。未照合のまま行から開く操作を追加。単体パッケージの確認と中止まで検証。既定アプリの起動は未確認。競合、部分失敗後の再照合、参照先消失。ドライブをまたぐ移動は未確認 |
| 注文と集計 B4 | `purchase_history` `purchase_status` `purchase_summary` `set_purchase_show_prices` `create_purchase_label` `rename_purchase_label` `delete_purchase_label` `set_purchase_item_labels` `set_purchase_gift` | `orders` `summary` `prices` `labelCreate` `labelRename` `labelDelete` `itemLabels` `gift` | 50件、絞り込み、金額、ラベル、ギフト、集計。status は注文の応答内。[取得結果、絞り込み後の復元、ラベルの下書きとローカル画像](uno-migration.md#classic-155-で確認できる操作)。未取得詳細で絞り込み、BOOST、ギフトの参考価格を区別。[購入版の候補復元、明細ごとのラベル入力、共通 Rust 処理](uno-migration.md#classic-206-で確認できる操作)。[注文・明細・集計のキーボード移動](uno-migration.md#classic-227-で確認できる操作)。[明細の表示後に操作位置へ復帰](uno-migration.md#classic-228-で確認できる操作)。実際の注文での確認が残る |
| 受取ギフト B4 | `fetch_received_gift_prices` | `giftPrices` | 受信中に金額表示をオンにして確認後、参考価格を取得。購入額、価格未取得、確認後の価格不明を区別する |
| アセット更新 B4 | `asset_update_downloads` `asset_update_status` `asset_update_history` `configure_asset_updates` `check_asset_updates` | `updateStatus` `updateHistory` `updateTargets` `updates` | [商品メニューでの確認対象の追加・解除](uno-migration.md#classic-160-で確認できる操作)、[対象一覧の検索と結果別の絞り込み](uno-migration.md#classic-226-で確認できる操作)、個別・一括確認、定期確認、候補通知、配布への移動、履歴、確認済み。受信開始後の実通信と更新ファイルの再取得を検証する |
| 登録ファイルを開く A4 | `open_local_path` | `local` `packages` `inspect` `cancelReview` `launch` | [複数選択中も行ごとに保存済みの版を選べる](uno-migration.md#classic-156-で確認できる操作)。リモート確認中・切断中でも[ローカルのファイル名から選ぶ](uno-migration.md#classic-199-で確認できる操作)。[一覧の「手元→Unity」と共有 ZIP 内の個別選択](uno-migration.md#classic-201-で確認できる操作)。[横断検索と手元の複数候補](uno-migration.md#classic-202-で確認できる操作)。[ワールドのカードから保存済みの版を選ぶ](uno-migration.md#classic-227-で確認できる操作)。登録確認あり。実行可能形式はフォルダー表示、単体の Unity パッケージは[検査・設定に応じて関連付けで開く](uno-migration.md#classic-187-で確認できる操作) |
| ファイルタブ B2 | `list_directory` `list_zip_entries` | `directory` `zipEntries` `revealPath` `productFolders` `packages` `inspect` | [ZIP の下層を含む「Unity 対応のみ」](uno-migration.md#classic-190-で確認できる操作)、プレビュー・単品・複数選択の版名検索、同名ファイルの版別の容量・保存状態と絞り込み、プレビューとダウンロード履歴からの版指定、選んだ版の再照合と行からの Unity 操作、フォルダー内の商品への移動、登録フォルダーと書庫の選択、目次と履歴、保存先の表示。[保存先内の商品未登録ファイルにも Unity 操作を表示](uno-migration.md#classic-122-で確認できる操作)。リモートは一時フォルダーで確認。実際の共有先は未確認。選択変更時に閲覧中のフォルダー・書庫と絞り込みを保持。再起動時はタブと開閉を復元し、フォルダー・書庫のパスは保存しない。[検索中は直下と下層の該当分のみを Unity の候補にする](uno-migration.md#classic-139-で確認できる操作) |
| 整理待ち B1 | `list_staged_downloads` `route_staged_download` | `staged` `moveStaged` | 候補一覧と確認後の移動。既存版の保留分、リンク、途中ファイルの保護 |

## Unity プロジェクト

| 機能・作業 | 2.x の登録名 | 対応するホスト操作 | 確認できた範囲と残作業 |
| --- | --- | --- | --- |
| エディター A5 | `unity_editors` `set_unity_editor` | `editors` `editor` | [既定エディターの選択・再検出・参照と検出元の表示](uno-migration.md#classic-226-で確認できる操作)。[素材や ZIP の選択中に既定の Unity を設定](uno-migration.md#classic-157-で確認できる操作)。プロジェクト起動時は完全一致版に限定 |
| 検査と送信 A5 | `unity_packages` `prepare_unity_packages` `cancel_unity_packages` `unity_instances` `launch_unity_packages` `unity_import_status` | `packages` `inspect` `cancelReview` `instances` `launch` `importStatus` | [配布ファイル一覧の上下キー移動](uno-migration.md#classic-214-で確認できる操作)。[同じ保存先の版をまとめて検査](uno-migration.md#classic-164-で確認できる操作)。[書庫のキーボード操作・検査前の選び直し・関連付け](uno-migration.md#classic-163-で確認できる操作)。[配布候補の見分け方・検査と古い検索結果からの復帰](uno-migration.md#classic-188-で確認できる操作)、配布ファイルの版・保存先・状態による絞り込み、同名の版と実容量の表示、[索引のある書庫の中身の検索とファイルタブへの渡し先の引き継ぎ](uno-migration.md#classic-70-で確認できる操作)、[書庫内の選択とプロジェクト別の導入状況](uno-migration.md#classic-69-で確認できる操作)、検索・一括選択・選択中のみの表示、戻る・再検査、同梱版の重複回避、[ファイルタブの未関連パッケージを含む検査と確認省略](uno-migration.md#classic-187-で確認できる操作)、複数窓と未起動時の候補、単体の明示操作と既定未設定時の関連付け、検査所見の分類とパスの展開、残り一覧、照合。プロジェクト指定では表示・検査・各送信前に窓と実フォルダーを照合。先頭の Import 画面と後続の取消を確認。関連付けによる起動は未確認。単一候補の版・既知容量を照合し、同名版メニューからの「戻る」で提示した版だけを再取得。[保存状況の内訳からの版指定と宛先消失時の再選択](uno-migration.md#classic-116-で確認できる操作)。[検査結果から直接ファイルを選び直す操作と同名パッケージの区別](uno-migration.md#classic-130-で確認できる操作)。[検索で手元の 1 件を特定できた場合の直接操作](uno-migration.md#classic-131-で確認できる操作)。[一覧の保存済み版の特定と下の階層のファイル検索](uno-migration.md#classic-135-で確認できる操作)。[同名ファイルの検索結果から版を指定して開く操作](uno-migration.md#classic-136-で確認できる操作)。[再検出時の宛先の選び直し](uno-migration.md#classic-139-で確認できる操作)。[起動待ちからの宛先再選択と同名版の直接操作](uno-migration.md#classic-141-で確認できる操作)。[ZIP ごとの表示候補を全選択・解除](uno-migration.md#classic-231-で確認できる操作) |
| 追加検査 B3 | `inspection_details` `inspection_summaries` `cancel_inspection` | `inspectionDetails` `inspectionSummaries` `cancel` | ファイルの検査記録・比較、表示中の一括検査と進捗。実行中の取消には個別の要求 ID を使う。200 から手元の検査を先読みし、表示中の結果を更新 |
| 一覧・関連・起動 A5 | `unity_projects` `add_unity_project` `remove_unity_project` `set_unity_project_hidden` `link_unity_project_avatar` `open_unity_project` | `projects` `projectAdd` `projectRemove` `projectHide` `projectAvatar` `projectOpen` | 一覧検出、[読み取り元の確認](uno-migration.md#classic-189-で確認できる操作)、パス検索、起動中・アバター別の分類、[非表示のままフォルダを表示](uno-migration.md#classic-213-で確認できる操作)、非表示からの復帰、照合件数、行からの再照合、フォルダ表示と手動管理。[一覧メニューの操作と再照合時の表示更新](uno-migration.md#classic-134-で確認できる操作)。詳細直行、ワールド、起動中・欠損・版違いの状態を確認 |
| 導入状況 A5 | `product_unity_projects` `scan_unity_project` `unity_project_contents` `product_unity_installs` | `projectScan` `projectContents` `hiddenProjectContents` `installs` | [未導入候補のメニューから Unity へ](uno-migration.md#classic-202-で確認できる操作)。[Classic 175](uno-migration.md#classic-175-で確認できる操作) では非表示のまま保存済みの照合結果を閲覧できる。 [Classic 68](uno-migration.md#classic-68-で確認できる操作) で商品別の照合内訳とファイル行を表示。[Classic 80](uno-migration.md#classic-80-で確認できる操作) では一意に対応する同名 ZIP の版別に照合結果と依存関係を表示。[Classic 81](uno-migration.md#classic-81-で確認できる操作) で検索した版・書庫内の名前と送信先を右パネルでも保持。[Classic 82](uno-migration.md#classic-82-で確認できる操作) では候補の選択表示、セット追加、分類の操作に対応。「渡す先を確認」は起動も送信もしない。全件送信後は登録済みの送信先を通知から再照合。[Classic 200](uno-migration.md#classic-200-で確認できる操作) では登録した手元のプロジェクトを自動照合。`projects` の `countsOnly` で一覧の件数を更新。詳細を開いたときの追加照合は起動中だけプロジェクトごとに指定。[検索を維持して一致する別の導入状態へ移動](uno-migration.md#classic-231-で確認できる操作) |
| 専用画像 B3 | `set_unity_project_thumbnail` `clear_unity_project_thumbnail` | `projectThumbnail` | 専用画像を優先し、解除後は関連アバター画像またはアイコンに戻す |
| 依存と候補 B3 | `unity_package_check` `unity_project_suggestions` | `packageCheck` `projectNeeds` `projectContents` | [静的検査前に同梱版を除外](uno-migration.md#classic-159-で確認できる操作)。追加で必要なパッケージ、プロジェクト別の候補、照合結果の鮮度を表示。[検査前の不足商品の確認と再照合](uno-migration.md#classic-161-で確認できる操作)。送信しない見本で必要な商品名からライブラリへの移動を確認。実際の Unity との通し確認は残る |

## 試験的プロジェクト同期

| 機能・作業 | 2.x の登録名 | 対応するホスト操作 | 確認できた範囲と残作業 |
| --- | --- | --- | --- |
| 有効化・認証 C3 | `project_sync_status` `project_sync_set_enabled` `project_sync_environment` `project_sync_token_state` `project_sync_pair` `project_sync_connect` `project_sync_token_forget` | `syncWork` | 既定オフ。起動中だけ同期を開始・停止する。Git と Git LFS の版を確認できる。停止中の[サーバー登録と確認](uno-migration.md#classic-124-で確認できる操作)、この PC の登録削除。サーバー側の失効は行わない。実接続は未確認 |
| 同期対象 C3 | `project_sync_projects` `project_sync_sync_status` `project_sync_dismiss` `project_sync_add` `project_sync_remove` `project_sync_switch_on` `project_sync_switch_off` `project_sync_relocate` | `projectSyncStatus` `syncWork` | 実行中だけの同期開始・停止、ローカルの登録状態、未送信・保留の表示と起動制限。[試用版で表示中の対象の追加・解除](uno-migration.md#classic-123-で確認できる操作)は停止中のみ。手動追加はエンジンの目印がある対象に限る。[対象別のオン・オフ](uno-migration.md#classic-127-で確認できる操作)と未送信分の選択に対応。見つからない登録は[新しい場所を指定](uno-migration.md#classic-128-で確認できる操作)して照合できる。自動同期の停止中のみ |
| 初回同期 C3 | `project_sync_onboard_plan` `project_sync_onboard_run` `project_sync_onboard_in_place` `project_sync_onboard_copy` `project_sync_onboard_abandon` `project_sync_server_projects` `project_sync_clone` `project_sync_set_server` | `syncWork` | 停止中に URL とユーザー名だけの保存が可能。登録済みまたは ALCOM / VCC が検出した未同期の対象で、確認後に初回送信の事前検査とサーバー照会。停止中に[サーバーの一覧と取得](uno-migration.md#classic-125-で確認できる操作)。実サーバーからの取得と復元は未確認。[初回送信](uno-migration.md#classic-126-で確認できる操作)はコピーと既存場所の両方を一時 Git で確認。実サーバーは未確認。[中断後の再開と取りやめ](uno-migration.md#classic-127-で確認できる操作)も一時 Git で確認 |
| 設定・起動・ロック C3 | `project_sync_settings` `project_sync_save_settings` `project_sync_launch_unity` `project_sync_start_wait_launch` `project_sync_cancel_wait_launch` `project_sync_takeover_lock` `project_sync_acknowledge_lock_lost` `project_sync_open_folder` `project_sync_reveal_path` | `syncWork` | 同期を経て指定版の Unity で開く。[起動待ちと取り消し、ロックの引き継ぎと喪失後の再開](uno-migration.md#classic-129-で確認できる操作)に対応。実サーバーからの解除後に Unity が開くところは未確認 |
| 競合と履歴 C3 | `project_sync_conflict_view` `project_sync_conflict_apply` `project_sync_recover_view` `project_sync_recover_open` `project_sync_history` `project_sync_restore_view` `project_sync_restore_apply` `project_sync_name_repair_view` `project_sync_name_repair_apply` | `syncWork` | 開始済みの同期対象で競合解決、中断からの復帰、履歴・範囲指定の復元、名前修復。部分復元と送信はローカル Git で確認。実サーバーでの適用は未確認 |
| 通知と進捗 C3 | `project_sync_take_route` `project_sync_close_window` `project_sync_progress` | `syncWork` | 対象ごとの進捗を表示。ホストからの [`syncNotice` イベント](../src-tauri/src/uno_host/sync/notice.rs)で競合やエラーを通知。[競合・エラーからの復帰と同期中の初回終了案内](uno-migration.md#classic-186-で確認できる操作)。常駐中はトレイの通知を利用。実際のトレイ通知からの移動は未確認。198 で常駐アイコンの同期状況と進捗、常駐設定への移動を追加。終了後の OS 通知履歴からの復帰は未移植 |

## Windows の改変履歴

| 機能・作業 | 2.x の登録名 | 対応するホスト操作 | 確認できた範囲と残作業 |
| --- | --- | --- | --- |
| 記録開始 C3 | `local_history_status` `local_history_set_enabled` `local_history_tracked_projects` `local_history_repair_registry` `local_history_unity_extension` `local_history_preview_init` `local_history_start_project` `local_history_set_project_state` `local_history_ack_import_alert` `local_history_stores` | `historyWork` | 試用版の設定・対象一覧、容量確認と初回記録、手動・自動の選択、休止と再開。Unity 終了時と対応拡張での導入前の記録、未完了通知の確認。試用版の登録・導入台帳修復と、現在のフォルダーまたは照合済みの移動先への再紐付けに対応。確認後に手動記録で再開 |
| 記録と世代管理 C3 | `local_history_capture` `local_history_cancel_job` `local_history_points` `local_history_describe` `local_history_protect` `local_history_promote_backup` `local_history_dismiss_backup_recovery` `local_history_logical_delete` `local_history_diff` | `projectHistory` `historyWork` `cancel` | 登録確認、確定した世代と作業中バックアップの閲覧、世代間の追加・変更・削除の比較。試用版での手動記録・取消、作業中バックアップの保存と通常の世代への変更、保護と検証。通常版の履歴は読み取り専用 |
| 容量・保存先変更 C3 | `local_history_folder_size` `local_history_project_size` `local_history_reachability` `local_history_move_store` | `historyWork` | 試用版で容量表示、既定・初回の保存先選択、記録後の個別移動と一括移動、移動先の検証・再接続。登録外の履歴の移動は対象外 |
| 別フォルダー復元 C3 | `local_history_plan_export` `local_history_export` `local_history_restore_targets` `local_history_retry_registration` `local_history_restore_dependencies` `local_history_resume_export` `local_history_cancel_export` | `historyWork` `cancel` | 試用版で計画と依存の確認、別の場所への出力、中止・再開・取り消し、不足パッケージの再確認と復元記録の再登録。プロジェクト一覧への自動追加や依存パッケージの取得は行わない |
| 障害時の救出 C3 | `local_history_recovery_status` `local_history_recovery_confirm_input` `local_history_recovery_add_root` `local_history_recovery_stores` `local_history_recovery_points` `local_history_recovery_describe` `local_history_recovery_plan_export` `local_history_recovery_export` `local_history_recovery_resume_export` `local_history_recovery_cancel_export` | `historyRecovery` `cancel` | DB 不調時にも試用版の標準・登録済み保存先で一覧・検証・元の場所の保護・限定救出・計画・新規フォルダーへの復元・中断と再開。登録が読めない場合は、控えと照合した試用版の外部保存先を救出専用に追加できる |
| 画像と比較 C3 | `local_history_visual_list` `local_history_visual_compare` `local_history_visual_set_star` `local_history_visual_attach_photo` `local_history_visual_update_avatar` `local_history_visual_request_recapture` `local_history_visual_ensure_full_cache` `local_history_visual_settings` `local_history_visual_storage` `local_history_visual_clear_cache` | `historyWork` | 試用版のタイムライン、アルバム、2 時点の比較、星、画像添付。表示名、表紙、代表、構図調整、再撮影予約、自動撮影・世代数設定、画像拡大、容量とキャッシュ解放に対応。実アバターの撮影は未確認 |

## コマンド数に現れない差

常駐アイコンには [2.x と同じ要約](../src-tauri/src/project_sync/background.rs)を表示する。[試用版の表示専用イベント](../src-tauri/src/uno_host/sync/tray.rs)は同期開始時と以後 5 秒ごとの差分を送る。確認中の操作を破棄する `status` の定期実行は行わない。

[Classic 197](uno-migration.md#classic-197-で確認できる操作) では ZIP の下層で見つかったファイル名と容量、格納先を既存の一覧応答から表示する。Unity に渡すときは引き続き書庫内の完全なパスで照合する。

Classic 193 では右パネルの絞り込みから「Unityで開く」へのキー操作と、商品のメニューから未確認のリモート保存先を照会して選び直す操作を追加。いずれも既存の配布ファイル確認と Unity の検査を使う。

Classic 192 では既存のホスト操作を使い、次の移動先と操作を追加した。

| 操作 | WinUI 3 での動作 | 残る差・照合項目 |
| --- | --- | --- |
| [改変履歴の一覧](../native/LibManor/HistoryOverview.cs) C3 | 試用版で改変履歴を有効にすると左メニューと横断検索に表示。`historyWork` の `overview` でプロジェクトごとの履歴・作業中バックアップ件数、最終記録、導入の未確認件数を返す。確認して一時停止・再開ができる。196 で `historyRecovery` の `stores` を照合し、一覧外の履歴を救出画面で開ける | [2.x の一覧](../src/pages/LocalHistoryPage.tsx)に対し、保存先は試用版に限定。登録外のフォルダーで記録を始める際は追加を確認する |
| [設定検索](../native/LibManor/LibrarySearch.cs) B4 | 194 で権限別、更新対象別など28項目を追加。設定内と横断検索で同じ索引を使う。203 で旧表記と設定のバッジを補った。プロジェクト同期は Unity 設定からも開ける | AI の権限は有効時だけ編集できる。検査先読みは 200 で追加。リモート自動コピーは試用版の検索に含めない |
| [購入履歴とログを検索](../native/LibManor/SearchPage.cs) B4 | 「購入履歴を読み込む」「金額を表示」「ラベルを管理」「未収録の名前」「未確認の更新」「検出履歴」の6件を個別に検索。移動時に[該当するボタンや見出しに一度だけフォーカス](../native/LibManor/RecordSearch.cs)する。読み込み、金額の開示、確認済みへの変更は行わない | 注文が0件のとき、金額とラベルの移動先は利用条件の説明。接続待ちや再描画中のフォーカス、戻る・進むでの位置を照合する |
| [ジャンルを検索](../native/LibManor/LibrarySearch.cs) B2 | [共通のジャンル順](../native/domain/src/genre.rs)でアセット14種とワールド10種に、それぞれ「無料」「ジャンル未設定」を加えた28件。商品が0件でも候補に出す。既存の独自ラベルも残す | 一覧での「未分類」が検索の「ジャンル未設定」に当たる。どちらの語でも検索できる。移動先で以前の検索語・対応先・保存状態の絞り込みを解除する |
| [ファイル行の右クリック](../native/LibManor/PanelFiles.cs) B2 | 行の余白もメニューの対象。保存先のファイルでは「Unityで開く」「静的検査の詳細を見る」「商品を開く」「保存先フォルダを開く」の順に、利用できる操作を並べる。行上のボタンは商品、検査、Unity、保存先の順 | 書庫の「中身を見る」やフォルダーの「開く」は先頭。書庫内の項目とは操作が異なる。狭い幅での折り返し、同名ファイルや書庫内の項目を選んだ後の復帰を照合する |
| [Unity の宛先候補](../native/LibManor/UnityTargetPicker.cs) A5 | 表示時と起動状況の再確認後に、選択中の候補か先頭の候補へフォーカス。矢印キーで候補を切り替え、Tab で操作ボタンへ移る。選択だけでは送信しない | 選択した窓が消えた場合、先頭にフォーカスしても選択は確定しない。複数の Unity を開いた状態で候補の増減、選び直し、検査への移動を照合する |

### その他の操作と確認項目

| 領域 | 移行済みの部分 | 追加で照合すること |
| --- | --- | --- |
| [画面遷移](../native/LibManor/Routes.cs) と [2.x](../src/App.tsx#L806) | 通常の一覧と詳細、戻る・進む、検索、固定、購入・ログ | セット・購入・検索結果からの直行、除外・削除後の戻り先、初回ウィザード、復旧画面、権限画面、特殊起動 |
| [検索と設定](../native/LibManor/SettingsPage.cs) | 2.x と同じ8カテゴリ、設定内検索、横断検索と説明・セット内検索、右パネルでの商品確認 | [2.x の検索索引](../src/appSearchIndex.ts) 全体の移動先、設定の変更順序と診断。MCP は試用版専用の起動引数と設定を確認 |
| [右パネル](../native/LibManor/Inspector.cs) と [タブ](../native/LibManor/PanelTabs.cs) | プレビュー、ファイル、セット、編集中のセットの下部固定、浮動表示、幅・タブ順、商品切替と BOOTH リンク、[階層移動と書庫内の閲覧](../native/LibManor/PanelFiles.cs) | [2.x の仕様](right-panel.md) に沿った戻る操作と複数画面での選択の追従。内蔵ブラウザの別窓は移植対象外 |
| [入力](../native/LibManor/Interactions.cs)・[レイアウト](../native/LibManor/Layout.cs) | キー操作、縮小、幅調整、動きの抑制、[セットへのドラッグ追加](../native/LibManor/SetDrag.cs) | 実際のドロップとキャンセル、日本語変換確定と検索確定の重複、Esc、フォーカス復帰、ナレーター、ハイコントラスト、狭幅、高 DPI、画像付きのスクロール |
| [通知と進捗](../native/LibManor/LiveLibrary.cs#L22) | 変更・前面化、進捗の件数、明示再読込、アセット更新の件数と常駐中の通知 | [従来の購読](../src/api.ts) から接続変化、ファイル単位、分類待ち、索引、アセット更新、失敗、取消、復旧の扱いを照合 |
| [起動と終了](../native/LibManor/App.xaml.cs) | 同一セッションの再表示、トレイ常駐、ログイン時の起動、試用版専用 URL の登録・解除と受信確認、終了時の設定保存とホスト停止 | [既存の初期化](../src-tauri/src/lib.rs#L185) の配布経路別の起動、通知、通常版の登録スキーム、設定反映、ワーカー、連携ファイル、更新・障害時の復旧 |
| [配布と更新](updater.md) | 開発用 Windows / Mac 起動手順 | 旧版との共存、署名、リソース、発行物の環境依存、GitHub / Store 切替、Mac 実機、ダウングレード時の保護 |

## 表の更新方法

次の読み取り専用の確認をリポジトリ直下で実行する。Node.js の標準機能のみを使う。登録とホスト分岐の書式が変わったときは抽出方法も見直す。名前を追加したら、UI の呼出箇所、渡すデータ、応答の解釈、結果が残る場所、エラー後の復帰を確認してから表を更新する。

```powershell
@'
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const read = p => readFileSync(p, "utf8");
const part = (s, a, b) => s.slice(s.indexOf(a) + a.length).split(b)[0];
const old = part(read("src-tauri/src/lib.rs"), "tauri::generate_handler![", "])")
  .split(",").map(x => x.trim().split("::").at(-1)).filter(Boolean);
const host = read("src-tauri/src/uno_host.rs");
const body = part(host, "match op.as_str() {", "\n        _ => return Err(");
const ops = [...body.matchAll(/^        ((?:"\w+"(?:\s*\|\s*)?)+)\s*=>/gm)]
  .flatMap(m => m[1].match(/\w+/g));
const startup = read("src-tauri/src/uno_host/startup.rs");
if (startup.includes('op == "historyRecovery"')) ops.push("historyRecovery");
const beforeBundle = startup.split("return bundle::dispatch(")[0];
const bundle = beforeBundle.slice(beforeBundle.lastIndexOf("if matches!(")).split(")")[0];
assert.ok(beforeBundle.length < startup.length && bundle.includes('"extensionPackage"'));
ops.push(...[...bundle.matchAll(/"(\w+)"/g)].map(m => m[1]));
if (read("native/host/src/lib.rs").includes('packet["op"] == "cancel"')) ops.push("cancel");
const rows = read("docs/winui3-command-matrix.md").split("## \u30b3\u30de\u30f3\u30c9\u6570")[0]
  .split(/\r?\n/).filter(l => l.startsWith("| ")).map(l => l.split("|"));
const names = n => rows.flatMap(row => [...row[n].matchAll(/\x60(\w+)\x60/g)].map(m => m[1]));
assert.deepEqual(names(2).sort(), old.sort());
const setup = ["trialInspect", "trialStart", "trialSourceStatus", "trialSourceAcknowledge",
  "trialTransferInspect", "trialTransferRestore", "trialTransferExport", "trialCompare", "trialEditions"];
const session = read("native/host/src/session.rs");
for (const name of setup) assert.ok(session.includes('"' + name + '"'));
assert.deepEqual([...new Set(names(3))].sort(), [...ops, ...setup].sort());
const calls = new Set([...read("native/tests/host.mjs").matchAll(/\binvoke\("(\w+)"/g)].map(m => m[1]));
const allowed = part(session, "const OFFLINE: &[&str] = &[", "];").match(/\w+/g);
const connected = part(session, "const CONNECTED: &[&str] = &[", "];").match(/\w+/g);
const trial = [...allowed, ...connected];
assert.equal(trial.length, new Set(trial).size);
assert.ok(trial.every(name => ops.includes(name)));
console.log({ registered: old.length, operations: ops.length, offline: allowed.length, connected: connected.length, direct: ops.filter(x => calls.has(x)).length });
console.log("Not called directly", ops.filter(x => !calls.has(x)).join(" "));
'@ | node --input-type=module -
```
