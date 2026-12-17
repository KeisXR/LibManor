# 検証記録

## マイセットから Unity に順番に渡す（2026-12-17）

- Windows で Rust の全体テストは 910 件成功。最終パッケージの表示名のテストを加えた後、`cargo test --manifest-path src-tauri/Cargo.toml --locked --lib` で 911 件成功、12 件は対象外。Chrome を指定した `npm test` は 628 件成功、スキップなし。`npm run build` も成功した。
- [操作ガイドの 20 節](asset-sets-guide.md#20-セットをまとめて-unity-に渡す) は検証時の画面。起動中の開発版と競合しないよう、Tauri のデバッグビルドに専用のアプリ識別子とローカルポートを設定。検証用の拡張も同じ接続先に切り替え、認証を有効にした。Unity の画面では 2022.3.22f1 と一時プロジェクトを使い、Package Manager の解決エラーを避けるため拡張のソースを一時的に `Assets/Editor` に置いた。
- 複数の Unity を開いた状態から検証用の 1 窓を選択。4 商品のうち、直下と派生フォルダで重複した 1 商品をまとめ、未取得の 1 商品を除く 3 件が選択された。1 件目を取り込むと、認証済みの通知を受けて 2 件目だけが開いた。ここで Unity 側の Cancel を押すと残り 1 件が停止し、展開済みのテキストは最初の 1 件だけだった。
- 同じセットを開き直すと、導入済みの 1 件が外れた。残り 2 件を順番に取り込み、テストファイル 3 つを確認した。表示名を直した後にも 2 件を再試験し、Unity で 1 件目は Ribbon、最後は Glasses から始まる名前で見分けられることを確認した。
- [同梱の Unity パッケージの検証](unity-import-validation.md) は一時プロジェクトで 275 項目成功。実際のスクリプト取り込みとドメインの再読み込み、同名で別の場所にあるパッケージ、失敗時の停止を含む。通知の競合は結果の保存処理から再現し、最初の結果が保たれることと、キャンセル・失敗時に再走査が始まらないことを確認した。配布版の標準ポートと VPM 導入済みのエディタを使う対話操作、Unity 6、Mac、Linux は未確認。

## Unity パッケージを順番に渡す（2026-12-17・マイセット統合前）

- Windows で `cargo test --manifest-path src-tauri/Cargo.toml --locked` は 898 件成功、12 件は対象外。`npm test` は Chrome を指定して 622 件すべて成功。`npm run build` も成功。アプリの待機・再開、送信先の違い、重複通知、キャンセル、失敗、画面を閉じた後の通知を自動テストで確認した。
- `py -B scripts/check_unity_bridge.py "<Unity 2022.3.22f1 の Unity.exe>"` は 82 項目成功。一時プロジェクトのテキストを Unity で書き出して再取り込みし、実際の完了通知で送信時の印を照合できることと、待機列が終了することを確認した。非対話の Import はこの一時テスト限定。
- Unity の画面では `BridgeTests.RunInteractive` を一時プロジェクトで実行。Package Manager がパッケージを解決できなかったため、同じ拡張を `Assets/Editor` に置き、`-noUpm` で起動した。1 件目を開いたままにしても 2 件目は表示されず、1 件目を取り込んだ後に 2 件目が表示された。2 回の完了通知の順序と両方のテキストの展開を確認した。
- 起動中の開発版が標準の実行ファイルを使用していたため、同じエントリーポイントを別名でデバッグビルドし、専用のアプリ識別子で初回画面まで確認した。その後のアプリとの往復と再コンパイルの検証は上記を参照。

## v1.1.0 の公開前確認（2026-12-16）

#105〜#107 を取り込んだ `main`（`fb4a093`）から作業ツリーを分け、アプリと両拡張の版を 1.1.0 に揃えて Windows x64 で確認した。

- `node scripts/check-release-version.mjs --tag v1.1.0` で 7 か所の版とタグが一致した。リリース本文を生成し、配布ファイル名、VPM の登録先と変更内容を確認した。
- `npm run build` と `cargo fmt --check` が成功した。Chrome を指定して `npm test` 604 件、右パネルの操作 11 件、拡張の操作 1 件がすべて成功した。スキップはなかった。
- VPM のテスト 4 件が成功した。手元で生成した一覧の配布先が v1.1.0 の ZIP を指し、SHA-256 が ZIP と一致すること、ZIP 内のパッケージが 1.1.0 であることを確認した。
- この時点では配布版のインストールとアプリ内更新、VCC / ALCOM の画面からの登録、Mac・Linux 実機は未確認。

## Windows 実機（WebView2）での複数 BOOTH アカウント・隠し巡回 WebView の確認と修正（2026-12-16）

対象はブランチ `feat/multi-booth-accounts`（`origin/main` `378de11` v1.0.2 ベース。複数 BOOTH アカウント＋コンテナタブ同時セッション＋タブなし隠し巡回 WebView）。Windows x64（MSVC / WebView2）で `origin/main` へ移植した最終状態に対する自動テスト一式と、直前の隔離構成リリースビルドによる実機確認を実行して確かめた。稼働中の本番 `VRCLibMan.exe`・本番 `library.sqlite`・本番 `booth-browser`・`vrclibman://` 登録に触れないよう、実機確認時は一時識別子（`app.vrclibman.desktop.winverify`）の `--config` を指定してリリースビルド（`--no-bundle`）を実行し、確認後に一時フォルダと検証バイナリを削除した。

### 自動テスト（Windows x64、`origin/main` `378de11` ベース）

- `npx tsc --noEmit` / `npm run build`：成功。
- `node scripts/check-release-version.mjs`：`OK: アプリ 1.0.2`。
- `cargo fmt --manifest-path src-tauri/Cargo.toml --check`：差分なし。
- `cargo test --manifest-path src-tauri/Cargo.toml --lib`：**840 件成功、0 件失敗**（無視 7 件）。`src-tauri/src/browser.rs` に追加した回帰テスト `abort_probe_wakes_wait_for_probe_load_immediately_and_blocks_post_abort_wait` を含む。
- `CHROME_PATH="C:\Program Files\Google\Chrome\Application\chrome.exe"` を指定して実行：`npm test` **588 件成功、0 件失敗、0 件スキップ**、`npm run test:tab-click` **11 件成功**、`npm run test:extension-ui` **1 件成功**。

### Windows 実機（WebView2）での確認

- **セッション分離とコンテナタブ（実アカウント 2 枠同時ログイン）**：設定画面で内蔵ブラウザを有効化し、アカウント 1・アカウント 2 の両方に実 BOOTH アカウント（pixiv / Google OAuth 経由を含む）で同時ログインした。`%LOCALAPPDATA%\app.vrclibman.desktop.winverify` 配下にメイン UI 用 `EBWebView`、アカウント 1 用 `booth-browser\EBWebView`、アカウント 2 用 `booth-browser-accounts\<store_id>\EBWebView` がそれぞれ分離生成され、右パネルのコンテナタブにアカウント別アクセント色（青／緑）と表示名が正しく表示され、左下のアカウントピルから既定アカウントを即座に切り替えられることを確認した。
- **隠し巡回 WebView（`booth-walk-*`）**：
  - 未ログイン状態（2 枠同時表示中・タブ 0 件）でのライブラリ全取得・購入履歴取得がいずれも 1 秒以内に未ログインを検知して対象枠のログイン用タブを開き、他枠タブを動かさないことを確認した。
  - 実アカウント 2 枠同時ログイン状態で、アカウント 1（商品あり）のタブを右パネルに表示したまま、アカウント 2（空アカウント）のライブラリ全取得（`/library`・`/library/gifts`・`/library/free_downloads` の 3 区分、各 1.0 秒間隔）およびタブ 0 件からの購入履歴取得（`/orders`）を実行し、アカウント 1 のセッションが混入せず 0 件で正常完了すること・アカウント 1 の表示タブが動かないことを確認した。
- **他アカウント所有ファイルの実ダウンロード（タブ 0 件・既定切替下）**：アカウント 1 のライブラリ 1 ページ目を取り込んだあと（商品 10 件・ダウンロード 10 件、ファイル行にアカウント 1 の色付きタグ表示を確認）、Web タブをすべて閉じ（タブ 0 件）、既定アカウントをアカウント 2 へ切り替えた状態でアカウント 1 所有の zip ファイル 1 件（約 22 KB）をダウンロードした。表示窓を開かずにアカウント 1 のセッションフォルダから Cookie を読んで 1 秒以内に取得・一時ライブラリフォルダへ配置され、`Zone.Identifier`（`ZoneId=3`）の付与と「ローカル 22 KB」への画面反映を確認した。
- **ログアウト・枠削除・終了クリーンアップ**：アカウント 1・2 の両タブを開いた状態でアカウント 2 をログアウトしたところ、アカウント 2 のタブが閉じて `booth-browser-accounts\<store_id>` が WebView2 のファイルロック失敗なく削除され、アカウント 1 のタブと `booth-browser` は維持された。続けてアカウント 2 の枠を削除して単一アカウント表示へ戻ること、メインウィンドウを閉じて検証プロセスが残留なく終了することを確認した。

### 見つかった不具合と修正

- **非既定／非常駐 probe 破棄時の `wait_for_probe_load` 12 秒待ち（Windows / Linux）**：アカウント追加直後に `read_booth_account_for` が `booth-probe-*` を開いて `wait_for_probe_load`（上限 12 秒、`ProbeTurn` 保持）へ入った直後、`mount_tab` が `release_probe_for_account` で probe を破棄すると、`probe_listeners` が解放されず `wait_for_probe_load` がタイムアウトまで最大 12 秒間 `ProbeTurn` を保持し続ける不具合を実機ログで再現確認した（`12:00:52` 読み込み完了 → `12:01:03` タイムアウト → `12:01:04` 確認完了）。
- **修正**：`src-tauri/src/browser.rs` の `AccountSlotRuntime` に `probe_aborted_epoch` と `abort_probe_for` を追加し、`release_probe_for_account`・`destroy_probe_for`・`destroy_session_windows_for` で待機中のリスナーを即座に切断・中断印を記録し、`open_profile_probe` で新エポック開始時に古いリスナーを掃除するようにした。あわせて `destroy_probe_for` は probe 窓が実在して破棄したときだけ 300 ms 待つようにした。
- **再確認**：再ビルド後の実機でアカウント追加をやり直し、`booth-browser.log` 上で破棄即時の切り上げと 1 秒以内の確認完了（`12:10:30` → `12:10:31`）を確認した。

### 確かめていないこと（未確認）

- 実購入に伴う購入完了ページでの自動登録・詳細裏読み取り、およびバックグラウンド常駐モード下での巡回途中キャンセルや `main` 窓破棄時の強制中断（単体テストとコード経路の確認のみ）。
- Linux（WebKitGTK）実機での動作。

## Unity エディタ拡張の VPM 配布（2026-12-15〜16）

- Windows で main（`378de11`、1.0.2）に VPM 配布の差分だけを載せ、7 か所の版が揃っていることを確認した。配布スクリプトのテスト 4 件とリリース関連のテスト 9 件が成功した。
- 生成した ZIP を一時プロジェクトの `Packages/app.vrclibman.unity` に展開し、Unity 2022.3.22f1 のバッチモードで `VRCLibMan.Editor` のコンパイル、パッケージ名と版、`Tools/VRCLibMan` のメニュー属性を確認した。ライセンスクライアントの検証と更新のエラーがログに出たが、確認用の処理は成功し、終了コードは 0 だった。
- 切り出し前の 1.0.0 では、既存の VCC / ALCOM の設定を使わず、検証専用のキャッシュに ZIP と SHA-256 を置いた。`vrc-get-vpm` 0.0.17 で一覧を読み、一時プロジェクトへの新規導入と、別の一時プロジェクトで旧タグから作った 0.9.9 からの更新を確認した。更新後の `vpm-manifest.json` の `locked` と展開先の `package.json` はともに 1.0.0 になった。
- GitHub Releases へのアップロードと公開 URL、VCC / ALCOM の画面からの登録、Mac / Linux 実機は未確認。

## v1.0.2 の公開前確認（2026-12-15）

`7998f89`（#100〜#103 のマージ後）から作った作業ツリーで、アプリと同梱の拡張を 1.0.2 に揃えて Windows x64 で確認した。

- `node scripts/check-release-version.mjs --tag v1.0.2` で 7 か所の版とタグの一致を確認。配布用の本文を生成し、ダウンロード名と変更内容を確認した。
- `npm run build`、`cargo fmt --check` が成功。Chrome のパスを指定して `npm test` が 579 件、拡張と右パネルの操作テストが 12 件成功。失敗・スキップはともに 0 件。
- 機能ごとの検証は [Unity の検索と導入判定](https://github.com/KeisXR/VRCLibMan/pull/100)、[プロジェクト同期](https://github.com/KeisXR/VRCLibMan/pull/101)、[圧縮ファイルの素材選択](https://github.com/KeisXR/VRCLibMan/pull/103) を参照。この版の配布物でのインストールとアプリ内更新、選択した素材の Unity への取り込み完了、Mac・Linux 実機は未確認。

## v1.0.1 の公開前確認（2026-12-13）

`c924618`（#96・#97・#98 のマージ後）に 1.0.1 の版番号と、別の商品に登録したファイルの移動を防ぐ修正を加えた Windows x64 での結果。

- 同じ名前の配布ファイルを持つ 2 商品で、片方の登録済みファイルをもう片方へ移せてしまうことを一時 DB とファイルで再現した。修正後は移動元の登録と、移動元・移動先にある他商品の手動リンクを保護し、競合がない場合だけ移せることを回帰テストで確認した。
- `npm run build`、`cargo fmt --check` 成功。`cargo test --locked` は 809 件成功、7 件対象外。`npm test` は 558 件成功、4 件スキップ。Chrome のパスを指定し、スキップされた 4 件を含むテストファイルと拡張・右パネルの UI テストを再実行して 37 件すべて成功。
- Windows のデバッグビルド（`tauri/custom-protocol`）を別の識別子、受信口、ダウンロード先で起動し、URL 関連付けとログイン時起動設定の変更を無効にした。検証用の起動処理から実アプリの取り込み処理へダミーの ZIP 2 件をまとめて渡し、別の商品に登録した 1 件は元の場所と登録が残り、残る 1 件だけが移動・登録されたことをファイルと SQLite で確認。Cua Driver でインポート画面の「PC のファイルを結び付ける」まで確認した。フォルダ選択からの操作は下の #98 の検証を参照。
- 未確認は配布インストーラ、アプリ内更新、Mac・Linux 実機。個別の機能の確認範囲は以下の 3 節を参照。

## プロジェクト同期の「名前の重複を直す」（2026-12-13）

Mac で作った zip を取り込んだプロジェクトで、NFD の名前と、Mac が足した NFC の写しが 2 つずつ並び、`unicode-collision` で送信が止まった件（`.meta` は Unity が写しに新しい GUID を振っていた）を、行のボタンから直せるようにした。

- 自動テスト：このコミットだけを取り出した作業ツリーで、`npx tsc --noEmit` 成功、`npm test` 560 件中 556 件成功・失敗 0・4 件スキップ、`cargo test --lib --locked` 805 件成功。エンジン（vcc-git-sync PR #19）は全テスト成功。
- 実際のアプリ：このコミットを一時フォルダへ写し、識別子を `app.vrclibman.nrtest`、受信口を 17398、製品名を `VRCLibMan Nrtest` に変え、URL の関連付けの登録とプロジェクト同期の OS 通知を外したデバッグ版（`--features tauri/custom-protocol`）を、空のデータで WMI から起動した。エンジンの設定は `VCC_GIT_SYNC_CONFIG` / `VCC_GIT_SYNC_VCC_ROOT` で一時フォルダに向け、本人のエンジン設定・ALCOM の一覧・実際のプロジェクトには触れていない。一時フォルダに、サーバー役の bare リポジトリ、先に送る PC 役、この PC 役の clone を、エンジンのテストと同じ方法（`sandbox_copy` / `mark_existing_sandbox`）で作り、実例と同じ名前（`Assets/bironist/imagePad/Prefab/` の `.txt` と `.png`、各 `.meta`）で、NFD の記録 → NFC の写しの記録 → この PC で NFC の `.meta` の GUID を振り直す、を再現した。画面は WebView2 のリモートデバッグ（9563、持ち主の親が検証用ビルドであることを確かめた）で動かし、OS の確認ダイアログは Cua Driver で OK を押した。
  - 行はエラー（文にエンジンの `unicode-collision` の詳細）になり、「名前の重複を直す…」が出た。
  - 確認には「1 つにまとめるもの（2 件）」として両方の名前（NFC・NFD、同じ大きさ、中身は同じ）と、残す GUID（記録にある `13c6c2c1…` / `6f89cb9f…`）が出た。
  - 実行後、モーダルが閉じ、上部に写した場所と「2 件をまとめ、0 件の名前をそろえました。次の同期で送ります。」が出て、行は「同期済み」に戻った。記録は `auto: <PC> <時刻> names (+0/-4 files)` の 1 件で、サーバー役にも届いた。作業ツリーは変更なし、記録には NFC の 4 件だけが残り、`.meta` は元の GUID。外した NFD の 4 件と、振り直された NFC の `.meta` 2 件は `.git/vcc-git-sync/name-repair/<時刻>/` に写っていた。
  - 「履歴・過去に戻す」に「名前の重複をまとめた」の印が出た。
  - 気づいたこと：通知の一覧には、直したあとも元のエラーの知らせが残る（いまの仕様どおり、アプリを閉じると消える）。履歴の「削除」の行は、外した NFD の名前が残した名前と同じに見える。
  - 終わったあと検証用ビルドだけを止め、データフォルダと一時フォルダを消した。起動中のインストール版、ログイン時起動の登録、`vrclibman` の関連付けには触れていない。
- そのあと、エンジンのレビューで見つけた 2 件（途中で止まったときに残すファイルが一時名のまま残る・このPCで選べない書き方の記録の中身を写さない）をエンジン側で直し、`daf4528`（vcc-git-sync#19 のマージ）に付け替えた。エンジンの `m6_names`（Windows で 7 件。消せないファイルで途中で止め、フォルダと HEAD が元どおりになることを含む）と、このリポジトリの `cargo test --locked --lib project_sync`（67 件）は成功。上の実際のアプリでの確認は付け替え前のエンジン（`50a666e`）で行った。
- 未確認：中身が違う 2 つを選んでまとめる流れ（自動テストだけ）。Mac の実機。付け替えたあとのエンジンでの実機の確認。実際のプロジェクト（KeiRoom3-1124maczip）での実行。

## インポート画面の「PC のファイルを結び付ける」の作り直し（2026-12-13）

ライブラリのフォルダを `Downloads\VRCLibMan`（ダウンロードの待機場所そのもの）にしていると、移し終えたファイルが「ダウンロードフォルダに残っているファイル」に出続け、「移す」を押しても消えなかった。その場所のファイルは整理済みとして一覧に出さないようにし、空になった商品フォルダは起動時と「移す」のあとに片付ける（中身のあるフォルダには触れない）。「移す」は自動整理がオフでも動き、移せないファイルにはボタンを出さない。「別のフォルダから取り込む」は結び付けられるものだけを前に出し、登録済み・商品が分からないものを「対象外」に畳み、「ライブラリへ移動」（上書きしない）を足した。

- 自動テスト：`cargo test --lib` 807 件成功、失敗 0、7 件は対象外（この節で 3 件足した。main から作ったブランチで数えた）。`npm test` 559 件中 555 件成功、失敗 0、4 件スキップ（サブフォルダ表示の検査 1 件を足した。同じく main から作ったブランチ）。
- 実際のアプリ：HEAD にこの節の変更だけを重ねて一時フォルダへ写し、識別子を `app.vrclibman.sectest`、受信口を 17398、ログイン時起動の登録名を `VRCLibMan Sectest` に変えたリリース版を WMI から起動した。データは本人の `library.sqlite` の写し（`node:sqlite` の backup）で、写しの中だけリモート自動同期・プロジェクト同期・自動確認・MCP・Unity 連携・ログイン時起動を切った。画面は WebView2 のリモートデバッグ（9461、持ち主の親が検証用ビルドであることを確かめた）で動かし、OS のフォルダ選択は Cua Driver で操作した。
  - 本人と同じ設定（ライブラリ＝`Downloads\VRCLibMan`）で起動：「残っているファイル」は出なかった。本人の `Downloads\VRCLibMan` の空の商品フォルダ 68 個が起動時に片付き、ファイル 32 件はどれも動かなかった（起動の前後で数えた）。
  - 写しの設定だけをライブラリ＝一時フォルダ・自動整理オフに変えた：33 件すべてに「移す」が出た（理由は「自動整理がオフのため…」）。テスト用に置いたファイル 1 件の行だけを押し、一時フォルダのライブラリへ移り、空になった商品フォルダが消え、行が消えた。本人のファイル 32 件はそのまま。
  - 「別のフォルダから取り込む」：一時フォルダのダミー 5 件で「5 件のうち、3 件を商品と結び付けられます」、対象外 2 件（登録済み 1・分からない 1）。移動（元が消えた）・コピー（元が残った）・その場で登録（動かない）を 1 件ずつ行い、写しの DB の保存先がそれぞれ正しく、移動元の古い記録が消えたことを確かめた。登録したものは照合し直した一覧で「対象外」に移った。
  - 見つけて直した：照合結果の行のサブフォルダ欄に、Rust が返す `\\?\` 付きのパスがそのまま出ていた。直したあと `sub/deep` と出ることを実機で確かめた（単体テストも足した）。
  - 終わったあと検証用ビルドだけを止め、データフォルダは `.run-20261213` に名前を変えて残し、前回の検証のデータを元の名前に戻した。起動中のインストール版（17321）、本人のデータベース、ログイン時起動の登録には触れていない。
- 未確認：「すべて移す」は本人のファイル 32 件も移すため押していない（1 件ずつの「移す」と同じ命令を順に呼ぶ）。Mac・Linux の実機。

## 2 本目の列の開閉で左サイドバーがちらつく不具合（2026-12-13）

ジャンル列・設定の列を開閉すると、左サイドバーのラベルまで出し直しの動き（`rail-label-in`）が走り、ちらついていた。アイコンだけ⇔ラベル付きが切り替わる列にだけ動きを付けるようにした（`railMotionFlip`、`data-rail-flip` / `data-genre-flip`）。

- 自動テスト：`npm test` 559 件中 555 件成功、失敗 0、4 件スキップ。
- 実際のアプリ：`release/1.0.0` の作業ツリーを一時フォルダへ写し、識別子を `app.vrclibman.flickertest`、受信口を 17398、ログイン時起動の登録名を `VRCLibMan Flickertest` に変え、`register_all` を外し、ダウンロードフォルダを一時フォルダへ向けたデバッグ版（`--features tauri/custom-protocol`）を、空のデータで WMI から起動した。窓は 1600×950。WebView2 のリモートデバッグ（9555、持ち主の親が検証用ビルドであることを確かめた）で開閉ボタンを押し、押してから 400ms の各フレームで、両方の列のラベルの不透明度と動きの有無を記録した。
  - 設定の列・アセットのジャンル列を閉じる・開く（各 2 回）：左サイドバーは不透明度 1 のまま、動きのあるフレーム 0。付いた印は `data-rail-motion` と `data-genre-flip` だけ。2 本目の列はラベルが出し直された（不透明度 0 から、14〜15 フレーム）。
  - 比べるため左サイドバーを閉じる・開く：左サイドバーだけが出し直され（不透明度 0 から、14〜15 フレーム）、ジャンル列は動かなかった。印は `data-rail-flip`。
  - 終わったあと検証用ビルドだけを止め、データフォルダを消した。起動中のインストール版（17321）と本人のデータ、ログイン時起動の登録には触れていない。
- 未確認：Mac・Linux の実機。

## v1.0.0 の Windows 実機確認（2026-12-12）

対象は `8fc5f28`（`release/1.0.0`、版番号を 1.0.0 に上げた作業ツリー）に、この節の修正を載せたもの。Windows 11 Pro（10.0.26300）x64、Rust 1.99.1、Node 24.18.0、WebView2 ランタイム 158.0.4370.61、Chrome 159.0.8154.58。モニターは 2 枚（主 1920×1080、副は左の x=-1920、どちらも 100%）。BOOTH にはログインしていない。

### 進め方

- 検証用ビルド：ソースを一時フォルダへ写し、識別子を `app.vrclibman.sectest`、受信口を 17398、`--mcp` の読むデータの識別子も同じに変えた。ダウンロードフォルダは環境変数で一時フォルダへ向けた。**ログイン時起動の登録名も `VRCLibMan Sectest` に変えた**（`tauri_plugin_autostart::Builder::app_name`）。変えないと、起動時の `sync_login_item(false)` が本人の `HKCU\…\Run\VRCLibMan` を消すため（今回は登録が変わっていないことを起動の前後で確かめた）。`cargo build --release --features tauri/custom-protocol` のリリース設定。同梱物（`extension`・`agent-skill`・`unity-package`）は作業ツリーのものを実行ファイルの横へ写した（`target` の横に残っていたものは古かった）。
- 起動は WMI（`Win32_Process.Create`）で行った（2026-11-18 の「進め方」）。画面は WebView2 のリモートデバッグで動かし、OS のファイル選択・保存のダイアログと内蔵ブラウザの見た目は Cua Driver で操作・撮影した。内蔵ブラウザのタブは別の WebView2 環境なのでリモートデバッグにはつながらない。
- 起動中のインストール版 VRCLibMan（17321）・Unity エディタ・本人のデータには触れていない。

### 自動テスト

- `cargo test --lib`：800 件成功、失敗 0、7 件は対象外。この節で 4 件足して 804 件（下の修正の検査を含む）。
- `CHROME_PATH` を指定した `npm test`：573 件すべて成功（この節で足した強制ダークの検査 1 件を含む）。`test:extension-ui`（1 件）・`test:tab-click`（11 件）も成功。`test:browser-layout` は Linux の WebKitGTK 用なので Windows では動かしていない。
- 同期エンジン vcc-git-sync（`Cargo.toml` が指す `2e4d074`）の `cargo test -p vcc-git-sync --no-default-features --features native-tls`：単体 175 件と結合テスト 16 組（254 件）がすべて成功。Windows の git で、コピーした `.git/config` から元の `core.hooksPath` を消すこと（`copied_git_config_keeps_only_the_settings_the_engine_needs`）、元の hooks を持ち込まないこと（`copied_git_dir_does_not_keep_the_original_hooks`）、一時フォルダの空の hooks を指して git を動かすこと（m0_safety の他の検査）を含む。`m4_forgejo` は本物のサーバー用の環境変数が無いので中身を飛ばしている。
- `staged_download_rejects_windows_symlinks_when_creation_is_allowed` は成功と出るが、この PC ではシンボリックリンクを作る権限が無く（エラー 1314）中身を飛ばしている。ジャンクションは権限なしで作れるので、ジャンクションで同じことを確かめる `staging_refuses_a_junction_at_either_level_on_windows` を足した（`Downloads\VRCLibMan` と `Downloads\VRCLibMan\<商品ID>` のどちらがジャンクションでも断り、先にあるファイルを候補にせず、書き込まない）。これまで unix の symlink 版しかなかった。

### 初回セットアップとインポート画面

- 空のデータから起動し、「ようこそ → BOOTH の読み込み方（両方）→ 保存先 → 終了と起動の設定」の 3 画面を通り、「完了して取り込みへ」でインポート画面の 2 ステップ（「BOOTH の商品をまとめて取り込む」「すでに PC にあるファイルを登録する（任意）」）が出た。
- 保存先の「フォルダを選ぶ」は OS のフォルダ選択を通して値が入った。拡張のフォルダは `%LOCALAPPDATA%\app.vrclibman.sectest\browser-extension` に v1.0.0 で用意された。

### 受信口（リリースビルド）

受信口へ直接送って確かめた（`scratchpad` の確認スクリプト。トークン・鍵の値は記録していない）。2026-12-10〜11 の macOS の結果と同じだった。

- `Content-Length: 9999999999999` に 4 ms で 401（Origin と鍵の無い要求なので 401）を返し、その後も応答した。20,000 文字の要求行に 431。本文を送らない誤ったトークンの MCP 要求に 0 ms で 401。
- Origin 付きの `/mcp/*`・`/unity/*`・`/mcp/hello`・`/unity/hello` に 403。
- `/mcp/hello`・`/unity/hello`・`/extension/hello` の証明が手元のトークン・鍵から計算した値と一致し、応答にトークン・鍵は含まれなかった。
- `/pair`：Origin なし・Web の Origin に 403、誤ったコードに 401、正しいコードで鍵を返し、2 回目も同じ鍵（DB の `extension_key` と一致）。`/health` は鍵でも従来のコードでも 200、誤った鍵は 401。
- 拡張の誤ったコード 4 回の 401 のあと 429。MCP の誤ったトークン 5 回の 401 のあと 429、その直後の正しいトークンは 200。締め出し中も hello は答えた。
- 誤った鍵で本文の途中で止めた接続 40 本は、どれも約 15 ms で 401 / 429 を返して閉じ、そのあいだの別の要求に 3 ms で答えた。
- **正しい鍵**で本文の途中で止めた接続は、1 本ごとに受け口のスレッドを 30 秒（`BODY_TIMEOUT`）止めていた。2 本で別の要求が 59.5 秒待たされた（止めた側は 30 秒・60 秒で 413 を受けて閉じた）。拡張向けの要求は 1 本のスレッドが順に読み、本文の期限はそのスレッドが読み始めた時点から数えるため。macOS の 12-10 の確認は認証を通らない要求で行ったので見えていなかった（コードは共通で、OS によらない）。同じことは、締め出し中でないときのペアリングコードと、MCP の正しいトークン（`/mcp/*` の「処理中」の枠を使わない問い合わせ）でも起きる。
- **直した**：ヘッダーだけで認証を通る要求の本文がまだ届いていなければ、受け口のスレッドでは読まずに別のスレッドで読み切り（上限＋1 バイトまで、期限は今までどおり）、読み終えてから受け口の列に戻す（`prefetch_limit` / `Request::prefetch_body`）。本文がヘッダーと一緒に届いている普通の要求は今までどおりその場で読み、スレッドを作らない。認証の判定は `respond` と同じ締め出しの状態で行い、締め出し中はペアリングコードを確かめない（先に読むかどうかの違いからコードの当たり外れが分からない）。締め出しの記録はしない。認証前の相手の本文は今までどおり読まない。直した版で、正しい鍵で止めた接続 2 本・40 本、ペアリングコードで止めた 40 本、MCP の正しいトークンで止めた 2 本のどれがあっても、別の要求に 1〜3 ms で答えた（止めた側は 30 秒で 413 を受けて閉じる）。分かれて遅れて届く本文が欠けずに届くことと、直す前の作りではほかの要求が待たされることは単体テスト（`a_trusted_sender_that_stalls_mid_body_does_not_hold_up_the_receiver`）で確かめた。確認スクリプトの残り 22 項目は前と同じ結果だった（MCP の締め出しはスクリプトの送り方の誤りで 405 になったので、別のスクリプトで 401×5 のあと 429、直後の正しいトークンで 200 を確かめた）。

### `--mcp`

- 検証用アプリを相手に initialize・ツール一覧（5 件）・`list_avatars` が成功した。
- アプリを止め、17398 に偽の受信口（hello に 404、または誤った証明を返す）を立てると、中継は `/mcp/hello` を 3 回送っただけで Authorization を一度も送らず、「VRCLibMan ではない可能性があります」を返した。

### CSP（メイン画面）

コンソールと `securitypolicyviolation` を起動中ずっと記録した。3 回の起動を通して CSP の行・違反は 0 件だった。

- 初回セットアップ、OS のフォルダ選択を通したあとの画面、インポート画面、アバター一覧・詳細、アセット、設定。
- アバター詳細の「画像を変更」：OS のファイル選択を通し、`hero_images` の画像が asset プロトコルで表示された。
- 設定の「分類改善用データを書き出す」：OS の保存ダイアログを通して書き出せた。JSON にパス・トークン・Cookie は含まれなかった。引き継ぎ文書の「ZIP に書き出す」は今の画面に無いので、保存ダイアログを通る書き出しとしてこれで代えた。
- ログイン後のサイドバーのアカウント表示と、ファイルを受け取っている間のダウンロード一覧は、BOOTH のログインが要るので見ていない。

### ファイル整理（起動時の回収）

一時のダウンロードフォルダの `VRCLibMan\8800101\` に印付き（`ZoneId=3`）と印なしの zip、`VRCLibMan\8800102` を外のフォルダへのジャンクションにして起動した。

- 印付きはライブラリの `8800101` へ移り、印をそのまま保った。印なしは印なしのまま移った（`a_copy_keeps_the_mark_of_its_source_and_an_unmarked_file_stays_unmarked` と同じ決まり）。
- ジャンクションの商品フォルダは辿らず、先のファイルは移動も変更もされなかった。

### 内蔵ブラウザ

- **強制ダークの不具合（直した）**：ページの読み込みが終わるまで元の白い画面のままだった。文書開始のスクリプトが `document.documentElement` の無いときに何もせず抜けていた（`if(!root)return false;`）。WebView2 の文書開始のスクリプト（`AddScriptToExecuteOnDocumentCreated`）は `html` を作る前に動くので、Windows では毎回この分岐を通り、読み込み完了時の評価まで暗くならなかった。WKWebView は `html` を作ったあとに動くので macOS では起きない。スタイルシートと印を `html` ではなく文書に付けるようにし、代わりの `style` 要素の経路だけ `html` を待つようにした（`browser_dark.rs`）。Chromium の `Page.addScriptToEvaluateOnNewDocument`（同じ時点で動く）で読み込み途中の色を見るテスト `test/force-dark-document-start.test.mjs` を足した。変更前のスクリプトでは `none`（白）で失敗し、変更後は `invert(1)` で通る。Rust 側の `the_chromium_test_runs_the_current_document_start_script` で、テストが読むスクリプトの写しを今のものに保つ。直したビルドで、6 秒かかる画像を持つ確認用ページへ移動した直後（「読み込み中…」の間）からページが暗いことを撮って確かめた。
- 強制ダークの見た目：手元の確認用ページで、白地が黒、黒い文字が白、赤い見出しは色相が反転（仕様）、`img`・インラインの背景画像・YouTube の埋め込み（`youtube-nocookie.com/embed/`）は元の色のままだった。BOOTH のログインページと、そこから移る pixiv のログインフォームも暗くなり、入力欄・プレースホルダー・ロゴは読めた。メールアドレス欄にダミーの文字を打つと暗い地に白で表示され、入力できた（送信していない）。
- 分離：`detachTab` を副モニター（負の座標）の (-1500, 300) で送ると、別窓は (-1493, 272) に出た（y は仕様どおり 28 引き、x の 7px は Windows の枠）。別窓でも強制ダークとページの状態は保たれ、`dockTab` でパネルへ戻った。ただし窓の大きさ（1202×852）をモニターの作業領域に収める調整は無く、(−400, 1000) で離すと窓は (−393, 972) に出て、作業領域（下端 1032）に残るのはタイトルバーの辺りだけだった（つかんで戻せる）。
- **直した**：別窓を、離した位置の下にあるモニター（無ければいちばん近いモニター）の作業領域に収める（`fit_detached_window`）。収まるときは離した位置のまま、はみ出すときは内側へ寄せ、作業領域が窓より小さいときは最小の大きさ（640×480）までは窓を縮める。モニターごとの倍率で論理座標に直して比べる。直した版で、(−400, 1000) で離すと窓は (−1200, 182)（見える枠は −1193〜9、182〜1034）に出て、副モニターの作業領域にほぼ収まった（Windows の見えない枠の分だけ、右へ 9px・下へ 2px はみ出す）。起動し直した直後でも同じだった。(−1500, 100) で離すと (−1500, 72) のまま動かなかった。最初の 1 回だけ (−1488, 123) に出たが、その後の 2 回は再現しなかった。倍率の違うモニターでは確かめていない。
- メニュー：右パネルの「タブを追加」のメニューを開くと、ネイティブのページは隠れて「メニューやダイアログを閉じると、ここにページを表示します。」に替わり、メニューは手前に描かれた。メニューの外を押して閉じるとページが戻った。
- 閲覧データの削除：BOOTH と pixiv を開いて Cookie ができた状態で `clear_booth_session` を呼ぶと、タブと表示先がすべて閉じ、`booth-browser` フォルダが丸ごと消え、`booth_session_stored` が false になった。メイン画面の `EBWebView` は残った。

### 確かめていないこと

- BOOTH にログインする操作すべて（新着取り込み、1 件取り込み、自動フォルダ確認、ダウンロード、印、ログイン後の CSP、全取得の対象タブの固定）。
- 右パネルの境目やタブを実際のマウスでドラッグしてネイティブのページの上を通すこと（Cua Driver が前面での操作を求めたので、作業中の PC の操作を奪わないよう行わなかった）。
- 分離に失敗したときにパネルへ戻ること（失敗を起こす手段が無い。`MoveToken` の単体テストまで）。
- 倍率の違うモニターをまたぐ分離（この PC は 2 枚とも 100%）。
- Unity エディタでの `/unity/hello` の往復、Edge・Chrome に読み込んだ拡張での操作、インストーラとアプリ内更新。

### 見つけて直したもの

- 強制ダークが WebView2 では読み込み完了まで効かなかった（上の「内蔵ブラウザ」）。
- 正しい認証で本文の途中で止めた接続が、受け口を 1 本 30 秒ずつ止めていた（上の「受信口」）。
- 別窓が作業領域に収まらず、画面の外に出ることがあった（上の「内蔵ブラウザ」の「分離」）。

## macOS 実機での `about:blank` 退避後のダウンロードと遅延読み込みの確認（2026-12-09）

対象はブランチ `perf/reduce-webview-memory`（`1b4d0d3`。コードは `097c6d4` と同一）と比較基準 `eb98d09`（`origin/main` v0.9.8）。Apple Silicon Mac で `npm run build` + `cargo build --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol` の埋め込みバイナリをクリーン起動して確かめた。操作の自動化には環境変数で有効にする一時的な検証口（`read_booth_account` の再実行、1 件の受け取り、メイン画面での読み取り専用スクリプト実行）をデバッグビルドにだけ足し、確認後に削除した（コミットしていない）。ライブラリへの配置・DB 更新・ログアウトは行っていない。

### `about:blank` 退避後のアカウント確認と 1 件のダウンロード（フェーズ 1）

- 起動時のアカウント確認は起動 +2 秒で終わり、`booth-probe` の現在 URL が `about:blank` になった。このときの `booth-probe`（`WebContent`）は Footprint `24 MB`（`WebKit Malloc` Dirty `16 MB` / Reclaimable `246 MB`）、本体 `59 MB`、メイン UI `71 MB`。
- `about:blank` に退避した状態から 2 回目の `read_booth_account` を実行し、ログイン済みのアカウントが `378 ms` で返った。完了直後は一時的に `accounts.booth.pm` を表示し、3 秒後には再び `about:blank` に戻った。`booth-probe` は `24 MB`（`WebKit Malloc` `16 MB`）のままで、20 秒後も同じだった。
- `about:blank` の状態のまま、ライブラリにある最も小さいファイル 1 件を `booth_cookie_header` + `receive_without_window` で一時ディレクトリへ受け取った。HTTP 成功で `10,652` バイト（DB の記録サイズと一致、zip の先頭バイト、HTML ではない）を `284 ms` で受信し、ログインページへの転送は起きなかった。受信の前後とも `booth-probe` は `about:blank` で、受信後も `24 MB` のまま。一時ディレクトリはその場で削除した。
- 不具合は見つからなかった。

### 一覧の `loading="lazy"` と高速スクロール（フェーズ 2-1）

同じ条件で `eb98d09` と `097c6d4` 相当をそれぞれ起動し、アバター一覧 → アセット → 購入履歴 → 対応商品が最も多いアバター詳細（18 件）の順に移って各画面 6 秒後（スクロール前）を測り、`.app-shell .main` を 60 ms ごとに 1 画面分ずつ最下部まで送ったあと（約 4 秒後）を測った。表示域は 768 px、表示密度はコンパクト（`img.thumb` は全件 48×48）。値はメイン UI `WebContent` の Footprint で、画面遷移ごとに累積する。

| 画面（`img.thumb` 数） | 読み込み済み（前） `eb98d09` / `097c6d4` | Footprint 前→後 `eb98d09` | Footprint 前→後 `097c6d4` |
| --- | ---: | ---: | ---: |
| アバター一覧（14） | 14 / 14 | 72 → 76 MB | 72 → 76 MB |
| アセット（100） | 100 / 5 | 101 → 115 MB | 97 → 108 MB |
| 購入履歴（50） | 50 / 7 | 112 → 116 MB | 105 → 113 MB |
| アバター詳細（49） | 49 / 5 | 147 → 118 MB | 150 → 115 MB |

- `097c6d4` では、画面外のサムネイルが初期表示で読み込まれず（アセット 95 件、購入履歴 43 件、アバター詳細 44 件が保留）、初期表示時の外部画像要求はアセット `5` 件（`eb98d09` は `100` 件）、購入履歴 `7` 件だった。アバター一覧は画像のあるカードが上から約 2 画面に収まるため、どちらも 14 件すべてを読み込んだ。
- 高速スクロール中に表示域内で未読み込みだった画像は最大 1 枚で、スクロール終了から約 0.5 秒で表示域内はすべて読み込まれた。読み込み失敗は両コミットとも 0 件、スクロール中の `scrollHeight` は変わらず、サムネイルの寸法も全件 48×48 のままでレイアウトのずれはなかった。
- アバター詳細でスクロール後も 23 件が未読み込みに残ったが、すべて閉じた「汎用」の `<details>` の中の画像だった（`eb98d09` では閉じたまま読み込まれる）。開いてスクロールすると 49 件すべてが読み込まれ、失敗は 0 件だった。
- メモリの差は、アセットのスクロール後に `-7 MB`（`Untagged (graphics)` `11 MB` → `6.5 MB`）、購入履歴で `-3〜7 MB`、全画面を回った後で `-3 MB`（`118 MB` → `115 MB`）程度で、Footprint 全体に対しては小さい。`Owned physical footprint (graphics)` の Dirty はどちらも `28〜32 MB`（アバター詳細の表示直後は `59 MB`）で差がなかった。主な効果は画面外の外部画像要求とデコードを表示まで遅らせることにある。
- 画像は WebKit のキャッシュが温まった状態で測ったため、読み込み待ちの時間は初回取得より短く出ている。
- 不具合は見つからなかった。

### 確かめていないこと

- Windows（`WebView2`）・Linux（`WebKitGTK`）実機での動作とメモリ計測。
- 通常密度（非コンパクト）表示と、キャッシュが空の状態での読み込み待ち時間。

## macOS 実機での省メモリ計測比較（2026-12-09）

Apple Silicon Mac 上で、同じ条件のクリーン起動（`npm run build` + `cargo build --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol` による埋め込みバイナリ `src-tauri/target/debug/tauri-app`）で 3 コミットの `footprint` を比較計測した。

### 測定条件

- ライブラリ規模：アバター `926` 件、商品 `161` 件（起動直後は初期画面の「アバター」一覧を表示）
- 操作条件：BOOTH ログイン済み、起動後は無操作、内蔵ブラウザのタブは開かない
- 測定時点：起動 +20 秒、起動 +90 秒（`footprint -p` の値）

### クリーン起動のプロセス別メモリ比較

| コミット / 状態 | 時点 | 本体 (`tauri-app`) | `WebKit.GPU` | メイン UI (`WebContent`) | `WebKit.Networking` | `booth-probe` (`WebContent`) | 合計目安 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `eb98d09`（`origin/main` v0.9.8 基準） | +20 秒 | 60 MB | 16 MB | 74 MB | 7,137 KB (約 7.0 MB) | 79 MB (`WebKit Malloc` 64 MB / Reclaimable 196 MB) | 約 236 MB |
| `eb98d09`（`origin/main` v0.9.8 基準） | +90 秒 | 52 MB | 16 MB | 74 MB | 6,993 KB (約 6.8 MB) | 75 MB (`WebKit Malloc` 59 MB / Reclaimable 200 MB) | 約 224 MB |
| `274fa9f`（フェーズ 1 のみ） | +20 秒 | 60 MB | 16 MB | 73 MB | 6,977 KB (約 6.8 MB) | 22 MB (`WebKit Malloc` 15 MB / Reclaimable 96 MB) | 約 178 MB |
| `274fa9f`（フェーズ 1 のみ） | +90 秒 | 45 MB | 16 MB | 73 MB | 6,865 KB (約 6.7 MB) | 22 MB (`WebKit Malloc` 15 MB / Reclaimable 96 MB) | 約 163 MB |
| `097c6d4`（フェーズ 1 ＋ フェーズ 2-1） | +20 秒 | 50 MB | 16 MB | 72 MB | 7,233 KB (約 7.1 MB) | 54 MB (`WebKit Malloc` 45 MB / Reclaimable 67 MB) | 約 199 MB |
| `097c6d4`（フェーズ 1 ＋ フェーズ 2-1） | +90 秒 | 54 MB | 16 MB | 72 MB | 7,073 KB (約 6.9 MB) | 54 MB (`WebKit Malloc` 45 MB / Reclaimable 67 MB) | 約 203 MB |

- **フェーズ 1（`about:blank` 退避）の効果**：
  - `eb98d09` では `booth-probe` が +20 秒〜+90 秒で `79 MB → 75 MB`（`WebKit Malloc` Dirty + Reclaimable 合計約 `260 MB → 259 MB`）を保持したまま残った。
  - 退避を入れた `274fa9f`・`097c6d4` では、`booth-probe` の Dirty + Reclaimable の総量が `111〜112 MB`（`eb98d09` 比で半分以下）へ縮小し、Footprint は `22 MB`（WebKit `bmalloc` の Dirty→Reclaimable 回収が進んだ場合）〜 `54 MB`（回収前）に下がった。
  - なお、`274fa9f` の事前測定中（BOOTH ログイン直後の 2 回目確認 `11:57:55-56`）では、2 回目の `accounts.booth.pm` 確認完了と `about:blank` 再退避が成功し、その後の `booth-probe`（PID `52249`）が `30 MB`（`WebKit Malloc` 19 MB / Reclaimable 261 MB）で維持されることも実機で観測した。
- **フェーズ 2-1（`<Thumb>` の `loading="lazy"`）の初期画面での差**：
  - 初期画面の「アバター」一覧（926 件・無操作）でのメイン UI `WebContent` は、`eb98d09` / `274fa9f`（`74 MB` / `73 MB`、`WebKit Malloc` `34 MB`、`Owned graphics` `28 MB`、`Untagged graphics` `1.1 MB`）に対し、`097c6d4` は `72 MB`（`WebKit Malloc` `33 MB`、`Owned graphics` `28 MB`、`Untagged graphics` `816 KB`）で、初期表示単体では 1〜2 MB 差にとどまった。
- **補足（計測開始前の長時間稼働プロセスとの違い）**：
  - 計測前に確認した長時間稼働中の `/Applications/VRCLibMan.app`（約 561 MB：メイン UI `222 MB`、`WebKit.WebContent` 別プロセス `228 MB` 等）と比べ、クリーン起動では `eb98d09` でも約 `224〜236 MB` であり、残りの増加は長時間の画面遷移・スクロールや BOOTH 閲覧・再読み込みに伴って蓄積する分とみられる。

### 未確認項目

- ログイン済み状態でのアセット 1 件ダウンロード（`booth_cookie_header` 経由の実ダウンロード動作）（のちに上の節で確認済み）
- 商品数が多い一覧（アバター詳細・アセット・購入履歴）での高速スクロール時の遅延読み込み描画とメモリ増加量の比較（のちに上の節で確認済み）
- Windows（`WebView2`）・Linux（`WebKitGTK`）実機での動作とメモリ計測

## メイン画面 `<Thumb>` の `loading="lazy"` 追加（2026-12-09）

対象はブランチ `perf/reduce-webview-memory`（全 OS 共通）。macOS 上で型検査・本番ビルド・単体テスト・ヘッドレス Chrome による `npm run dev` 見本画面の確認を行った。

### 変えたこと・期待効果

- `src/ui.tsx` の `<Thumb>` 内の `<img>` に `loading="lazy"` を `src={src}` より前に追加した（WebKit が `src` 設定時に `loading` を参照するため）。寸法は CSS（通常 64px / `density-compact` 48px / `small` 44px）が管理するため `width` / `height` 属性は付けず、`decoding="async"` もちらつき防止と効果切り分けのため付けていない。CSP と `remoteImageUrl` の範囲は変更していない。
- **期待効果**: 画面外のサムネイル画像のデコード・保持を遅延させ、商品数が多い一覧（アバター一覧・アバター詳細・アセット・購入履歴など）でメイン WebView の画像メモリを抑える。
- **副次効果**: 未保存サムネイルについて、画面外にある商品の `booth.pm` / `pximg.net` への外部リクエストをスクロール表示時まで遅らせ、初期表示時の外部通信を削減する。

### 確かめたこと

- `npx tsc --noEmit`：エラーなし。
- `npm run build`：成功。
- `npm test`：485 件中 482 件成功、失敗 0、スキップ 3（実ブラウザ用の別コマンド 3 件）。`test/media.test.mjs` で `<Thumb>` の `<img>` が `loading="lazy"` を `src` より前に持ち、`width` / `height` / `decoding` を持たないこと、`.thumb` / `.thumb.small` / プレースホルダ描画を確認した。
- `npm run dev`（`?browser=1`）をヘッドレス Chrome（1440×1000）で開き、アバター一覧（2 件）・アバター詳細（5 件）・アセット（5 件）・購入履歴（22 件）の表示・クリック・スクロールとコンソールエラー 0 件を確認した（確認後に `npm run dev` と Chrome を終了済み）。

### 確かめていないこと

- 実機デスクトップ WebView（`WKWebView`・`WebView2`・`WebKitGTK`）での遅延読み込みとスクロール時の描画、通常密度（非コンパクト）での見本画面表示。
- 大量商品ライブラリでの実メモリ削減量と、クリーン起動した実機での `footprint` 計測比較（稼働中の `/Applications/VRCLibMan.app` を保護するため未実施）。

## macOS 常駐 `booth-probe` の `about:blank` 退避（2026-12-09）

対象はブランチ `perf/reduce-webview-memory`（`origin/main` `eb98d09` v0.9.8 ベース）。macOS（Rust 1.99.1）で単体テストと書式検査を行った。

### 変えたこと

- `src-tauri/src/browser.rs` に `probe_park_script`（`location.replace("about:blank")`）・`probe_load_url_counts`（`about` スキームを除外）・`park_resident_probe` を追加し、macOS 常駐の `booth-probe` が `read_booth_account` の結果を得た後（`ProbeTurn` 解放前、`Blocked` を除く全経路）に `about:blank` へ移るようにした。既存の `reload_resident_probe`・`probe_reload_script`・非常駐 OS の `drop_probe_after_account_read` 経路は変更していない。
- `open_profile_probe` の `on_page_load` で `probe_load_url_counts(payload.url())` を通った `PageLoadEvent::Finished` だけを完了扱いとし、退避先 `about:blank` の完了で `PROBE_LOAD_GEN` / `PROBE_FINISHED_EPOCH` が進まないようにした。
- `docs/builtin-browser.md` の確認用 WebView 契約に、読み終えたら `about:blank` へ移してページ側のメモリを解放する旨を追記した。

### 確かめたこと

- `cargo fmt --manifest-path src-tauri/Cargo.toml --check`：差分なし。
- `cargo test --manifest-path src-tauri/Cargo.toml --lib`：699 件成功、失敗 0（無視 7）。`browser::tests::resident_probe_parks_on_about_blank_after_account_read_and_ignores_about_loads`（`probe_load_url_counts`、`park_resident_probe` の契約、`read_booth_account` の呼び出し位置）と `quiet::tests::parked_about_blank_stays_pending_and_never_turns_into_logged_out`（`about:blank` を未ログインに誤判定しないこと）を含み、既存の `booth-probe` テストもすべて通った。

### 確かめていないこと

- 実際の `WKWebView` での `booth-probe` の `about:blank` 退避と、2 回目以降の `read_booth_account` による再読込の動作。
- クリーン起動した実機での `footprint` 計測と `origin/main` との比較（稼働中の `/Applications/VRCLibMan.app` を保護するため未実施）。

## macOS 内蔵ブラウザの閲覧データ削除（ログアウト）修正（2026-12-09）

対象はブランチ `fix/macos-clear-website-data`（`eb98d09` の上）。macOS 27.2.1（arm64）、Rust 1.99.1、Node v26.13.1 で確かめた。仕様は [内蔵ブラウザ](builtin-browser.md#有効にしたときの動作ログイン状態アカウント表示) と [右パネル](right-panel.md#7-os-ごとの違い)。

### 変えたこと

- `src-tauri/Cargo.toml` の `[target.'cfg(target_os = "macos")'.dependencies]` に `objc2-foundation` の `NSDate` / `NSSet` / `NSUUID` feature と `objc2-web-kit`（`std`, `block2`, `WKWebsiteDataStore`）を追加し、`src-tauri/Cargo.lock` を更新した（`tauri-app` の依存への `objc2-web-kit` 追加のみ）。
- `src-tauri/src/browser.rs` の `clear_macos_data_store` で、`fetch_data_store_identifiers` による存在確認のあと、`remove_data_store` ループに入る前に `clear_macos_website_data(app).await?` を呼ぶようにした。
- `clear_macos_website_data` はメインスレッド上で `WKWebsiteDataStore::dataStoreForIdentifier(&NSUUID::from_bytes(BOOTH_DATA_STORE_ID), mtm)` を取得し、`removeDataOfTypes_modifiedSince_completionHandler` で `allWebsiteDataTypes`（1970-01-01 以降）を削除して完了ハンドラの通知を `recv_timeout(10秒)` で待つ。
- `logout_refuses_a_second_webview_while_the_booth_window_exists` に、`clear_macos_website_data` が `remove_data_store` より前に呼ばれることと、`removeDataOfTypes_modifiedSince_completionHandler` / `allWebsiteDataTypes` / `recv_timeout` の呼び出し・禁止呼び出し不在を検証するソース検査アサーションを追加した。

### 確かめたこと

- `npm run build`：`tsc && vite build` が成功（180 モジュール変換）。
- `cargo test --manifest-path src-tauri/Cargo.toml --lib`：697 件成功、0 件失敗、7 件無視（`browser::tests::logout_refuses_a_second_webview_while_the_booth_window_exists` を含む）。
- `cargo fmt --manifest-path src-tauri/Cargo.toml --check`：差分なし（終了コード 0）。
- `cargo clippy --manifest-path src-tauri/Cargo.toml --lib --tests`：終了コード 0（追加・変更した `clear_macos_data_store` / `clear_macos_website_data` に警告なし。既存の警告 69 件のみ）。
- `npm test`：484 件中 481 件成功、0 件失敗、3 件スキップ（Chromium 不在による `CHROME_PATH` 未設定の 3 件）。

### 確かめていないこと（未確認）

- 本番 `/Applications/VRCLibMan.app`、本番ライブラリデータ（`~/Library/Application Support/app.vrclibman.desktop`）、本番の BOOTH ログイン状態には触れていない。
- 実機（および配布・リリースビルド）で、実際に BOOTH へログインした状態から「閲覧データを削除」を実行し、アプリを再起動せずにアカウント確認やページ表示を行っても未ログイン状態のまま復元されないこと。
- Windows / Linux のテスト実行。

## `db.rs` の分割と、整形・テストの見直し（2026-11-20）

対象はブランチ `claude/eloquent-gauss-wu42w3`。Linux のコンテナ（Ubuntu 24.04）で確かめた。

- `src-tauri/src/db.rs`（13,226 行）を、分野ごとに `src-tauri/src/db/` の 12 ファイルとテスト 1 ファイルへ移した。`db.rs` は 763 行になった。項目の移動だけで、関数の中身は変えていない。移動の前後で行を突き合わせ、違いが整形による折り返しと宣言の追加だけであることを確かめた。呼び出し側の `db::名前` は変えていない。
- その前に `cargo fmt` を全体へかけ（約 45 ファイル）、clippy が機械的に直せる指摘を適用した（168 件から 26 件）。CI は `cargo fmt --check` を失敗にし、clippy は表示だけにした。
- `cargo test --lib --features tauri/custom-protocol`：559 件成功。`npm test`：326 件成功。
- Windows 向け（`x86_64-pc-windows-gnu`）に `cargo check --lib --tests` が通った。型の検査だけで、リンクと実行はしていない。CI と配布は MSVC なので、その代わりにはならない。
- macOS ではビルドもテストもしていない。
- `#[test]` が付いておらず実行されていなかった `preview_pane_defaults_off_without_a_schema_change` を実行されるようにした（成功）。
- `npm test` は `test/*.test.mjs` を自動で集めるようにし、どこからも実行されていなかった `test:extension-ui` を CI に足した。

## 内蔵ブラウザのログイン状態と権限の見直し（2026-11-20）

対象はブランチ `claude/eloquent-gauss-wu42w3`。Linux のコンテナ（Ubuntu 24.04、WebKitGTK 2.52）で、テストと見本の画面だけを確かめた。実際の WebView（WebView2、WKWebView、WebKitGTK）での動作は確かめていない。

### 読んで確かめたこと（変えていない）

- Cookie を Rust が読むのは、本人が押した 1 件のダウンロードだけである（`quiet::session_header`）。対象は `https://booth.pm/downloadables/<番号>` で、最初の要求にだけ付け、転送先には付けない。ヘッダは記録・イベント・データベースに出ない。
- プロファイルは 1 つで、BOOTH とほかのサイト、全タブ、確認用、注文の読み取りが共有する。
- ほかのサイトのページからアプリのコマンドは呼べない（capability に `remote` が無い）。asset プロトコルは画像の 3 フォルダだけである。

### 直したこと

- **開いたサイトの記録が残る。** `booth-browser.log` はどのサイトでも読み込みのたびに origin を残し、「閲覧データを削除」では消えなかった。削除のときに、未対応カテゴリの行以外を消す。
- **機能をオフにすると削除のボタンが消える。** ログイン状態は端末に残るのに、消す手段が画面から無くなっていた。プロファイルが残っていればボタンと理由を出す。
- **ページからの権限の要求に応答を決めていなかった。** wry 0.57 は、応答の指定が無いと macOS でカメラとマイクの要求を許可で返す（`wry_web_view_ui_delegate.rs`）。カメラ・マイク・位置情報・通知・画面共有・MIDI・センサーを拒否にした。クリップボードの読み取りと保護された動画は WebView の既定のままである。
- **確認用 WebView がダウンロードを保存できた。** 保存せず、新しい窓も開かないようにした。機能をオフにして閉じるとき、macOS で常駐する確認用も捨てる。
- **Linux のプロファイルのフォルダが既定の権限だった。** Cookie が平文で入るので 0700 にする。既にあるフォルダも次に使うときに直す。
- **全取得と購入履歴は、ページ自身の申告だけで着いたと判断していた。** ページを読む前に、タブの本当のアドレスが同じ BOOTH のホストであることを確かめる。アドレスを読めないときは従来どおり進める。
- AGENTS.md は macOS のログアウトを `clear_all_browsing_data` と `remove_data_store` と書いていたが、実装は `remove_data_store` だけである。記述を実装に合わせた。

### 確かめたこと

- `cargo test --lib --features tauri/custom-protocol`：560 件成功。記録から開いたサイトの行が消え未対応カテゴリの行が残ること、フォルダが 0700 になること、権限の応答、アドレスの照合（別サイト、似た名前のホスト、http、読めないとき）をテストにした。
- `npm test`：326 件成功。設定画面は、プロファイルが無ければボタンを出さず、機能がオフでも残っていればボタンと理由を出し、押すと消えることをテストにした（`test/settings-browser-data.test.mjs`）。
- 見本（`npm run dev`）を Chromium で開き、`?session=stored` と `?browser=1` でボタンの表示と削除を実際に押して確かめた。

### 確かめていないこと

- 実際の WebView で、カメラなどの要求が拒否されること。Windows・macOS・Linux のどれも未確認。
- 配布版で「閲覧データを削除」を押したあとの記録の中身と、機能オフのときのボタンの表示（macOS は `fetch_data_store_identifiers` の結果による）。
- 全取得と購入履歴の読み込みが、アドレスの確認を足したあとも実際の BOOTH で最後まで進むこと。
- macOS で機能をオフにしたとき、確認用 WebView が捨てられること。

### 見送ったこと

- **ほかのサイトが始めたダウンロードの保存。** いまはどのサイトのダウンロードも保存する。一般サイトも見られるようにする方針なので、止めていない。
- **ダウンロードの要求に付ける Cookie の絞り込み。** BOOTH のその URL 向けの Cookie をすべて付けている。必要な名前が BOOTH 側の変更で変わると受け取れなくなるので、絞っていない。
- **ライブラリの取り込みで作る行の許可。** `record_imported_files` は、ファイルのある商品の行を「有効」で作る。全取得のあとは、本人が選んでいない商品も手動の「今すぐ確認」の対象になる。新しいファイルの通知がこの印を使っているので、今回は変えていない。

## アセット更新の保存を表へ移す（2026-11-20）

対象はブランチ `claude/eloquent-gauss-wu42w3`。Linux のコンテナ（Ubuntu 24.04、WebKitGTK 2.52）で確かめた。Windows と macOS では実行していない。

### 変えたこと

- アセット更新の対象・観測・履歴は、`settings` の 1 行（`asset_update_watch_v1`）に JSON でまとめて入っていた。全商品を対象にすると 1000 商品で 16.5MB になり、更新確認は商品 1 件ごとにこの全体を読み、解析し、書き直していた。そのあいだデータベースのロックを持つので、ほかの画面の読み込みが待たされる。
- DB版15 で、商品ごとの行（`asset_watch`）と履歴（`asset_watch_history`）に分けた。全体の設定（自動確認、全商品、再試行までの時刻、世代）だけを `settings` の `asset_update_state_v2` に置く。確認 1 件で書くのは、その商品の 1 行と、変化があったときの履歴 1 行だけである。
- 説明文は「変わったかどうか」にしか使っていないので、全文ではなくダイジェスト（FNV-1a 64 ビット）を保存する。古い値を移すときも同じ文字列から同じダイジェストを作るので、基準は引き継がれる。
- 古い値が JSON として読めないときは、そのキーを残して対象なしで始める。ライブラリを開けなくしないため。もう無い商品の行は移さない。
- ライブラリ全取得のあとの記録は、商品ごとの書き込みを 1 回のコミットにまとめた。

### 確かめたこと

- `cargo test --lib --features tauri/custom-protocol`：556 件成功。版 14 のライブラリを開くと版 15 になり、対象・無効にした商品・基準が残ること、旧キーが消えること、全商品の許可を広げないこと、履歴が 200 件で切れること、1 件の確認で書く行が 1 行だけであることをテストにした。
- 合成した 1000 商品（全商品が対象）で、保存値は 16.5MB から 0.1MB になった（`nav_bench`、デバッグビルド）。

### 確かめていないこと

- 実際のライブラリでの移行（数 MB の旧値を持つ `library.sqlite`）。
- Windows と macOS でのビルドとテスト。
- 更新確認を最後まで回したときの時間と、確認中の画面の体感。

## Windows での確認と「ネットから取得した」の印（2026-11-18）

対象はブランチ `claude/epic-ptolemy-5c5d06` の `998754f` に、この節の変更（印を付ける・写す処理、改行コードで落ちていたテスト 1 件）を載せた作業ツリー。Windows 11 Pro（10.0.26300）x64、Rust 1.99.1、Node 24.18.0、WebView2 ランタイム 157.0.4341.46、Edge 157.0.4341.46、Chrome 157.0.8103.51。ドライブは C: と D:（どちらも NTFS）。2026-11-17 の 2 件で Windows に残した項目のうち、BOOTH のログインが要らないものを行った。BOOTH にはログインしていない。残りは [Windows での確認の残り](windows-handoff.md) にある。

### 進め方

- 検証用ビルド：ソースを一時フォルダへ写し、識別子を `app.vrclibman.sectest`、受信口を 17398 に変え、開発ビルドの `register_all` を外し、ダウンロードフォルダを環境変数で一時フォルダへ向けた。`cargo build --features tauri/custom-protocol` のデバッグ版。インストール済みの VRCLibMan（起動したまま）とそのデータ、本人のダウンロードフォルダ、`vrclibman` の関連付けには触れていない。ダウンロードフォルダを差し替えたのは、起動時の回収が本人の `Downloads\VRCLibMan` の中身を動かさないようにするため。パスの検査は差し替えたフォルダに対してそのまま働く。
- 画面は、WebView2 のリモートデバッグ（`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=0`）へつないで動かした。クリック・キー入力・ドラッグは DevTools プロトコルの入力イベントで送り、メイン画面・別ウィンドウの操作バー・内蔵ブラウザのタブのコンソール、`security` のログ、`securitypolicyviolation` を記録し続けた。人が画面を見て操作したのではない。フォルダ選択や保存のダイアログ（OS のもの）は開いていない。
- データは `examples/sample-booth-export.json` の 7 商品を、公式拡張の Origin とペアリングコードを付けて受信口へ送った。実在する 3 商品には、公開の商品 JSON（Cookie なし、3 回）から取ったサムネイルの URL を足した。
- 変更前との比較には、`998754f` のコードに `43ccfa9` の設定（asset の範囲 `$APPDATA/**`、`csp` なし）を入れたビルドを使った。以下「変更前」はこのビルドを指す。印の処理も入っていない。
- 検証環境の注意：Claude デスクトップアプリ（MSIX のパッケージ）から起動したプロセスとその子は、`%APPDATA%` への新しい書き込みがパッケージ専用の場所へ振り替えられる。検証用アプリをそのまま起動すると、asset の範囲を決めた時点では無かったデータフォルダが、作成後は振り替え先の名前で解決され、初回起動のあいだ `thumbs` の画像がすべて 403 になった（Tauri が作った許可パターンを書き出して比べた。2 回目の起動では振り替え先の名前で許可され、表示された）。変更前の範囲でも同じ仕組みで起きる。ふつうに起動したアプリでは起きないので、以降は WMI（`Win32_Process.Create`）で起動し、通常のプロセスとして動かした。下の結果はすべてその状態のもの。

### テスト

- `cargo test`：この節の変更の前は 537 件成功、失敗 0（無視 2）。印のテスト 4 件を足して 541 件成功、失敗 0（無視 2）。この節の変更を Linux・macOS でコンパイルすることと、Windows 以外で動くテスト 1 件（`the_internet_mark_does_nothing_outside_windows`）は実行していない。
- `npm test`：`test/browser-store.test.mjs` の 1 件が失敗した。Git for Windows の既定（`core.autocrlf=true`）で `commands.rs` が CRLF になり、`\n` と書いた正規表現に合わなかった。`\r?\n` に直した。main（`43ccfa9`）にもある失敗で、このブランチの変更が原因ではない。直したあとは 315 件中 313 件成功、2 件スキップ（Chrome の場所が Linux の決め打ちのため）。`CHROME_PATH` に Chrome を指定すると、325 件すべて成功した（ヘッドレスの Chrome を一時プロファイルで起動するテスト）。`test/right-panel-tab-click.test.mjs`（`npm test` の外）も成功した。

### asset プロトコルの範囲

- データフォルダが無い状態から起動（初回セットアップ）した実アプリで、サムネイルを保存する前の商品カードは BOOTH の画像サーバー（`booth.pximg.net`）から、インポート画面の「サムネイルを保存」のあとは `http://asset.localhost/` の `thumbs` から表示された。
- アセット画面で商品を選ぶと、右パネルの「プレビュー」に `previews` の大きい画像（1024×1024）が出た。
- アバター詳細のヒーロー画像は、設定すると `hero_images` から出て、メニューの「サムネに戻す」で `thumbs` に戻った。設定はファイル選択のダイアログを開かず、同じコマンド（`set_avatar_hero_image`）をメイン画面から呼んだ。
- 3 つのフォルダの外にある画像を読もうとした箇所は無かった（`asset.localhost` の 403 は 0 件）。
- 外部ページから：内蔵ブラウザのタブを、アドレスバーから `http://127.0.0.1:<番号>/` のテストページへ移した。そのページと、そのページが `window.open` で開かせたタブから、`fetch("http://asset.localhost/" + encodeURIComponent(<パス>))` を呼んだ。

  | 読む対象 | 変更前：BOOTH 用に作ったタブ | 変更前：外部ページが開いたタブ | 変更後：BOOTH 用に作ったタブ | 変更後：外部ページが開いたタブ |
  | --- | --- | --- | --- | --- |
  | `library.sqlite` | 応答 200、スクリプトは読めない | 応答 200、**中身を読めた**（先頭が `SQLite`） | 403 | 403 |
  | `thumbs` の画像 | 応答 200、読めない | 読めた | 応答 200、読めない | 読めた |
  | 内蔵ブラウザの Cookie の保存ファイル | 403 | 403 | 403 | 403 |
  | データフォルダの外（`C:\Windows\win.ini`） | 403 | 403 | 403 | 403 |

  Linux の再現アプリと同じく、WebView2 でも変更前は外部ページが開いたタブから `library.sqlite` を読めた。変更後は読めない。Windows の Cookie の保存ファイルは `%LOCALAPPDATA%` 側にあり、変更前の範囲（`%APPDATA%` 側）にも入っていなかった。「読めない」は応答の `Access-Control-Allow-Origin` がページのオリジンと違うため。

### メイン画面の CSP

`securitypolicyviolation` と、コンソールの `Refused to …`・エラーは、アプリのページ（メイン画面と操作バー）で 0 件だった。操作した範囲：

- 初回セットアップ（読み込み方の選択画面の 2 段、拡張の接続、ライブラリ取得、分類、ファイル登録、置き場所、終了と起動）と、終えたあとの通知。
- アバター一覧、アバター詳細（ヒーロー画像のメニュー、商品カードのメニュー、「分類を編集」のダイアログ、「アイテムを追加」）。
- アセット（ジャンル列の開閉、商品カードのドラッグでジャンルを移して「元に戻す」、右パネルのプレビューとファイルのタブ）、ワールド、検索（語を入れて結果を出す）、購入履歴、ログ（分類記録の明細）、インポート（JSON ファイルのドロップ）、設定の全カテゴリ（対応表の一覧を含む）。
- 「Unityで開く」のダイアログ（zip の中の unitypackage の一覧まで。Unity は起動していない）。
- 内蔵ブラウザ：右パネルのタブ、アドレスバーからの移動、ブックマークの追加、メニュー、「別ウィンドウで開く」のタブ列と操作バー（再読み込み、新しいタブ、「パネルに戻す」）。
- `npm run tauri dev`（Vite の開発サーバー）でも画面が出て、エラーは無かった。開発サーバーのページには CSP のヘッダーが付かない。

内蔵ブラウザで開いた BOOTH のログインページは、BOOTH 自身の CSP の違反を自分で出していた（アプリの CSP とは別）。

確かめていないこと：サイドバーのアカウント表示のアイコン画像（ログインが要る）、ダウンロード一覧、「更新を確認」（デバッグ版では押せない）、「ZIP に書き出す」とファイル・フォルダ選択（OS のダイアログ）。「使い方ガイドを開く」は既定のブラウザで GitHub のページを開いた（1 回押した）。

### プログラムを直接開かない

- 画面に「ファイル test.bat」のボタンは出ない。フォルダのスキャンが登録する種類に `.bat` が入っていないため（zip と unitypackage は登録された）。`/download-finished` で届いた `test.bat` は商品のファイルとして記録され、商品カードには「保存先を開く」だけが出た。
- 記録済みの `test.bat` に対して、ボタンと同じコマンド（`open_local_path`）をメイン画面から呼んだ。「プログラムやショートカットは、ここからは開きません。保存先のフォルダを開きました」が返り、エクスプローラーがそのファイルを選んだ状態で開いた。`.bat` は実行されなかった（実行されると作られる目印のファイルが無く、`test.bat` を引数に持つプロセスも無かった）。
- 同じ商品のフォルダと zip は今までどおりエクスプローラーで開いた。登録していないパスは「ライブラリに登録されていない場所は開けません」で断られた。unitypackage を既定のアプリで開く操作は、Unity が起動するので行っていない。

### `/download-finished` のパス

- ふだんの流れ：`<ダウンロード>\VRCLibMan\<商品ID>\<ファイル>` に置いて通知すると、ライブラリの `<商品ID>` フォルダへ移り、カードに「ローカル」と出た。
- アプリを止めたまま置き、アプリを起動すると、起動時の回収でライブラリへ移った。そのあと元のパスで通知すると 200 と移動先が返り、ファイルの行は 1 件のままだった。同じ通知 ID をもう一度送ると 200 だけが返った。
- 別のマシンの共有の形（`\\<ホスト>\…\VRCLibMan\<商品ID>\…`）、別のフォルダ、別の商品 ID、サブフォルダ、`..` を含むパスは、どれも数〜数十ミリ秒で 400（「移動できるのは、ダウンロードフォルダの VRCLibMan\商品ID\ファイル名 だけです」）だった。

### 拡張の保存領域（Edge）

拡張のコピー（受信口だけ 17398 に変えた）を、新しいプロファイルの Edge に `--load-extension` で読み込み、検証用アプリとペアリングした。ID は公式の `ljogdbanapchdibbojckfaifjceffigj` になった。

- 設定ページ・ポップアップ・サイドパネルは `chrome.storage.local` を読め、「接続中」と出た。
- 公開の商品ページ（`booth.pm/ja/items/<ID>`、未ログイン）に入った拡張のスクリプトの実行環境からは、`chrome.storage.local` も `chrome.storage.session` も「Access to storage is not allowed from this context.」で拒否された。同じ環境からのメッセージ（`page-state`）には応答があり、ページには登録済みの印と対応アバターの印が出た。
- 確かめていないこと：offscreen 文書を使う読み込み（「すべて読み込む」など）、未送信の通知の再送、購入完了ページ。どれも BOOTH のログインが要る。
- 新しいプロファイルで起動した Edge は、初回起動の処理で本人のブラウザのデータ（拡張、履歴、保存済みのログイン情報、ブックマーク）を検証用のプロファイルへ取り込み、Microsoft アカウントでサインイン済みになった。気づいた時点でその Edge だけを終了し、プロファイルのフォルダを消した。次に同じ確認をするときは、Edge を新しいプロファイルで起動しない（Chrome を使うか、本人のブラウザで本人が行う）。

### 「ネットから取得した」の印（`Zone.Identifier`）

Windows は、ブラウザで保存したファイルに `Zone.Identifier` という別ストリームで印を付け、印のある zip からエクスプローラーで取り出したファイルにも同じ印を付ける。印のあるプログラムは、実行の前に確認が出る。

実装（`library_files.rs`）：

- `mark_from_internet`：印が無いファイルに `[ZoneTransfer]`・`ZoneId=3` だけを書く。取得元の URL は書かない。内蔵ブラウザの「ダウンロード」で受け取った直後（`quiet.rs` の `fetch_staged_file`）と、ページが始めたダウンロードの登録（`browser_auto.rs`）で呼ぶ。
- `carry_internet_mark`：コピー元に印があれば、同じ中身をコピー先へ書く。別のボリュームへの移動（`claim_by_copy`）、手動の「リモートへコピー」「ローカルへコピー」（`copy_confirmed`）、自動同期（`push_missing_file`）、ページが始めたダウンロードの整理用コピーで呼ぶ。手動と自動のコピーは、一時ファイルに書いてから名前を付ける（あとから書くとファイルの更新日時が変わるため）。
- どちらも Windows 以外では何もしない。書けないときは無視する。

実機（拡張が保存したのと同じ形で、Chromium が書くのと同じ印を付けたファイルを置いて通知した）：

| 経路 | 変更前 | 変更後 |
| --- | --- | --- |
| 同じドライブのライブラリへ移す（`MoveFileExW`） | 印が残る | 同じ |
| 別のドライブのライブラリへ移す | 印が消えた | 印が残った |
| 「リモートへコピー」（C: → D:） | 印が消えた | 印が残った |
| 「ローカルへコピー」（D: → C:） | 印が消えた | 印が残った |
| 自動同期（C: → D:、4 件） | 行っていない | 印が残った |
| 起動時の回収（同じドライブ） | 行っていない | 印が残った |
| 印の無いファイルを移す・コピーする | 行っていない | 印は付かない |

- 印のある zip をエクスプローラーの展開（シェルの `CopyHere`）で取り出すと、中の `.exe`・unitypackage・テキストのすべてに `ZoneId=3` が付いた。印の無い zip（変更前の、内蔵ブラウザの「ダウンロード」で受け取ったファイルと同じ状態）では、どれにも付かなかった。
- 今までの動き：「Unityで開く」は印のある zip から unitypackage を取り出せた。同名ファイルの番号付けの既存のテストは通り、置き換えのコピーで古い印が残らないことと、一時ファイルが残らないことは新しいテスト（`a_copy_keeps_the_mark_of_its_source_and_an_unmarked_file_stays_unmarked`）で見た。自動同期の結果は「コピー 4 件、失敗 0」だった。
- 確かめていないこと：内蔵ブラウザの「ダウンロード」とページが始めたダウンロードで、実際に印が付くこと（BOOTH のログインが要る。WebView2 が自分で印を付けるかどうかも未確認）。取り出した `.exe` を実行したときに SmartScreen か発行元の確認が出ること、プロパティの「ブロックの解除」（画面を見る確認）。NAS や Nextcloud のフォルダへのコピー（別ストリームを持てない場所で、コピー自体が今までどおり成功すること。コードは失敗を無視する）。「ローカルへコピー」は、リモートに置いたあいだに印が失われたファイルへ印を付け直さない。macOS の隔離属性（`com.apple.quarantine`）は入れていない。

## 残りの指摘への対応：自動整理の判定、CSP、開く種類、拡張の保存領域（2026-11-17）

対象はブランチ `claude/epic-ptolemy-5c5d06` の `0416c54` に載せた変更。Linux x86_64 のコンテナ、Rust 1.97.0、Node 22.23.5、Playwright の Chromium（リビジョン 1243）、WebKitGTK 2.52.6、Xvfb。BOOTH には接続していない。BOOTH の役は、`booth.pm`・`shop.booth.pm`・`accounts.booth.pm` と外部サイトの名前をローカルの HTTPS サーバーへ向けて（`--host-resolver-rules`、`--no-proxy-server`）代わりにした。Windows・macOS、実際の Chrome / Edge、実際の BOOTH では確かめていない。その分は [Windows での確認の残り](windows-handoff.md) に書いた。

### 拡張の自動整理（`download-route.js`）

本物の拡張を Chromium に読み込み（`--load-extension`）、「ダウンロードを自動整理」をオン、アプリの受信口の代わりを 17321 番に置いて、リンクを実際に押した。変更前（`0416c54` の拡張）と変更後で、保存先と、アプリへ送る `/download-finished` の中身を比べた。

| 場面 | 変更前 | 変更後 |
| --- | --- | --- |
| 商品ページ（`booth.pm/ja/items/…`、クエリ付きも）から | 振り分けない | 同じ |
| ショップのページ（`shop.booth.pm/items/…`）から | 振り分けない | 同じ |
| ライブラリ・注文詳細から、クリックの記録なし | 振り分けない | 同じ |
| ライブラリ・商品ページから、クリックの記録あり | `VRCLibMan/<記録の商品ID>/` へ。通知に商品 ID とファイル ID | 同じ |
| 同じファイルの記録が 2 件（曖昧） | 振り分けない | 同じ |
| 対象外の種類（pdf） | 振り分けない | 同じ |
| 転送先のパスに `/items/<ID>/` がある | `VRCLibMan/<ID>/` へ | 同じ |
| 外部サイトのページ（URL に `/items/<別の商品>`、`referrerpolicy="unsafe-url"`）から BOOTH のファイル | `VRCLibMan/<別の商品>/` へ入った | 振り分けない |
| BOOTH のページから、外部サイトのファイル（URL に `/items/<別の商品>/`） | `VRCLibMan/<別の商品>/` へ入った | 振り分けない |
| BOOTH のダウンロード URL のクエリに `/items/<別の商品>` | `VRCLibMan/<別の商品>/` へ入った | 振り分けない |
| 外部サイトのページ（ID なし）から BOOTH のファイル | 振り分けない | 同じ |

- 別のサーバーへ転送されたダウンロードの `referrer` は、同じ `booth.pm` の商品ページから押しても `https://booth.pm/` だけだった。`url` は転送前、`finalUrl` は転送後のアドレスだった。商品ページの URL から商品 ID を読む経路は、この条件では変更前から働いていない。
- 変更前と変更後の関数に同じ入力を 40 万件与えて比べた（BOOTH から始まり、商品 ID はパスにだけあり、リンク元は BOOTH か空）。振り分け先と通知はすべて一致した。
- 確かめていないこと：実際の BOOTH の転送先のアドレスの形、実際の BOOTH のページでのクリックの記録（代わりのページには商品の DOM が無いので、記録はストレージへ直接入れた）、「取得」「LibMan で取得」のボタン。

### 拡張の保存領域（`TRUSTED_CONTEXTS`）

同じ Chromium で、BOOTH 役のページに入ったコンテンツスクリプトの実行環境から `chrome.storage.local.get` を呼んだ。変更前はペアリングコードを読めた。変更後は「Access to storage is not allowed from this context.」で拒否され、サービスワーカー・設定ページ・ポップアップは読めた。コンテンツスクリプトからのメッセージ（`page-state`）は変更後も応答した。サイドパネルと offscreen 文書は開いていない。

### CSP とサムネイルの URL

- フロントをビルドし、`tauri.conf.json` の `csp` をヘッダーに付けて Chromium で開いた（Tauri の外なので見本データ）。アバター・アセット・ワールド・購入履歴・ログ・インポート・設定・検索・アバター詳細・右パネルで、違反もコンソールのエラーも 0 件。別ホストの画像と `fetch`、インラインのスクリプト、`eval` は止まった。
- 実アプリを本番と同じ形（`cargo build --features tauri/custom-protocol`、フロントを埋め込み）でビルドし、空のデータフォルダで Xvfb 上で起動した。確認のため `csp` に `report-uri` を足した（`TAURI_CONFIG`。リポジトリの設定は変えていない）。見本の 7 商品を受信口の `/import` で入れ、`thumbs` に置いた画像を 3 商品に結び付けた。初回セットアップとアバター一覧は崩れずに出て、件数は実データ（7 商品）で、`thumbs` の画像が表示され、違反の報告は 0 件だった。
- 対照として `img-src` から `asset:` を外した版では、`img-src` の違反が報告された。報告が届く仕組みであることを確かめるため。
- サムネイルの URL を `http://127.0.0.1:8799/…` にした商品では、その URL への要求が 1 件も来なかった（`remoteImageUrl` が外す）。`booth.pximg.net` の URL は、このコンテナから外へ出られないので画像の表示までは見ていない。
- 開発モード（Vite の開発サーバーにつないだデバッグビルド）でも、起動直後の画面が出た。
- 確かめていないこと：WebKitGTK の実アプリで操作できたのは起動直後の画面だけ（アバター一覧より先の画面、操作バー、内蔵ブラウザ、ダイアログは見ていない）。Windows の WebView2 では `http://asset.localhost` と `http://ipc.localhost` を使うので、同じ結果になるとは限らない。

### Rust 側（開く種類、`/download-finished` のパス）

- `cargo test` は 549 件成功、失敗 0（無視 3）。`runs_when_opened` の種類の一覧、`staged_download_shaped`、検査の順序（`recovered` がパスの文字を見てから開くこと）を含む。
- `open_local_path` が実際に Windows のエクスプローラーで保存先を示すこと、`.exe` などが起動しないことは、実機で確かめていない。

### 見送ったもの

- 開発用の依存の既知の問題（`picomatch` の ReDoS、GHSA-fc5q-39xc-vjpf）：最新の 4.0.7 まで対象で、直った版が無い。`npm audit fix --force` は vite を 6.2.7 へ下げる提案なので使っていない。配布物に入る依存は 0 件。
- ペアリングコードの送り方、Windows の「ネットから取得」の印：[Windows での確認の残り](windows-handoff.md) に書いた。

`npm test` は 325 件すべて成功した。

## 内蔵ブラウザのタブから asset プロトコルで読める範囲（2026-11-17）

対象は main の `43ccfa9`（0.9.0）。Linux x86_64 のコンテナ、WebKitGTK 2.52.6、Tauri 2.12.5 / wry 0.57.0 / tauri-runtime-wry 2.12.3、Rust 1.97.0、Xvfb。実アプリではなく、同じ `Cargo.lock` で作った再現用の最小アプリで確かめた。タブは `browser_surface.rs` の `mount_tab` と同じく `WebviewBuilder::new(id, WebviewUrl::External(url))` を `Window::add_child` で足し、専用の `data_directory`（データフォルダの `booth-browser`）を付けた。外部ページの役は `http://127.0.0.1` のローカルサーバで、読む対象はダミーの `library.sqlite`・`thumbs` の画像と、WebKitGTK が実際に書いた Cookie の保存ファイル。

仕組み：Tauri は asset プロトコルをすべての WebView に登録し、呼び出し元を確かめない。中身を読めるかは応答の `Access-Control-Allow-Origin` だけで決まり、その値は WebView を作ったときの URL のオリジンになる。Windows と macOS は WebView ごと、Linux は同じプロファイルで最初に作った WebView の値を使う（`tauri-runtime-wry` の `registered_custom_protocols`）。ページから開く新しいタブは、そのページが指定した URL で作る（`on_new_window` → `new_tab_on`）。

- 範囲が `$APPDATA/**` のとき：タブのページのオリジンが上の値と一致すると、`fetch` と XHR で `library.sqlite` と `booth-browser/cookies` の中身を読めた。絶対パスの代わりに `/proc/self/cwd/.local/share/…` でも読めた（作業フォルダがホームのとき、ユーザー名が要らない）。一致しないときは中身を読めないが、`<img>` の読み込み成否でファイルの有無は分かった。範囲の外（`/etc/hostname`）は 403。
- 範囲を `$APPDATA/thumbs/**`・`previews/**`・`hero_images/**` にしたとき：`library.sqlite`、Cookie の保存ファイル、`/proc/self/cwd` 経由のどれも 403。`thumbs` の画像は、アプリ自身の画面（`tauri://localhost`）からもタブのページからも読めた。
- タブのページからのコマンド呼び出しは、アプリのコマンドも `core` のコマンドも拒否された（`window.__TAURI_INTERNALS__` はあるが、外部オリジンは ACL で落ちる）。
- 実アプリの Linux では最初のタブを必ず BOOTH のライブラリで作るので、変更前でも外部ページのオリジンは一致しない。中身まで読めたのは、再現アプリで最初のタブを外部ページにしたとき。
- 範囲を絞った実アプリ：`cargo check` が通り、`npm test` は 319 件すべて成功した（範囲を見る `test/link.test.mjs` の 1 件を含む。範囲を `$APPDATA/**` に戻すと失敗する）。画面が asset プロトコルで読むのは `thumbs`・`previews`・`hero_images` の画像だけ（`src/media.ts` の `mediaSrc` の呼び出し 4 か所）。`cargo test` と、実アプリを起動してサムネイル・プレビュー・ヒーロー画像が表示されることの確認は行っていない。

確かめていないこと：Windows（WebView2）と macOS の実機。コード上はタブごとに値が決まるので、ページから開いたタブで一致する。https のページ（wry は Linux でカスタムスキームを secure として登録する）。`about:blank` で作った WebView が最初のときの、オリジンが `null` の枠からの読み取り（試したが応答が返らず、判断できなかった）。変更後も、タブのページは `thumbs` などの画像の有無を絶対パスが分かれば確かめられる。

## アプリが前面にないときの通知（2026-11-16）

対象はブランチ `codex/arrival-notifications`（main の `721c00e` の上）。下の実機の確認は、同じ変更を main の `5805002`（0.8.9）に載せた状態で行った。Windows 11 x64 / Rust 1.99.1 / tauri-plugin-notification 2.8.1 で確かめた。仕様は [拡張の仕様](browser-extension.md#アプリが前面にないときの通知)。

- `cargo test` はブランチで 534 件、失敗 0（無視 2）。通知の文面と Windows の通知の XML（`arrival_notice.rs` の 6 件）を含む。
- 検証用ビルド：ソースを一時フォルダに写し、識別子を `app.vrclibman.notifytest`、製品名を `VRCLibManNotifyTest`、受信口を 17399 に変えた。開発ビルドの `register_all` も外した。`cargo build --features tauri/custom-protocol` で作ったデバッグ版なので、通知は「Windows PowerShell」として出る。インストール済みの VRCLibMan とそのデータ、`vrclibman` の関連付け、ログイン時起動には触れていない。要求は公式拡張の Origin とペアリングコードを付けて Python から送った。通知が出たかは、Windows の通知履歴（`wpndatabase.db`）を読み取り専用で開き、この機能の題だけで絞って確かめた。
- 前面：検証用の窓を前面にして `/import` で 1 件送ると、その後 4 秒間（0.25 秒ごとに 16 回）前面のままで、通知は 0 件だった。
- 別のアプリが前面：`/import` の 1 件で「商品を読み込みました／1 件の商品を追加しました」が出た。
- 最小化：`/import-download` の 1 件で「取得した商品の分類を選んでください」が出た。窓は 4 秒間最小化のままで、前に出なかった。このとき Windows の前面のプロセスは検証用アプリのままだったので、最小化を別に見る判定が要る。次に窓を開くと、その商品の「取得した商品の分類」が出た。
- 常駐：常駐をオンにして窓を閉じた（プロセスには単一起動用の隠し窓だけが残った）。`/import-download` の 1 件で分類の通知が出て、窓は作り直されなかった。
- ファイル：自動整理をオンにし、ライブラリを一時フォルダに向けた。ダウンロードフォルダの `VRCLibMan/<商品ID>/` に置いた試験ファイルで `/download-finished` を送ると、「ファイルを追加しました／「（商品名）」をライブラリに追加しました」が出た。同じ `notificationId` で送り直すと 200 が返り、通知は出なかった。年齢制限にした商品では「1 件のファイルをライブラリに追加しました」と名前が伏せられた。3 件を続けて送ると「3 件のファイルをライブラリに追加しました」の 1 通にまとまった。
- 画面への表示：利用者が画面でトーストを見て、出ていることを確かめた。トーストは `EnumWindows` のウィンドウ一覧に出てこない（出す前後で比べても増えなかった）。Computer Use も同じ一覧を使うため、トーストのクリックはできなかった。
- アクションセンターからのクリック：プラグインのクリック通知は、トーストが画面にあるあいだしか届かない。そのため Windows では、クリックで `vrclibman://open` を開く通知に変えた。常駐中に分類待ちを送ると、通知履歴には `<toast activationType="protocol" launch="vrclibman://open">` で入った。Windows がクリック時に行うのと同じく、検証用の実行ファイルを `vrclibman://open` 付きで起動すると、2 つ目のプロセスはすぐ終わり、常駐中の 1 つのプロセスがウィンドウを作り直して「取得した商品の分類」を出した。
- インストール版のショートカットの AUMID は `app.vrclibman.desktop`（`Get-StartApps`）。この AUMID で見本の通知を出すと、通知履歴に `app.vrclibman.desktop` の通知として入った。
- 確かめていないこと：実際にトーストやアクションセンターの通知をクリックしたときの動き（Windows が `vrclibman://` を開くところ）。macOS と Linux。

## 読み込み方を選ぶ画面の作り直し（2026-11-15）

対象はブランチ `codex/extension-rework` の `2bca46b`。Windows x64 / Node.js 24.18.0 / Chrome 157.0.8103.51 で確かめた。画面の決まりは [デザインガイド](design/README.md#読み込み方の選択)。

- `npm run dev` の見本（Tauri の外）をヘッドレスの Chrome で開き、1280×800 と最小の 920×640、ライトとダークで画面写しを撮った。初回セットアップは「まだ選んでいません」と「読み込み方を選ぶ」で始まり、選ぶ画面はどの列も選ばない状態で開いた。表は 4 区分・10 行で、先頭の「ログイン状態をアプリに保存しない」は太字、内蔵ブラウザと両方の × は注意の色で出た。マークの下の補足は 1 行に収まった。920×640 では表がスクロールし、選んだものの説明と「次へ」は下端に残った。2 段目は、内蔵ブラウザで保存するもの・使う場面・しないこと・注意（注意は見出しが注意の色）、内蔵ブラウザが有効なときの両方で拡張の手順だけ、両方からの拡張機能で内蔵ブラウザを閉じる説明が出た。設定では「現在の読み込み方」と「変更」が出た。
- `test/ui.test.mjs` で、キャンセルと「戻る」では保存されないこと、今の読み込み方では「次へ」を押せないこと、確定で `booth_import_mode` と `builtin_browser` が変わることを確かめた。切り替えごとに出す項目（`switchNotes`）は `test/navigation-fixes.test.mjs` で確かめた。`CHROME_PATH` を指定した `npm test` は 311 件で失敗 0。Rust は変えていない。
- 拡張機能を使い始めるときにも同じ注意を出すようにした（`ee8ad76`）。
- 実際のアプリ（`ee8ad76`）：識別子を `app.vrclibman.e2etest`、受信口と同梱の拡張のポートを 17398 に変えた検証用ビルド（`tauri build --no-bundle`、Windows 11 / WebView2 157）で、インストール済みの VRCLibMan とそのデータから切り離して、Computer Use で操作した。設定の節は「現在の読み込み方：拡張機能」と「変更」で、選ぶ画面は今の設定の列が選ばれ、「今の設定」の印が付き、「次へ」は押せなかった。拡張機能から内蔵ブラウザでは、保存するもの・使う場面・しないこと・注意（注意の色）・拡張機能についてが、両方では注意が 1 回だけ出た。「両方使う」で保存すると、アプリの設定が `both`・内蔵ブラウザ有効になり、サイドバーにアカウントの欄が出た。右パネルに BOOTH のログイン画面（ログインはしない）を開いたまま「変更」を押すと、ネイティブのページは隠れ、選ぶ画面だけが見えた。内蔵ブラウザに切り替えると拡張の手順が消え、拡張機能に戻すと、このあとすること・内蔵ブラウザについて・拡張機能の注意が出て、保存後は内蔵ブラウザのタブが閉じた。Esc では何も変わらず、フォーカスは「変更」に戻った。最後の設定は `extension`・内蔵ブラウザ無効で、始めと同じ。この窓では、窓が前に出ていないときのクリックが 1 回目で届かないことがあった（アプリの不具合ではなく、操作の側の問題とみている）。macOS の WebKit は確かめていない。

## 拡張の作り直し（2026-11-14）

対象は main の `88eda06`（0.8.7）に乗せ直したブランチ `codex/extension-rework`（アプリ 0.8.7、拡張 0.8.7）。最初は `7bb5574`（0.8.3）から作り、下の Chrome での確認の多くはその時点で行った。Windows x64 / Node.js 24.18.0 / Rust 1.99.1 / Chrome 157.0.8103.51 で確認した。仕様は [拡張の仕様](browser-extension.md)。

- 乗せ直したあと、`CHROME_PATH` を指定した `npm test` は 309 件で失敗 0、`cargo test --lib` は 521 件で失敗 0（無視 2）。拡張のサービスワーカー（27 件）、offscreen の読み込み手順（9 件）、ポップアップの表示状態（4 件）、購入履歴・購入完了の受信口と `savedFiles`、`complete: true` の扱い、同梱した拡張のフォルダへの展開と置き換え、公式 ID の受け入れを足した。`git` の `core.autocrlf=true` で取り出した Windows の作業ツリーでは、ソースを `\n` 区切りで照合する main のテスト 2 件（`browser-store` と `navigation-fixes` の各 1 件）が CRLF のために落ちる。対象の 2 ファイルを LF にすると通る。今回の変更とは関係しない。
- `CHROME_PATH` に Chrome を指定した `test/extension-ui.test.mjs` で、ページ上の印、対応未確認を残す絞り込み、ユーザーの操作による「LibMan で取得」と元のダウンロードリンクのクリックだけを受けること、接続が切れたときの表示の復帰、ポップアップの「取得」を実際のポインター入力で確かめた。
- 実際の Chrome に拡張を読み込み、公開の検索結果（60 枚のカード）と商品ページで印と絞り込みの帯が出ること、ポップアップ・サイドパネル・設定ページの表示を確かめた。アプリへの通信はサービスワーカーの中で見本の応答に差し替え、起動中の VRCLibMan の受信口とデータには触れていない。
- 同じ環境で、ログインしていない状態の「すべて読み込む」「新しい購入を送る」「購入履歴を読み込む」が、サインイン画面への転送を検知して理由を出して止まること、「この商品を送る」が offscreen 文書を経て `/import` まで届くことを確かめた。最初の版は offscreen 文書で `chrome.runtime.getManifest` が使えずに止まっていたので、版をジョブと一緒に渡す形に直した。
- 拡張の自動更新：検証用の Chrome プロフィールで、`chrome://extensions` の「パッケージ化されていない拡張機能を読み込む」から拡張の写しを読み込んだ（Computer Use で操作）。ID は `ljogdbanapchdibbojckfaifjceffigj` になり、`chrome.management.getSelf()` は `management` 権限なしで `installType: "development"` を返した。アプリの代わりに、フォルダの `manifest.json` の版を `/health` で返す見本の受信口を使った（写しだけポートを 17399 に変え、起動中の VRCLibMan には触れていない）。フォルダを 0.8.8 に置き換えると、ポップアップに「新しい拡張機能 v0.8.8 を読み込めます」が出て、「読み込み直す」で約 10 秒後に 0.8.8 になった。拡張は消えず、ペアリングは残り、知らせは消えた。続けて 0.8.9 に置き換えると、何も操作しないまま約 10 分ごとの確認で読み込み直して 0.8.9 になった。受信口が 0.9.0 と答え、フォルダが 0.8.9 のままのときは、「読み込み直す」で 1 回だけ読み込み直したあと「別の場所から読み込まれている」案内に変わり、ボタンが消え、それ以上は読み込み直さなかった。`cargo build` でアプリのリソースに `extension/` がフォルダの構成のまま写ることも確かめた。CDP の `Extensions.loadUnpacked` で入れた拡張は、デベロッパーモードをオンにしたプロフィールでも新しい版に切り替わるところを確かめられず、Chrome 157 は `--load-extension` を受け付けなかった。
- 受信口の Origin：Chrome 157 は、ホスト権限で送る拡張の GET に `Origin` を付けない（`Sec-Fetch-Site: none`。POST には `chrome-extension://…` が付く）。アプリの受信口は Origin の無い要求を 403 で断るので、本物のアプリが相手だと `/health`・`/known-ids`・`/purchases/state`・`/purchases/pending`・自動整理設定の読み取りが断られ、接続中にならず、ライブラリと購入履歴の読み込みも最初で止まるところだった。見本の受信口が Origin を見ていなかったので、それまでの確認では見つからなかった。拡張は読み取りも本文なしの POST で送り、アプリはそれらを POST でも受けるよう直した（自動整理設定の読み取りは `POST /route-downloads/state`）。Origin の無い要求を 403 にした見本の受信口で、約 10 分ごとの `POST /health` と、`/known-ids`・`/purchases/state`・`/purchases/pending`・`/route-downloads/state` が通り、以前の形の GET が 403 になることを確かめた。main の旧拡張も `/health` を GET で送っていたが、403 でも起動中とみなして POST の `/import` を送る作りだった。
- 本物の受信口：Origin の修正を入れたこのブランチの識別子を `app.vrclibman.e2etest`、受信口と同梱の拡張のポートを 17398 に変えた検証用ビルド（`tauri build --no-bundle`）で、インストール済みの VRCLibMan とそのデータから切り離して確かめた。拡張は CDP で入れた。初回起動でアプリが拡張のフォルダ（LICENSE を含む）を用意し、アプリが作ったペアリングコードで拡張が「接続中」になった。アプリには公式 ID の Origin、拡張の版 0.8.7、最終通信日時が記録された。公開の商品ページ 1 件を送ると、アプリの商品が 0 件から 1 件になり、アバター一覧に出た。所持状態の照会は、登録済みの商品に対応アバター付きで `registered: true` を返した。商品ページには「登録のみ」「ファイル情報未取得」とアバター名の印が出た。「すべて読み込む」「新しい購入を送る」「購入履歴を読み込む」は、受信口の `POST /known-ids`・`POST /purchases/state` を通って始まり、BOOTH にログインしていないことを検知して止まった。同梱の拡張を 0.8.8 にしてアプリを再起動すると、フォルダが 0.8.8 に置き換わり、ポップアップに「読み込み直す」が出た。同梱を 0.8.7 に戻して再起動すると、フォルダも 0.8.7 に戻った。CDP で入れた拡張は読み込み直すと消えるので、そこから先は上の画面から入れた拡張での確認による。検証用アプリの画面はクリックが届かなかったため、セットアップと設定の画面は操作していない。
- 利用者と同じ手順（2026-11-15）：上の検証用ビルドの画面と、検証用プロフィールの Chrome を Computer Use で操作した。設定の「拡張機能をつなぐ」には、フォルダのパス、「v0.8.7 を用意しています」、手順 4 つ、ペアリングコードと「受信済み（拡張の版 0.8.7）」が出た。「パスをコピー」でクリップボードにフォルダのパスが入り、「フォルダを開く」でエクスプローラーが親のフォルダを開いて `browser-extension` を選んだ状態にした。「用意し直す」はフォルダを書き直し、表示は変わらなかった。`chrome://extensions` でデベロッパーモードをオンにし、「パッケージ化されていない拡張機能を読み込む」のフォルダ欄にコピーしたパスを貼って選ぶと、ID `ljogdbanapchdibbojckfaifjceffigj` の VRCLibMan 0.8.7 が入った。アプリの「コードをコピー」で写したコードをポップアップに貼って「接続する」を押すと「接続中」になり、アプリの最終通信日時が更新された。続けて同梱の拡張を 0.8.8 にして検証用アプリを再起動すると、フォルダが 0.8.8 に置き換わり、ポップアップに「新しい拡張機能 v0.8.8 を読み込めます」が出た。「読み込み直す」で拡張機能の画面の版が 0.8.8 になり、拡張は残り、ペアリングも残って、アプリに記録された拡張の版も 0.8.8 になった。
- ログインした状態（2026-11-15）：上の検証用ビルドと画面から入れた拡張で、BOOTH の実アカウントにログインして確かめた。比べる相手は、同じアカウントを内蔵ブラウザで読み込んだインストール済みのアプリのデータ（読み取りだけ）。商品名・金額・説明はここに書かない。
  - 購入ライブラリの印：読み込む前は「未登録」と「LibMan に登録」が、読み込んだあとは「登録のみ」「保存記録なし」「所持」とアバター名の印が出た。
  - 「すべて読み込む」は 17 ページ、160 件（追加 159・更新 1）を最後まで読み、件数は内蔵ブラウザの 160 件と一致した。ただし BOOTH のカテゴリは 9 件しか入らなかった。商品ページの HTML では、カテゴリとタグの欄（`#js-item-category-breadcrumbs`・`#js-item-tag-list`）が空で返り、ページのスクリプトが後から埋めるため。カテゴリの無い商品は公開 JSON（`items/{id}.json`、Cookie なし）も読むよう直した（`11abad4`）。直した版で読み直すと、更新 144・変わらず 16 で、カテゴリ 152 件・タグ 152 件・詳細の取得 159 件になった。内蔵ブラウザの結果とは、BOOTH のカテゴリと親カテゴリが 160 件すべて、タグが 158 件、分類が 137 件（直す前は 130 件）で一致した。説明は拡張のほうが長い商品が 97 件あった。無料の扱いが 10 件、ファイル数が 21 件（うち 16 件は内蔵ブラウザ側に手元のファイルがある商品）で違った。
  - 「新しい購入を送る」は「新しい購入はありません」で終わった。
  - 「購入履歴を読み込む」は 7 ページ、新しい注文 120 件、詳細 120 件を読んだ。注文 120 件・品目 122 件は内蔵ブラウザと同じで、注文ごとの日時・合計・ギフト判定はすべて一致した。題と品目名が 2 件で違った。内蔵ブラウザの記録は 1〜4 日前のもので、片方は名前の後ろに【…】が足され、片方は名前の中の数字が 1 字違うだけだったので、出品者が商品名を変えたとみている。
  - 絞り込みの帯：購入ライブラリで BOOTH の「絞り込み」欄を開くと、「所持アバターで絞り込む」の帯が絞り込み欄と一覧の間に 1 列として挟まり、画面が崩れた（欄を閉じていても、一覧の左に 1 列として入っていた）。一覧の親が横並びなのに、その並びへ帯を足していたため。横並びの親には入れず、一覧の中の先頭の商品の上に置くよう直した（`11abad4`）。`test/extension-ui.test.mjs` に横並びの見本を足し、直す前のコードでは列が 3 つになって失敗することを確かめた。直した版では、絞り込み欄を開いた購入ライブラリで、帯が一覧の幅のまま先頭の商品の上に出て、絞り込み欄はそのままだった。
  - 自動更新：同梱の拡張を 0.8.10 にして検証用アプリを再起動すると、ポップアップのボタンを押さないまま、約 10 分ごとの確認で拡張が 0.8.10 になり、ページ上の古い印と帯が外れた。ページを再読み込みすると新しい表示に変わった。続けて 0.8.11、0.8.13 を用意したときも、同じく操作なしで更新された（前回の確認から約 10 分後）。0.8.9 の「読み込み直す」は、Computer Use の座標のクリックではポップアップが閉じるだけで押せなかった。
  - 画面の文言：仕組みの言葉が画面に出ていたところを、使う人の言葉に直した（`874d760`）。「新しい拡張機能 v… を読み込めます」「読み込み直す」は「拡張機能を v… に更新できます」「更新する」、「最後まで読了」は「完了」、「未送信の通知」「接続して再送する」は「アプリへ未送信」「アプリへ送り直す」にした。実機では、ポップアップに「拡張機能を v0.8.12 に更新できます」と「更新する」が、サイドパネルの最近の取り込みに「すべて読み込み」と「完了」が出た。
  - 更新前に開いたタブ：自動で更新されたあと、前から開いていた商品ページでポップアップを開くと、「この商品を送る」が理由を示さないまま押せなかった。ページに拡張のスクリプトが無く、商品を読めないため。その場合は、そのことと「ページを再読み込み」だけを出すよう直した（`d438dc6`）。実機では案内が出て、「ページを再読み込み」でページが読み直され、商品の印と押せる「この商品を送る」に戻った。
  - ここまでの直しを入れた `d438dc6` で、`CHROME_PATH` を指定した `npm test` は 311 件で失敗 0、`cargo test --lib` は 521 件で失敗 0（無視 2）。
- 購入完了ページ（実際の購入が要る）、ページ上の「LibMan で取得」と自動整理での実際のファイル取得、Edge、macOS / Linux は確かめていない。Edge 157.0.4341.46 はこの PC ではデバッグ付きの起動直後に終了したため、読み込めなかった。

## Windows 配布版の実機確認と、取り込みが移動前のページで止まる不具合（2026-11-14）

対象はインストール済みの Windows x64 配布版 v0.8.6（`e254367`）と、修正を入れた同じコミットのリリースビルド（`tauri build --no-bundle`）。Windows 11 Pro 10.0.26300、WebView2 157.0.4341.46、Rust 1.99.1。BOOTH には内蔵ブラウザでログイン済みの実アカウントを使い、読み込み方は「アプリの内蔵ブラウザ」だけ。Computer Use で画面を操作した。商品の本文やアカウントの情報はここに書かない。

取り込みの不具合：右パネルのタブが購入履歴以外のページ（商品ページ、BOOTH のトップ、購入ライブラリ）を開いているときに「購入履歴を読み込む」を押すと、タブは購入履歴へ移ってログインも保たれているのに、「新しい注文 0 件、詳細 0 件。ログインの期限が切れているか、購入履歴のページではありません」で止まった。購入履歴のページを開いたまま押すと成功した。「ライブラリ全取得」も、タブが購入履歴を開いていると同じく「ライブラリのページではありません」で止まった。どちらも v0.8.6 で2回以上再現した。移動を頼んだ直後の確認で、まだ表示されている移動前の文書（読み終わり済み）を、着いた先として読んでいたため。移動前の文書に印を付け、印の無い新しい文書になるまで待つよう直した。修正版では、ライブラリを開いた状態からの購入履歴の読み込みと、購入履歴を開いた状態からのライブラリ全取得（ライブラリ・ギフト・無料ダウンロードの全12ページ、追加 0 件・更新 5 件）が最後まで進んだ。Rust ライブラリテストは全件成功した（既存の無視対象2件）。

配布版 v0.8.6 で確かめたこと：

- 右パネル：タブの切り替えでページとスクロール位置が残る。「別ウィンドウで開く」で全タブが「ブラウザ — VRCLibMan」へ移り、ログインと強制ダークが保たれる。別窓で作った履歴（戻るボタン）と BOOTH の検索欄に入れた文字は、「パネルに戻す」のあとも残った。右パネルの幅のドラッグ、全面表示とその解除、「ウィンドウとして浮かせる」での移動・大きさの変更・右パネルへの戻しで、ページは毎回枠の内側に収まり、浮かぶパネルの丸い角からはみ出さなかった。分離したときは、表示していた注文詳細ではなく、もう一方のタブが前面になった。
- キーボード：HTML にフォーカスがあるとき Ctrl+Shift+B で右パネルが閉じて開く。ページにフォーカスがあるときは、Ctrl+Shift+B、Ctrl+＋、Ctrl+L は効かず、Alt+← は WebView2 の標準機能として戻った。ページにフォーカスがあるとき Ctrl+Shift+B がほかの操作とぶつかることはなかった。
- 強制ダーク：BOOTH の注文詳細・商品ページ・一覧・トップが暗くなり、商品画像とサムネイルは元の色のままだった。ログインフォーム、YouTube の埋め込み、ページ移動直後のちらつきは見ていない。
- 商品カードの「BOOTH」は、開いている内蔵ブラウザの新しいタブで開いた。
- 無料商品（ファイル行が未ダウンロード）の「ダウンロード」で約 12.5 MB がライブラリへ入り、「保存先を開く」で商品 ID のフォルダが開いた。リモートへの自動同期（Nextcloud のフォルダ）で、1分以内に同じ商品 ID のフォルダが1つだけ作られ、一時ファイルは残らなかった。
- 「Unityで開く」：zip に Unity パッケージが1つだけのとき、選ぶ画面を出さずに渡す。Unity エディタが起動しておらず、Unity Hub にプロジェクトも無い状態では、Unity Hub が開くだけで取り込み画面は出なかったが、アプリは「Unity に 1 件渡しました」と表示した。`Unity.exe -openfile` はエディタが無いと Hub を開いて正常終了するため、終了コードでは失敗が分からない。渡す前に設定した Unity のエディタが起動しているかをプロセスの実行ファイルで確かめ、無ければ渡さずに案内を出すよう直した。
- 設定の「更新を確認」は「最新バージョンです」と表示した。署名付きの次版への更新は、次版が無いので確かめていない。
- データの書き出し：WebView2 の保存ダイアログで一時フォルダを選び、ZIP（117 KB、`manifest.json` だけ）ができた。商品 159・アバター 61・ファイル対応 91 と購入履歴が入り、ドライブのパスと Cookie の文字列は含まれなかった。手元のサムネイルと見出し画像が 0 件なので、画像は入っていない。

ブラウザ拡張（未導入）、複数モニター・負の座標・画面倍率、ログアウト、長時間放置後の回復、実際の購入による自動登録は確かめていない。

## サイドバーからの遷移のもたつき（2026-11-14）

対象は main の `61a8dc1`（0.8.5）からの `04191b7`〜`b9ab215`。Linux x64 のコンテナ（Intel Xeon 2.1GHz、4 コア）、Rust 1.97.0、Node.js 22.23.4、Playwright の Chromium（ヘッドレス）で確かめた。Rust は Windows 配布版と同じ `codegen-units = 16`、`lto = "thin"` の release で測った。データは `nav_bench.rs` の合成ライブラリで、BOOTH のアカウント、実ライブラリ、Tauri の WebView には触れていない。

原因は3つあった。

- 一覧を読むたびに、全商品の購入した対応版を判定し直していた。バリエーション名を1つ照合するたびに、辞書の全アバター（同梱で923体）の名前と別名を正規化し直しており、300 商品でも1回の読み込みに約 0.9 秒かかった。
- アバター一覧・詳細とアセットの一覧を組み立てるとき、商品ごとに全行を探し、アバターごとに全商品を調べていた。2000 商品では、アバター一覧のカードの計算だけで 5.4 秒かかった。
- 一覧と件数のコマンドは同期で、UI スレッドで動いていた。読み込みの間はアプリ全体が止まり、離れた画面の読み込みも順に最後まで走って次の画面を待たせた。

各画面が呼ぶコマンドの時間（5 回の中央値、ミリ秒）。300 と 1000 は全商品をアセット更新の対象にした組、2000 は対象なしの組。

| コマンド | 300 前 | 300 後 | 1000 前 | 1000 後 | 2000 前 | 2000 後 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `library_stats` | 759 | 0.9 | 2786 | 3.1 | 5029 | 5.5 |
| `list_avatars` | 823 | 31 | 3766 | 107 | 10593 | 135 |
| `list_products_by_genre`（アセット） | 956 | 45 | 3067 | 176 | 6042 | 246 |
| `list_products_by_genre`（ワールド） | 956 | 41 | 2994 | 147 | 5683 | 221 |
| `get_avatar`（対応の多い1体） | 921 | 37 | 2977 | 159 | 5827 | 209 |

- 変更前と後で、7つのコマンド（上の5つと `asset_update_status`、`list_knowledge`）の出力 JSON を 300・500・1000・2000 商品の対象あり・なしの全組で突き合わせ、一時フォルダのパスを除いてすべて一致した。件数と商品の選択肢は、SQL で読んだ結果とスナップショットから作った結果が全組で一致した。
- 名前の索引は、同梱の全辞書について、名前・別名とそのゆれ（「版」「対応」「専用」、括弧、`-別名-`、大文字、`ver2`）で、変更前の走査と全辞書・絞り込みの両方の結果が一致することをテストで確かめた。
- 画面の切り替えは、変更前と後のフロントエンドの本番ビルドを Chromium で開き、上の計測で書き出した各版の出力を返し、測った時間だけ待たせる形で測った（一時的な計測用ビルドで、リポジトリには入れていない）。1000 商品・全商品を対象にした組で、サイドバーから順に開くと、アバター一覧の中身が出るまで 15.0 秒から 0.15 秒、アセット一覧は 7.3 秒から 0.25 秒になった。アセット一覧を開いたときの 50ms を超える処理は合計 806ms から 0ms になり、最初の 40 件のあとは描画のたびに足される。変更前は、画面を移るたびにサイドバーが更新確認の状態を読み直していた。変更後はその読み込みが無い。
- 同じ形で 1000 商品のアセット一覧を操作した。購入履歴などからのリンク（`#/assets/item/<ID>`）で 601 番目の商品を開くと、まだ描いていなかった分まで描いて枠で示し、表示域に入った。プレビューを開いて何も選ばずに ↑ を押すと、最初の 40 件しか描いていない時点でも最後の商品が選ばれてフォーカスが移り、もう一度 ↑ で 1 つ上へ移り、右パネルにその商品が出た。カードをドラッグするとジャンル列にワールドのジャンルが出て、離すと消えた。別のジャンルへ移ると最初の 40 件から描き直した。
- `cargo test --lib` 519 件成功、無視 3 件（この計測を含む）。`npm test` 285 件、`npm run build` が成功した。
- Windows の WebView2 での体感、実ライブラリでの時間、数 MB の応答を WebView に渡す時間、実際のマウスでのスクロール中に一覧が足される見え方は確かめていない。全商品をアセット更新の対象にしていると、商品カードの新着ファイル表示のために、一覧を読むたびに更新確認の保存値（1000 商品で 16.5MB）を読む（1000 商品で約 40ms）。この保存値の作りは変えていない。

## 検索から画面と設定へ移る（2026-11-13）

対象は main の `5635c0e`（0.8.4）からの作業差分です。Linux x64 のコンテナ、Node.js 22.23.4、Playwright の Chromium 153.0.8010.12（ヘッドレス）で開発プレビューの見本データを開き、実際のクリックと入力で確かめました。BOOTH のアカウント、実ライブラリ、Tauri の WebView には触れていません。

- サイドバーの検索欄に「ダーク」と入れると検索画面に移り、「画面と設定（2）」に「強制ダークモード」と「強制ダークモードについて」が「設定 › BOOTH の読み込み方」付きで出た。見本は内蔵ブラウザが無効なので「内蔵ブラウザを有効にすると表示されます」と注記され、選ぶと設定の「BOOTH の読み込み方」の節が上端に来て枠で示された。
- 「メンテナンス」を選ぶと、閉じていた「デバッグ」が開き、行が表示域（820px）の 619〜739px に入り、「初期データを追加」にフォーカスが移った。最初の実装では、設定の節が遅れて読み込まれてページが 5104px から 5964px へ伸び、なめらかなスクロールの行き先が古くなって行が 1140px（表示域の外）で止まっていた。ページの高さが落ち着いてからスクロールし、終わっても見えなければ合わせ直す形にした。
- 「json」でインポートの「JSON ファイルから読み込む」が開いて表示域に入り、「衣装」のジャンルを選ぶと `#/assets/outfit` に移った。「同期」で選んだ「リモートへ自動同期」は行全体が枠で示され、そのチェックにフォーカスが移った（1280×820 ライト、760×760 ダーク）。「設定」では 46 件のうち 8 件を出し、「さらに表示（残り 38 件）」で残りが開いた。
- `npm test`（259 件）と `npm run build` が成功した。Rust は変えていない。
- Tauri の WebView2 / WKWebView / WebKitGTK、右パネルのネイティブページを開いたままの移動、スクリーンリーダーの読み上げは確かめていない。

## UI レビューへの対応：右パネルのタブ、空のプレビュー、アドレス欄、ラベル選択、分類の編集、アバター詳細、購入履歴（2026-11-11）

対象は main の `7bb5574`（0.8.3）からの作業差分です。Windows 11 Pro x64、Node.js 24.18.0、Chrome 157.0.8103.40 のヘッドレス表示で開発プレビューの見本データを開き、DevTools プロトコルで実際のマウスとキーの入力を送って測りました。BOOTH のアカウント、実ライブラリ、Tauri の WebView には触れていません。

- 右パネルのタブ（既定幅 300px、プレビュー・ファイル・ブラウザの 3 タブ、ブラウザを選択）：1180×800 では選んでいないタブが 36px のアイコンだけ、選択中が 92px になり、3 つとも実際のクリックで選べた。920×640 の浮かぶパネルでは 36・36・193px。`npm run test:tab-click` に、3 タブと 5 タブを両方の大きさで 1 つずつ押す検査を足した。以前は選んでいないタブが幅 0 になり、プレビューを押すとファイルが選ばれていた。
- 空のプレビュー：920×640 のアセット一覧で、右上の 320×136px（584,16〜904,152）の案内になり、最初の商品カード（480,268〜865,485）に重ならず、カードの中央を押せた。以前は 484〜904px のパネルがカードをほぼ覆っていた。
- アドレス欄：1180×800・既定幅で 2 行目の全幅（274px、文字の見える幅 244px）になり、`accounts.booth.pm/library` を全部表示した。以前は 85px（文字 55px）だった。既定幅ではブックマークの行に横スクロールバーが出る。これは以前からの表示で、今回は変えていない。
- 別窓のタブ：`?browserToolbar=1` で 3 タブにし、先頭から → を 2 回押すと、選択とフォーカスが 2 番目、3 番目へ進んだ。Tab で止まるのは選択中のタブだけだった（両方の大きさ）。
- Unity で開く：920×640 のアバター詳細で、Unity 未設定のダイアログの中を Tab が 6 回とも回り（関連付けで開く → キャンセル → 設定を開く）、Escape で閉じると「Unityで開く」にフォーカスが戻った。
- ラベル選択（ラベル 24 個）：1180×800 では下に開いて 386〜738px、920×640 では上に開いて 12〜356px に収まった。どちらも一覧（272〜280px）だけがスクロールし、新しいラベルの入力が見えた。Escape で閉じ、「ラベル」にフォーカスが戻った。
- 分類の編集：「汎用」のチェックは名前の 8px 左に並んだ（920×640 で四角の左端 152px、名前 173px）。カテゴリを変えて Escape を押すと確認が出て、「いいえ」では開いたまま、「はい」で閉じた。途中で試した `<dialog>` の cancel を止める形は、直前に操作が無いと Chrome が取り消しを許さず、「いいえ」でも閉じたため、Escape をキー入力の段階で受け止める形にした。`test/product-edit.test.mjs` に、変更が無ければ尋ねずに閉じる、「いいえ」で残る、「はい」で閉じる検査を足した。
- アバター詳細（ライム）：ヒーローは 920×640 で 192px、1180×800 で 240px。最初の衣装カードの上端は 531px と 579px で、どちらも初期表示に入った（以前は約 667px と 671px）。「対応アイテムへ（6）」を押すと衣装の節が上端から 20px に来た。
- 購入履歴：読み込み後の通知を閉じた状態で、最初の注文の上端は 920×640 で 336px、1180×800 で 281px（以前は 920×640 で約 438px）。「絞り込み」を開くとラベル・アバター・年が出た。
- ジャンル名：列を狭めると「メイク・肌テクスチャ」など 4 件が 2 行で全文出た。見本の既定の列幅では、920×640・1180×800 とも 1 行に収まっていた。
- 分類記録：行の矢印は、閉じているとき右向き、押すと下向きになった。
- 右上の起動ボタン：32×32px のパネルのアイコンに、タブ数「1」の小さなバッジが付いた。aria-label は「右パネルを開く（タブ 1 件）」。
- `npm test`（245 件中 243 件成功、2 件はブラウザの指定が無いため省略。省略分は `CHROME_PATH` を指定して別に実行し成功）、`npm run test:tab-click`（11 件）、`npm run build` が成功した。Rust は変えていない。
- Tauri の WebView2 / WKWebView / WebKitGTK、ネイティブのページを置いた右パネルでのタブ列、タッチ操作、スクリーンリーダーの読み上げは確かめていない。

## レビュー指摘への対応：ファイル名の衝突、検索、分類の編集、初回セットアップ、同期の内訳、画面の読みやすさ（2026-11-11）

対象は main の `3f792f9`（0.8.2）からの作業差分です。Windows 11 x64、Node.js 24.18.0、rustc 1.99.1、Codex の内蔵ブラウザ（Chromium）で、開発プレビューの見本データを使いました。BOOTH のアカウントと実ライブラリには触れていません。

- ファイル名の衝突：`cargo test --lib library_files` で、元の名前と `(2)`〜`(60)` が埋まったフォルダへ移すと `(61)` になり、既存の 61 件の中身が変わらないこと、8 本のスレッドが同時に同じ名前へ移しても 8 件が別々の名前で残ることを、名前を変える経路（Windows の置き換えなしの `MoveFileExW`）とコピーの経路の両方で確かめた。以前は 49 番を超えると拡張子の無い `-copy` を確かめずに返し、`rename` が既存のファイルを置き換え得た。
- 同期の競合と内訳：`cargo test --lib remote_sync` で、大きさの違う同名ファイルを競合として数え、書かず、記録もしないこと（消したあとの確認でコピーすること）、手元のファイルが無いものとコピーの失敗をそれぞれ数え、失敗が1件ずつ理由を持つことを確かめた。手動コピーは、同じ大きさで中身の違うファイルも競合にし、`overwrite` のときだけ置き換えることを確かめた。
- 検索：`cargo test --lib search` で、カードの 500 字より後ろの語、ジャンル名、ID、全角空白の区切りで見つかり、除外した商品は出ないことを確かめた。`test/search.test.mjs` で、1 種類の読み込みが失敗しても読めた種類を検索でき、失敗した種類の名前と「もう一度読み込む」が出ること、すべて失敗したときに「読み込み中」のまま残らないことを確かめた。
- 分類の編集：`cargo test --lib automatic_genre` で、ジャンルを送らなければ固定が残り、「自動」で固定が外れてカテゴリ・文面から選び直し、カテゴリを変えたときは新しいカテゴリのジャンルになることを確かめた。`test/product-edit.test.mjs` で、ダイアログが「自動」を `resetGenre` として送ること、一致しない名前では候補を出さず「一致するアバターがありません」と出すこと、似ているだけの候補を分けて出すことを確かめた。
- 920×640 の開発プレビュー：初回セットアップは読み込み方が未選択で始まり、「次へ」は選ぶまで押せなかった。拡張を選んだあと、「次へ」は表示域の下端（ボタンの下端 628px）に残った。使い方ガイドは左サイドバー（幅 232px）の右、幅 600×111px の下端の帯になり、手順ごとに「完了」「未実施」と、それに合わせた「次へ」「あとで行う」が出た。アバター名は 16px・本文色・650 になった。設定のカテゴリの帯は右端に「›」が出て、押すと送られて左端に「‹」が出た。「Unityで開く」は Tab と Shift+Tab がダイアログの中で回り、Escape で閉じると開いたボタンにフォーカスが戻った。
- `npm test`（241 件中 239 件成功、2 件はブラウザの指定が無いため省略）、`npm run build`、`cargo test --lib`（478 件成功、1 件は既定で無視）が成功した。
- 配布版の WebView2 / WKWebView / WebKitGTK、実際の共有フォルダ（SMB・Nextcloud）での競合表示、拡張の実機の受信、内蔵ブラウザの別窓のタブのキーボード操作は確かめていない。別窓のタブの矢印キーは移り先の計算だけをテストした。macOS と Linux の `hard_link` による名前の確保は、Windows では実行していない。

## 強制ダークモードと YouTube（2026-11-11）

対象は main の `0e1d7d7` からの作業差分です。Windows 11、rustc 1.99.1 (58cf8f9c3 2026-10-13)、Microsoft Edge 157.0.4341.42（headless、DevTools プロトコル）で確認しました。アプリと同じく、`force_dark_script` が生成したスクリプトをすべてのフレームの文書開始に入れ、読み込み後に最上位のフレームでもう一度評価しました。BOOTH のアカウントと Cookie には触れていません。

- 原因は2つでした。ページに埋め込んだ YouTube（`youtube.com/embed/`）では、スクリプトが iframe の中でも `html` と画像を反転し、外側のページの反転と合わせて3回反転して、サムネイルが反転していました。YouTube（Shorts を含む）を直接開いたときは `<video>` は元の色でしたが、YouTube のダークテーマが反転して明るい画面になっていました。
- 修正前と修正後のスクリーンショットを、強制ダークなしの画面と比べました。埋め込みのプレーヤー部分の画素の平均差は、修正前 64.0、修正後 0.0 でした。外側のページは黒い背景のままです。Shorts（`/shorts/gDRMPX6p56M`）の動画部分は、修正前 73.0、修正後 0.0 で、YouTube のダークテーマのまま表示されました。
- `cargo test --lib browser_dark` は 4 件成功。
- 内蔵ブラウザ（WebView2）の実機で、YouTube の埋め込みがある BOOTH の商品ページと Shorts を開いた見た目は未確認です。YouTube 以外の動画サービスの埋め込みは、引き続き反転します。

## 購入履歴（2026-11-11）

対象は main `ca456e6`（0.8.1）を基準にした `codex/purchase-history`。Windows x64 / Node.js 24.18.0 / Rust 1.99.1。

- 実際のページ：BOOTH にログイン済みの Chrome で、購入履歴の一覧 7 ページ（124 注文）と注文詳細 9 件を開き、`purchase_extract.cjs` の結果を確かめた。一覧は全注文で注文番号、状態、秒までの注文日時が取れ、最後のページ番号は 7 だった。状態の印は「発送完了」（`completed`）と「キャンセル」（`cancelled`）の 2 種だけだった。詳細は通常、バリエーション付き、キャンセル、BOOST の欄がある注文で、日時、お支払金額、商品 ID、ショップ、代金、BOOST が取れた。1 件で一覧と詳細の秒が 1 秒ずれた。通常の注文 9 件のギフト判定はすべて偽だった。商品名、注文番号、金額はこの記録とテストに残していない。
- 手元にギフトの注文、支払い待ちの注文、複数商品の注文、実物のグッズの注文が無く、これらの表示は確かめていない。テストでは実ページの形をまねた見本で確かめた。
- 開発プレビュー（1440×1000 と 960×720）で、未読み込みの説明、読み込みと進捗、金額の表示、ページをまたぐ検索、ラベルの作成と絞り込み、ギフトの手動指定、ページ送り、アバター別の集計、集計の行から履歴への絞り込みを操作した。
- `npm test`、`npm run build`、`cargo test --lib` が成功した。
- 内蔵ブラウザ（WebView2 / WKWebView / WebKitGTK）での「購入履歴を読み込む」の通しと、購入完了のあとに隠した子 WebView で詳細を読む流れは、起動中のアプリを止めずに作業したため確かめていない。
- 追記：利用者の DB をバックアップしてから `npm run tauri dev`（Windows、WebView2）で「購入履歴を読み込む」を通した。一覧 7 ページと詳細 120 件を約 3 分で読み、ログイン切れや停止は無かった。保存した 120 注文は、Chrome で数えた確定済みの注文（重複を除く）と一致した。ギフトと判定した 5 注文は、すべて詳細ページに「ギフト」と「ギフトを渡す」がある実際のギフト注文だった。商品名に「円」や「¥」を含む 2 件で金額を取りこぼしたので、金額を商品名の外の行からだけ読むように直し、その 2 件で正しく読めることを確かめた。購入完了のあとに詳細を読む流れは、まだ確かめていない。

## 0.8.0 の使い方ガイドと紹介の更新（2026-11-09）

対象は main `c4a09c9`（0.8.0）を基準にした作業ツリー。Windows x64 / Node.js 24.18.0 / Chrome（ヘッドレス）で、開発プレビューの見本データを使用した。

- 使い方ガイドの画像 16 枚を、0.8.0 の画面で撮り直した。内蔵ブラウザの画面（廃止済み）の画像はインポート画面の「1. BOOTH から読み込む」に替え、狭い窓で右パネルが小窓になる画像を加えた。参照されていない `06-review.png` は削除した。
- 画面の文言と照合し、ガイドの対象版、狭い窓の右パネル、「確認」メニューの名残、「ログ → 分類記録」、分類の後回しから再開するボタンの位置、壊れていた見出しへのリンクを直した。
- 配布版の WebView と実機の BOOTH 画面では撮影していない。

## ブランドのマークをアプリアイコンに統一（2026-11-09）

対象は main `b709fa1` を基準にした作業ツリー（0.6.3）。Windows x64 / Node.js 24.18.0 / Rust 1.99.1 / Edge と Codex のブラウザで、開発プレビューの見本データを使用した。

- サイドバー上端のマークがアプリアイコンと同じ形の 20px のタイルになり、ライトでは暗いタイル、ダークでは明るいタイルで表示された。閉じたサイドバーでも開閉ボタンの上に収まる。配布版の WebView では未確認。
- Mac のメニューバー用テンプレート画像（36px）を Windows のテストで PNG に書き出し、明暗の背景でカードと V が抜けて見えることを確認した。macOS の実機のメニューバーでは未確認。
- `npm run build`、`cargo test --lib presence`（6件）が成功。`CHROME_PATH` を指定した `npm test` は236件中234件成功。失敗した2件（`avatar-hero`、`free-files`）は、変更を退避した基準でも同じく失敗する、Windows の CRLF に依存した既存の文字列検査である。

## 右パネルの長いタイトルのタブを閉じる（2026-11-09）

対象は main `b709fa1` を基準にした `codex/fix-long-tab-title-close`（0.6.4）。Windows x64 / Node.js 24.18.0 / Chrome の開発プレビューで見本データを使用した。

- 症状：ページのタイトルが長いと、選択中のタブ（縮まない）がスクロールバーの無いタブ欄の外へはみ出し、× が見えず押せなかった。ほかのタブは幅0に潰れていた。
- `test/right-panel-tab-click.test.mjs` に足したテストで、修正前は × がタブ欄の外にあり、中心をクリックしても届かなかった。修正後は幅1600pxの右パネルで長いタブが240pxに収まり、× のクリックでタブが閉じ、ほかのタブも潰れない。幅700pxの浮かぶ小窓でも × はタブ欄の内側にあり押せた（ほかのタブはアイコン幅まで縮む）。
- `npm run build`、`CHROME_PATH` を指定した `npm test`（236件中234件成功）、版番号の照合が成功した。失敗した2件（`avatar-hero`、`free-files`）は変更を退避した main でも同じく失敗する、CRLF に依存した既存の文字列検査である。配布版の WebView2 での表示は未確認。

## アバターの絞り込みとログのタブ（2026-11-09）

対象は `b709fa1` を基準にした作業ツリー（0.6.4）。Windows x64 / Node.js 24.18.0 / Chrome の開発プレビューで見本データを使用した。

- ライト（幅1280px）とダーク（幅700px）で「持っているアバターだけ表示」のラベルをクリック。チェックで「衣装の対応先」が消え、解除すると戻った（4件 → 3件 → 4件）。
- 「分類記録」と「アセット更新」をクリックして往復し、選択中だけ朱色の下線が出ること、ホバー中もリンク文字に下線が付かないこと、更新の件数が残ることを確認した。
- `npm run build`、`CHROME_PATH` を指定した `npm test`（236件）、版番号の照合が成功した。配布版の WebView は未確認。

## アバター詳細の操作整理（2026-11-09）

対象は `38e0bf3` を基準にした作業ツリー（0.6.3）。Windows x64 / Node.js 24.18.0 / Chrome の開発プレビューで見本データを使用した。

- 「アバター一覧へ」をクリックして一覧に戻り、別のアバターを開けることを確認。幅955px・700pxではボタンが画像に重ならず、ヒーローをオフにしても一覧へ戻れた。
- 上部は「アイテムを追加」だけで、クリックで検索欄が開く。Unity はファイル行、BOOTH は商品カードに表示され、共通素体の切り替えリンクは出ない。配布版の WebView と外部アプリの起動は未確認。
- `npm run build`、`CHROME_PATH` を指定した `npm test`（236件）、版番号の照合が成功した。

## サイドバーのアセット更新とログ（2026-11-09）

対象は `38e0bf3` を基準にした作業ツリー。Windows x64 / Node.js 24.18.0 / Chrome の開発プレビューで、見本データを使用した。

- サイドバーの最小幅180pxで更新確認を押し、ボタン下の「7 / 159 件」と進捗バーが収まることを確認。ウィンドウ幅700pxの折りたたみ表示ではバーが収まり、終了すると進捗表示が消えた。
- 未確認3件で「ログ」から「アセット更新」が開き、「確認済みにする」を押すたびに両方の表示で件数が減り、0件で件数が消えた。0件で「ログ」を開くと「分類記録」へ移動した。BOOTHへの通信と配布版のWebViewは未検証。
- `npm run build` と、`CHROME_PATH` を指定した `npm test` が成功（236件）。

## リモート自動同期の商品フォルダ再作成（2026-11-09）

対象は main `959a73e` を基準にした `codex/remote-sync-no-repush` の作業ツリー（0.6.2）。Windows x64 / Nextcloud デスクトップ 35.0.3（仮想ファイル、wincfapi）/ Nextcloud サーバー 34.0.3 / Node.js 24.18.0 / Rust 1.99.1。

- 症状：Nextcloud の同期フォルダ内に置いたリモートライブラリで、`7770415 2`〜`7770415 30` が増え続け、サーバー上で約5.8GBになった。70商品のうち、この1商品だけだった。
- Nextcloud のログ（11/7 13:42〜11/8 14:50）には、同じ往復が15回あった。サーバー側で `7770415` が `7770415 N` に改名され（`Rename detected (down)`、fileid は同じ）、30〜60秒後に LibMan が `7770415` を作り直して `Plum_v1.0.1.zip`（194MB）を再コピーし、Nextcloud が新しいフォルダとしてアップロードする。改名はこの端末からではなく、サーバーから届いていた。
- `7770415 2`〜`4` の `Plum_v1.0.0.zip` と、`7770415 6` に残った LibMan の一時ファイル `.vrclibman-sync-*`（v1.0.0 と同じサイズ）は、v1.0.1 しか持たないこの端末からは作れない。別の端末の LibMan も同じフォルダへ自動同期していたと推定した。番号の付け方は macOS の重複解決の形だが、相手の端末は確認していない。
- LibMan 側の原因は二つある。自動同期はコピー済みかを記録せず、`<商品ID>/<ファイル名>` がその場所に無ければ、毎回フォルダを作ってコピーしていた。また、一時ファイルの名前が Nextcloud の同期対象で、コピー中にフォルダが改名されると残ってアップロードされた。修正後の契約は AGENTS.md の自動同期の項にある。
- `cargo test --manifest-path src-tauri/Cargo.toml --lib`：485件成功、1件無視。追加したテストで、商品フォルダを `9001 2` へ改名し、別のファイルを消した後に2回同期しても作り直さないことを確認した。あわせて、見つからない件数と例の報告、手動コピー後に再びリモートにあると数えること、別のリモートフォルダでは改めてコピーすることも確認した。DB版の期待値は11に更新した。
- `npm test`：227件中222件成功、3件失敗、2件スキップ（Chrome 未指定）。失敗した3件（`avatar-hero`、`free-files`、`rail-motion`）は、変更を退避した基準でも同じく失敗する。Windows の CRLF に依存した既存の文字列検査である。
- `npm run build`、`node scripts/check-release-version.mjs`、`git diff --check` が成功。

実DB、Nextcloud の設定・ログ・同期フォルダは読み取りだけで、ファイルの削除・移動はしていない。修正版を実アプリへ入れた状態での Nextcloud との往復、相手の端末（Mac と推定）の挙動は未検証で、すでにできた重複フォルダの整理は行っていない。

## BOOTH更新確認の長時間表示と更新記録（2026-11-07）

対象は v0.6.1 `7ce6c94be855c6239441db9db1db2f93d367f4eb` の実機と、それを基準にした作業ツリー。Windows x64 / Node.js 24.18.0 / Rust 1.99.1。

- インストール済み0.6.1の実画面で確認中と候補12件を観察。自動確認を有効にした後の確認時刻が進み、全159件の試行後は12:24:06で終了、失敗0件。サイドバーは通常表示に戻り候補14件になった。設定・実DB・ダウンロードは操作せず、試行時刻と件数だけを読み取った。
- Rustテスト484件成功、1件無視。ファイル差分の履歴、日時、重複しない候補、確認済みにしても記録が残ることを確認。
- `npm test` は232件成功。開発プレビューの「分類記録」から「アセット更新」をクリックして表示を確認。合成データのテストで進捗表示・終了と変更前後のURL・日時を確認した。修正版を実アプリへ入れ替えた状態でのBOOTH通信は未検証。

## 拡張のダウンロード起点の分類と対応アバター入力（2026-11-07）

対象は `4ae5371110d3add119ac16be278754a7336fa646` を基準にした作業ツリー（アプリ1.0.0、拡張0.1.17）。Windows x64 / Node.js 24.18.0 / Rust 1.99.1 / インストール済みChromeで確認した。操作は [拡張の仕様](browser-extension.md#ダウンロードから分類する) を参照。

- `cargo test --offline --manifest-path src-tauri/Cargo.toml --lib`：484件成功、失敗0、1件無視。内蔵ブラウザオフでの分類待ち登録、重複の抑制、確定済み分類の保護、除外商品の拒否、対応欄の名前解決と共通素体を広げないこと、不正なアバターで分類だけを保存しないこと、追加受信口のOrigin・Bearer認証を確認した。ソケットを使う試験はサンドボックス外で実行した。
- `CHROME_PATH` を指定した `npm test -- --test-concurrency=1`：230件成功、失敗0。並列実行時のViteキャッシュ競合によるfixture読み込み失敗は、直列実行では発生しなかった。
- 最終の `node --test test/extension-companion.test.mjs test/extension-ui.test.mjs`：15件成功。起動用URLに情報を埋めず、認証済みHTTPへ選んだ1商品だけを送ること、自動整理オフでも送れること、追加リンクと元のダウンロードの実クリックから送信すること、合成クリックでは起動しないことを確認した。BOOTHのダウンロードは起動せず、合成ページ・Workerの代替APIを使用した。
- `npm run dev -- --host 127.0.0.1 --port 1431 --strictPort` の画面に対し、`VRCLIBMAN_UI_TEST_URL` と `CHROME_PATH` を指定した `node --test test/browser-auto-ui.test.mjs` が成功。自動入力したライムの表示、ホバーでの×表示と削除、別名検索からのマヌカ追加、保存への反映、保存失敗・後回し・再開・複数商品の順次確定を、隔離Chromeプロファイルの実ポインター入力で確認した。
- `npm run build`、`node scripts/check-release-version.mjs`、`git diff --check` が成功。操作の流れを変えるため、リポジトリの版番号規則に従いアプリを1.0.0へ上げた。

実DB・Cookie・BOOTHへの通信は使っていない。実拡張からのOSプロトコル起動、ブラウザの外部アプリ確認、実BOOTHでのログインを伴う取得、macOS/Linuxの連携は未検証。ビルド・合成試験の成功をそれらの実機検証済みとは扱わない。

PR #180のfrontend CIでは、LinuxのヘッドレスChromeが `hover: none` と判定され、タッチ端末向けの×常時表示を「非表示のはず」と検査して失敗した。テストの初期表示の期待値を `matchMedia('(hover: none)')` に合わせ、ホバー後の表示と実クリックでの削除の検査は維持した。また、Viteを使うテスト同士の同時実行を避けるため、`npm test` 自体に `--test-concurrency=1` を指定した。

## 設定と右パネルの通信復旧（2026-11-07）

対象は main `c4ea7029e61b6641714a887240faf5a9f018bd9a` を基準にした `codex/fix-ipc-settings-panel-recovery` の作業ツリー（0.6.1）。Windows x64 / Node.js 24.18.0で確認した。実装と操作の詳細は [画面の通信と読み込みの復旧](communication-recovery.md) にある。

- 設定の独立読み込み・10秒の期限・再試行、未保存の下書きと世代の保持を合成DOMで確認した。補助情報が応答しなくても一般設定を使え、一般設定自体が応答しない場合も失敗表示と再試行が出る。期限を超えて戻った古い対応表は適用しない。
- Tauri 2.12.5の実際のIPCスクリプトをfixtureとして実行し、許可した読み取りのfetchが応答しない場合に、認証キー付きpostMessageへ切り替わることを確認した。進行中の保存は再送せず、以後の要求が別経路を使う。外部URL・保存・ダウンロード・タブ追加・呼び出し側のAbortSignalは変更しない。
- パネル通知の失敗後の再送、送信中の最新状態への集約、アンマウント後の非表示の再送、古い測定通知の破棄を確認した。検証中に、破棄したObserverの遅い通知から再び測定が予約され得ることも確認し、測定と予約の両方に破棄済みの確認を追加した。
- `npm test -- --test-concurrency=2`：221件中219件成功、失敗0、2件スキップ（既存のChrome未指定の試験）。WindowsのCRLFに依存する既存の文字列検査3件は、比較対象の未変更ソース2ファイルをLFに戻して切り分けた。Git上の内容の変更はなく、関係しない機能・テストは修正していない。追加したテストはnpm testに含めた。
- `CHROME_PATH` にインストール済みChromeを指定した `npm run test:tab-click`：9件成功。メニュー、タブ切替、ドラッグ後のクリックとパネル矩形を確認した。
- `npm run dev` と隔離した一時Chromeプロファイルで、一般設定を表示したまま補助情報をタイムアウトさせ、実ポインター入力で「もう一度読み込む」を押して対応表が復帰することを確認した。一般設定自体のタイムアウトからも、同じ操作で本文が復帰した。実DB、Cookie、BOOTHへの通信は使っていない。サンドボックス内のサーバーにはホストのChromeから到達できなかったため、両方を同じホスト側で実行した。
- `npm run build`、`node scripts/check-release-version.mjs --tag v0.6.1`、`git diff --check` が成功。Rustの実装とDBスキーマは変更していない。既存の `right: NaN`、ViteのHMRポート重複と大きなチャンクの警告は別途残る。

これは応答しない通信を合成した復旧試験であり、下のv0.5.2の実WebView2障害を再現したものではない。長時間放置で止まる最初の原因、実際に止まった配布版からの復旧、Mac/Linux実機、0.6.1のインストール・更新は未検証。

## Windows の放置後の表示崩れ・設定本文の未表示（2026-11-07）

対象は利用者の起動中の Windows x64 配布版 v0.5.2。実行ファイルの版と画面の版表示を確認した。配布版のソース比較基準は `v0.5.2`（`a74290f`）であり、実行ファイルとコミットの厳密な同一性までは確認していない。作業ツリー `c4ea7029e61b6641714a887240faf5a9f018bd9a` でも関連経路を読んだ。WebView2 は 156.0.4314.58。利用者によると、操作せず放置した後に気づいたもので、発生直前の操作は不明。

確認できた現象:

- BOOTH のネイティブページが右パネルの表示域より左側に残り、設定画面の上に重なる。右パネルを閉じると React の操作バーは消えるが、ネイティブページは残る。
- 設定は見出しと説明だけ表示され、本文は出ない。サイドバーの開閉は画面上で反応するが、開いた状態への変更は保存値へ反映されなかった。右パネルを開き直すと「ブラウザを確認しています…」で止まる。少なくとも画面内の JavaScript は動いており、Rust の応答を必要とする処理が完了していない状態と整合する。
- SQLite は読み取り専用で `PRAGMA quick_check` が `ok`、`user_version` が9だった。v0.5.2 と DB 版の食い違いはない。ローカル受信口は Origin なしに403、拡張形式の Origin と認証なしに401を返した。後者は共有DBのロック取得と設定読み取りを通るため、診断時点でDBのロックが保持され続けている状態ではない。認証コードの変更や商品のインポートはしていない。
- Windows の待機チェーンと各スレッドの呼び出し履歴を調べた。メインスレッドは `GetMessageW`、Tokio のワーカーはスケジューラの待機にあり、明確な循環待ちやDB処理中の停止は確認できなかった。呼び出し履歴はローカルの関数名・モジュール内位置だけを読み、プロセスダンプは保存していない。
- メイン画面のコンテキストメニューから更新操作を試みたが、本文の表示やネイティブページの位置は回復しなかった。ナビゲーションの完了は確認できていない。アプリの終了・再起動は行っていない。

コードから分かる継続要因:

- `SettingsPage.tsx` は設定・対応表・連携状態・カタログ・Appleモデル状態・アプリ版の6件を `Promise.all` で待ってから設定を渡す。1件でも応答が来ないと設定本文全体が出ず、読み込みのタイムアウトや再試行の表示もない。これは比較した両版に残る。
- `BrowserPanel.tsx` の `useDockedArea` は `panelArea` の成功前に `last` を更新し、失敗は無視する。同じ矩形・表示状態は以降の500ms確認でも再送しないため、一度の失敗から自動回復できない。応答待ちの滞留についても対策はない。右パネルを閉じる際の非表示通知も失敗を表示しない。これは比較した両版に残る。

現時点では、画面と Rust の通信（IPC）の応答不達が両症状の共通要因である可能性が高い。ただし、実際のIPCリクエストと応答を採取できておらず、要求が届いていないのか、応答の配送で止まったのか、その発火原因が何かは未特定。WebView2 のクラッシュ、スリープ復帰、GPU、特定のタブ操作が原因だと断定しない。初期障害の再現・修正・長時間放置後の回復は未検証。

`c4ea702` の Windows / Node.js 24.18.0 で `node --test test/browser-panel.test.mjs test/settings-autosave.test.mjs` は14件成功。Vite の既定HMRポート使用中と既存の `right: NaN` 警告が出た。合成DOM・見本APIによる通常経路の試験であり、今回の実アプリのIPC停止や長時間放置の再現ではない。コード・版番号は変更せず、この調査記録だけを追加した。

## 更新画面テストのVite切断を再検証（2026-11-03）

対象は PR #133 の `f816eae` に対するテスト初期化の修正。Linux x86_64、Node.js 24.19.0、Vite SSRと合成DOMで確認。実アカウント・BOOTH通信は使用していない。

- 通常の単独実行は今回3回とも成功したが、見本APIの変換を一時的なViteプラグインで1500ms遅らせると、画面の検証完了後も見本APIの読み込みが残り、サーバー終了で同じ `transport was disconnected` を再現した。
- `test/updater.test.mjs` のブラウザ用fixtureで、マウント前に `/src/preview/api.ts` の読み込み完了を待つ。固定時間の待機追加や例外の握り潰しはしていない。アプリ本体の更新処理は変更していない。
- 同じ1500ms遅延条件でも、読み込み完了後にサーバーが閉じて2件成功。通常の単独実行は修正後も3回連続成功。標準の並列 `npm test` は142件成功、失敗・skipなし。
- 修正前のPRコミットのCI（[run 41576562946](https://github.com/KeisXR/VRCLibMan/actions/runs/41576562946)）は、frontend、Windows/macOS/Linux両CPUのRust、macOSネイティブ配置を含む全6ジョブ成功。ローカルの読み込み速度に依存するテスト終了の競合として扱う。

## 外部ブラウザ拡張の連携強化（2026-11-03）

対象は main `8838ce24c07bc8f7a28ecba03d7f0f8144d95b53` からの未コミット差分。拡張をv0.1.16に更新。Linux x86_64、Node.js 24.19.0、作業領域のRust/GTK/WebKit開発環境とChromiumで確認。実アカウント・実BOOTHへの通信は使っていない。

- JavaScriptの全スイートは `node --test --test-concurrency=1` で142件成功。追加したWorkerの11件は、明示的な1件取得、元のクリック照合、未送信通知の永続化、Worker再起動、HTTPエラー、ペアリング変更、同じ通知IDでの再送、HTML拒否、キャンセル・中断を確認。既存の並列実行ではVite SSRのtransport切断が1件発生し、該当テスト単独と全体の直列実行では成功した。
- `cargo test --offline --manifest-path src-tauri/Cargo.toml --lib` は360件成功、既存の2件ignore。新規テストは、状態照会の認証境界、登録と所持の区別、共通素体と髪の出し分け、ID件数制限、改名後のファイルID・バリエーション維持、通知の重複受信、起動時の先行回収との照合と誤照合拒否を確認。
- `npm run test:extension-ui` 相当のChromium試験で、商品カードの表示、対応未確認を残す絞り込み、接続失敗時の表示復帰、再接続、実ポップアップのファイルボタンへのポインター入力を確認。ローカルViteと合成DOM・拡張APIの見本だけを使用した。実拡張を読み込んだ認証試験ではない。
- `npm run build`、`node scripts/stage-extension.mjs`、`git diff --check` は成功。

BOOTHの実ログイン・認証リダイレクト・期限付きURL、Chrome/Edgeに実際に読み込んだ拡張での取得、Windows/macOSのファイル移動は未検証。未登録商品の対応判定は行わず、保存記録の表示は現時点のファイル存在を保証しない。先行ツールのコード・素材と新規の実行時依存ライブラリは取り込んでいない。

## Mac右パネルのブックマークが隠れる問題の再検証（2026-11-03）

対象は main の `5a39bcec947b40be8653e6c10b3a8b96086c06f0` からの `fix/macos-panel-native-geometry`。0.2.3で開いた直後から隠れるという報告を受け、以前のクリップ処理だけでは解消しないことを確認した。

- Mac CIのAppKit/WKWebViewで、親NSViewが600pt、JSの `innerHeight` と `contentLayoutRect` が568ptになることを実測した。Tauriの通常タイトルバーもFullSizeContentViewを有効にするため、親全体の高さを使った変換ではページが32pt上にずれる。ブックマーク行も32ptで、ページに覆われる。
- 実際のNSWindowへマウスイベントを送り、ページ非表示ならブックマークを押せるが旧配置でページを表示すると押せないことを再現した。新配置は `contentLayoutRect` をページの親座標へ変換して基準にする。固定のタイトルバー高や画面倍率は加えない。
- [MacネイティブCI（a5b5911）](https://github.com/KeisXR/VRCLibMan/actions/runs/41563824753) は成功。標準タイトルバー、3種類のウィンドウサイズ、同じWKWebViewを別窓へ移して戻した後の全ケースで、旧配置による操作不能と、新配置でブックマーク・ページ内ボタンの両方が操作できることを確認した。Swiftが本体と共通のRust座標変換を呼ぶ。Tauri製品版全体や利用者のMacの実行確認とは区別する。
- Linux x86_64で `npm test` は131件成功、`npm run build` 成功。`cargo test --offline --locked --manifest-path src-tauri/Cargo.toml --lib` は365件成功、既存の2件ignore。
- macOSのRustライブラリCIも成功し、Objective-C経由の配置処理をコンパイルできることを確認した。別ウィンドウのoverlayタイトルバー、Windows、Linuxの配置経路は変更していない。

以前の「タイトルバーの補正は不要」という前提を訂正した。丸めとクリップは維持するが、原点の差はそれだけでは解決しない。
## アセット更新の全商品一括設定（2026-11-03）

対象は `78f8327` を基準にした作業ツリーの変更。Linux x86_64、Rust 1.99.1、Node.js 24、Chromiumの見本画面で検証した。`npm run build`、`npm test` 131件、`dbus-run-session -- cargo test --manifest-path src-tauri/Cargo.toml --lib` 366件が成功（2件ignore）。Rustの追加テストで1,001件、後から追加された商品、個別の例外、除外商品、一括解除と実行中の結果の無効化、旧設定の保持を確認した。Chromiumでは全体許可、個別除外、全体解除を操作確認した。実BOOTHへの大量確認、実際の経過時間、Windows/macOSは未確認。

## アセットの公開情報による更新（2026-11-03）

対象は `d6da223` からの作業ツリーの変更。Linux x86_64 のクラウド環境、Rust 1.99.1、Node.js 24、Chromium の見本画面で確認した。実ユーザーのDB・Cookie・ログインは使用していない。

- 公開商品1件の `items/{id}.json` をセッションなしで取得し、HTTP 200、商品ID、`published_at`、バリエーションのフィールド名を確認した。確認した応答に更新日時は無かった。商品本文や応答全文は保存していない。この1件から有料ファイルの更新判定が可能とは扱わない。
- `npm run build` 成功。`npm test` は128件成功。
- `dbus-run-session -- cargo test --manifest-path src-tauri/Cargo.toml --lib` は362件成功、既存の2件ignore。追加の7件で、初回基準、候補の保持・確認済み、取得失敗、許可取り消し、実行世代、1日/1時間の間隔、価格・人気・URLクエリを除外した比較、成人向け本文を保存しないこと、既存設定とDB版の保持を確認した。ローカルHTTPやD-Busを使う既存テストのため、ネットワーク許可とD-Busセッションを付けた。
- `npm run dev` の画面をChromiumでクリックし、初期オフ、商品選択・許可、初回基準、2回目の見本候補、確認済み、自動確認オン/オフ、商品単位の許可取り消しを確認した。画面の実行時エラーなし。見本は2回目に説明変更を合成するもので、実BOOTHの更新検知や時間経過の検証とは別である。

有料ファイルの更新、同じ番号・名前のままの差し替えは未対応。実BOOTHの更新前後の比較、実アカウント、1日経過した実行、Windows/macOSのネイティブ画面は未検証。

## Linux の内蔵ブラウザを右パネルへ組み込み（2026-11-02）

対象は main `9a4c938` からの `feat/linux-browser-panel` の差分。Debian 13 / Linux x86_64、Rust 1.99.1、Node.js 24、GTK 3.24、WebKitGTK 2.54、仮想 X11 とソフトウェア描画で確認した。GTK / WebKit の開発ファイルは作業領域に展開した。実行時には、その WebKit ヘルパーを見つけられるよう探索先を調整した検証専用ライブラリを使用しており、製品のコード・配布物には含めていない。

- `npm test` は127件成功、`npm run build` は成功。`CHROME_PATH=/usr/bin/chromium npm run test:tab-click` はライト・ダークの8件成功。
- `cargo test --locked --features tauri/custom-protocol --manifest-path src-tauri/Cargo.toml --lib` は353件成功、2件ignore（既存のフィードバック確認と、明示実行するネイティブ確認）。
- `linux_browser_panel_native` を `GDK_SCALE=1` と `2` でそれぞれ明示実行し、両方成功。実 Tauri / GTK / WebKit で、メイン画面が縮まないこと、CSS 矩形とネイティブ表示域の一致、パネル内外の実クリック、重なるダイアログの操作、サイズ変更、複数タブ、別窓との3往復、単一タブの移動、メインへのフォーカス復帰後のショートカット、履歴、閉じる操作を確認した。同じページの JavaScript 状態・合成 Cookie・sessionStorage の保持と、メイン画面との Cookie 分離も確認した。ローカル HTTP の合成ページと隔離 XDG ディレクトリだけを使用し、BOOTH への通信や実アカウントは使っていない。
- 実 React コンポーネントを読み込むレイアウト用 fixture を WebKitGTK で直接表示し、1908×1044・1440×900・1100×700、最大化の切替、タブの非表示・復帰で、DOM の表示域と通知矩形の一致、縦横の充填、操作バーの配置を確認した。

既存の `npm run test:browser-layout` は、この環境の WebKitWebDriver と MiniBrowser のセッション確立でタイムアウトし、アプリの操作に進めなかった。上記の直接 WebKitGTK 確認で補完し、既存の CI テストは残した。新しいネイティブ確認も Linux CI の両 CPU で100%・200%を実行する。

GNOME / KDE の実デスクトップ、Wayland、GPU 描画、aarch64、署名済み AppImage、BOOTH の実ログインは未確認。Windows / macOS でも今回の差分の実機確認はしていない。仮想 X11 の成功を配布先での実機検証済みとは扱わない。

## Linux の常駐とログイン時起動（2026-11-02）

対象は main `9a4c938` を基準にした `feat/linux-background-tray` の変更。Debian 13 x86_64、Rust 1.99.1、Node.js 24、GTK 3.24 / WebKitGTK 2.54、Chromium で確認した。実ユーザーの DB・ログイン・Cookie は使わず、一時 DB と専用の設定ディレクトリを使用した。

- `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib` は355件成功、既存の1件ignore。専用の `dbus-daemon` で、表示ホストなし・表示ホストの有無の変化・Watcher の所有者交代を確認した。
- GIO が実際に `.desktop` を読み込み、空白・引用符・ドル・バッククォート・バックスラッシュ・パーセント・等号を含む見本 AppImage パスを起動して、引数が正確に渡ることを確認した。移動先への更新、無効化、他の自動起動項目を残すこと、不正なパスの拒否も確認した。
- `npm test` は128件成功、`npm run build` 成功。main の更新チェック修正 `9a4c938` を取り込んだ後にもフル実行した。
- `npm run dev` と実 Chromium で設定画面のチェックボックスをクリックし、常駐オン・ログイン時起動オンの保存、常駐オフによるログイン時起動の解除、Linux の説明表示、ページエラーがないことを確認した。
- `cargo build --locked --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol` 成功。Xvfb 上の実 Tauri アプリと専用の D-Bus / 合成 StatusNotifierWatcher を使い、トレイなしのログイン起動では窓を表示し、閉じると終了コード0で終了することを確認した。保存した常駐・ログイン時起動の希望は維持された。トレイの一時画像を保存できない状態を作り、ネイティブのトレイ作成失敗でも窓を表示して終了できることを確認した。
- 表示ホストありのログイン起動では窓なしでトレイを登録し、実際の D-Bus メニューの「開く」でメイン画面を表示、「閉じる」で窓を破棄して常駐、「開く」で再作成、「終了」で終了コード0になることを確認した。常駐中も認証付きのローカル受信口が応答した。
- 表示ホストの消失で窓が戻り、復旧と Watcher 所有者の交代後にも常駐とメニュー操作が再開できた。ログイン時に表示先が遅れて現れた場合は、先に表示した窓を勝手に閉じずトレイを有効にした。自動起動ファイルが `XDG_CONFIG_HOME` 配下に作られ、外側 AppImage の見本パスを指すことも確認した。

この環境は GTK/WebKit を作業領域の sysroot に展開しているため、ネイティブ確認時だけ WebKit ライブラリのコピーにある補助プロセスの探索先を作業領域へ合わせた。配布物やリポジトリ内のバイナリにはこの調整を行っていない。

GNOME / KDE の実デスクトップでのアイコン表示と実ログイン、Wayland、aarch64、署名付き配布 AppImage そのものの自動起動は未確認。合成 Watcher と仮想 X11 の成功を、それらの実機確認として扱わない。Windows / macOS の実機再確認も行っていない。

## 内蔵ブラウザの購入・ダウンロード自動登録（2026-11-02）

対象は `1c75305`（main `b6dbc7c` 上の `feat/browser-auto-register`）。Debian 13 / Linux x86_64、Node.js 24、Rust 1.99.1で確認した。RustのGTK/WebKit開発ファイルは作業領域に展開し、pkg-configとライブラリ探索先をその領域に向けた。

- `npm run build` 成功。`npm test` は126件成功、失敗・skipなし。
- `cargo test --manifest-path src-tauri/Cargo.toml --lib` は345件成功、既存の1件ignore。
- 購入完了の専用データからの抽出、複数商品と同一商品の重複、支払い待ち・別注文・別ホストの拒否を合成HTMLで検証した。提供された保存済みHTMLからは購入商品1件が取得され、購入商品メタ情報と一致した。実HTML・画像・注文URLはリポジトリに保存していない。
- 設定の既定オン／オフ、分類待ちの再起動後の保持、既存の説明・手動分類の保持、再ダウンロードでの重複防止を一時DBで確認した。保存完了したファイルを元の場所のままファイルID・バリエーション付きで登録でき、ログインHTMLをzip名で保存したものは拒否する。
- `npm run dev` とheadless Chromiumで実際にボタンをクリックし、分類の保留・再開、保存失敗のダイアログ内表示と再試行、2商品の順次確定を確認した。npmのテストにも同じ操作を含めた。

Windows／macOSでの実購入・ネイティブWebViewによる保存は未確認。macOSの完了パス欠落は指定済み保存先へのフォールバックを単体テストした。複数購入・支払い待ちの実ページ、未対応のダウンロードボタンは追加確認の対象とし、商品を一意に特定できない場合は推測登録しない。

## 商品カードと確認画面の選択表示を全周枠へ変更（2026-11-02）

対象は main の `5d42258` からの `fix/neutral-selection-outlines` の差分です。Debian 13 x86_64、Node.js 24.19.0、Chromium で確認しました。比較案②に合わせて、例示された商品カードと確認画面の選択タブだけを1pxの中立色の全周枠にし、確認画面の見出しの棒を除去しました。サイドバー・ジャンルナビゲーション、他画面の見出し、設定の選択肢、右パネル・ブラウザのタブは元の装飾です。

- `npm test` は120件、`CHROME_PATH=/usr/bin/chromium npm run test:tab-click` は8件成功。`npm run build` も成功。
- `npm run dev` の実画面をライト／ダークで操作し、確認タブ、商品カードのクリック・矢印キーでの選択移動と全周枠、確認画面の見出しの棒の除去を確認しました。サイドバーなど対象外の装飾は変更前のCSSと比較しました。
- 変更前のCSSとの実測比較で、選択中のタブ・商品カードの寸法、余白、文字サイズ、行高、角丸、背景色が一致しました。キーボード操作時の入力欄の2pxフォーカス枠も保持しています。ページエラーはありませんでした。

## Liquidとデザイン切替の廃止（2026-11-02）

対象は main の `d809bbf` からの `remove/liquid-design-tab` の作業差分。Linux x86_64で確認した。

- `npm test` は120件成功、`npm run build` 成功。
- `cargo test --offline --locked --manifest-path src-tauri/Cargo.toml --lib` は337件成功、既存の1件ignore。旧DBに `appearance=liquid` が残っていても設定更新が成功し、設定応答に廃止項目を含めないことを確認した。
- `npm run test:tab-click` は8件成功。標準デザインのライト／ダークで右パネルの表示域と操作を確認した。操作バーの影なし指定は共通側へ移した。
- `npm run dev` とheadless Chromiumで設定画面を開き、デザイン目次・セクションがないこと、BOOTH目次への移動、再読み込み後も項目が復活しないことを確認した。

Liquid用CSS、起動時の設定読み込み、設定保存・反映イベント、型とAPIの項目を削除した。旧DBのキーは参照せず残すため、スキーマの変更・既存データの削除は行わない。Mac/Windowsの実機確認は未実施。

## PR #114 の main 取り込みと競合解消（2026-11-02）

対象は PR #114 の `9d145e0` に main の `e334a5d` を取り込んだ差分です。Debian 13 x86_64、Rust 1.99.1、Node.js 24.19.0、Chromium で確認しました。競合はこの検証記録への追記だけで、双方の記録を残しました。強制ダークモードの実装と、main の macOS WebView 描画範囲・操作部品の角丸修正を保持しています。CSS と表示域の計算・回帰テストは main と同一です。

- `npm test` は124件、`npm run build` は成功。
- `CHROME_PATH=/usr/bin/chromium npm run test:tab-click` は8件成功。最初の並列実行では確認用ページの読み込み待ちが失敗し、コード変更なしの単独再実行で成功しました。
- `cargo test --offline --locked --manifest-path src-tauri/Cargo.toml --lib` は337件成功、既存の1件 ignore。

## 角丸調整を操作部品だけに限定（2026-11-02）

PR #115 の文字・配色・寸法の調整を戻し、PR #115 より前の `a9eb46d` を基準に、カプセル状だった操作部品の角丸だけを変更しました。文字ボタンと検索欄は既存の `--radius-control`、タブ・関連アバターのリンク・ファイル行の操作は `--radius-sm` に揃え、ツールバーの外側は入力欄の角丸に余白4pxを足しています。

文字・色・余白・画像サイズ・カードの角丸は元の値に復元しました。PR #113 のコンパイル修正、フォーカス、配色、別窓反映、WebView表示域の修正は保持しています。PR #115 で追加した全体デザインを固定するテストと契約は取り除きました。下の PR #115 の記録は、その時点の履歴です。

`npm test` 123件、`npm run test:tab-click` 8件、`npm run build` が成功しました。実画面で従来/Liquidの一覧・設定・インポートを確認し、元の記録と比べて文字・余白・部品寸法・カード配置が一致し、角丸以外の実測値が変わっていないことも確認しました。

## デザインの文字・角丸・密度の修正（2026-11-02）

対象は main の `a9eb46d` からの `fix/design-typography-and-radius` の差分です。Debian 13 x86_64 と Chromium の実画面で確認しました。

- `.group h2` がカードのタイトルも薄くすること、Liquid の `.avatar-card > div` が代替画像にも本文用の余白を付けること、密度クラスの指定先の誤りを確認しました。適用範囲を修正し、画像あり／なしの配置とタイトルの色・文字サイズを揃えました。
- Liquid の118pxサムネイル・30pxの角丸はコンパクト表示も上書きしていました。画像列を通常80px／コンパクト64pxに分け、カードとパネルの角丸は14〜18pxへ縮小しました。複数行のツールバーと通常ボタンには pill の角丸を使いません。
- 確認キューではテキスト入力用の指定を checkbox / radio / file から外し、チェックボックスを18pxへ揃えました。画像列もコンパクト時の画像幅へ合わせ、余分な16pxの空きを除きました。両テーマの明暗と各幅で回帰テストしています。
- 設定の操作部品は入力欄41.25px・ボタン39.25pxなど高さが異なり、選択欄はブラウザ標準の行高も使っていました。文字14px・行高20px・高さ36pxに揃え、説明は12pxから13pxへ変更しました。下位のh3が節のh2より大きくなる既定値も修正しました。
- 通常の明るい背景では従来の補足文字が約2.1〜3.2:1のコントラストでした。小さい説明のトークンを見直し、両テーマの明暗でページ背景に対して4.5:1以上になることを確認しました。
- 修正前の main に同じ表示テストを当てると、両テーマの明暗で角丸・高さが一致せず失敗しました。修正後は `npm run test:design` 9件、`npm run test:tab-click` 8件、`npm test` 123件が成功。`npm run build` と Tauri 本体の `cargo build` も成功しました。
- `npm run test:design` に実ブラウザの検証を追加しました。両テーマ×明暗、幅920/1180/1600px、通常/コンパクト、長い日本語、画像あり／なし、複数行ボタン、文字色・行高・入力の高さ・角丸・はみ出しを検証します。アバター一覧、設定、インポートの変更前後のスクリーンショットも確認しました。隔離DBとソフトウェア描画を使ったLinuxのTauri実アプリでも、設定の文字・操作部品・角丸を確認しました。

## Mac右パネルのページ描画範囲（2026-11-01）

対象は main の `98121e38fcaebc1e40ed78f8d373923ebcb4011d` からの `fix/macos-browser-bookmark-overlap` の作業差分。Linux x86_64、Rust 1.99.1、Node.jsで確認した。

- `npm test` は118件成功。端数を持つ表示域でもページの上端が操作バー側へ出ず、全辺が表示域の内側に収まる回帰テストを追加した。
- `npm run build` 成功。
- `cargo test --manifest-path src-tauri/Cargo.toml --lib browser_surface::tests` は14件成功。LinuxではmacOS固有コードはコンパイル・実行されない。
- `npm run dev` とheadless Chromiumの実画面で、1440×900、1100×700、1908×1044の表示域と送信矩形を比較し、内側に収まることを確認。ブックマークのクリックによる移動と編集の開閉も確認した。
- WebKitGTKのレイアウトテストは環境内のMiniBrowserとの接続がタイムアウトし、完了していない。

報告されたMacの重なり自体はこの環境では再現できていない。macOSの `clipsToBounds` の効果と、ブックマークバー・ページ移動・サイズ変更・別窓から戻した後の表示はMac実機で確認が必要。上記を不具合解消の実機検証として扱わない。

## 内蔵ブラウザの強制ダークモード（2026-11-01）

対象は main の `cb16430`（デザインの取り込み後）からの `cursor/browser-force-dark-435d` の作業差分です。実行環境は Linux VM（x86_64）、Rust 1.99.1、Node.js 22.23.4、Chrome 156 です。Windows の WebView2 も macOS の WKWebView も無く、BOOTH のアカウントと Cookie には触れていません。

- 方式は、WebView2 の起動時フラグではなく、表示用ページだけへの CSS 注入です。`html` に `invert(1)` を掛け、`img`・`video`・`canvas` などには同じ `invert(1)` をもう一度掛けます。`hue-rotate(180deg)` は使いません。色が 0 か 255 で切れると打ち消せず、青のキャンバス `(20,40,220)` が `(37,57,114)` になりました。`invert(1)` を二回掛けると、赤 `(255,0,0)`・青 `(0,0,255)`・緑 `(0,255,0)` がそのまま残り、白背景は黒、黒い文字は白になりました。オフに戻すと背景は白に戻り、画像の色もそのままです。これは headless Chrome のスクリーンショットで確認しました。確認用 WebView の生成経路にはこのスクリプトを入れていません。
- `cargo +stable test --locked --lib` は 337 件成功、1 件 ignore。既定オフ、スキーマ版 7 のまま、部分更新で他の設定を消さないこと、表示用タブだけにスクリプトを入れることを含みます。
- `npx tsc --noEmit` は成功。`npm test` は 124 件成功。見本の設定画面で、内蔵ブラウザを有効にしたときだけスイッチが出て、オンにするとインポート画面を経由して戻ってもオンのまま残ることを、テストとブラウザ操作で確認しました。デザインの切替テストもそのまま成功しています。
- Windows の WebView2 で BOOTH などの実ページが暗くなり、画像・動画・canvas が元の色のままであること、ログインフォームが操作できることは未確認です。macOS と Linux のネイティブ WebView での見た目も未検証です。ページ移動の直後に元の色が一瞬見えることの実機確認も未実施です。

## 強制ダークモードで背景画像が反転する不具合（2026-11-09）

対象は main の `959a73e` からの作業差分です。Windows 11、rustc 1.99.1 (58cf8f9c3 2026-10-13)、Microsoft Edge 156.0.4314.58（headless）で確認しました。BOOTH のアカウントと Cookie には触れていません。

- 原因は、BOOTH の検索結果の商品カード、タグのバナー、商品ページのユーザーアイコンが `<img>` ではなくインラインの `style="background-image:url(...)"` で画像を描いていることです。公開ページの HTML で確認しました。`html` の反転だけが掛かり、画像が反転していました。
- 修正後の CSS を `browser_dark.rs` から取り出したテストページで、従来の CSS では赤の背景画像が `(0,255,255)`、青が `(255,255,0)` になり、修正後はそれぞれ `(255,0,0)`・`(0,0,255)` に戻りました。`<img>` の緑 `(0,255,0)`、背景画像の要素の中に置いた `<img>` の青 `(0,0,255)` も元の色のままで、ページの背景は黒、黒い箱は白でした。
- `cargo test --lib browser_dark` は 4 件成功。
- 内蔵ブラウザの実機（WebView2）で BOOTH を開いた見た目は未確認です。スタイルシートのクラスで指定した背景画像と疑似要素の背景画像は、引き続き反転します。

## Liquid と従来デザインの PR レビュー（2026-11-01）

対象は PR #113 の `3df206d9dfc824f9351700fac929471e17c57f73` に対する修正差分です。Debian 13 x86_64、Rust 1.99.1、Node.js 24.19.0、Chromium、WebKitGTK 2.54 の環境で確認しました。

- 修正前の Rust ライブラリのコンパイルで、8か所の `appearance` 重複による E0062 を再現しました。修正後の `cargo test --offline --locked --manifest-path src-tauri/Cargo.toml --lib` は332件成功、既存の1件 ignore。旧設定・未知値・無関係な設定の保持・不正パッチの原子性を追加確認しました。Tauri 本体の `cargo build` も成功しました。
- `npm test` は123件成功。デザインの切替、画面移動後の保持、起動中の古い応答より保存通知を優先するテストを追加しました。フロントエンドの型検査とビルドも成功しました。
- Vite と GPU 無効の Chromium で、従来/Liquid × ライト/ダーク、幅920・1000・1180・1908pxの設定画面と主要画面を確認しました。狭い設定と対応表のはみ出し、フォーカスの2pxの輪郭、動きを減らす時の即時スクロール、ダークの一覧背景を確認しました。
- `npm run test:tab-click` は追加した Liquid の表示域検証を含め8件成功。ライト/ダーク、幅1100・1180・1600pxで、送信する表示域と DOM の矩形が1px以内で一致し、ページがパネルの下端まで続き、操作バーにカードの影と左右の枠が付かないことを確認しました。
- 隔離した `XDG_DATA_HOME` の空の DB と Xvfb・ソフトウェア描画を使い、Linux の Tauri 実アプリを起動しました。初期セットアップ、設定目次、従来から Liquid への即時切替と SQLite への保存を確認しました。実ユーザーの DB・BOOTH ログイン・Cookie は使用していません。
- この環境の MiniBrowser の WebDriver セッション作成はタイムアウトしました。WebKit の自動レイアウト検証はローカルでは未完了です。Linux は右パネル埋め込みが無効なので、Windows/macOS のネイティブ埋め込み・分離は実機未確認です。Chromium の矩形検証をこれらの実機確認とは扱いません。

Liquid の背景ぼかしは削除し、対応状況や GPU に依存しない配色と影にしました。従来デザインにも共通のサイドバー・設定配置・線のアクセントを含むことを操作説明と契約に明記しました。

## 髪を共通素体だけでは共有しない（2026-11-01）

対象は main の `5529405f601c43b30c4cce967a92fe396cbe93eb` からの `fix/hair-explicit-avatar-links` の作業差分です。Debian 13 x86_64、Rust 1.99.1、Node.js 24.19.0 で確認しました。

- 修正前に追加した Rust と見本 UI の回帰テストで、共通素体の別アバターに専用の髪が表示されることを再現しました。
- 修正後の `cargo test --offline --locked --manifest-path src-tauri/Cargo.toml --lib` は316件成功、1件 ignore。直接対応、複数アバターへの直接対応、汎用の髪、カードの髪件数、衣装の共通素体表示を確認しました。
- `npm test` は112件成功。見本 UI で、共通素体だけの髪は表示せず、「アイテムを追加」で直接結び付けると髪一覧と件数に出ることを確認しました。
- `npm run build` 成功。Vite と headless Chromium でも、プラムの詳細にライム専用の髪が出ないこと、追加ボタンをクリックすると表示されること、ページエラーがないことを確認しました。

BOOTH のアカウントや Cookie は使用していません。Tauri 実機での画面確認は未実施です。

## macOS の WebKit プロセス終了時の復旧（2026-11-01）

対象は main の `e85cbadf5c3542901684028465de0f1d0f9946eb` からの `fix/macos-webview-process-recovery` の作業差分です。Debian 13 x86_64、Rust 1.99.1、Node.js 24.19.0 で確認しました。

- `cargo test --offline --locked --manifest-path src-tauri/Cargo.toml --lib` は315件成功、1件 ignore。メイン画面・操作バー・表示タブでは再読み込みコールバックを実行し、確認用 `booth-probe` では実行せず、次のアカウント確認で再生成することを回帰テストで確認しました。別の WebView の復旧が確認用の再生成フラグを消さないことも含みます。
- `npm run build` 成功。

macOS の終了コールバック自体は Linux ではコンパイル対象外です。macOS 実機で WebKit プロセスを終了させて画面が復旧することは未確認です。BOOTH のアカウントや Cookie は使用していません。

## macOS の確認用 WebView を表示タブと分けて残す（2026-11-01）

対象は `b3095363210abb011953c8e069eae619f1fbdc2c` です。前段は `e1a59d9f6f34457e678e9dfad72425af873a9449`。実行環境は Ubuntu 24.04 x86_64 の Linux VM、Rust 1.99.1 です。macOS と Windows の実機はなく、BOOTH のアカウントと Cookie には触れていません。apple 向けターゲットはこの環境に無く、`target_os = "macos"` の分岐（`background_throttling` と `on_web_content_process_terminate`）はコンパイルしていません。

- `cargo test --manifest-path src-tauri/Cargo.toml --lib` は 311 件成功、1 件 ignore（既存の `classifier::tests::feedback_listing_match_counts`）。macOS だけ確認用を再利用し、それ以外は表示中に二本目を作らない計画、読み込み完了前に結果付きスクリプトを実行しないこと、表示中のページを移動しないこと、確認用にだけスロットリングを書くこと、ログアウトが消去の前に窓を壊し、消去中は作り直さないことを含みます。
- 画面の TypeScript は変えていないため、このコミットでは `npm test` をやり直していません。前段の 111 件は成功しています。

macOS でログインしたあと全タブを閉じて開き直さずに確認できること、BOOTH 以外のタブだけの確認、Throttle のまま数分放置・スリープから復帰すること、WebKit プロセス終了後の再生成、明示ログアウト、Windows の WebView2 で従来どおり二本目を作らないことは、この環境では確認していません。

## アカウント確認の失敗を未ログインと分けた（2026-11-01）

対象は main の `8a53d08f35e177b4113d679b8c9a915b38c7ffb6`（v0.1.19）からの `b6c8539` と `22d53d8` です。実行環境は Ubuntu 24.04 x86_64 の Linux VM、Node.js 22.23.4、Rust 1.99.1 です。macOS と Windows の実機はなく、BOOTH のアカウントと Cookie には触れていません。

- `cargo test --manifest-path src-tauri/Cargo.toml --lib` は 309 件成功、1 件 ignore（既存の `classifier::tests::feedback_listing_match_counts`）。読み込み完了前に結果付きスクリプトを実行しないこと、pending・タイムアウト・読取エラーを未ログインにしないこと、ログインページは 2 回連続のときだけ未ログインにすることを含みます。
- `npm test` は 111 件成功。確認失敗で直前の表示名を残すこと、一度も確定していなければ「状態不明」になること、古い世代の結果を捨てることを含みます。
- `npm run dev` の見本を Chromium で操作し、ログイン済み、明示的な未ログイン、初回からの確認失敗（状態不明）、確認失敗でも表示名を残すこと、ログアウト後の未ログインを確認しました。これは見本の UI であり、ネイティブ WebView の読み込み待ちではありません。

macOS の WKWebView で初回ナビゲーション前にコールバックが落ちる件、Windows の WebView2、実在の BOOTH ログイン、通信失敗や読み込み遅延の実ページ、確認連打とスリープ復帰は、この環境では確認していません。

その後、GitHub の frontend がタブ並べ替えで失敗した。失敗した実行は main の #102（ドロップ位置をタブ左端にする）より前だった。#102 を取り込み、ドック表示のレイアウト試験も状態行が消えてから測るようにしたうえで、`npm run test:browser-layout` を WebKitWebDriver で再実行し 7 件成功した。アカウント確認の実装は変えていない。

## macOS の右パネル埋め込み（2026-11-01）

対象は main の `8a53d08f35e177b4113d679b8c9a915b38c7ffb6`（v0.1.19）からの作業差分です。実行環境は Linux VM（Debian 系 x86_64）、Node.js 22.23.4、Rust 1.99.1（`cargo +stable`）です。macOS 実機も Windows 実機もなく、BOOTH のアカウントや Cookie には触れていません。

- `npm run build` 成功、`npm test` 110件成功。
- `npm run test:tab-click` は Chromium で7件成功。固定タブとページタブのクリック、6px未満の揺れ、閾値を超えた並べ替えのあとのクリック、Escape を確認しました。
- `npm run test:browser-layout` は WebKitWebDriver と Xvfb で7件成功。右パネルの表示域、全面表示、窓のサイズ変更、タブ切替でページ領域を隠して戻すこと、別窓用の操作バーを確認しました。これは見本の画面であり、macOS の子 WebView ではありません。GitHub の ubuntu-22.04 では、アカウント状態を読む前の「ブラウザを開くか…」が残った最初のフレームを測って失敗したため、状態行が消えてから測るように試験を直して、同じ7件を再実行しました。
- `cargo +stable test --manifest-path src-tauri/Cargo.toml --lib` は309件成功、1件 ignore。`panel_supported` が Linux では偽であること、論理ポイントの四捨五入、パネルを隠す操作が WebView を閉じないこと、タブを閉じる操作が破棄であること、移動が同じ WebView の `reparent` で倍率を掛け直すことを含みます。

macOS の子 WebView の実配置、Retina、タイトルバーとの重なり、別窓との往復での履歴・ログイン・倍率、スリープ復帰は未確認です。Windows の WebView2 での既存の右パネル動作も、この環境では再確認していません。

## ブラウザの余白とページズーム（2026-11-01）

対象は main の `d226827624cd0c9d9591fa76a02d5c6419d0e0e1` を基準にした `fix/browser-toolbar-zoom` の作業差分です。Codex Cloud の Debian x86_64、Node.js 24、Rust 1.99.1、GTK 3 / WebKitGTK 4.1、Xvfb で検証しました。新しい専用 XDG ディレクトリとローカル HTTP ページを使い、既存ライブラリとログイン情報は使っていません。

- `npm run build` 成功、`npm test` 110件成功。
- `npm run test:tab-click` は Chromium で7件成功。固定タブとページタブのクリック、閾値未満の移動、並べ替え後のクリック、Escape を確認しました。
- `npm run test:browser-layout` は WebKitWebDriver で7件成功。タブ直下の操作バー、操作バー直下のページ領域、全面表示、サイズ変更、タブ切替、ゆったり密度、640px幅の別窓用操作バーを確認しました。1908×1044の窓ではページ領域が719×886となり、状態表示の空行はありません。
- `cargo test --manifest-path src-tauri/Cargo.toml --lib` は306件成功・1件ignore。倍率の段階と上下限、リセット、タブの移動・取消時の倍率保持、実測した操作バーの高さを縮められることを含みます。`cargo build --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol` も成功しました。
- Tauri 本体を tauri-driver / WebKitWebDriver で操作し、ネイティブ経路の7項目を確認しました。操作バーの通常高112px、縮小・100%・拡大、物理 Ctrl− / Ctrl= / Ctrl＋ / Ctrl0、640×640への変更、ブックマーク編集後の高さ復元、タブ単位の倍率とナビゲーション・別窓移動での保持を含みます。実ページ幅1200pxで90%にすると CSS の `innerWidth` が1333、110%では1090となり、操作バーの高さは112pxのままでした。入力値と JavaScript の状態も縮小で失われませんでした。

Windows の WebView2 と macOS の実行確認、および実サイトでのログイン確認はこの環境では行っていません。Linux のパネル埋込みは引き続き無効で、パネルの確認は実ブラウザ上のUI検証、ネイティブ確認は別窓を対象としています。

## Linux AppImage 対応の実装確認（2026-10-30）

対象は `2099ef5c0ecc3b849b2a5ff110229555f5e76c6e`（v0.1.14）を基準にした Linux 対応の作業差分です。実行環境は Debian 13 x86_64、Rust 1.99.1、Node.js 24.19.0、GTK 3.24.49、WebKitGTK 2.54.0 です。配布基準の Ubuntu 22.04 とは異なります。既存ライブラリには触れず、新しい一時データで検証しました。

- `npm run build` 成功、`npm test` 74件成功。
- `cargo test --offline --locked --manifest-path src-tauri/Cargo.toml --lib` は239件成功・1件ignore。XDG の日本語ダウンロード先を実際の設定ファイルから読み、既知のステージング先以外を拒否すること、保存済みの常駐設定が真でも Linux で無効になること、両 CPU の AppImage だけ更新を許可する判定を含みます。
- `npm run dev` と Chromium で Linux の能力応答を再現し、設定画面の常駐・ログイン起動の両スイッチがオフ・無効で、説明文が表示され、ページエラーがないことを確認しました。これは見本の UI 確認です。
- Linux のネイティブビルドが成功。URL 登録用コマンドを意図的に失敗させても、警告を出して初期ウィンドウの表示へ進むことを確認しました。ホストには WebKit の補助プロセスが通常とは異なる場所に導入されているため、その後の raw バイナリ実行は継続できませんでした。
- x86_64 の試験 AppImage（118,516,216 bytes）を生成し、試験用公開鍵の埋込み、署名の正当性、署名された版 0.1.14 の一致、改ざん拒否を確認しました。ホストの特殊な sysroot 配置に限り、試験用設定で WebKit の補助プロセスを追加同梱しています。製品の設定とは分離しています。
- その AppImage を一時データと仮想 X11 画面で起動し、URL 登録用コマンドが失敗しても継続すること、保存済み常駐・ログイン起動が真で自動起動の引数があっても実メインウィンドウが表示され、閉じるとプロセスが終了コード0で終了することを確認しました。FUSE の代わりに展開実行を使った起動確認です。
- workflow YAML の解析、AppImage 設定、更新用の4対象・署名欠落拒否を確認。既存の2対象だけの下書きは、そのタグの生成スクリプトを使って再生成できることも確認しました。

主要ディストリビューションの実動作、両 CPU の署名付き次版への更新・再起動・DB 保持は未確認です。BOOTH への実ログイン、実ファイルの取得・移動、実モデルによる分類もこの実装確認の範囲外です。

その後 main の `177e4c742de8bf2e20b4273e1275f06a208ebdb5` を取り込み、クラウド分類の設定と Linux の能力応答を両方保持しました。この状態で `npm run build`、`npm test` 76件、Rust 255件（別途1件ignore）が成功しています。上記のローカル試験 AppImage は取り込み前のソースを対象とします。

`98274d5c3ed126ffadf36c5ef628e4e33659485d` を対象に、[通常CI](https://github.com/KeisXR/VRCLibMan/actions/runs/41010811932) と [配布試験CI](https://github.com/KeisXR/VRCLibMan/actions/runs/41010860788) が全ジョブ成功しました。Ubuntu 22.04 / ubuntu-22.04-arm で Rust テストを実行し、x86_64 / aarch64 の AppImage と署名を実際に生成しています。更新用のファイル・署名・公開鍵は Artifacts の `updater-linux-x64` / `updater-linux-aarch64` に保存されています。既存の Windows / Mac のビルド・署名・Artifacts も成功し、タグ作成・Release 公開は行っていません。

開発・配布担当向けの記録です。2026-10-25 に従来の AGENTS.md と使い方ガイドから、検証日誌を分離しました。以下は過去の記載を引き継いだもので、今回の文書整理で再実行した結果ではありません。元の記録に実行日時がないものは、現在の版の検証済み項目として扱わないでください。

## 旧 AGENTS.md に残っていた確認

対象は公開前の文書整理開始時の `e6a43d8` にある記載です。

- `cargo test --manifest-path src-tauri/Cargo.toml --lib` と `npm test` を実行。サンプル JSON をファイル上の SQLite に入れ、説明文の名前を抽出結果として渡すと、一覧はライム・プラム・マヌカになり、プラムの詳細には共通素体経由の衣装が出て、架空ちゃんは確認に残った。
- `npm run build` と `cargo build` は成功した。
- 公開商品ページ `4876459`（ライム）、`7770415`（プラム）、`5058077`（マヌカ）では、拡張が商品 1 件を返した。ページ全文は保存していない。
- pximg の `360x360` は 403、`Referer: https://booth.pm/` を付けた `150x150` は jpeg / png を返した。
- 未ログインの `https://accounts.booth.pm/library` はサインインページになり、拡張は 0 件を返した。`https://booth.pm/library` は 404 だった。
- Windows の実ライブラリ約 110 件を `gemma4:12b` と新しい一時 DB で分類し、`26c2884` まで確認した。速度は 1 件あたり約 4 秒だった。
- `c7ed908` 以降の名前解決の変更は `cargo test --lib` のみで、同じ 110 件による再確認は記録されていない。

当時、未確認として残っていた項目:

- 保存済みサムネイルの asset プロトコル経由の表示
- 未署名 Windows NSIS のインストールと起動
- macOS 実機
- ログイン済み購入ライブラリの実 DOM と拡張の追従

`qwen3.5:9b` / `qwen3.5:4b` の容量・必要メモリは目安です。旧文書には、実モデルによる分類品質・メモリ計測は未検証と記載されていました。推奨条件を更新するときは、対象モデルと端末構成を添えた計測結果を残してください。

## 使い方ガイドの画面確認

従来のガイドは、実装との照合と、見本データによるブラウザ上の画面操作・撮影を行ったものです。これだけでは Windows / macOS へのインストール、ログイン済み BOOTH の読み込み、実モデルの分類、実ファイルの移動・コピーを確認したことにはなりません。

2026-10-29 に `ba8b4c9` を基準とするガイド更新で、Linux の Chromium と `npm run dev` の見本データを使い、画面を撮影しました。アセットの未ダウンロード行、商品除外の解除、内蔵ブラウザ画面の操作を見本で確認し、`npm run build` と README・ガイドのローカルリンク確認を実行しました。アプリは v0.1.13、拡張は v0.1.15 です。BOOTH へのログイン、実ファイルの取得・移動、実画像の取得は確認していません。

## 今後の記録方法

配布前の確認では、対象コミット・アプリと拡張の版・OS・端末構成・実施日・手順・結果を記録してください。見本、テスト、実機で確かめた範囲を区別します。

- 分類規則: 新しい一時 DB、サンプル、必要に応じた実ライブラリ。実商品の本文や年齢制限のある本文は記録へ貼らない。
- 拡張と内蔵ブラウザ: ログイン済みライブラリの商品数、全取得と中止、ログイン切れ、ギフト、公開商品ページ。
- 配布物: Windows / Apple Silicon Mac でインストール、起動、サムネイル、ファイル移動・コピー、バックグラウンド動作。
- 更新: 署名付き次版を使った実インストーラでの更新、ライブラリ・設定の引き継ぎ、失敗時の再試行。手順と自動テスト範囲は [配布とアプリ内更新](updater.md) を参照。

見本データの画面が動くことは、名前解決やファイル照合の正しさの証明にはなりません。Rust の規則テストと実機確認を、それぞれの範囲の証拠として扱います。

## 実機でまだ確認していないこと

この節は、商品リンクの開き方と分類ログを足した時点のチェックリストです。言語モデルによる分類（Apple のオンデバイスモデル、Ollama、クラウドの API キー）は外したので（`retired_classifier.rs`、AGENTS.md の非目標）、それに関わる項目はもう確かめる対象ではありません。ここに書いた項目は、この文書を追記した時点では実機で確認していません。確認したら、対象コミット・アプリの版・OS・端末構成・実施日・手順・結果を「今後の記録方法」に従って残してください。実商品の本文や年齢制限のある本文は記録へ貼らない。

- Windows: インストール済みの v0.1.13 から、この変更を含む配布版へアプリ内でアップデートできること。ライブラリと設定が残り、`booth_link_target` の未保存値は既定の「既定のブラウザ」になること。分類中、ライブラリ全取得中、BOOTH のダウンロード中は適用が拒否されること。
- Mac: Apple のオンデバイスモデルで分類し、失敗した行の `booth-browser.log` の種別が、英語の `failed` / `badRequest` / `unavailable` / `contextWindow` や Ollama の英語エラーのまま「失敗」に落ちず、タイムアウト、コンテキスト、ガードレール、不正な出力、利用不可、モデル応答、モデルなし、通信失敗、プロセス終了、接続失敗のいずれかになること。
- Windows: 設定で内蔵ブラウザを有効にし、「BOOTH の読み込み方」の「商品ページを開くブラウザ」を「内蔵ブラウザ」にしたとき、アバター詳細の「BOOTH」と確認の「BOOTH を開く」が、すでに開いている内蔵ブラウザの新しいタブとして前面に出ること。ライブラリ全取得中、ダウンロード中、内蔵ブラウザがオフのときは既定のブラウザに戻ること。年齢確認は自動では通過しないこと。出典、利用規約、GitHub、拡張の「ライブラリを開く」は既定のブラウザのままであること。
- Windows / Mac: 内蔵ブラウザでログインした状態で、ファイル情報のない無料商品（年齢制限ありとなしの両方）の「ファイルを取得」を押すと（本体はダウンロードせず）未ダウンロードの行だけが加わり、「ダウンロード」でライブラリへ移り「保存先を開く」「Unityで開く」が使えること。未ログインではログインの案内になること。年齢制限の無料商品のダウンロードで年齢確認が挟まる場合の表示。無料配布のダウンロードで BOOTH 側のライブラリ「無料ダウンロード」に記録が付くかどうか。有料の商品では何も加わらないこと。
- Windows: 設定の「クラウド(APIキー)」で APIキーを保存すると Windows の資格情報マネージャーに `app.vrclibman.desktop` / `cloud-classifier-api-key` として入り、アプリの再起動後も「保存済み」になること。「削除」で消えること。`vrclibman.db` の `settings` 表、`booth-browser.log`、書き出し JSON、バックアップにキーが含まれないこと。
- Mac: 同じ操作でキーがキーチェーンに保存・削除されること（キーチェーンの許可ダイアログの出方も確認する）。
- 実際のプロバイダ（OpenAI の `https://api.openai.com/v1`、xAI の `https://api.x.ai/v1` など）に、本物のキーで接続テストと分類が通ること。`response_format` を受け付けないモデルで 400 のあと 1 回だけ再送されること。誤ったキーで「認証失敗」、存在しないモデルで「モデルなし」または接続テストの「一覧にありません」になること。回数制限（429）で待ってからやり直し、上限を超えると「回数制限」になること。ここまでは単体テストとプレビューの見本だけで、実際の API には送っていない。
- クラウド分類中に、年齢制限の商品が送られず、Ollama や Apple が使えないときは未分類のまま残り、`booth-browser.log` に `クラウド送信見送り <ID末尾4桁> 年齢制限` だけが残ること。
- 分類後の `booth-browser.log` に、ルールで拾えないカテゴリが `未対応カテゴリ id=<N> name=<カテゴリ名> parent=<親カテゴリ名>` として同じ組み合わせで 1 回だけ残ること。商品名、説明、タグ、店舗名は出ないこと。ID 157、142、6 はここで名前が分かってから割り当てる。

## 購入した対応版と購入履歴の表示（2026-11-12）

対象は `7806da94d72ccd2e91e210b89e56f6e870660b0d` を基点にした `fix/asset-purchase-ownership` の作業差分。Linux x86_64 のCloud環境で確認した。

- `npm run build` 成功。フロントの全テスト254件成功。最終調整後も分類編集・データ移行・画面フロー・更新通知の関連46件成功。
- Rustのライブラリ全テスト499件成功、既存の無視対象2件。購入した対応版の6件で、20体対応のうち1版だけの購入、フルセットの追加対応への追従、色違いの未設定扱い、対応版未設定の折りたたみ、DB版12から13への移行、再インポート時の手動指定保持とZIP版4への書き出しを確認した。
- 購入履歴の規則テストで、個別版の別注文・フルセット・対応版不明の金額を、それぞれの枠に1回ずつ数えることを確認した。
- `npm run dev` の見本をChromiumで操作。105件のアバターを追加し、別名検索・検索中の選択保持・幅700pxでの保存・購入版と対応範囲の別保存を確認。1商品注文の金額の重複解消、複数商品注文のお支払金額の保持、購入した対応版の表示、集計の未所持アバターの初期非表示も確認した。

ブラウザ見本はRustの名前解決やファイル照合の検証には用いていない。Windows・macOSの配布版と、実際のBOOTHアカウントの購入履歴での通し確認は未実施。

## アバター統合で購入した対応版の参照を引き継ぐ（2026-11-12）

対象は `e9a67d7a6b4a1d663a73d729dc5ec8991dc6aaad` を基点にした `fix/asset-purchase-ownership` の作業差分。Linux x86_64のCloud環境で確認した。

実際の `db::merge_avatars` を使う回帰テストを追加し、修正前は削除された統合元IDが手動の購入版設定に残ることを再現した。修正後は購入した対応版の関連9件と、Rustライブラリ全体502件が成功（既存の無視対象2件）。

- 統合元だけの個別版指定と、統合元・統合先の両方を指定したケースで、統合先の通常一覧・対応アセット件数・購入履歴の集計を維持。重複は1件になり、商品代金とBOOSTの合計1,700円も1回だけ数える。
- 対応範囲に統合元への結び付きが無い商品についても、保存済みの購入版参照を移す。無関係なアバターの参照・全対応版セット・対応版未設定の指定は維持する。
- 統合元の削除を失敗させるDBトリガーで、購入版の参照・対応範囲・別名の変更がまとめてロールバックされることを確認。

今回の追加変更はRustのDB処理のみで、画面操作は変更していない。

## 購入履歴の集計漏れ（2026-11-12）

対象は v0.8.4 のコミット `501e45d70ca8983cb017302b4e2438e8bb81e88c` を基点にした修正差分。Windows x64 で確認した。

- 保存済みライブラリの一時コピーを修正後の集計処理で読み、ワールドが専用の枠（37件）に分かれ、対応先が1体に決まる明細と個別版購入がアバター別（41件）に、フルセット・複数アバター併記版・一式配布が「複数アバター対応」（16件）に入り、「対応版未設定」が47件から2件に減ることを確認。残る2件は、タイトルの版番号から別アバターが結び付いた変換ツールと、対応表に無い綴り（chocolate）の版。アバター詳細でも所持アバターの「対応版未設定」が0件になった。集計額にギフト分を足すと修正前と同じ全購入額になった。元のデータベースへの書き込みや BOOTH への再取得は行っていない。
- Rust ライブラリテスト491件（無視1件）とフロントのテスト・ビルドが成功。回帰テストではライブラリ由来の商品名末尾にバリエーションが含まれるケース、一式配布とアバター別ファイルの区別、対応表に無い綴りを推測しないこと、単体対応商品の色違いがそのアバターに入ること、複数対応商品の別明細から購入版を流用しないこと、手動指定を優先すること、ワールドの枠で履歴を絞り込めることを確認した。

## タイトルの版番号でアバターを結ばない（2026-11-13）

対象は `main`（`754d345`）を基点にした修正差分。Windows x64 で確認した。

- 同梱カタログの別名 `v2`・`V3`・`v1.0.8` が、タイトルの「V3.6.0」「For MA v2」「v2_08」に一致し、4 商品が無関係なアバター 14 件に結ばれていたことを、保存済みライブラリ（読み取り専用）で確認した。
- 保存済みライブラリの一時コピーで、再分類（stale 159 件）と同じ手順と再解決を実行した。結び付きの変化はこの 4 商品の 14 件の削除だけで、追加はなかった。
- 同じ再実行で、今回の変更と関係なく既存の規則による変化が出た。アバター本体 14 件にジャンルが付いた。BOOTH カテゴリ 215 の「ナユちゃん追加シェイプキー」は gimmick / expression_animation から other / tool_editor になった。結び付きが無くなった「簡単導入♥心音キット！」は、ギミックの規則で汎用になった。
- 文中検索の単体テストと、旧分類器の結び付きが再分類で外れる DB テストを追加した。どちらも修正を外すと失敗する。Rust ライブラリテストは全件成功した。

## 新しいライブラリを開くときの同期回数（2026-11-13）

対象は `main`（`48b1e55`）を基点にした修正差分。Linux x86_64（Ubuntu 24.04）で確認した。Windows では実行していない。

- GitHub Actions の Windows ジョブ（run 43510700462）では、`cargo test --lib` の 552 秒のうちコンパイルは 37 秒で、テストの実行が 515 秒だった。60 秒を超えたテストは、いずれもディスク上の DB を新しく開くものだった。同じ run の Linux と Mac は、コンパイルを含めて 2 分ほどだった。
- `strace` で数えると、ディスク上の新しい DB を1回開く間の `fsync` / `fdatasync` は 2,953 回だった。設定の既定値、初期データ、カタログの行を1件ずつコミットしていたため。修正後は 49 回で、残りはスキーマと版ごとの移行の分。既存の DB を開き直すときの回数は、修正の前後で変わらない。
- `strace` で `fsync` / `fdatasync` に 15ms の遅延を入れ、4 スレッドで Rust ライブラリテスト全体を実行した。修正前は 479 秒、修正後は 51 秒だった（この2つは1つ前の `e23fe2f` を基点に計測した）。遅延なしの修正後は 37 秒。15ms は Windows のログから逆算した目安で、Windows での実測ではない。
- 新しい DB を開く間のコミットを数えるテストを追加した。修正後は 2 回、修正を外すと 3,058 回で失敗する。Rust ライブラリテストは 512 件（無視 2 件）成功した。

## Unity が複数開いているときの渡す先（2026-11-23）

対象: `claude/unity-pick-instance`（`bea088f` から）。Windows 11、Unity 2022.3.22f1。

- `Unity.exe -openfile <pkg>` は、表示中の `UnityContainerWndClass` の窓へ登録メッセージ `UnityEditorIdentityMessage` を送り、同じ番号を返した窓へパスを `WM_COPYDATA`（UTF-8、終端の 0 付き、`dwData` は 0）で送ってすぐ終わる。同じクラスの窓を自分で立てて受け取った中身を記録した。
- 窓が 2 つあると、どちらに届くかは前面の窓では決まらなかった。前面の窓に届いたこともあれば、最初に答えなかった窓を飛ばして次の窓に届いたこともある。答える窓が無いときは新しい Unity を起動しかけ、そのとき `%LOCALAPPDATA%\Unity\Editor\Editor.log` が空になった。
- プロジェクトを開いた Unity の窓へ、同じ確認と送り方で存在しないパスを直接送ると、その Unity に「Opening file failed … 指定されたパスが見つかりません」が出た。選んだ Unity がパスを受け取ったことを示す。
- 2 つ開いた状態（プロジェクト A と B、どちらも 2022.3.22f1）で、識別子と受信口を変えた検証用ビルドを WMI で起動し、ファイルタブの「Unityで開く」を押した。「どの Unity に渡しますか」に 2 つのプロジェクトがシーン名と版付きで並び、選ぶまで「この Unity に渡す」は押せなかった。
- A を選んで渡すと、コマンドは成功（1 件渡した）を返したが、自作の小さい unitypackage（2 回、形を変えて）ではどちらの Unity にも Import 画面が出なかった。A を前面にしても出なかった。
- 配布されている小さい unitypackage の写しを同じように A へ渡すと、どちらかの Unity に Import 画面が出たあと、**A の Unity が落ちた**。原因は分かっていない。それまでに同じ窓へ 3 回パスを送っていた。
- 原因：最初に本物の Unity へ `-openfile` を渡したとき、Unity.exe は 20 秒たっても終わらなかった。Unity は受け取ったパスの Import 画面を閉じるまで返事をせず、`-openfile` はその間待ち続ける。一方、この方法の最初の実装は 3 秒で待つのをやめ、送ったデータを手放していた。Unity があとで読むデータが無くなり、何も開かないか、落ちたと見ている。
- 直したこと：送るのを別のスレッドに移し、返事が来るまで待ち続け、送ったデータもそのスレッドで持つ（`-openfile` と同じ）。画面は 3 秒で先へ進む。返事が来ていないあいだの次の送信は断る。
- 直したあと、A を開き直した状態で、同じ配布パッケージの写しをアプリの画面から A を選んで渡した。A のプロセスに「Import Unity Package」の窓が出て、B には何も出なかった。取り込まずに Cancel で閉じたあとも、A は動いていた。
- 続けて、もう一方の B を選んで同じパッケージを渡した。B のプロセスに「Import Unity Package」の窓が出て、A には何も出なかった。本人がそのまま Import を押し、取り込みは最後まで終わった。2 つのどちらを選んでも、選んだ方にだけ届いた。
- 確かめていないこと：zip から取り出した複数のパッケージを続けて渡すこと（2 件目以降は、前の Import 画面を閉じてから「続きを Unity に渡す」で渡す）、Unity の版が違う 2 つ、自作の小さいパッケージで画面が出なかった理由。

## Unity プロジェクトの一覧（段階 1、2026-11-27）

対象: `claude/unity-projects`（`ff8d82a` から、未コミットの差分）。Windows 11。設計は [Unity プロジェクト連携](unity-projects.md)。

- Rust ライブラリテストは 599 件成功（無視 3 件）、`npm test` は 329 件中 327 件成功・失敗 0 件。
- この PC の ALCOM の一覧を `real_alcom_projects`（`#[ignore]`、読むだけ）で読んだ。26 件すべてがプロジェクトとして読め（見つからない 0、時間切れ 0）、種類はアバター 16・ワールド 8・不明 2。不明の 2 件は `vpm-manifest.json` の無いプロジェクトで、事前の調査と一致した。26 件とも版（2022.3.22f1）の合う Unity が見つかり、読み取りは全体で 0.09 秒だった。Unity は起動していなかったので、開いているかはすべて「閉じている」になった。
- `npm run dev` の見本で、プロジェクトの画面の一覧・結び付け（Lime-Test にライム）・一覧から隠す・隠したものの件数・「開く」の 2 通り（版の合わない Unity では理由の帯、開いているものは「すでに開いています」）、アバター詳細の「Unity プロジェクト」の行、820px の幅を確かめた。
- 実際のアプリ: 識別子だけを `app.vrclibman.projtest` に変えたリリース版（`TAURI_CONFIG` で上書き、LTO なし）を WMI で起動した。データは本人の `library.sqlite` の写しで、ライブラリのフォルダ・自動整理・リモート同期・常駐・ログイン時起動・更新確認・内蔵ブラウザ・AI 連携・アセットの自動確認を切ってから置いた（「Unityで開く」の確認の前にライブラリのフォルダだけ戻した）。画面は WebView2 のリモートデバッグから動かした。終わったあとに検証用のデータフォルダと写しを消した。
  - 左メニューに「プロジェクト」が出て、ALCOM の 26 件が並び、種類はアバター 16・ワールド 8・不明 2。
  - 「Plum2」にプラムを結び付けると、プラムのアバター詳細に「Unity プロジェクト Plum2」の行が出た。
  - そこから「開く」を押すと、`C:\Program Files\Unity\Hub\Editor\2022.3.22f1\Editor\Unity.exe -projectPath C:\Users\<user>\ALCOM\Projects\Plum2` が起動し、Unity の窓（`Plum2 - … - Unity 2022.3.22f1 <DX11>`）が開いた。そのあとプロジェクトの画面の Plum2 に「開いています」が付き、もう一度「開く」を押すと「すでに Unity で開いています」と出て、Unity は増えなかった。
  - Unity を閉じてから、プラムの `Plum_v1.0.1.zip` の「Unityで開く」を押すと、エラーの帯ではなく「Unity が起動していません」の画面が出て、Plum2 と「開く」が並んだ（ここでは押していない）。
  - 見つけて直したこと: 長いプロジェクト名の候補で結び付けの選択欄が画面の横にはみ出した（幅の上限を付けた）。アバター詳細の候補にワールドのプロジェクトが並んだ（外した）。「Unity が起動していません」の画面で、見出しと同じ文を繰り返していた。
  - 進め方の注意: 最初の起動では、リモートデバッグのポート 9333 を、すでに動いていた別のビルド（`src-tauri\target\release\tauri-app.exe`、本人のデータ）が使っていて、接続がそちらへ行った。ポートを 9444 に変え、ポートの持ち主の親が検証用ビルドであることを確かめてから動かした。
- そのあと、ワールドの商品の「Unityで開く」でワールドのプロジェクトを候補にする変更を足した（`projects_for_product`）。Rust のテスト（600 件成功）、画面側のテスト、見本の画面（ワールドのプロジェクトにアバターの選択欄が出ない）で確かめた。同じ進め方の検証用ビルドで、Unity を起動していない状態でワールドの商品（`metal_qv_pen_s.zip`）の「Unityで開く」を押すと、「Unity が起動していません」の画面にワールドのプロジェクト 8 件だけが「開く」付きで並んだ（押していない）。
- 確かめていないこと: 開いている判定で同じ名前と版が 2 つあるとき、ALCOM の設定ファイルが無い PC、Mac と Linux の ALCOM の設定の場所。

## Unity プロジェクトの導入済みの判定（段階 2、2026-11-27）

対象: `claude/unity-index`（`claude/unity-projects` の `372bb16` から、未コミットの差分）。Windows 11。設計は [Unity プロジェクト連携](unity-projects.md#段階-2-導入済みの判定)。

- Rust ライブラリテストは 612 件成功（無視 4 件）。`cargo fmt --check` と `tsc --noEmit` も通った。
- 実際のライブラリ（zip 13 件）とプロジェクト 2 つを、一時フォルダの索引で読む `real_library_index`（`#[ignore]`、読むだけ）で判定した。Plum2 はプラム本体だけが導入済み（163 / 163 ファイル）、WorldProjectA はワールド用の 7 商品が導入済み（19〜519 ファイル、すべて 100%）で、ほかは入っていない。Lapwing の zip に同梱された `lilToon_1.4.0.unitypackage` は、どちらのプロジェクトでも `jp.lilxyzw.liltoon` の同梱版になった。いずれも 2026-11-27 の Python の計測と同じ結果。最適化なしのテストビルドでは、索引作りに 23 秒、最初の調べに 10〜26 秒（VPM パッケージを歩く分を含む）、2 回目は 0.07〜0.4 秒だった。
- 実際のアプリ: 段階 1 と同じ進め方（識別子だけを変えたリリース版、本人の DB の写し、ファイルを動かす設定と外へつなぐ設定を切る、WMI で起動、ポートの持ち主を確かめてからリモートデバッグで操作、終わったら写しと索引を消す）。
  - Plum2 の詳細を開くと自動で調べ、4.0 秒で「入っている商品」にプラム本体（163 / 163 ファイル）が出た。ライブラリ 13 件の索引作りを含む。
  - WorldProjectA は 1.0 秒で調べ終わった。最初は 7 件中 5 件しか並ばなかった。題と行き先を付けるのに購入履歴の読み込みを流用していて、購入履歴に無い無料の 2 商品が落ちていたため。ライブラリのすべての商品から引くように直し（`purchases::product_refs`）、7 件が題・サムネイル・ワールドの画面へのリンク付きで並ぶことを確かめた。
  - 調べたあと、`product_unity_installs` で LuraSwitch2 が WorldProjectA に導入済みと返った。プレビューの「プロジェクト」の行は見本で確かめた。
- 確かめていないこと: 数 GB のパッケージと大きなライブラリでの索引作りの時間、ワーカーが起動 20 秒後とダウンロードのあとに索引を作ること（実際のアプリでは、調べるコマンドが先に作った）、途中までしか歩けない大きなプロジェクト、版違いのパッケージが手元に 2 つある商品の「入っている版の見込み」（テストのみ）、Mac と Linux。
- 自己レビュー（同日、未コミットの差分を読み直した）で直したもの:
  - 届かないファイル（切れた共有）の行を索引から消していた。読む対象と残す対象に同じ一覧を渡していたため。登録に残っているファイルは届かなくても残すようにし、テストを足した。
  - ライブラリのファイルが 1 つ増えるたびに VPM パッケージの持ち主を捨て、次にプロジェクトを調べるとき `Packages` を歩き直していた。VPM パッケージの GUID をすべて覚え、捨てないようにした。
  - プロジェクトを調べている間に別のプロジェクトの詳細へ移ると、前のプロジェクトの結果が表示され得た。遅れて届いた結果を捨てるようにした。
  - 索引が変わった知らせ（`unity-index-changed`）を送っていたが、画面が聞いていなかった。詳細とプレビューの行が読み直すようにした。
  - 索引を開くたびに版を書き込んでいた（読むだけの呼び出しでも書き込みのロックを取る）。そろっていれば書かないようにした。
  - ダウンロードしたファイルへの備え: パッケージの中のパスを GUID の上限まで持ち得た（最悪で数百 MB）のをやめ、外への参照に上限を付け、大きな項目の読み飛ばしも期限でやめる。`vpm-manifest.json` の名前が `C:` のような形のとき `Packages` の外を歩き得たので、名前の形を検査する。
  - VPM パッケージが持っているファイルを、同梱版でないパッケージの固有のファイルに数えないようにした。
  - 直したあと、Rust と画面側のテスト、実際のライブラリとプロジェクト 2 つの判定（直す前と同じ結果）を確かめ直した。実際のアプリの画面では確かめ直していない。

## Unity プロジェクトの段階 2 の残り（2026-11-27）

対象: `claude/unity-index-rest`（`claude/unity-index` の `339553e` から、未コミットの差分）。Windows 11。設計は [Unity プロジェクト連携](unity-projects.md#段階-2-導入済みの判定)。

- Rust ライブラリテストは 617 件成功（無視 4 件）、`npm test` は 334 件中 332 件成功・失敗 0 件。`cargo fmt --check` と `tsc --noEmit` も通った。
- `npm run dev` の見本で、アバター詳細の「導入済み」「一部導入済み」の印（`title` にプロジェクト名）、プロジェクトの詳細の「まだ入っていない対応アセット」（商品カードと「Unityで開く」）、「Unityで開く」で渡す先を選んだあとの「このプロジェクトには入っています」と「もう一度渡す」で渡せることを確かめた。
- 実際のアプリ: これまでと同じ進め方（識別子だけを変えたリリース版、本人の DB の写し、ファイルを動かす設定と外へつなぐ設定を切る、WMI で起動、ポートの持ち主を確かめてからリモートデバッグで操作、終わったら写し・索引・MCP のコードを消す）。
  - 結び付けていない Plum2 の詳細を開くと調べ、「このプロジェクトに「プラム -Plum- / オリジナル3Dモデル」が入っています」と「結び付ける」が出た。押すとプラムが結び付き、候補は消えた。
  - 「まだ入っていない対応アセット」は出なかった。プラムに対応する 27 商品のうち、手元のファイルがあるのは 16 商品だが、どれも空のフォルダだけで、索引に入る unitypackage が無いため（入っていないと分かった商品が無い）。正しい結果だが、商品カードが並ぶところは実際のアプリでは確かめていない（見本だけ）。
  - プラムのアバター詳細で、プラム本体の商品カードに「導入済み」の印（`Plum2 に入っています`）が出た。
  - 検証用ビルドの設定でだけ AI エージェント連携をオンにし、受信口の `/mcp/unity_project` に問い合わせた。Plum2（フォルダで指定）はプラム本体が `installed`、結び付けたアバターはプラム、パスは含まれなかった。WorldProjectA（名前で指定）は調べていないので `note` で「まだ調べていません」と返り、無いプロジェクトは 404 だった。
- 確かめていないこと: 実際の Unity を開いた状態での「このプロジェクトには入っています」と、渡したあとに結果が古くなること（見本とテストだけ）、拡張の自動整理のあとにワーカーが起きること、手元とリモートに同じファイルがあるライブラリ（テストだけ）、`--mcp`（標準入出力）からの `unity_project` の呼び出し（受信口に直接問い合わせた）。
- PR #48 のレビュー（Codex）の指摘 2 件を c0e2f07 で直し、この作業ツリーにも入れた（古い結果をプレビューの行に出さない、読めない `.meta` があれば途中まで）。あわせて、この差分のアバター詳細の印・「まだ入っていない対応アセット」・MCP の `unity_project` も、古い結果を使わないようにした。直したあと、Rust 617 件と画面側 332 件が成功した。実際のアプリでは確かめ直していない。

## Unity プロジェクトの段階 3（必要なシェーダー・ツール、2026-11-27）

対象: `claude/unity-deps`（`claude/unity-index-rest` の `508e4b5` から、未コミットの差分。PR #49 の `7d8c7c1` の直しも入れた）。Windows 11。設計は [Unity プロジェクト連携](unity-projects.md#段階-3-必要なシェーダーツールの確認)。

- 作る前の下調べ: `real_reference_owners`（`#[ignore]`、読むだけ）で、この PC のライブラリ 13 件を一時フォルダの索引にし、ALCOM の 26 プロジェクトをすべて調べて、外への参照の持ち主を数えた。結果は設計書の「実データで確かめたこと」。持ち主が分かったのは VPM パッケージだけで、アバター用の 1 商品が Worlds SDK の `VRCSDK3.dll` を 1 件指していたため、種類を決める VRChat SDK を並べないことにした。
- Rust ライブラリテストは 623 件成功、`npm test` は 334 件成功・失敗 0 件。`cargo fmt` と `tsc --noEmit` も通った。
- `npm run dev` の見本で、Plum-Main に渡すときの「このプロジェクトに無いもの: AAO: Avatar Optimizer」、zip の中の lilToon の同梱版がチェックを外して出ること、「渡す（2件）」で同梱版を除いた 2 件だけが渡ること、プロジェクトの詳細の「入っているパッケージ（4）」を確かめた。コンソールのエラーは無かった。
- 実際のアプリ（これまでと同じ進め方。識別子だけを変えたリリース版、本人の DB の写し）:
  - Plum2 の詳細の「入っているパッケージ」に 19 件が、`package.json` の名前付き（「lilToon（jp.lilxyzw.liltoon） 2.3.4」など）で並んだ。
  - アプリから Plum2 を Unity 2022.3.22f1 で開き、WorldProjectA と Plum2 を調べたうえで、確かめのコマンド（`unity_package_check`）だけを呼んだ。Lapwing の zip では同梱の `lilToon_1.4.0.unitypackage` が同梱版として返り、QvPen の差し替えモデルでは「QvPen」が無いものとして返った（持ち主は WorldProjectA を調べて分かったもので、Plum2 を調べ直さずに出た）。
  - 確かめの箱をボタンから出そうとして、私の操作の誤りで 2 回、Unity の Import 画面までパッケージが渡った（1 回目は一覧の先頭の別の商品を押した。2 回目は、1 回目で Plum2 の結果が古くなっていたため確かめが何も言わず、そのまま渡った。古い結果から言わないのは設計どおり）。どちらも Import 画面を閉じ（キャンセルと同じ）、Plum2 の `Assets` に新しいファイルが無いことを確かめた。以後はボタンを押さず、コマンドだけを呼んだ。
  - そのあと、確かめが何かを言うとコマンドで分かってから QvPen の差し替えモデルのボタンを押し、「Plum2 に渡す前に」の箱に「このプロジェクトに無いもの: QvPen」が出ることを確かめて「やめる」で閉じた。Unity に Import 画面は出ていなかった。
  - 終わったあと、Plum2 の `Assets` に新しいファイルが無いことをもう一度確かめ、私が開いた Unity とテストビルドを閉じ、写し・索引を消した。
- PR #50 のレビュー（Codex）の指摘 2 件と、自己レビューで見つけた 3 点を直した。
  - 指摘: VPM パッケージの持ち主を版ごとに覚える（索引の版 3）。入っている版を歩いていてそのファイルが無ければ「版が違う可能性」と出す。索引から消しただけのときも `unity-index-changed` を送る。
  - 自己レビュー: プロジェクトごとに残すのを「無かった参照」から「Assets にあった参照」に変えた（行が増えすぎるため）。Unity の Package Manager で入れたパッケージ（`Packages/manifest.json`）を「無いもの」に並べない。同じファイルを 2 つのパッケージが持つとき、プロジェクトに入っているほうを持ち主にする。
  - 直したあと、Rust 625 件と `npm test` が成功した。実際のアプリでは確かめ直していない。
- 確かめていないこと: 同梱版の選択を含む箱の見た目を実際のアプリで（見本とコマンドの結果だけ）、ライブラリのほかの商品を指すパッケージ（この PC のライブラリに無く、テストだけ）、Mac と Linux。

## Unity プロジェクトの索引がリモートを読まなかった不具合（2026-11-27）

対象は `claude/unity-deps`（`d3c779a` からの作業ツリー）。Windows 11 / Nextcloud の同期フォルダをリモートライブラリにした本人のライブラリ。

- 症状: プロジェクトの詳細の「入っている商品」が少なかった（Plum2 で 1 商品）。原因は索引の対象の選び方で、記録した場所（`product_files.local_path`）がライブラリかリモートの中にあるものしか読まず、記録がダウンロードフォルダのまま・別の端末で受け取ったものを読んでいなかった。商品カードのファイル欄はリモートの `<商品ID>/<ファイル名>` を探していたが、索引は探していなかった。
- 直したあと、`real_library_sources`（`#[ignore]`。DB は読み取り専用で開き、一時ファイルへ写して読む。商品名とパスは出さない）で数えた: 読むファイルは 13 → 110（リモート 97、82 商品）、届かずに残すもの 0。リモートにあって読まないものは、手元に同じ名前があるもの 12 と、リモート自動同期の不具合（上の 2026-11-09）でできた重複フォルダ `<商品ID> <番号>` の中の 45（1 商品）。重複フォルダは読まないのが正しい。
- 下調べ（直す前、読むだけ）で、リモートも読めば Plum2 は 1 → 47 商品、Plum-2 は 1 → 62、WorldProjectA は 7 → 15 になると見積もった。直したあとの数を実際のアプリでは確かめていない。
- 改変について下調べで分かったこと: GUID が一致したファイルのうち 2,420 個は配布物と大きさが違った（マテリアル・プレハブ 1,751、テクスチャ・モデルなど 669）。中身を変えても GUID は変わらないので、改変しても判定は外れない。GUID は当たらずファイル名と場所だけが当たったものは、同じ作者の別の商品や、同じ商品の別のバリエーション（別のアバター向け）だった。名前で「入っている」とは言わない。
- あわせて、プロジェクトの一覧とアバター詳細の行で、名前のリンクをやめて「中身を見る」ボタンにした。`npm run dev` の見本で、両方の画面からボタンでプロジェクトの詳細へ移ることを確かめた（コンソールのエラーなし）。
- Rust ライブラリテスト 627 件成功（6 件無視）、`npm test` 335 件成功・失敗 0 件、`tsc --noEmit` 成功。

## Unity プロジェクトの古い版と改変の知らせ（2026-11-28）

対象は `claude/unity-deps`（`e8bb334` からの作業ツリー）。Windows 11。設計は [Unity プロジェクト連携](unity-projects.md#版)。

- `real_version_notes`（`#[ignore]`。DB は読み取り専用で開いて一時ファイルへ写し、索引は一時フォルダに作る。数だけを出し、商品名・ID・パスは出さない）で、この PC のライブラリ（110 ファイル）と ALCOM の 26 プロジェクトを数えた。入っている（導入済みか一部）商品は、のべ 177。
  - 「古い版が入っています」: 2（同じ商品で、複製したと見られる 2 つのプロジェクト）。
  - 「配布物と違うテクスチャ・モデルなど」: 最初の規則では 42。一部しか当たらないパッケージとも比べていたので、導入済みのパッケージとだけ比べるように直し、38（手元に版が 1 つのもの 36、2 つ以上のもの 2）。違うファイルの数は多くが 1〜2 で、14 が 1 商品（スクリプト 15 個が違う。手元に無い版か、Unity が書き換えたと見られる）。
  - マテリアル・プレハブなどの違いがある商品は、プロジェクトごとに 0〜13。
- 手元のどの版とも大きさが違うファイルを種類ごとに数えると（`VRCLIBMAN_REAL_DIFF_EXT`）、マテリアルは最大 84 / 102、プレハブは 87 / 176、`.asset` は 62 / 184、ツールの `.json` は 86 / 131 が違った。編集されにくい種類では png 1〜9、fbx 1〜2、shader 1、cs 2〜15、dll 1〜5。版の比較を編集されにくい種類に絞るのは妥当だった。
- 大きさは `.meta` を歩くときに一緒に取るようにした（Windows では開き直さない）。2 回目の計測では、索引のファイルがキャッシュに乗っていたため、1 プロジェクトを調べる時間が 0.1〜1.3 秒だった（1 回目は 6〜29 秒）。
- `npm run dev` の見本で、プロジェクトの詳細に「古い版が入っています。新しいファイル（OnePiece_v2.unitypackage）があります」と「手元のファイルと違うテクスチャ・モデルなどが 2 個あります。古い版か、改変した可能性があります」、マテリアルの数の行が出ることを確かめた（コンソールのエラーなし）。
- Rust ライブラリテスト 629 件成功（7 件無視）、`npm test` 336 件成功・失敗 0 件、`tsc --noEmit` 成功。
- 確かめていないこと: 実際のアプリでの表示と言い方（どの商品に出るかを本人が見て、多すぎないか）、Mac と Linux。

## Unity プロジェクトで png や fbx だけの zip を照らす（2026-11-28）

対象は `claude/unity-deps`（`e8bb334` からの作業ツリー、上の「古い版と改変の知らせ」と同じ差分）。Windows 11。設計は [Unity プロジェクト連携](unity-projects.md#判定の規則unity_indexverdict)。

- unitypackage の無い zip の単体のファイル（`unity_wrap::LOOSE_EXTENSIONS`）を、ファイル名（フォルダを外して小文字）と大きさで `Assets` のファイルと照らすようにした。索引の版は 5。
- `real_version_notes`（`#[ignore]`、数だけ）で、この PC のライブラリと ALCOM の 26 プロジェクトを数えた。単体のファイルの zip は 9 件。名前と大きさで入っていると分かったのは 2 商品（導入済み 1、一部 1）。
- 名前だけで照らしたらどうなるかも数えた（`VRCLIBMAN_REAL_LOOSE_DIAG`）。
  - 10 ファイルの zip は、名前は 10 件とも当たり、大きさは 1 件も当たらなかった。その商品は 4 つのプロジェクトで unitypackage から導入済みで、zip は同じ名前の別のファイル（元の解像度の画像と見られる）だった。名前だけで照らすと、同じ商品を二重に数える。
  - 23 ファイルの zip は、8 つのプロジェクトで 6〜22 件の名前が当たり、大きさは 1 件も当たらなかった。その商品はどのプロジェクトにも unitypackage では入っていない。よくある名前のテクスチャが、ほかのアバターのファイルと同じ名前だったと見られる。名前だけで照らすと、入っていない商品を「入っている」と言う。
  - 名前と大きさの両方を求めるのは妥当だった。
- `npm run dev` の見本で、プロジェクトの詳細に「一部が入っています（4 / 10 ファイル、名前と大きさで照合）」と出ることを確かめた（コンソールのエラーなし）。
- Rust ライブラリテスト 631 件成功（7 件無視）、`npm test` 336 件成功・失敗 0 件、`tsc --noEmit` 成功。
- 確かめていないこと: 実際のアプリでの表示（起動中のテストビルドはこの変更の前のもの）、Mac と Linux。

## Unity のエディタ拡張（段階 4、2026-11-28）

対象は `claude/unity-deps`（`e8bb334` からの作業ツリー）。Windows 11、Unity 2022.3.22f1。設計は [Unity プロジェクト連携](unity-projects.md#段階-4-unity-のエディタ拡張)。

- C# は、Unity に入っている Roslyn（`Editor/Data/DotNetSdkRoslyn`）で Unity 2022.3 の参照（netstandard 2.1、UnityEngine・UnityEditor の CoreModule、IMGUI、JSONSerialize）に対してコンパイルし、警告 0 件にした（JsonUtility だけが書くフィールドの CS0649 は抑えた）。
- 検証用ビルド（識別子 `app.vrclibman.projtest`、本人の DB の写し。自動整理とリモート自動同期は切ったまま）で「Unity の中から使う」を写しの DB でオンにして起動し、アプリデータに `unity-token` が置かれ、ローカルデータの `unity-package/app.vrclibman.unity` に拡張（LICENSE と `.meta` を含む）が写されることを確かめた。
- 一時フォルダに使い捨ての Unity プロジェクトを batchmode で作り（`-createProject`）、写したフォルダを `Packages/manifest.json` の `file:` で足し、写しの DB にそのプロジェクトを手で足したものとして入れた。本人のプロジェクトには何も足していない。
- そのプロジェクトで batchmode の `-executeMethod` から、拡張の `Bridge.Post` をリフレクションで呼んだ（数とエラーの文だけを書き出した）。
  - 拡張のアセンブリと窓のクラスが読み込まれた。Unity のログに拡張の警告やエラーは無かった。
  - 自分のプロジェクトの `project` は通り、一覧に無いフォルダは「このプロジェクトは VRCLibMan のプロジェクトの一覧にありません…」で断られた。
  - ALCOM の一覧にある Plum2 を `scan` で調べ（読むだけ）、入っている商品が返った（検証用ビルドの索引を作っている途中だったので 4 商品）。そのうち 1 商品で `files`（ファイル 1、パッケージ 1）、`check`（もう入っている、足りないもの 0）、`prepare`（取り出したファイルが実在する `.unitypackage`）が通り、そのあと Plum2 の結果は「古い」になった。Import 画面は開いていない（`ImportPackage` は呼んでいない）。
- Rust ライブラリテストに `unity_bridge` の 6 件（受信口の判定、コードのファイル、返す形、同梱パッケージの写し方、リポジトリのパッケージの版と `.meta`、版の知らせの文）を足した。`npm run dev` の見本で、設定の「Unity の中から使う」をオンにするとフォルダと手順が出ることを確かめた。
- 確かめていないこと: 窓の見た目と操作（実際の Unity の画面）、Import 画面を開くところ、ALCOM のユーザーパッケージからの追加、インストールした配布版（識別子 `app.vrclibman.desktop`）での接続、Mac と Linux。
- そのあと、窓に「ライブラリを探す」（受信口の `/unity/search`、MCP の検索と同じ規則）を足した。使い捨てのプロジェクトの batchmode から、Plum2 を渡して「衣装」で 41 件、種類をワールドに絞って 1 件が返り、null を含まなかった。言葉が空のときは「探す言葉を入れてください」で断られた。Plum2 の結果は前の確かめで「古い」になっていたので、導入済みの印は付かなかった（古い結果から言わない、のとおり）。
- Plum2 の `Packages/manifest.json` に、検証用ビルドが写した拡張のフォルダを `file:` で 1 行足し（元のファイルは控えた）、検証用の識別子で Unity 2022.3.22f1 を開いた。拡張はエラーなくコンパイルされた。窓の見た目は本人が見る。
- そのあと、窓の行にサムネイルを足し（受信口の `/unity/thumb`）、「ライブラリを探す」を打つたびに探すようにした。batchmode から検索の先頭 5 件のサムネイルを頼むと、5 件とも一辺 96px 以下の PNG が返り、Unity の `Texture2D.LoadImage` で読めた（初回 0.28 秒、2 回目はアプリが覚えていて 4 ミリ秒）。この PC には保存済みのサムネイルが無く、すべて BOOTH の画像サーバーから Cookie なしで取った。打つたびの検索の動きは、窓を開いて本人が見る。

## 確認のダイアログがキャンセルで止まらなかった不具合（2026-11-30）

`tauri-plugin-dialog`（0.8.0 から）は WebView の `window.confirm` を、OS のダイアログを出して答えの Promise を返す関数に差し替える。`if (!window.confirm(...)) return;` は Promise を真とみなし、ダイアログは出るのに答えを待たずに進んでいた。PR #57 の検証で、「すべてに追加（26 件）」が確認を待たずに 26 プロジェクトの `Packages/manifest.json` に書き込んだことで分かった（戻し済み）。対応表の削除、アバターの統合、再分類、コードの作り直し、閲覧データの削除、更新の適用、リモートへの上書きコピーなど 15 か所が同じだった。

- 直し方: `src/confirm.ts` の `confirmAction` が `window.confirm` の戻り値を await し、`true` のときだけ続ける。差し替え後の Promise も、見本（`npm run dev`）のブラウザの同期の答えも同じに扱う。呼び出し側はすべて `!await confirmAction(...)`。分類の編集ダイアログの `cancel` イベントは答えを待てないので、変更があるときはいったん閉じるのを止め、捨ててよいと答えたら閉じる。
- `test/confirm.test.mjs`: `src` に `window.confirm` の直接の呼び出しが無いこと、`confirmAction(` がすべて await されていること、差し替え後の形（`Promise<false>`）と同期の形の両方で答えどおりに返ることを確かめる。`npm test` は 341 件中 339 件成功、2 件スキップ（Chrome の場所が決め打ちのため）、失敗 0。
- 実際のアプリ: `f9de42b` にこの変更を載せた作業ツリーを `npx tauri build --no-bundle --config '{"identifier":"app.vrclibman.confirmtest"}'` でリリース版にし、新しい空のデータで WMI から起動した（Windows 11 Pro 10.0.26300、Rust 1.99.1、Node 24.18.0）。受信口の 17321 はインストール済みのアプリが使っていたので、検証用ビルドは受け取らない。画面は WebView2 のリモートデバッグ（持ち主の親が検証用ビルドであることを確かめたポート）で動かし、OS のダイアログ（TaskDialog、アプリの窓の子）は UI オートメーションで探して `TDM_CLICK_BUTTON` で答えた。`window.confirm` は差し替え後の async 関数だった。
  - インポートの「すべて再分類」: キャンセルでは分類が走らず（`booth-browser.log` の「分類完了」が増えない）、OK では 1 回走った。ダイアログが開いている間は何も始まっていなかった。
  - 設定の対応表で、検証用 DB に足したアバターの「削除」: キャンセルでは残り、OK では消えた。
  - 終わったあと検証用ビルドを止め、データのフォルダ（Roaming と Local の `app.vrclibman.confirmtest`）を消した。本人のデータと Unity プロジェクトには触れていない。
- 自己レビューで足したこと（同じ日）:
  - 同じ検証用ビルドで `window.confirm` を続けて 2 回呼ぶと、OS のダイアログが 2 枚重なって出た。ダイアログが出るまでの間に同じボタンが 2 回押されると、両方に OK で処理が 2 回走り得る。`confirmAction` は、確認が開いている間に届いた 2 つ目を、ダイアログを出さずに「続けない」と答えるようにした。
  - 作り直したリリース版で、「すべて再分類」と対応表の「削除」を同じ処理の中で 2 回続けて押した。ダイアログは 1 枚だけで、キャンセルでは何も起きず、OK では 1 回だけ走った。1 回だけ押したときの結果も前と同じだった。
  - テストを足した。素の `confirm(...)`・`globalThis.confirm` の呼び出し、確認が開いている間の 2 つ目、分類の編集ダイアログの `cancel` イベント（変更があればいったん止め、答えを待って閉じる）。`npm test` は 342 件中 340 件成功、2 件スキップ、失敗 0。
- 確かめていないこと: ほかの 13 か所の実機での動き（同じ関数を通る）、Mac と Linux の OS ダイアログ。

## 見た目の整え直しと、サイドバーの「よく使うアバター」（2026-12-09）

対象はブランチ `design/ui-refresh`（`eb98d09` の上の変更）。macOS 27.2.1（Apple Silicon）、Node 26.13.1、Rust 1.99.1 で確かめた。

- 変えたこと: `src/styles.css` の値を整え直した（地を白に、カード・パネルの影を 1px の線に、角丸を 5 / 6 / 8 / 10 / 12px に、太字を 600 に、基準の文字を 14px に、見出しの朱の棒を外す。[デザインガイド](design/README.md)）。左サイドバーに「よく使うアバター」を足した（設定 `sidebar_avatars`、`src/components/SidebarAvatars.tsx`）。サイドバーの既定の幅を 232px から 212px にした（新しい DB だけ。保存済みの幅は変えない）。
- `npm test`: 491 件中 488 件成功、3 件スキップ、失敗 0。スキップのうち 2 件は Chrome の場所が決め打ちのためで、`CHROME_PATH` を指定して別に走らせた（下）。`npm run build`（`tsc` と `vite build`）は成功。
- `cargo test --lib`: 700 件成功、7 件は対象外（ignored）、失敗 0。`cargo fmt --check` は差分なし。`library.sqlite` の構造は変えていない（設定の行を 1 つ足すだけなので、`SCHEMA_VERSION` は 18 のまま）。
- `CHROME_PATH` を指定した Chrome のテスト（`narrow-layout`・`ux-category-a`・`right-panel-tab-click`・`browser-auto-ui`）: 35 件中 34 件成功。失敗した 1 件は `browser-auto-ui` の「保存中に閉じる」の手順（`closing during save hid the queue`）で、変更前の `eb98d09` をそのまま取り出した作業ツリーでも同じ場所で失敗した。この変更によるものではない。原因は調べていない。
- 見た目: ブラウザ確認用の見本（`npm run dev`、ヘッドレスの Chrome、1440×1000）で、承認された見本の CSS と今の `styles.css` を同じ画面に順に当て、全要素の計算済みスタイルを比べた（24 画面のライト、主な画面のダーク・960×720・サイドバーを閉じた状態）。残った違いは意図したものだけだった（ボタンと入力欄の高さの決め方、設定の行の区切り線の引き方、開閉の矢印、行の「⋯」を線なしにしたこと、文字の入った札の角丸）。
- 「よく使うアバター」: 同じ見本で、＋ から 2 件を入れる、一覧を開いたまま続けて選ぶ、検索で絞る（ひらがなでカタカナの名前に当たる）、Escape・外側のクリック・画面の移動で閉じる、Tab で端を越えると閉じて ＋ に戻る、行から詳細を開くとその行だけが選択中になる、× で外すと最後は「アバターを追加」の行に戻る、サイドバーを閉じるとサムネイルだけになる、を操作して確かめた。ライトとダークの両方を見た。キーボードのフォーカス枠は、実際の Tab キーでナビの内側に切れずに出ることを見た。
- 実際のアプリ（macOS）: `npx tauri build --bundles app` で作ったリリースビルドを、開発者が普段使っているライブラリで起動した（入っていた v0.9.8 を終了してから）。落ちずに起動し、`library.sqlite` には `sidebar_avatars` の行が空の一覧で足され、保存済みのサイドバーの幅はそのまま残り、`user_version` は 18 のままだった（v0.9.8 に戻しても開ける）。画面は開発者が見て、よいと答えた。どの画面をどこまで見たかは記録していない。
- 確かめていないこと:
  - 実際のアプリで「よく使うアバター」を入れる・外す操作と、その保存・読み直し（上の起動では、こちらからは操作していない）。Windows の WebView2 と Linux の WebKitGTK での見た目は未確認。`npm run tauri dev` では起動していない。
  - ホバーと押下の色は、計算済みスタイルの比較には入っていない（一部を画面で見ただけ）。初回セットアップ、右パネルと内蔵ブラウザの操作バー、ダイアログ類、プロジェクト同期の画面は、個別には見ていない。
  - ブラウザ拡張（`extension/ui.css`）は整え直していない。以前の値のままで、アプリと並べると見た目が少し違う。
  - `docs/images/how-to-use/` の画像は撮り直していない（どの画面も見た目が変わったので、すべて古い）。

## セキュリティの見直しと修正（2026-12-10〜11）

対象はブランチ `fix/security-audit`（`2443607` の上の変更）と、同期エンジン vcc-git-sync の `67ac3b6`（`Cargo.toml` の `rev` をここに向けた）。macOS 27.2（Apple Silicon）で確かめた。

- 変えたこと（主なもの）:
  - ローカル HTTP 受信口: 要求の読み取りを自前にした（ヘッダー・本文・時間の上限、認証を本文より先に、止まった接続がほかを待たせない）。巨大な `Content-Length` でアプリが異常終了する不具合を直した。
  - 受信口が本物かの確かめ: `--mcp`・Unity エディタ拡張・ブラウザ拡張は、トークンや鍵を送る前に `/mcp/hello`・`/unity/hello`・`/extension/hello` で確かめる。拡張はペアリングコードを `/pair` で 128 ビットの接続鍵に 1 回だけ替え、そのあとコードを送らない。
  - 文字の扱いで落ちる箇所（`normalize.rs`・`catalog.rs`）、名前解決の遅さ（`compat.rs`・`resolve.rs`）。
  - ファイル: 開く形式の判定、シンボリックリンク・ジャンクションの拒否、zip の上限、Windows の予約名、サムネイル取得のリダイレクト先の検査。
  - 内蔵ブラウザと拡張: 読んでいるページのアドレスの確かめ（読めないときは 1 回やり直して止める）、公開 JSON の取得を全体で 3 秒おきに、拡張が送る注文ページの確かめ直し。
  - 年齢制限の商品: 以前の版で残った説明・カテゴリ・タグを起動時に消す（`SCHEMA_VERSION` は 18 のまま）。Unity の窓では `search`・`project`・`scan` のどれでも題を出さない。
  - 同期エンジン: 外から入る値で落ちる箇所、コピーした `.git/config` の作り直し、hooks などを動かさない git の起動、clone 先の検査、シンボリックリンクとサブモジュールの拒否。
  - そのほか: 使っていない `save_settings` コマンドの削除、`ci.yml` の Action を SHA で固定、`release.yml` の署名ジョブを Environment `release-signing` に（[配布とアプリ内更新](updater.md)）、依存の更新（serde_json・tokio・url）。
- `cargo test --lib`: 763 件成功、7 件は対象外（ignored）、失敗 0。`cargo fmt --check` は差分なし。`npx tsc --noEmit` はエラーなし。`npm test`: 522 件中 519 件成功、3 件スキップ、失敗 0。`node scripts/check-release-version.mjs` は OK（0.9.9）。`npm audit` は 0 件。
- 同期エンジン（`cargo test -p vcc-git-sync`）: 単体 177 件と結合テスト 16 組がすべて成功。clippy（`-D warnings`）は警告なし。本物のサーバー向けのテスト（`m4_forgejo`）は環境変数が要るので実質動いていない。
- 実際のアプリ（`npm run tauri dev`、開発者が普段使っているライブラリ。入っていた v0.9.9 を終了してから）:
  - 落ちずに起動した。年齢制限の 7 件のうち本文が残っていた 3 件が空になり、全年齢の 154 件の説明、商品数 161、`user_version` 18 は変わらなかった。
  - 受信口へ直接送って確かめた: `Content-Length: 9999999999999` に 403 を返して動き続ける。本文の途中で止めた接続を 40 本開いたままでも別の要求にすぐ答え、12 秒後に 40 本ともサーバー側から閉じる。20,000 文字の要求行に 431。誤ったトークンで本文を送らない要求に待たずに 401。Origin 付きの `/mcp/*`・`/unity/*`・hello に 403。MCP の誤ったトークン 15 回で 429 になり、直後の正しいトークンは 200。拡張の誤ったコードは 4 回の 401 のあと 429。
  - hello: `/mcp/hello`・`/unity/hello`・`/extension/hello` の証明が、手元のトークン・鍵から計算した値と一致し、応答にトークン・鍵は含まれなかった。`/pair` は Origin なし・Web の Origin に 403、誤ったコードに 401、正しいコードで鍵を返し、もう一度呼んでも同じ鍵だった。`/health` は鍵でも従来のコードでも 200、誤った鍵は 401。
  - `--mcp`: 本物のアプリ相手に initialize・ツール一覧（5 件）・`list_avatars` が成功。アプリを止めて同じ番号に偽の受信口（hello に 404、または誤った証明）を立てると、中継は `/mcp/hello` しか送らず、Authorization は 1 度も送らず、「VRCLibMan ではない可能性があります」を返した。このとき、普段の Chrome に入っていた修正前の拡張は、偽の受信口の `/health` へペアリングコードを送ってきた（今回の接続鍵で直した動き）。
  - 開発者が操作して確かめ、よいと答えたもの: アプリの画面（設定の保存、内蔵ブラウザ、ファイルを開く、年齢制限の商品の詳細）。別のプロファイルの Chrome に `extension/` を読み込んでのペアリングと、アプリを止めたときの表示。プロジェクト同期での同期。Unity エディタの VRCLibMan の窓（つながること、年齢制限の商品の題が「年齢制限のある商品」と出ること）。どの画面をどこまで見たかは記録していない。
  - Unity の窓で、知らせの行の「閉じる」ボタンが窓の高さいっぱいに伸びていた（#66 からの不具合）。`LibraryWindow.cs` で高さを 38px にした。直したあとの見た目は Unity で見ていない。
- 確かめていないこと:
  - Windows と Linux の実機すべて（`Zone.Identifier`、ジャンクション、予約名、hooks を止める `core.hooksPath` の一時フォルダ、WebView2）。リリースビルド。
  - `release.yml` は動かしていない。Environment `release-signing` の絞り込みは GitHub 側の設定が要り、設定するまで効かない。
  - Edge、公式 ID の拡張と新しいアプリの組み合わせ、Private Network Access の preflight。`npm run test:extension-ui` は、この環境では変更前のコードでも Node 自体が落ちるので動かしていない。`test:browser-layout` も動かしていない。
  - 本物のサーバーで、`ROOT_URL` がアプリに入れた URL と違うときに止まること。シンボリックリンクやサブモジュールを含む main の pull を断ること（どちらも自動テストまで）。
  - `/unity/search` を受信口へ直接送る確かめ（ライブラリにプロジェクトが無かったため。あとで開発者が Unity の窓で題を見た）。
- マージの前に足したこと（2026-12-11）:
  - エンジンの PR がマージコミットで main に入ったので、`rev` を main のマージコミット `5d6a9c5` に付け替えた（`67ac3b6` の上に、コピーした `.git/config` の読み取りを外のフォルダで行い、`pushurl` をすべて確かめる `4d3d79d` を足したもの）。`Cargo.lock` はこの 1 行だけを変え、`cargo test --locked --lib` で 763 件成功、7 件は対象外、失敗 0。
  - Unity の窓と拡張は、コードや鍵を付けた要求が 404 などで失敗するたびに確かめた結果を捨てていたので、サムネイルの無い商品が続くと hello が 1 秒 20 回の上限を超え、サムネイルや検索が 503 で失敗していた。捨てるのは、接続できないときと 401 のときだけにした（`Bridge.cs`・`background.js`・`library.js`）。`npm test` は 522 件中 519 件成功、3 件スキップ、失敗 0。Unity の窓とブラウザでの見た目・動きは確かめていない。
- 残したもの: エンジンの `Engine::open` に直接パスを渡す経路（CLI の `sync --repo`、履歴・復元の表示）は、フォルダの中の記録だけで「この場所で始めた」と判断する。ペアリングの最初の 1 回はコードを `/pair` へ送るので、その瞬間に偽の受信口がいればコードは渡る。古い拡張は今までどおりコードを毎回送る。
