# 開発ガイド

ソースからビルド・テストする人向けの情報です。アプリの導入と操作は [使い方ガイド](../how-to-use.md)、署名鍵とリリース手順は [配布とアプリ内更新](updater.md) を参照してください。変更前に [AGENTS.md](../AGENTS.md) を読んでください。

[マイセット](asset-sets.md) と [Unity で選んだアバターからのセット作成](avatar-to-set.md) に実装範囲と議論の経緯をまとめています。ブラウザ見本では `/?avatarSet=1#/sets` で保存前の確認画面を開けます。認証や商品照合の確認には Unity とデスクトップアプリを使います。

開発版で端末固有の Unity 拡張の参照を試すときは、実行ファイルの第 1 引数に `--pause-project-sync` を指定できます。プロジェクト同期をこの起動中だけオフにします。保存済みの有効設定は残り、引数なしの次回起動または設定画面での明示的な有効化で再開します。リモートライブラリの設定には影響しません。Windows の開発版は起動時にログイン項目を変更しません。配布版と開発版は同じ連携ポートを使うため、切り替えるときは先に起動している方をトレイの「終了」から閉じます。

## WinUI 3 のホスト通信

Classic 224 で [ローカル受信口の管理](../native/host/src/receiver.rs) を独立させました。拡張・Unity・MCP は同じソケットを使い、最後の連携を切ったときにポートを解放します。試験では 127.0.0.1 の一時ポートを使用します。[HTTP の処理](../src-tauri/src/local_import.rs) で行う Origin・認証・操作ごとの許可確認は引き続き必要です。

[libmanor-host](../native/host/src/lib.rs) が親子プロセス間の JSON の読み書きと要求の直列化を担当します。標準入力を読むスレッドは、操作の完了を待たずに中止を伝えます。中止対象の ID が不正な場合は別のジョブを中止しません。通常終了が拒否された場合は同じセッションと保存先のロックを維持します。標準入力の切断時は引き継ぎ処理に切断を通知し、処理中のジョブを中止してからキューを閉じます。

通信と起動時の接続判定を検証する場合はリポジトリのルートで `cargo test --locked --manifest-path native/host/Cargo.toml` を実行します。Tauri や WebView は不要です。[セッション](../native/host/src/session.rs) が版の一致、試用版の操作範囲、復旧時の制限を確認します。[起動処理](../src-tauri/src/uno_host/startup.rs) は実行中の版と履歴機能の情報を渡し、ライブラリや拡張の受信口を開きます。通常版と改変履歴付きビルドの依存関係はそれぞれの Cargo.lock に固定しています。

拡張の単品取得を検証するには `node native/tests/trial.mjs <Debug ホストのパス> --download-bridge` を実行します。一時プロファイルで模擬拡張を接続し、再起動、遅延・欠落した通知、再試行、配布 ID の差し替え、MCP から同時に取得する場合の進捗を確認します。実際の BOOTH アカウントやダウンロードは使いません。

結合試験では `cargo build --locked --manifest-path src-tauri/Cargo.toml --features uno-host --bin libmanor-uno-host` で作ったデバッグ用実行ファイルのパスを、次の各スクリプトの引数に渡してください。

- `node native/tests/host.mjs <Debugホスト>` で旧形式の要求・通知と入力切断を確認します。
- `node native/tests/trial-transfer.mjs <Debugホスト>` で試用版の引き継ぎ処理、取消と復元を確認します。
- `node native/tests/extract-cancel.mjs <Debugホスト>` で進捗と分類中止の対象を確認します。

## ライブラリの初期化と移行

SQLite の [スキーマと移行](../native/domain/src/schema.rs) と [各機能のテーブル定義](../native/domain/src/schema/tables.rs) は `libmanor-domain` にあります。構造を変える場合は新しい移行処理を追加して `SCHEMA_VERSION` を上げ、既存のライブラリと新規作成の両方で検証します。版 15 のアセット更新記録の移行は [asset_watch.rs](../native/domain/src/asset_watch.rs) を使用します。

[デスクトップ側の初期化](../src-tauri/src/db/schema.rs) は共通の `initialize` に辞書やカタログを投入する処理を渡します。対応外の版は WAL に変更する前に拒否します。設定の初期値と辞書・カタログの投入は同じトランザクションで実行し、完了後に再分類を行います。移行だけを実行するコピー検査は `migrate` を呼び、アプリ固有の初期データを加えません。

初期辞書の版管理とカタログの照合は [knowledge.rs](../native/domain/src/knowledge.rs) にあります。ホストが同梱データを渡し、保存済みの辞書より新しい分だけを追加します。古い同梱データで開いても保存済みの版番号を下げません。手動の「初期データを復元」では全件を照合します。カタログの再読み込みでは取得済みの更新日時を同梱時の値に戻しません。

## ファイルの配置と書庫

[ファイルの共通処理](../native/domain/src/library_files.rs) は、ステージングの検証、同名ファイルとの衝突判定、ライブラリへの配置、手動のリモートコピーを担当します。[デスクトップ側](../src-tauri/src/library_files.rs) がダウンロード先と上書きしない移動処理を渡します。移動先に同名のファイルがあれば自動整理では連番にし、手動移動は元のファイルを残します。別ドライブへの移動では新規作成したコピーの書き込みを完了してから元のファイルを削除します。

[ZIP の目次検査](../native/domain/src/archive/zip_directory.rs) と [Unity に渡せる素材の判定](../native/domain/src/archive.rs) はホストから独立しています。共通ライブラリの `unity-index` 機能を有効にすると [ZIP・7z・RAR の読み取り](../native/domain/src/archive/reader.rs)、[導入判定](../native/domain/src/unity_index.rs)、[索引の更新と保存](../native/domain/src/unity_index_store.rs) を利用できます。簡易取り込みだけのビルドでは圧縮形式のデコーダーを必要としません。

[ファイル一覧](../native/domain/src/file_browser.rs)、[選んだ素材の取り出し](../native/domain/src/unity_import.rs)、[単体素材のパッケージ化](../native/domain/src/unity_wrap.rs)、[エディター探索](../native/domain/src/unity.rs)と[プロジェクト一覧](../native/domain/src/unity_projects.rs)も共通化しました。`uno-host` は `unity-index` を含む `file-stamps` を有効にします。選択後にファイルの変更を検出するための内部値 `stamp` は共通モデルの JSON には含めません。

