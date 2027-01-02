# 配布とアプリ内更新

## Windows 試用版で通常版を確認する

Classic 211 以降は、初回画面の「通常版を確認」または「設定」→「アプリ情報」→「通常版のインストール状況」で、現在の Windows ユーザーの登録を調べられます。GitHub 版はインストールの登録と実行ファイルの製品情報、Microsoft Store 版はパッケージの登録を確認します。「登録なし」でも過去のデータが残っていることがあります。登録内容が不明な場合や両方が登録されている場合は、Windows の設定で確認してください。

- **Microsoft Store 版**では、元の版の「設定」→「アプリ情報」で引き継ぎ用 ZIP を作ります。初回画面で「引き継ぎ用 ZIP から復元」を選んでください。試用版のライブラリをすでに作った場合は「引き継ぎ用 ZIP と比較…」から件数だけを比較できます。
- **GitHub 版**の保存先は「2.x をコピーして試す」で確認します。コピー元をトレイからも終了してください。準備後は「別の版と登録件数を比較」で「LibManor 2.x」を選ぶと、試用版に比べて何件多いか、または少ないかを確認できます。再確認に失敗した場合は前回の数字を消します。

「Microsoft Store で開く」「GitHub で更新内容を見る」は該当する通常版を確認できたときに表示します。ボタンを押すと登録状況を読み直し、変更がなければ Store の製品ページまたはブラウザーでリリース一覧を開きます。試用版への更新の適用や通常版の起動は行いません。

## Windows 試用版のローカル更新

Classic 224 から、サイドバーの「Classic 224 の変更点」など、版番号の付いたお知らせを押すと、見つかった試用版の変更点、改変履歴の有無、確認したフォルダーと時刻が開きます。変更点が掲載されていない場合はその旨を表示します。「あとで」または Esc で元の作業に戻れます。「切り替え手順を見る」を押すと設定の「アプリ情報」に移動します。確認に失敗した場合はお知らせから直接「アプリ情報」を開けます。

Classic 211 から、フォルダーを手動で指定すると、次の確認が完了するか試用版を終了するまで「指定先を再確認」が使えます。失敗後も同じ場所を確認できます。同じ親フォルダーで最新候補を検査できない場合は Classic 番号と理由を表示し、それより古い候補に切り替えません。

Windows 試用版 Classic 182 から、「設定」→「アプリ情報」→「アプリの更新」の「更新を確認」で、起動中のフォルダーと同じ親フォルダーにある新しい試用版を探せます。対象は同じ製品バージョンで `LibManor-2.3.0-WinUI-Classic-182-x64` のように命名したフォルダーです。現在より大きい Classic 番号のうち最大のものを読み、記録とフォルダー名が一致しない場合は確認を止めます。別の場所や名前、別の製品バージョンの場合は「フォルダーを指定…」から確認します。「見つかりませんでした」は PC 内のこの範囲に限った結果です。通常版の更新先への通信は行いません。

Classic 185 以降は「起動時にアップデートを確認」が既定でオンです。ライブラリを開いた後に 1 回だけ、上記の範囲で PC 内を確認します。オフにすると手動で確認できます。新しい試用版が見つかると、サイドバーの接続欄の上にお知らせが出ます。開くと版番号・保存場所・切り替え手順を確認できます。「×」でその製品バージョンと Classic 番号の組み合わせだけを非表示にします。再表示するには「アプリの更新」で「この版のお知らせを再表示」を押します。ファイルをダウンロードしたり別のアプリを起動したりすることはありません。

Classic 185 から更新内容を `scripts/uno/trial-notes.json` で管理します。試用版自身は DLL 内に埋め込んだ記録を使い、別フォルダーの候補には `trial-build.json` の該当版の説明をプレーンテキストで表示します。説明は未署名です。記録がない版には別の版の説明を流用しません。

`scripts/uno/publish.mjs --classic N` で Release ホストを使い、発行物の検査に合格すると `trial-build.json` が作成されます。対象は Windows x64 の試用版のみです。アプリでの照合は本体、DLL、ホスト、実行時設定、依存関係、同梱物の通知文書、ブラウザ拡張と Unity 拡張の各マニフェストの SHA-256 を比較します。改変履歴付きの場合は Git のマニフェストも比較します。動作確認版、Debug ホスト、番号未指定、記録のない旧ビルドは更新候補として確認できません。