変更後は `cargo test --locked --manifest-path native/domain/Cargo.toml --features file-stamps` に加え、デスクトップの `library_files`、`archive`、`file_browser`、`unity_wrap`、`unity_import`、`unity_index`、`package_security` のテストを確認します。

## Windows の改変履歴を含める開発用ビルド

通常の開発版は履歴エンジンを含みません。履歴付きのビルドでは [公開エンジン](https://github.com/KeisXR/libmanor-history-engine) を Cargo が固定コミットで取得します。エンジンのチェックアウトや専用の認証情報は不要です。

リポジトリのルートで `npm ci` と `npm run build` を済ませ、次のコマンドを使います。

```powershell
node scripts/local-history/cargo.mjs test --lib
node scripts/local-history/cargo.mjs build --release
```

このスクリプトは一時ディレクトリで通常版のソースとマニフェストに `scripts/local-history/history.toml` を追加し、同じディレクトリにある試験専用のロックファイルで `experimental-local-history` を有効にします。終了時に一時ディレクトリを消し、Cargo の出力先は通常版と共有します。固定したエンジンのソースを一時ディレクトリにコピーし、[保持世代数の差分](../scripts/local-history/retention.patch)を適用します。Cargo のキャッシュや元のチェックアウトは変更しません。エンジンの更新時には試験専用のマニフェストとロックを一緒に更新し、差分の適用を確認します。作業中のバックアップを101世代作る境界テストは `node scripts/local-history/cargo.mjs test --lib working_backup_default_rolls_over_at_101 -- --ignored` で実行します。通常版の依存・版番号変更時も、試験用ロックとの整合を確認してください。実行時の初期設定はオフです。試験用の Git の配置は `scripts/stage-local-history-git.mjs` を参照してください。この手順はインストーラーを作成しません。

### Windows x64 通常版の改変履歴入りインストーラー

Windows x64 で Python 3.11 以上、zstd 対応 tar、Git for Windows（GnuPG と固定版に一致する LICENSE.txt）、7z を用意します。初回は MSYS2 からパッケージと対応ソースを取得します。ローカル差し替え用の `VRCLIBMAN_LOCAL_HISTORY_CRATE` は使用できません。

```powershell
npm ci
npm run build:windows:history
node scripts/local-history/verify-installer.mjs <生成された通常版のNSISのパス>
```

Windows の通常版と同じ識別子、更新先、連携用の URL、Unity 拡張を使います。ローカル生成物に更新用署名は付きません。既存の通常版と同じデータを使うため、実際のインストールは隔離環境で試します。検査用コマンドはインストールせず、NSIS を一時展開してビルド直後の本体、拡張、Git、各ライセンス、対応ソースを照合します。対応ソースは `dist-artifacts/history/LibManor-git-sources.zip` に生成されます。エンジンの更新時は固定コミットと `THIRD_PARTY_NOTICES.md`、インストーラーの入手先案内を揃えます。同梱 Git の更新時は `scripts/local-history/sources.py` で MSYS2 パッケージの版、署名、ビルドレシピ、対応ソースの照合値を確認します。ダウンロードしたファイルは `dist-artifacts/history/` に残り、再実行時も署名を検証します。

### 実アバターでの保存・比較・復元試験（Windows）

配布物の検査を済ませ、作業専用の新しいフォルダを `HISTORY_RELEASE_FIXTURE` に指定します。利用者のプロジェクト、アプリのデータ領域、Git 作業ツリーの外に置きます。試験専用の画像や購入済み素材は添付物にしません。

1. NSIS を `NSIS/` に展開し、実プロジェクトの `Assets`、`Packages`、`ProjectSettings` だけを `Project/` にコピーします。外部リンクを含まないことを確認します。コピー側の Unity 拡張を同梱版に置き換え、その Editor フォルダに `scripts/local-history/HistoryReleaseProbe.cs` を追加します。
2. 子プロセスで `VRCLIBMAN_IDENTIFIER=local.history.probe`（トークンのない試験専用 ID）、`HISTORY_PROBE_SCENE` にシーンの Assets 相対パス、`HISTORY_PROBE_OUTPUT` に空の `A/` の絶対パスを設定します。対象の Unity で `-batchmode -quit -projectPath <Projectの絶対パス> -executeMethod HistoryReleaseProbe.Run -logFile <ログ>` を実行します。GPU が必要です。終了コード 0、`HISTORY_PROBE PASS`、全身と顔の PNG、マテリアル JSON を確認します。
3. Unity 終了後の 3 フォルダを `Before/` に複製し、`Project/` だけで表示中の髪などのマテリアルの `_Color` を変更します。出力先を `B/` に変えて再撮影します。2 つのプロジェクトのファイル差が意図した変更だけであることを確認します。
4. 本体で `node scripts/local-history/cargo.mjs test --lib local_history_release_avatar_roundtrip -- --ignored --nocapture` を実行します。専用の新規 `Result/` に保存し、ストアを開き直し、写真の読み取りと復元可否、マテリアルの差分を検査して A を別フォルダに復元します。入力は信頼できる検証用の展開先に限ります。
5. Unity を開く前に `Result/Restored/` と `Before/` の保存対象ファイルの相対パスと SHA-256 を全件照合します。配下の `.git` はファイル・ディレクトリとも記録対象外です。除外分は件数と名前を別に確認します。復元先を手順 2 と同じ条件で撮影し、A と画素を比較します。試験は撮影と保存を個別に呼び出すため、デスクトップからの自動要求、Unity の応答と保存時点の照合、画面での復元操作は追加で確認します。

### Windows x64 の履歴入り Preview インストーラー

ローカル検証専用。通常版とは別の `app.libmanor.preview` を使用する。通常の署名・更新・公開処理には接続しない。信頼できる Git for Windows x64 のインストール先を指定する。固定リビジョンの確認時は `VRCLIBMAN_LOCAL_HISTORY_CRATE` を設定しない。

```powershell
node scripts/local-history/cargo.mjs installer "C:\Program Files\Git"
```

出力は共有 Cargo ターゲットの `release/bundle/nsis/` にある。インストーラーの Git と DLL 5 個は `git/manifest.json` に記録し、ライセンスを `git/licenses/` に同梱する。展開後に `node scripts/stage-local-history-git.mjs --verify <展開先>/git` で照合できる。配布前には署名、対応ソースとビルド手順の提供、取得方法の案内を確認する。この試験版は再配布しない。

### Windows Sandbox で同梱 Git を確認する

ネットワーク無効・Git 未導入の使い捨て Windows Sandbox に、インストーラーを `setup.exe`、検証用の `t01_bundled_git_probe.exe` を `probe.exe` として、`scripts/local-history/sandbox-check.ps1` とともに読み取り専用で `C:\Input` に配置します。空の `C:\Results` だけを書き込み可能にします。

ゲスト内で通常版は `C:\Input\sandbox-check.ps1 -Standard`、Preview は引数なしで実行します。通常版は Unity の履歴用スクリプトとエンジンのソース入手先も検査します。終了コード 0 と `verification.log` の PASS を確認します。Application Control が拒否した場合は未合格とし、保護設定を変更しません。別途、アプリ画面で保存、再起動と別フォルダ復元を確認します。


GitHub Actions の「Windows local history」は main 取り込み後に手動実行できます。公開エンジンを使用し、更新用の署名鍵は渡しません。

### Windows 動作確認版で一覧と接続欄のホバーを調べる

隔離した動作確認版（`LibManorTrialSmoke`）を使います。以下の計測と見本は発行版には含まれません。

1. 接続欄のアイコンから文字へ、アセットとプロジェクトのリストでは行の名前から行内のボタンへマウスを移し、それぞれ 1.5 秒以上静止します。再描画時は、ポインターを同じ場所に保つ場合と、一覧外へ出す場合を別々の起動で確認します。
2. 「プロジェクト」の右上の「…」から「ホバーの配色見本」を開きます。上の配色見本は実入力を使わない描画試験です。下の「この起動中のポインター入力」は見本を開いた時点の累計で、再度開くと値が更新されます。
3. 各対象で「入力」と描画フレームがあることを確認します。入力 0 件なら未計測です。静止後は最後の入力から 300 ms 以降の内数です。「退出通知後」は表示中の領域と最前面の要素を調べ、内側にいることが確認できたフレームと「対象不明」のフレームを分けて数えます。領域内の不一致、静止後の不一致、再割当や中断の有無をそれぞれ記録します。見本の結果だけでは実マウスでのちらつきを判定できません。

Classic 197 以降の配色見本では、退出した後に WinUI 側だけをホバー状態に戻します。接続欄とプロジェクトで「退出後の再点灯」が 0 件か確認します。アセット行は最後の 6 フレームで同じ条件を検査し、不一致の合計に含めます。「保持なし」は比較用で、行の背景を制御する処理を省いた場合の差です。

Classic 213 では「隠したものも表示」の非表示プロジェクト行も計測対象です。一時的に幅や高さが 0 のときは「対象不明」に含め、その時点で計測を終えず復帰後の背景も検査します。行の中身が差し替わる間に退出通知が重なるテストは `native/tests/WorkspaceTests/ProjectBrowseModelTests.cs` の `ExitWhileReplacing` にあります。

### Windows 試用版で新規取り込みと再起動を確認する

試用中のデータを使わずに、[新規利用の確認](winui3-replacement-plan.md#a7-で通す3経路)のうちホストの処理を検証します。次の 2 つは同じ架空の商品と[共通の検査](../native/tests/first-library-flow.mjs)を使います。

1. `node native/tests/trial.mjs <Debug ホストのパス> --first-library` は一時プロファイルを確認した後に実行します。一致した 2 件を登録し、再照合後に同名 ZIP の赤版だけを追加してからセット作成と再起動まで検証します。動作確認用の画面で手動操作する場合だけ、未作成の絶対パスを `--fixture <一時フォルダーのパス>\LibManor-Uno-<動作確認版の MVID 32 桁>` で追加します。4 商品を取り込んで保存先を指定し、ファイル登録の直前で止めます。
2. `node native/tests/published-sandbox.mjs <発行フォルダー>` は Windows Sandbox の `wsb.exe` が使える環境で実行します。発行フォルダーは配布物だけが入った専用のものを指定してください。署名と実行の許可は環境に従います。アプリケーション制御による拒否は未合格です。保護設定は変更しません。

2 は版と同梱物を確認してから、一時ゲストを起動します。既に起動中の Sandbox があれば開始しません。ネットワークとクリップボード共有は無効です。発行フォルダーと Node・検証コード・見本のフォルダーを読み取り専用で渡し、専用の空の結果フォルダーだけで書き込みを許可します。ゲスト内に展開したホストで検証し、`step` が `passed`、終了コードが 0 ならホストの確認は完了です。

続けて同じゲストの画面で確認する場合に限り `--keep` を付けます。エラー時にもゲストが残るため、出力された ID を確認し、終了時は `wsb stop --id <その ID>` を使ってください。ゲスト内の試用版は `C:\LibManor\LibManor.exe` です。ホストの検証でセット作成まで進むため、空の状態からの画面操作は別の新規環境で確認します。Unity や BOOTH への実接続はこの検査に含みません。

### Windows 動作確認版で登録した版と Unity の候補を確かめる

`node native/tests/trial.mjs <Debug ホストのパス> --existing-files` ではコピーと移動の結果を実ファイルに突き合わせます。ブラウザが付けた枝番、同名の赤・青の区別、登録済みの赤版が見つからない場所への青版コピーの拒否、古い更新情報、部分失敗、従来の応答も確認します。

上の `node native/tests/trial.mjs <Debug ホストのパス> --first-library` に、目的に合わせて次のいずれかを追加します。実機用の `<隔離先>` は動作確認版の MVID に対応する未作成の絶対パスです。

- `--batch-unity` では一時プロファイルに 3 件を一括登録し、再起動後の版、保存先、実測サイズ、更新情報、書庫内の候補を自動で照合します。Unity は起動しません。
- `--fixture <隔離先> --unity-files` では登録前で止まります。「インポート」で保存先を照合し、Palette.zip の赤を選んで一致 2 件と一緒に登録します。結果の「Unityで開く…」で Starlight_Dress.zip には素材なしの説明、赤には Palette_Red.obj、Starlight_Coat.zip には Coat.obj が表示されることを確認します。送信前にキャンセルします。
- `--fixture <隔離先> --partial-editions` では同名の Palette.zip を赤と青だけ登録します。「アセット」の一覧で Palette.zip を検索し、「Unity 2件 ›」で赤と青だけが選べること、青の中身が Palette_Sky.obj であることを確認します。ファイル名ごとの集計が「保存済み」でも紫は未取得です。

### Windows 動作確認版で 2.x のコピーから Unity の Import まで確認する

[既存利用の経路](winui3-replacement-plan.md#a7-で通す3経路)を隔離した動作確認版（`LibManorTrialSmoke`）で試します。`<試験名>` は `LibManor-Uno-<動作確認版の MVID を小文字の 16 進数で 32 桁>` で、毎回未作成の一時フォルダー名を使います。実際に Import するのはこのフォルダー内の試験用 Studio13 だけです。

1. `node native/tests/avatar-hero.mjs <Debug ホストのパス> --explorer --many-projects --file-actions --copy-source --fixture <試験名>` で合成の 2.x を作ります。ホストの終了後、動作確認版の初回起動前に `node native/tests/unity-copy-check.mjs <試験名> before` で元のライブラリと `Wardrobe` の状態を一度だけ記録します。
2. 「2.x をコピーして試す」→「コピーして始める」で複製し、左の「固定項目を編集」でプロジェクトのうち「Studio13 木の実のアトリエ」だけを選んで保存します。動作確認版と同梱ホストを終了し、`node native/tests/unity-copy-check.mjs <試験名> pinned` で固定先と元の ZIP への参照を確認します。
3. 同じ動作確認版を再起動し、左の固定項目から Studio13 を開きます。「導入済みアセット」の「保存先を指定して照合」で「波間のケープ」を選び、「ファイルと同じフォルダー」で `Wardrobe` を指定して「この保存先で照合」を押します。コピー元の保存先設定は引き継がれません。
4. 試験用の Studio13 を Unity 2022.3.22f1 で開き、`node native/tests/unity-cape-assets.mjs <試験名> Studio13 Coral before` で両色が未導入と確認します。「波間のケープ」の `Cape_Colors.zip` から `Cape_Coral.unitypackage` だけを選び、宛先の名前・版・PID を確認して渡します。Unity の Import 画面で `Cape/Coral/Palette.txt` だけを取り込みます。
5. 「Import 後に照合」で Coral だけが導入済みか確認し、`node native/tests/unity-cape-assets.mjs <試験名> Studio13 Coral after` で内容と GUID、Blue の不在を確認します。動作確認版と同梱ホストを終了して `node native/tests/unity-copy-check.mjs <試験名> after` を実行し、保存先、固定先、コピー元と登録ファイルの不変を確かめます。

### Windows 動作確認版で改変履歴の行を比較する

履歴対応の Debug ホストを使い、`native/tests/avatar-hero.mjs` の `--explorer --many-projects --history-overview --fixture LibManor-Uno-<動作確認版の MVID 32 桁>` に `--history-diff` を追加します。未作成の一時プロファイルを使い、Git を同梱しない Debug ホストでは生成時と画面起動時の両方で `VRCLIBMAN_LOCAL_HISTORY_GIT` に検証用 Git の絶対パスを指定します。

「改変履歴」で Studio22 の履歴を開き、世代 3 の「変更点を見る」から「ファイルの詳細」を開きます。`Assets/Palette.txt` が「変更」と表示され、世代 2 の行に切り替えると前の行が閉じて同じファイルが「追加」と表示されます。

Classic 242 から同じ見本に `Assets/Cape.mat` を含めます。世代 3 は「マテリアルを変更　Cape（メインカラー）」、世代 2 は「マテリアルを追加　Cape」と表示されます。別の履歴用試験 `node native/tests/history-work.mjs <Debug ホストのパス> <Git の絶対パス>` では、保存後の作業フォルダーで Unity の版が変わっても、移行の要約が保存した 2 時点の版を使うことも確認します。

## ビルドとテスト

Node.js の LTS、Rust（rustup）、各 OS のビルドツールが必要です。

| 環境 | ビルドに必要なもの |
| --- | --- |
| Windows x64 | Visual Studio 2022 Build Tools の C++ ワークロード |
| Apple Silicon Mac | Xcode または Command Line Tools、`aarch64-apple-darwin` Rust ターゲット |
| Linux（セルフビルドのみ） | Ubuntu 22.04 相当、GTK 3 / WebKitGTK 4.1 開発用パッケージ、CPU に合うネイティブ環境（[Linux でのビルド](linux.md)） |

Mac のアプリ本体の動作条件は macOS 14 以降です。Release ワークフローは `macos-latest` ランナーで作ります。

```sh
npm ci
npm run tauri build
```

Mac のターゲットを明示する場合:

```sh
rustup target add aarch64-apple-darwin
npm run tauri build -- --target aarch64-apple-darwin
```

テストとフロントエンドのビルド:

```sh
npm test
npm run build
cargo test --locked --manifest-path native/domain/Cargo.toml --lib
cargo test --locked --manifest-path native/core/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml --lib
```

`npm test` は `scripts/run-tests.mjs` が `test/*.test.mjs` をすべて実行します。テストのファイルを足すときに一覧へ書き足す必要はありません。Chrome や Xvfb が要る `test:tab-click`・`test:extension-ui`・`test:browser-layout` だけは別のコマンドで、CI でも実行します。Chrome を使うテストは、Chrome が見つからないと省略されます。`CHROME_PATH` を指定すると、見つからないときに失敗します。

`node --test` で Vite の `ssrLoadModule` だけを使うテストでは、`appType: "custom"` と `server.middlewareMode: true` をセットで指定します。この構成ではブラウザー向けの依存ファイルを生成しません。ブラウザーを使うテストでは通常の最適化を有効にし、`cacheDir` をテスト用一時フォルダー内に置くと、開発中の `node_modules/.vite` を書き換えずに済みます。

テストは、ソースの文字列ではなく動作を確かめます。「このファイルに cookie という単語が無い」のような検査は、同じ処理を別のファイルに書くと通ってしまい、ファイルを分けたり整形したりすると理由なく落ちます。通信は `tiny_http` のローカルサーバーに実際に送って届いたヘッダを見ます（`booth_detail.rs` の `the_fetcher_sends_no_cookie_even_after_a_response_sets_one`）。CSS は、スクリプトの値と合わせる必要があるものと、デザインガイドに理由のある決まりだけを確かめ、見た目だけの値（ぼかし、色の濃さ、角丸）は固定しません。設定ファイル（`tauri.conf.json` など）は JSON として読んで値を比べます。WebView の組み立てのように動かして確かめられない箇所には、ソースを読む検査がまだ残っています。

Rust のコードは `cargo fmt` で整形します。CI は `cargo fmt --check` で整形のずれを失敗にします。`cargo clippy` は Linux のジョブで警告を表示するだけで、失敗にはしません（ほかの OS 向けの関数が Linux では未使用として出るため）。

Cargo を直接実行する前に `npm run build` で画面と同梱する拡張・Unity パッケージを生成します。Tauri がフロントエンドの成果物を参照します。CI の Mac ライブラリテストはランナーの CPU 向けにビルドして実行します。配布版の実機確認の代わりにはなりません。

## Linux でのビルド（セルフビルド）

GitHub Releases での Linux AppImage 配布は行っていないため、Linux で使う場合はソースからセルフビルドする。依存パッケージや手順、アプリデータの保存先、既知の制約は [Linux でのビルド](linux.md) にまとめている。

なお、Linux 上の常駐（`presence_linux.rs`）は D-Bus の `org.kde.StatusNotifierWatcher` と `IsStatusNotifierHostRegistered` を 2 秒ごと（上限 2 秒）で確認し、表示先がある場合だけ窓なしで常駐する。ログイン時起動は `$XDG_CONFIG_HOME/autostart/VRCLibMan.desktop` へ実行ファイルのパスを書き込む。GNOME では AppIndicator 対応の拡張が必要になる場合がある。

## Linux のネイティブ右パネル確認

Linux の右パネルは、メイン WebView を GtkOverlay の主子にして全面に残し、ページを重ね合わせる子として配置します。別窓では従来の GtkLayout を使います。別窓への移動ではパネル用の余白・配置を戻し、キーとリサイズのハンドラはビューごとに一度だけ登録します。

表示・再配置の変更時には `dbus`、`xdotool`、`xvfb`、`xauth` を用意し、実 Tauri / GTK / WebKit のテストを実行します。既定の Rust テストでは無視され、Linux の CI で100%・200%の両倍率を実行します。合成ページと隔離した保存先を使い、BOOTH のログインや購入履歴は使いません。

```sh
native_root="$(mktemp -d)"
mkdir -p "$native_root"/{data,config,cache,run}
chmod 700 "$native_root/run"
xvfb-run -a -s '-screen 0 3800x2400x24' dbus-run-session -- env \
  VRCLIBMAN_NATIVE_TEST_DIR="$native_root" GDK_BACKEND=x11 GDK_SCALE=1 \
  XDG_DATA_HOME="$native_root/data" XDG_CONFIG_HOME="$native_root/config" \
  XDG_CACHE_HOME="$native_root/cache" XDG_RUNTIME_DIR="$native_root/run" \
  LIBGL_ALWAYS_SOFTWARE=1 WEBKIT_DISABLE_DMABUF_RENDERER=1 \
  cargo test --locked --manifest-path src-tauri/Cargo.toml --lib \
    --features tauri/custom-protocol linux_browser_panel_native -- --ignored --test-threads=1
rm -rf "$native_root"
```

実行前に `npm run build` が必要です。`GDK_SCALE=2` でも別の一時保存先で確認します。名前が `native_root` の一時ディレクトリだけを削除してください。仮想 X11 の成功を Wayland や各デスクトップ・GPU の実機確認とは扱いません。

## Windows ビルドの高速化

`src-tauri/Cargo.toml` の `[profile.release]` は全プラットフォーム共通で `codegen-units = 16` と `lto = "thin"` を使用します。
GitHub Actions の Windows x64 ジョブ（CI・Release）では、これに加えて Rust ツールチェーンに同梱される LLD (`rust-lld.exe`) をリンクに使用します。ローカルの Windows ビルドでは既定のリンカーを維持しており、NSIS と Tauri Updater の署名フローは従来どおりです。

Windows のローカルビルドでも LLD を試す場合は PowerShell で次のように指定できます（同梱バイナリがあることを確認してください）。

```powershell
$lld = Join-Path (rustc --print sysroot).Trim() 'lib\rustlib\x86_64-pc-windows-msvc\bin\rust-lld.exe'
if (-not (Test-Path -LiteralPath $lld)) { throw "rust-lld.exe not found: $lld" }
$env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER = $lld
npm run tauri build
```

この設定は現在の PowerShell セッションにだけ適用されます。元のリンカーに戻す場合は `Remove-Item Env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER` を実行してください。
異なるリンカーやコンパイル設定は Cargo のキャッシュを一部再構築するため、初回ビルドでは速度差が見えにくい場合があります。
変更前後の比較は同じ条件で複数回実行してください。

## 開発実行と画面見本

`npm run tauri dev` と `npm run tauri build` は、追加設定なしで **LibManor**（`app.libmanor.desktop`）を選びます。旧版・中継版・Preview の指定は[ビルドの分離](libmanor-implementation.md#ビルドの分離)を参照してください。

- 開発版は通常、インストール版と同じ保存データを使います。単一起動の制御で既存の窓が前面に出ることがあるので、起動ログに出た実行ファイルと対象のプロセス、画面の製品名を照合してください。版番号は旧版構成でも同じです。
- 既存の DB に触れずに画面を確認するときは、開発版の起動時だけ環境変数 `VRCLIBMAN_DEV_DATA_DIR` に空の一時ディレクトリの絶対パスを指定できます。単一起動の制御と初回移行をスキップし、手動導入用の `browser-extension` もこの一時ディレクトリ内に分離します。連携ポートやダウンロード先は共有するため、連携の検証時は他の版を終了してください。
- `npm run dev` はブラウザ用の見本データを表示します。Rust の分類規則と実ファイル操作は動きません。`src/preview/api.ts` の見本実装は、Rust の変更に自動では追従しません。
- JSON 読み込み後の自動分類はデスクトップで初期オン、ブラウザ見本で初期オフです。見本の表示だけで、配布版の初期値や動作を判断しないでください。
- 通常の開発ビルドは、更新用公開鍵を渡さなければアプリ内更新が無効です。設定方法は [配布とアプリ内更新](updater.md) にあります。

右パネルのページ表示を変更したときは、Linux の `webkit2gtk-driver`、`xvfb`、`xauth` を導入して次も実行します。

```sh
xvfb-run -a -s '-screen 0 2000x1200x24' npm run test:browser-layout
```

見本の API と実際のアプリ画面を使い、WebKit の実レイアウトで表示域の高さ・幅、全面表示、サイズ変更、タブ切替を確認します。DOM の矩形を固定する単体テストでは検出できない高さの縮みを検出します。Windows のネイティブ WebView の埋め込み・分離の実機確認とは別の検証です。CI の Linux ジョブでも実行します。

右パネルのタブ列のクリックやドラッグを変更したときは、Chrome（または Chromium）を入れて次も実行します。`CHROME_PATH` で実行ファイルを指定できます。

```sh
npm run test:tab-click
```

ヘッドレスの Chromium に実際のポインター入力を送り、固定タブとページタブのクリック切替、閾値未満の揺れ、ドラッグ後のクリックを確認します。WebView2 と同じエンジンのクリックの宛先を検証します。

拡張の BOOTH 上の表示やポップアップを変更したときは、同じく Chrome で次も実行します。

```sh
npm run test:extension-ui
```

## 画面の読み込みの計測

サイドバーから画面を開くと、各画面が Rust のコマンドで一覧や件数を読みます。この読み込みの時間は、合成したライブラリで測れます（`src-tauri/src/nav_bench.rs`、ふだんの `cargo test` では走りません）。

```sh
cargo test --release --manifest-path src-tauri/Cargo.toml --lib navigation_timing -- --ignored --nocapture
```

- 同梱の辞書が入った新しい一時 DB に、架空の商品・対応アバター・バリエーション・ファイル・購入履歴を入れます。乱数の種は商品数だけで決まるので、同じ商品数なら毎回同じ中身です。
- `NAV_BENCH_SIZES` で商品数（既定 `300,1000,2000`）を変えられます。`NAV_BENCH_PLAIN=1` を付けると、アセット更新の対象なしの組も測ります（既定は全商品を対象にした組だけ）。`NAV_BENCH_RUNS` は各計測の回数で、中央値を出します。
- `NAV_BENCH_DUMP=<フォルダ>` を付けると、各コマンドの出力 JSON を書き出します。一時フォルダのパスは `<tmp>` に置き換わるので、変更の前後で書き出して突き合わせれば、表示する内容が変わっていないことを確かめられます。
- 件数と商品の選択肢は SQL で読み、スナップショットから作った結果と一致することをこの計測の中でも確かめます。
- 合成データで測った時間は、実際のライブラリや Windows の WebView2 での体感とは別です。`[profile.release]` は全プラットフォーム共通で `codegen-units = 16`・`lto = "thin"` になっているため、上のコマンドそのまま配布版と同じ最適化設定で測れます。

## macOSのネイティブ配置テスト

MacのWKWebViewは、通常のタイトルバーでもDOMの原点と親NSViewの原点が異なります。右パネルの配置を変えたら、次も実行します（RustとSwiftが必要です）。

```sh
native_case="$(mktemp -d)"
rustc test/fixtures/macos-panel-frame.rs -o "$native_case/macos-panel-frame"
swift test/macos-browser-panel-layout.swift "$native_case/macos-panel-frame"
rm -rf "$native_case"
```

本体と同じRustの座標変換を使い、実際のAppKit/WKWebViewにマウス入力を送ります。修正前の配置ではブックマークボタンがページに隠れて押せなくなることと、修正後はブックマークとページの両方を操作できることを確認します。サイズ変更と別ウィンドウへの移動・復帰も対象です。ログインやネットワーク、アプリのDBは使いません。CIの `native macOS browser panel` ジョブでも実行します。

## 構成と保存先

フロントエンドは React / TypeScript、デスクトップ部分は Tauri v2 / Rust です。インポート、正規化、ファイル照合、名前解決、分類結果の保存、SQLite を Rust が担当します。

商品・分類・対応表・設定・ブックマーク・購入履歴はアプリデータ内の `library.sqlite` に保存します。[BOOTH アカウントごとの所有情報](builtin-browser.md#複数-booth-アカウントとタブなし巡回db-版-19) も同じ DB を使います。[マイセット](asset-sets.md) は `settings` 内の `asset-set.v1:*` に保存します。管理画像は `thumbs`、`previews`、`hero_images`（セットの表紙は `hero_images/sets`）、`project_thumbs` に分かれます。

以下は LibManor の保存先です。旧版の VRCLibMan と LibManor Preview は別のアプリ ID を使います。[保存先の一覧](../how-to-use.md#データの保存とバックアップ) と [ビルドの分け方・移行時の照合](libmanor-implementation.md) を確認してください。

| データ | Windows | macOS |
| --- | --- | --- |
| アプリデータ | `%APPDATA%\app.libmanor.desktop` | `~/Library/Application Support/app.libmanor.desktop` |
| メイン WebView | `%LOCALAPPDATA%\app.libmanor.desktop\EBWebView` | OS の WebKit データストア |

内蔵ブラウザのログイン状態はメイン画面と分離します。Mac は専用の `data_store_identifier` を使います。アンインストールでアプリデータは削除しません。

## 通信と受信口

### 拡張からの商品情報

拡張は開いた商品ページと購入ライブラリを読み、`vrclibman.booth-export` version 1 の商品 JSON をアプリへ渡します。長い読み込みはサービスワーカーではなく offscreen 文書（`extension/offscreen.js` と `extension/walker.js`）で動きます。サービスワーカーには DOM が無く、ポップアップは閉じると止まるためです。

LibManor は `npm run stage:libmanor` で `extension/` から生成した `dist-artifacts/bundled-extension/` を同梱します。`extension_package.rs` は「拡張機能を用意する」でアプリのローカルデータの `browser-extension` に初回展開します。起動時は展開済みの古い版だけを更新します。`tauri dev` でもこの生成先を参照します。`manifest.json` の `key` で拡張の ID を固定しているので、同梱版と手動 ZIP は同じ ID です。

公開商品ページの説明が短い場合は、Cookie を付けない公開 HTML / JSON で補います。BOOTH のカテゴリとタグは商品ページの HTML では空の欄として返り、ページのスクリプトが埋めるので、カテゴリの無い商品は公開 JSON から読みます。HTML が 401 / 403 の場合は JSON へフォールバックしません。

BOOTH へのアクセス速度は「通常（推奨）」（既定、1000ms）と「高速」（750ms）の 2 段階から選び、旧設定の 500ms・250ms や未設定・未知の値は 1000ms へ移行します。設定画面・変更通知・購入履歴の案内には具体的な秒数を表示しません。ページも説明の補完も並列にしません。429 / 503 は Retry-After を尊重して最大 1 回再試行し、指定待機が 60 秒を超えるときは停止します。公開商品情報の取得には別途 3 秒以上の待機時間を維持します。

アプリは `127.0.0.1:17321` だけで待ち受けます。拡張の Origin は `chrome-extension://` と a〜p の小文字 32 文字で検証します。最初の認証成功で Origin を固定し、以後は固定先と次の公式 ID だけを通します。

| 配布経路 | ID | 更新 |
| --- | --- | --- |
| Chrome Web Store（Chrome / Edge） | `gngehcinnoepbclfdenmnicbdbhpchol` | ブラウザに任せます |
| 同梱版と手動 ZIP | `ljogdbanapchdibbojckfaifjceffigj` | 同梱フォルダは本体で更新し、別の ZIP は手動で更新します |

公式 ID でも `POST /pair` は Bearer 認証が必要です。拡張は現在のコードを 128 ビットの接続鍵に交換し、以降は `/extension/hello` で受信口の証明を確かめた後、鍵を Bearer に使います。古い拡張のコード認証と試行回数の制限も維持します。Web ページの Origin は認証情報が合っても拒否します。コードの作り直しは固定と接続鍵を無効にします。

配布経路は `local_import.rs` の `extension_source` で完全一致を調べます。ストア ID の正本は [chromeWebStoreId.txt](../src/chromeWebStoreId.txt) で、本体 UI のリンクと Rust が共有します。認証後に最後の経路・版・日時を設定に記録し、最初の固定先は変えません。経路不明なら版だけを表示します。ID は署名の証明やブラウザ判定には使えません。手動版以外には `/health` の `extension` を null で返します。拡張側でも manifest の key と development の両方を確認します。

ストア版が本体より古いときだけ ⓘ で、拡張の変更時にだけ更新すること、審査と自動更新について説明します。本体からストアへの問い合わせは行いません。版の差だけで接続を止めません。新しい公式経路を増やす際は公開 ID とリンクを確認し、経路・更新方法と両方向の移行テストを追加します。詳細は[接続と再送](communication-recovery.md#ブラウザ拡張とアプリの接続)と[ストアへの自動提出](chrome-web-store/automation.md)にあります。

受信する内容は到達確認、商品 JSON、インポート済み商品 ID と表示中商品の状態の照会、自動整理設定の読み書き、ダウンロード完了通知、購入履歴（`/purchases/state`・`list`・`pending`・`detail`・`finish`）と購入完了（`/purchases/checkout`）です。購入履歴と購入完了は `extension_purchases.rs` が内蔵ブラウザと同じ `purchase_walk::parse_*` で確かめてから保存します。ライブラリ・ギフト・無料ダウンロードを最後まで読めた送信だけが `complete: true` を持ち、ファイル一覧の比較に使われます。完了通知には保存パス・商品 ID・ファイル情報を含みます。拡張はパスワードや Cookie をアプリへ送りません。

拡張の画面、ページ表示、明示的な1件取得、通知の再送は [拡張の仕様](browser-extension.md) を参照してください。`POST /product-status` は同じOrigin固定・Bearer認証の下で100件までのIDだけを受け、保存記録のあるファイルの BOOTH ファイル ID（`savedFiles`）も返します。DB移行は不要です。BOOTHのファイル取得をブラウザに任せ、Cookieをアプリへ送らない構成です。

サイドパネルのライブラリは `POST /library/avatars`・`/library/items`・`/library/thumb`・`/library/product`（`extension_library.rs`）で、同じ Origin 固定と接続鍵（古い拡張はペアリングコード）の Bearer 認証を通します。商品 ID・商品名・ショップ・印・アバター名・注文番号・日時とサムネイル（手元に保存済みの画像を返し、未保存の商品はアプリが BOOTH の画像サーバーから Cookie なしで取得・保存して返す。拡張自体は BOOTH 画像サーバーと通信しない）を返し、パス・説明・URL・金額は返しません。一覧の並べ方は `view::panel_*` がアプリの画面と同じ規則で決めます。`POST /library/open` は「アプリで開く」で、商品 ID を 1 つ受け、メイン画面をその商品の場所へ移して窓を前に出します。行き先は `AppState.extension_route` に置き、画面が `take_extension_route` で 1 回だけ受け取ります（常駐中で窓が無いときは、作り直した画面が起動時に受け取ります）。

`/library/avatars` は各アバターの所持状態 `owned` と、所持アバターの「対応アイテム」に含まれる商品 ID を重複なくまとめた `compatibleAssetIds` を返します。`view::panel_library` がアバター別の件数を求めるときに集計し、拡張は選択範囲内で検索語と組み合わせます。旧版アプリからこの一覧が返らない場合、所持に関する両方のスイッチを隠します。

#### 拡張の振り分け・保存領域・通知の内部仕様

- **記録が無いダウンロードのフォールバック振り分け**: 通常はクリック記録で対象商品を特定しますが、記録が無い場合は「ダウンロードが BOOTH（`https://booth.pm/downloadables/<番号>` 等）から開始されている」かつ「開始 URL・転送先 URL・リンク元の BOOTH ページのいずれかのパス（`?` 以降を除く）に商品 ID がある」両条件を満たすときだけ `Downloads/VRCLibMan/<商品ID>/` へ振り分けます。別サーバーへのリダイレクトでリンク元がオリジンのみになる場合は転送先 URL に商品 ID があるときだけ対象にします。
- **ダウンロード起点の分類と起動 URL**: ダウンロードリンク押下時、起動用 URL（`libmanor://import`、旧版は `vrclibman://import`）には商品本文・パス・ペアリングコードを入れません。商品情報は Origin 固定＋Bearer 認証の `POST /import-download` へ 1 件だけ送り、起動待ちでは `/health` のみ確認し、応答不明時に自動再送はしません。
- **拡張の保存領域と受信キャッシュ**: 取得追跡中の商品情報・ファイル ID・バリエーション、未送信通知（保存パス含む）、購入完了の注文番号（最近 200 件）、最近の取り込み件数（20 件）、サイドパネルで最後に選んだ表示範囲・所持アバターと対応商品の絞り込み設定を `chrome.storage.local`（`TRUSTED_CONTEXTS`）に保存します。接続先の異なる通知は接続鍵由来の印（`key:` と SHA-256 の先頭 32 文字。鍵本体は接続用に local に保存し、通知には含めない）で見分け、再発行などで接続先が変わった通知は保留します。読み込み進捗やページから読んだ一時メモはブラウザ終了で消える `chrome.storage.session` に置き、サイドパネルの一覧と画像は保存しません。アプリ側は受信記録および回収済みファイルの移動対応をそれぞれ最近 2000 件保持し、重複通知や競合を防ぎます。
- **アプリが前面にないときの OS 通知（`src-tauri/src/arrival_notice.rs`）**: ウィンドウがどれも前面にない間に届いたファイル追加（R-18 は商品名を出さず件数のみ）・商品情報追加/更新・分類待ち到着を 2.5 秒まとめて 1 通の OS 通知で知らせます（通知には保存パス・説明・ペアリングコードを含めません）。Windows は `windows` crate で `activationType="protocol"`（`vrclibman://open`）のトーストを直接出し、アクションセンターや終了後からも開けるようにしています（スタートメニューに `app.libmanor.desktop`（旧版は `app.vrclibman.desktop`）を持つインストール版のみアプリ名とアイコンが表示されます）。macOS / Linux は通知プラグインのクリック通知でウィンドウを開きます。

### 内蔵ブラウザとファイル取得

内蔵ブラウザはメイン画面とは別の WebView データストアでログイン状態を保持します。Windows / Linux はアプリのローカルデータディレクトリ配下の `booth-browser` を `data_directory` に指定し、macOS は固定の `BOOTH_DATA_STORE_ID` を `data_store_identifier` に指定します。Cookie の永続化と保存時の保護は OS・WebView の実装に依存し、アプリ独自の暗号化や OS 資格情報ストアへの Cookie の保存は行いません。専用データストアへの分離は、同じ OS ユーザー権限で動く別のプログラムからのアクセスを防ぐ保証ではありません。商品情報の読み込みには拡張と同じ解析を使い、一般サイトの DOM はインポートしません。

設定の既定値は拡張機能です。初回セットアップと設定画面では「拡張機能（推奨）」を先頭かつ初期選択にして表示し、初回の選択確定は本人が行います。「内蔵ブラウザ（代替手段）」「両方（上級者向け）」も選択でき、既存ユーザーが選択済みの読み込み方法は変更しません。Windows / macOS / Linux では右パネルのページタブと複数の別ウィンドウを併用できます。ページタブは終了時に閉じ、ブックマークは保存します。

取得した商品の自動登録は既定オンです。本人が開いた対応する購入完了ページと、本人がクリックしたダウンロードの保存完了から商品を登録します。ファイルは一意な `Downloads/VRCLibMan-*` へ保存し、商品・バリエーションを一意に特定できたものだけ結び付けます。自動整理オンなら既存のステージング検査を通してライブラリへ移し、オフなら保存先に置いたまま登録します。初回の分類先は利用者が確認し、保留した分類待ちは再起動後も残します。Esc と「後回しにする」は今出ている分だけの後回しで、新しい未分類が届くと確認を開き直します。

選んだ 1 件のファイルの取得では、WebView から最初の BOOTH ダウンロード URL 用 Cookie を読み、Rust の HTTP クライアントが取得します。通常のダウンロードでブラウザを移動する処理ではありません。Cookie は最初の要求だけに付け、リダイレクト先が BOOTH 内であっても引き継がず、ログへも書きません。ログインが必要な場合はブラウザを開いて案内します。年齢確認は自動通過しません。

自動整理は `Downloads/VRCLibMan/<商品ID>/` 直下の対象ファイルを検査し、指定ライブラリへ移します。別の場所、別の商品 ID、サブフォルダ、`..`、シンボリックリンクは受け付けません。起動時には残ったファイルを 1 回確認し、安全に特定できるものだけを移します。

### 分類と画像

分類は端末内の規則だけで行い、商品情報を外部へ送りません。BOOTH のカテゴリとタグで決まらない商品はタイトルと説明文のキーワードで分類し、対応アバターは説明文の対応欄、タイトル、ダウンロードファイルとバリエーションの名前から決めます。規則の詳細は [AGENTS.md](../AGENTS.md) の「分類の契約」にあります。

サムネイルは HTTPS の `pximg.net` / `booth.pm` に制限し、`Referer: https://booth.pm/` を付けます。pximg は `/c/150x150/` に書き換え、4MB まで取得します。

### 使い方ガイドの画像

`docs/images/how-to-use/` の画像は、`npm run dev` の見本データをライトテーマで撮ります。画面全体は 1440×1000、狭い窓の例は 960×720 にし、部分の画像は該当する節やダイアログの範囲で切り抜きます。URL に `?browser=1` を付けると初回セットアップを飛ばし、内蔵ブラウザを使う状態で始まります。`?browser=1&empty=1` を付けると商品 0 件の初回インポート画面（2 ステップガイド）になります。初回セットアップの画像だけは `?browser=1` を付けずに撮ります。画面を変えたときは、該当する画像も撮り直してください。

詳細な変更規則とソースの地図は [AGENTS.md](../AGENTS.md)、過去の確認範囲は [検証記録](verification.md) にあります。

## Chrome Web Store 版の更新

[公開ページ](https://chromewebstore.google.com/detail/libmanor/gngehcinnoepbclfdenmnicbdbhpchol)の更新用 ZIP は `npm run build:extension:cws` で専用の場所に生成します。[検証と手動提出の手順](chrome-web-store/README.md) を参照してください。