**試用版は未署名です。** この記録は主要ファイルの混在や破損を見つけるためのものです。配布元の真正性や全ファイルの完全性は保証しません。候補は起動・インストールしません。自分で作成したものだけを使い、手動で切り替えてください。「更新内容と切り替え手順」を開くと、ログイン時起動と同梱拡張からの起動先を読み取ります。「起動先を再確認」でも設定は変わりません。

Windows 試用版 Classic 179 では「設定」→「アプリ情報」→「別の版と登録件数を比較」で、現在の試用版と選んだライブラリの登録アセット、所持アバター、マイセット、注文の件数を確認できます。「引き継ぎ用 ZIP を検査…」でも試用版と ZIP の件数を並べます。件数が同じでも中身の一致は保証できません。削除や上書きは行いません。ZIP の復元後は同じ画面の「引き継ぎ用 ZIP を復元した後の確認」から、保存先や接続の設定を開けます。

Windows の WinUI 3 試用版では、設定の「アプリ情報」→「アプリの更新」で、同梱した変更点と手動で切り替える手順を確認できます。Classic 169 で追加しました。引き継ぎ設定へのリンクは設定項目を開くだけです。試用版は以下の通常版向け更新先に接続せず、更新の取得・自動適用は行いません。

LibManor のアプリ内更新と、旧版の VRCLibMan と共通の配布手順について説明します。改名用の中継版と LibManor のビルド条件、更新情報の固定、引き継ぎの検証状況は [LibManor への移行実装](libmanor-implementation.md) を参照してください。

配布担当向けの手順と更新の技術仕様です。利用者の更新操作は [使い方ガイド](../how-to-use.md#対応表とバージョン)、ビルド環境は [開発ガイド](development.md) を参照してください。

## 配布チャンネル

同じコミットから GitHub 版（`github`）と Microsoft Store 版（`msstore`）を作る。アプリ・ブラウザ拡張・Unity パッケージの版は同じ数字のままにし、設定画面では配布元を別に表示する。例えばアプリ 2.2.0 の MSIX は 2.2.0.0。Store 用の第 4 区分は 0 に固定し、次に提出する版は先頭 3 区分のいずれかを上げる。

GitHub 版と Store 版はブラウザ拡張と Unity エディタ拡張の展開先を分ける。公開時期がずれても、起動時や設定変更時に展開済みの新版を古い同梱版で上書きしない。Unity は展開先の版を設定画面に表示し、同じ版ならファイルの差分を修復する。ブラウザ拡張の「用意し直す」は、起動中のアプリの同梱版に手動で置き換える操作。巻き戻しを防ぐには、古い側のアプリにもこの処理が必要になる。

### Microsoft Store 版の作成（Windows 11 x64）

通常のビルド環境と Windows SDK の MakeAppx.exe を用意する。`npm ci` の後、[Partner Center の製品 ID 情報](https://learn.microsoft.com/en-us/windows/apps/publish/store-readiness-checklist)を次の環境変数に設定して `npm run build:msstore` を実行する。

| 環境変数 | 値 |
| --- | --- |
| `MSSTORE_IDENTITY_NAME` | Package/Identity/Name |
| `MSSTORE_PUBLISHER` | Package/Identity/Publisher（`CN=` を含む） |
| `MSSTORE_PUBLISHER_DISPLAY_NAME` | Package/Properties/PublisherDisplayName |
| `MSSTORE_PRODUCT_ID` | Microsoft Store の製品 ID。更新ボタンのリンク先 |

出力は `dist-artifacts/msstore/LibManor-<版>-msstore-x64.msix`。署名は Store が行う。制限付き機能はデスクトップアプリ用の `runFullTrust` のみ。仮想化を除外しない。提出スクリプトもパッケージ内の manifest を確認する。

Windows 版は同じユーザーでどちらか一方だけを使う。GitHub 版は従来の Roaming / Local を維持する。Store 版は `ApplicationData.Current.LocalFolder\Library` にライブラリ、画像、連携用ファイルを置き、専用の LocalCacheFolder にブラウザ、Unity 索引、取り出し用キャッシュを置く。Store 版は旧版からの自動コピーや GitHub 版のダウンロード保留分の起動時整理を行わない。

GitHub Actions の release では、`LIBMANOR_CHANNEL=libmanor` と上の 4 項目をリポジトリ変数に登録する。MSIX はワークフローの成果物に保存し、GitHub の更新フィードには載せない。既定では提出も公開も手動。[Microsoft Store への自動提出](msstore.md)を有効にすると、正式タグのビルド後に審査まで進め、公開は Partner Center で手動で行う。release の「Run workflow」は常に提出しない。

Store 版のビルドでは Tauri 設定に `libmanor-store` を埋め込み、GitHub 更新設定を取り除く。更新と自動起動のプラグインを登録せず、手動更新要求も拒否する。自動起動には Windows の StartupTask、MCP 登録には `%LOCALAPPDATA%\Microsoft\WindowsApps\LibManor.exe` を使用する。実行エイリアスを無効にするとエージェントは起動できない。

### GitHub 版と Store 版を切り替える

> [Windows 試用版 Classic 138](uno-migration.md#classic-138-で確認できる操作) でも、形式 v1 の引き継ぎ用 ZIP を設定画面で作成・検査し、初回のみ試用版の保存先へ復元できる。購入履歴やアカウント情報は暗号化されないため、本人だけが使う同期対象外のローカルフォルダーに保管する。試用のために通常版をアンインストールする必要はない。次の切り替え手順は通常配布版を対象とする。

当面は両方の配布と更新を続ける予定で、切り替えは任意。同じ版の通常更新に ZIP は不要。利用者向けには[配布版の選び方](../README.md#対応環境)と[切り替え手順](../how-to-use.md#配布版を切り替える)を案内する。

1. 元の版で作業を保存し、「設定 → アプリ情報 → 引き継ぎ用 ZIP を作る」から専用画面に再起動する。本人専用の同期しないフォルダに退避し、復元検査の成功を確認する。ZIP は暗号化されない。切替先が形式 v1 対応であることを確認する。
2. 素材と Unity プロジェクトの本体、GitHub 版の改変履歴は別途保全する。トレイからも完全に終了し、Windows の「インストールされているアプリ」で手動で削除する。GitHub 版のアプリデータ削除は選ばない。Store 版のリセット・アンインストールでは内部データを失う。
3. 移行先だけをインストールし、初回画面で自分の ZIP を読み込む。新しく始める場合は ZIP 不要。既存 DB があると従来のライブラリが開く。既存先への上書きや統合には対応しない。旧 VRCLibMan・Preview の引き継ぎがある場合は従来の案内が優先される。
4. 件数を確認した後に続行する。素材フォルダと Unity プロジェクトを再指定し、BOOTH に再ログインする。ブラウザ拡張は再ペアリング、Unity エディタ拡張と MCP は接続先を再登録する。ログイン起動や URL の関連付けも確認する。

両方がある場合は通常起動せず、表示中の版とその登録件数を示す。もう一方を確認するには「比較用に件数を残す」を選び、終了して 15 分以内にもう一方の版を開く。一覧は保存先を選ぶ目安で、件数だけで削除を判断しない。未対応の古い版が残る場合は先に未使用側を外す。

### GitHub 版のアプリ内更新

Windows x64 の NSIS 配布版、Apple Silicon Mac の .app が対象です。LibManor の「設定 → アプリ情報」にある「起動時にアップデートを確認」は既定でオンです。オンの場合、起動時に GitHub へ1回だけ問い合わせます。

旧版では初期値と手動で選んだオフの区別がつかないため、LibManor で操作記録のないオフを一度だけオンに移行し、画面上部に「オフに戻す」ボタン付きの通知を出します。移行した起動時も更新を確認します。以後はスイッチや通知から選んだ設定を保持します。新規のライブラリと既にオンのライブラリには通知しません。旧版・中継版・Preview の起動時には移行しません。

「アプリの更新」から手動でも確認できます。ダウンロードと再起動は利用者の操作で行います。サイドバーにも更新の進捗を表示します。画面を移動・閉じても、起動中のプロセス内に更新状態を保持します。アプリ自体を終了した場合は、再度確認・ダウンロードが必要です。

サイドバーの更新通知を押すと、折りたたみ時も変更点のダイアログが開きます。更新確認で受け取った本文の「## v<版> の変更」節を表示し、該当する見出しがなければ全文を表示します。見出しと箇条書きだけを整え、HTML としては解釈しません。表示のための追加通信は行いません。

ダイアログから直接「更新をダウンロード」→「再起動して更新」と進めます。設定画面と進捗・エラー・再試行・再起動前の確認と保存を共有します。「あとで」は通知を残してダイアログを閉じます。ダウンロード中は「閉じて続ける」で元の画面に戻り、サイドバーから進捗を再表示できます。ダウンロードが完了しても自動では再起動しません。

LibManor の更新先は `https://github.com/KeisXR/LibManor/releases/latest/download/libmanor-latest.json` です。旧版の VRCLibMan は `https://github.com/KeisXR/VRCLibMan/releases/latest/download/latest.json` を使います。アプリ内更新は公開リポジトリから認証なしで取得する配布方式を前提にします。GitHub のトークンをアプリへ埋め込まないでください。

## 配布を始める前の設定

更新の署名鍵は、Windows / Apple のコード署名とは別です。コード署名・公証がない現在の配布方式でも、更新ファイルの改ざんは検証できます。

1. 開発者の端末で、リポジトリの外に署名鍵を一度だけ生成します。CLI が求めるパスワードを設定してください。鍵とパスワードを安全な別の場所にも保管してください。

   ```sh
   npx tauri signer generate --write-keys /安全な保存先/vrclibman-updater.key
   ```

2. GitHub の Environment `release-signing` を作り、利用できる ref を絞ってから署名情報を登録します。

   1. Settings → Environments → `release-signing` を開き（一度も動かしていなければ作り）、「Deployment branches and tags」を「Selected branches and tags」にして、ブランチ `main` とタグ `v*` を足します。
   2. 2 つの秘密情報は `release-signing` の Environment Secret、公開鍵は Settings → Secrets and variables → Actions の Variable として登録します。

   | 種類 | 名前 | 内容 |
   | --- | --- | --- |
   | Environment Secret | `TAURI_SIGNING_PRIVATE_KEY` | `.key` ファイルの内容 |
   | Environment Secret | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 生成時のパスワード |
   | Variable | `TAURI_UPDATER_PUBLIC_KEY` | `.key.pub` ファイルの内容 |

   Secrets を操作できる GitHub CLI で登録する場合は、値をコマンド行へ貼らずに渡します。

   ```sh
   gh secret set TAURI_SIGNING_PRIVATE_KEY --env release-signing --repo KeisXR/VRCLibMan < /安全な保存先/vrclibman-updater.key
   gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --env release-signing --repo KeisXR/VRCLibMan
   gh variable set TAURI_UPDATER_PUBLIC_KEY --repo KeisXR/VRCLibMan < /安全な保存先/vrclibman-updater.key.pub
   ```

   3. リポジトリの Secret に同名の 2 項目がないことを確認し、残っていれば消します。残っていると、Environment を通らないワークフローからも読めます。

   秘密鍵を読むジョブ（`verify` と `build`）は `release-signing` で動きます。release ワークフローは「Run workflow」で選んだ ref が `main` でなければ、これらのジョブへ入る前に停止します。Environment 側でも main と `v*` タグだけに絞り、ワークフローの変更や別のワークフローに対する多層防御にします。

   Environment の設定後も、「Run workflow」では必ずブランチ `main` を選びます。main 以外のブランチやタグを選んだ手動実行は、`verify` と `build` を開始しません。

3. release ワークフローを「Run workflow」で試します。ブランチは `main` を選びます。Artifacts の `updater-windows-x64` / `updater-macos-aarch64` に更新ファイル・`.sig`・検証用の公開鍵を保存します。タグも Release も作りません。
4. 次の「版を公開する」に従って、署名付きの配布物を作ります。

署名設定がない、または鍵が一致しない場合はリリースを失敗させます。公開済み Release の上書きはしません。公開鍵は CI の追加設定を通してアプリへ埋め込み、秘密鍵は署名工程だけに渡します。開発ビルド・通常の `cargo build` は、公開鍵を渡さなければアプリ内更新を無効として表示します。

配布ファイルのビルドが成功し、更新情報だけを再生成したい場合は、Actions の `finalize updater manifest` を手動実行し、既存のタグ（例: `v0.1.8`）を指定します。main に含まれるタグの下書きだけが対象です。対象タグの生成スクリプトで必要な配布ファイルと署名を確認して `latest.json` を載せ直し、配布ファイルの再ビルド・タグの変更・Release の公開は行いません。

既に配布したアプリは埋め込まれた公開鍵で将来の更新を検証します。鍵を紛失・変更すると従来のアプリから更新できなくなるため、毎回生成し直さないでください。更新ファイルの署名には版も含め、古い署名付きファイルに新しい版番号を付ける差し替えを拒否します。

## 版番号の決め方

アプリの版は `メジャー.マイナー.パッチ` で、変更の大きさで上げる位置を決めます。

- メジャー: 画面の構成や操作の流れなど、ユーザー体験に明確に手を入れる変更。
- マイナー: 一般的な機能の追加。
- パッチ: 不具合の修正と小さな調整。

1つの版に複数の種類が入るときは、いちばん大きいものに合わせます。同梱拡張の版はアプリの版と同じ番号にし、アプリと一緒に上げます。Chrome Web Store での公開は別の審査を経るため、本体と時期がずれる場合があります。手動版を展開済みの場合だけ、起動時にアプリのローカルデータの `browser-extension` を確認し、同梱版の方が新しければ更新します。そこから読み込んだ拡張は自分で読み込み直します。

## Windows 用の改変履歴を含む配布

- `LIBMANOR_CHANNEL=libmanor` の GitHub 版 Windows x64 ジョブだけが専用マニフェストで改変履歴を組み込みます。Cargo が [公開エンジン](https://github.com/KeisXR/libmanor-history-engine) を固定コミットで取得します。エンジン専用トークンは不要です。更新用の署名鍵は引き続き `release-signing` 環境で管理します。別ジョブの Store 版は標準の Cargo 定義を使い、履歴エンジンと Git は同梱しません。
- ビルドに失敗したら [手元のビルド手順](development.md) で確認します。履歴を抜いたインストーラーで代用しません。
- main で手動実行し、`updater-windows-x64` と `windows-git-sources` を確認します。手動実行時は署名鍵を渡さない Windows ランナーで新規導入と公開済み 2.2.0 への上書き導入を別々に試します。旧インストーラーは実行前に SHA-256 を照合します。導入後に本体、Unity 拡張とライセンスを確認し、システム Git を PATH から外して同梱 Git を起動します。アプリ内更新と既存ライブラリの確認は別途必要です。
- タグでは照合済みインストーラーと更新署名、`LibManor-git-sources.zip` を同じ下書きに添付します。以前のリリースのファイルは流用しません。公開前に Git と DLL の対応ソースの提供期間、履歴エンジンのソース入手先を確認します。
- 更新用の署名と Windows のコード署名は別です。現行の工程は Authenticode 署名を行いません。署名済み成果物での Git 未導入環境への導入、既存版からの更新、プロジェクト別の記録・撮影・比較・別フォルダ復元、再起動と無効化を確認します。移行や導入の中断、保存先の容量不足、強制終了と整理後の復旧は隔離コピーで試します。

### 履歴エンジンの対応ソースを確認する

`scripts/local-history/history.toml` と専用の `Cargo.lock` で公開リポジトリのコミットを固定します。2.2.1 は [c70ee0b](https://github.com/KeisXR/libmanor-history-engine/tree/c70ee0ba28dec967f3944568915287fba960e4ef) を使用します。公開履歴は独立しているため、`BUILD.txt` が示す元の開発リビジョンとは ID が異なります。配布物の `THIRD_PARTY_NOTICES.md` と `git/NOTICE.txt` のリンクを NSIS の展開検査で確認します。

公開内容を手元で照合するには `python scripts/local-history/engine-source.py <公開エンジンのチェックアウト先>` を実行します。コミット内の Rust ソース、テスト、Cargo の定義とロック、LICENSE、BUILD.txt だけがエンジン側の `target/release-review/` に出力されます。これは確認用です。利用者に案内するエンジンの公開ソースと、Release に添付する Git および DLL の対応ソースをそれぞれ確認してください。

## 版を公開する

1. アプリの版を `package.json`、`package-lock.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`scripts/local-history/Cargo.lock` で揃えて上げます。`extension/manifest.json` と Unity のエディタ拡張の `src-tauri/unity-package/app.vrclibman.unity/package.json` の版も同じ番号に上げます。`scripts/check-release-version.mjs` が 8 か所を照合します。拡張の版は数字だけなので、`-beta` などの接尾辞は付けません。
2. `.github/release-notes/<アプリ版>.md` にその版の利用者向け変更を記載し、main にマージします。版別ファイルがなければリリース本文の生成は失敗します。Store への自動提出を有効にしたときは、同じコミットに `.github/msstore-notes/<アプリ版>.txt` も含めます。
3. 同じ版を先に Store へ提出した場合は、[自動提出をオフにしていること](msstore.md)を確認します。main に含まれるコミットへ `v<版>` タグを付けて push します。`.github/workflows/release.yml` が下書き Release を作り、Windows NSIS、Apple Silicon dmg、ブラウザ拡張と Unity 拡張の ZIP、VPM 一覧を載せます。
4. 全2ターゲットのビルドと最後の `publish complete updater manifest` の成功後に、インストーラ、dmg、更新用 `.app.tar.gz`、対応する `.sig`、拡張の ZIP 2 件、`vpm.json`、`latest.json` と本文を確認します。`latest.json` には `windows-x86_64` と `darwin-aarch64` が必要です。
   - 本文の開始手順を実際の配布物で試し、そのビルドで利用できる機能だけを案内します。公開済みの 2.2.0 通常版には改変履歴がありません。履歴入りの Windows 通常版から案内し、初期状態ではオフであることとプロジェクト単位の開始操作を確認します。
5. 実施した確認の結果を記録し、下書きの「Publish release」で公開します。

タグとアプリの版が違う、版が揃っていない、タグのコミットが main に含まれない、同じタグの Release が公開済みの場合は、ビルド前に失敗します。「Run workflow」はタグも Release も作らない試しビルドで、成果物は Artifacts に保存します。

下書き Release の `browser_download_url` は `untagged-*` になる場合があるため、更新情報には公開後の `v<版>` の URL を生成します。更新情報だけの再生成は、上記の `finalize updater manifest` を使います。署名済みの配布ファイル、タグ、公開状態は変更しません。

## Unity エディタ拡張の VPM 配布

[VCC / ALCOM に登録する URL](../how-to-use.md#vpm-で導入する) は LibManor では `https://github.com/KeisXR/LibManor/releases/latest/download/vpm.json`、旧版と中継版では `https://github.com/KeisXR/VRCLibMan/releases/latest/download/vpm.json` です。リポジトリ ID `app.vrclibman.vpm` とパッケージ ID `app.vrclibman.unity` は共通です。旧 URL の転送を維持するため、GitHub で旧リポジトリ名を再利用しないでください。

LibManor の同梱版と VPM 版はどちらも `node scripts/stage-unity.mjs libmanor` で用意します。VPM 版は続けて `python scripts/build_vpm.py --product LibManor --repository KeisXR/LibManor --source dist-artifacts/libmanor-unity/app.vrclibman.unity --previous <前回のvpm.json>` を実行します。旧版と中継版は `--previous` 以外を省略できます。過去の版は新旧どちらの正規 URL も検証し、配布時の URL と SHA-256 を保持します。

タグのビルドでは、公開済みの正式版で最後に配布した `vpm.json` を読み、既存の版を残して今回の版を加えます。LibManor の初回も旧版の一覧が必要です。一覧が見つからない場合や取得失敗、不正な一覧、同じ版や古い版の追加では処理を止めます。下書きは順番に作り、前の版を公開してから次のタグを打ってください。「Run workflow」では今回の版だけを Artifacts の `vpm` に保存します。

公開前に、[VPM 一覧](https://vcc.docs.vrchat.com/vpm/repos/) の今回の版が `releases/download/v<版>/app.vrclibman.unity-<版>.zip` を指し、[一覧の zipSHA256](https://vcc.docs.vrchat.com/vpm/packages/) が ZIP の SHA-256 と一致することを確認します。公開後は登録用 URL から一覧を取得し、検証用プロジェクトで同じ版を追加できることを確認します。

手元での生成には Python 3.9 以降の標準ライブラリを使います。出力先は `dist-artifacts/vpm/` です。過去の版も含めるには生成時に `--previous <前回のvpm.json>` を付けます。

```sh
node scripts/check-release-version.mjs
python3 -B -m unittest discover -s test -p 'test_vpm.py'
python3 scripts/build_vpm.py
```

## 外部 Action の固定

`release.yml` と `finalize-updater.yml` のジョブは、更新の署名鍵または Release への書き込み権限を受け取ります。そこで動く Action は、GitHub 公式の `actions/*` も含め、タグやブランチではなく 40 桁のコミット SHA で指定します。`@v1` や `@stable` は持ち主が後から別の中身へ付け替えられ、付け替えられると次のリリースで署名鍵を読まれたり、配布ファイルを差し替えられたりするためです。checkout は Git の認証情報を後続ステップに残さないよう `persist-credentials: false` にします。`test/updater-release.test.mjs` が SHA 以外の指定と checkout の認証情報保持を失敗にします。

| Action | 指定するコミット |
| --- | --- |
| `actions/checkout` | リリースタグ（`v5.0.0` など）が指すコミット |
| `actions/setup-node` | リリースタグ（`v5.0.0` など）が指すコミット |
| `actions/upload-artifact` | リリースタグ（`v4.6.2` など）が指すコミット |
| `actions/download-artifact` | リリースタグ（`v4.3.0` など）が指すコミット |
| `tauri-apps/tauri-action` | リリースタグ（`v1.0.0` など）が指すコミット |
| `Swatinem/rust-cache` | リリースタグ（`v2.9.3` など）が指すコミット |
| `dtolnay/rust-toolchain` | `master` ブランチのコミット。`stable` ブランチのコミットは後で消えるので使わず、`with: toolchain: stable` を書く |

Dependabot の `github-actions` 更新は、固定したコミットと行末の版コメントを更新するレビュー対象の PR として受け取ります。手動で新しい版へ上げるときも、タグが指すコミットを調べて書き換え、行末のコメントの版を直します。注釈付きタグは `^{}` の付いた行がコミットです。

```sh
git ls-remote --tags https://github.com/tauri-apps/tauri-action 'v1*'
git ls-remote --tags https://github.com/Swatinem/rust-cache 'v2*'
git ls-remote https://github.com/dtolnay/rust-toolchain refs/heads/master
```

書き換えたら「Run workflow」の試しビルドで全ターゲットが通ることを確かめてから、タグを付けます。`ci.yml` は秘密情報を受け取らないので、この固定の対象にしていません。

## Linux について

Linux の環境維持・テスト・配布作業の負担が大きいため、GitHub Releases での Linux AppImage 配布およびアプリ内更新の対象からは外しています。Linux 上でのセルフビルド方法と既知の制約は [Linux でのビルド](linux.md) を参照してください。

## 更新の流れと失敗時の動作

- 最新の公開済み通常 Release のみを取得します。下書きや prerelease は対象外です。同じ版・古い版へは更新しません。
- ダウンロード完了後に Tauri の公開鍵で署名と版を検証します。失敗したファイルは適用できず、再ダウンロードできます。更新内容は文字列として表示します。
- 「再起動して更新」を押し、確認すると、未保存の設定を保存してから適用します。分類・ライブラリインポート・BOOTH のダウンロード中は適用を拒否します。画面に表示されたファイル処理中もボタンを無効にします。
- 設定画面を離れたときの保存が続いている場合も、再起動前に結果を待ちます。失敗した場合は更新を止め、設定画面に戻ると未保存の入力を修正できます。
- Windows は NSIS の更新モードでインストーラを起動し、現在のプロセスを終了します。インストール後は NSIS が再起動します。Mac は .app を置き換えてからアプリを再起動します。Mac は `/Applications` など書き込み可能な場所へインストールして使ってください。dmg 内からの実行は更新に失敗することがあります。
- ライブラリ DB、設定、ダウンロード先のフォルダは既存のまま使用します。適用に失敗しても準備済みファイルから再試行できます。解決しない場合は「リリース一覧」から手動でインストールできます。
- Chrome Web Store 版はブラウザが更新します。本体の更新時に手動で入れ直す必要はありません。正式な GitHub Release の公開後に、拡張の内容に変更がある場合だけ[ストアへの自動提出](chrome-web-store/automation.md)を実行できます。本体の版だけが進むことがあります。
- アプリのフォルダ（`browser-extension`）から読み込んだ拡張は、アプリの起動時に同梱の方が新しければ置き換わり、拡張が自分で読み込み直します（[拡張の仕様](browser-extension.md)）。Releases の zip から入れた拡張は、ブラウザの拡張管理画面で別途更新します。

## 検証

`npm test` は UI の明示操作、再起動確認の取消、設定保存エラー、再試行、リリース情報生成を検証します。Rust テストは、実際に Tauri CLI で署名した短いテストファイルで、改ざん拒否・版の差し替え拒否・再試行を検証します。テスト鍵は配布には使いません。

Windows / Mac の実インストーラは、署名付きの次版を使って更新を確認し、対象コミット・OS・CPU・実施日・結果を記録します。自動テストの成功だけで、配布物による更新まで確認済みと扱わないでください。記録方法は [検証記録](verification.md) にあります。アップデータを持たない v0.1.7 以前には、対応版を一度手動でインストールする案内が必要です。
