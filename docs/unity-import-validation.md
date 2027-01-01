# Unity 連続 Import 検証記録（エディタ拡張・ドメインリロード）

対象: 既存の Unity エディタ拡張（`src-tauri/unity-package/app.vrclibman.unity`）の連続 Import 待機列（`ImportQueue.cs`）・完了通知・コンパイルおよびドメイン再読み込み耐性。

## 検証環境と制約

- Unity: `2022.3.22f1`（Windows、`C:\Program Files\Unity\Hub\Editor\2022.3.22f1\Editor\Unity.exe`）
- 実行方式: `-batchmode -nographics` のみ（GUI 操作なし）
- 隔離・安全条件:
  - 使い捨ての一時プロジェクト（`%TEMP%\vrclibman-bridge-*\VRCLibManQueueCheck`）のみで実行し、起動中のアプリ・ユーザー所有プロジェクト・ユーザーデータには一切触れていない。
  - `VRCLIBMAN_IDENTIFIER=app.vrclibman.bridge.test` かつ `!Bridge.HasToken()` を各フェーズで検証し、実口（`127.0.0.1:17321`）および実トークン（`%APPDATA%\app.libmanor.desktop\unity-token` / 旧版 `%APPDATA%\app.vrclibman.desktop\unity-token`）へ接続しないことを保証している。
  - 非対話 `AssetDatabase.ImportPackage(path, false)`（テキストおよび安全なテスト用 C# スクリプト）は、上記ガードを通過した使い捨て一時プロジェクトの自動テスト内に限定している。

## 自動テストの再現コマンド

```powershell
py -B scripts/check_unity_bridge.py "C:\Program Files\Unity\Hub\Editor\2022.3.22f1\Editor\Unity.exe"
```

同じプロジェクトで旧名の拡張から LibManor 版に切り替える場合は、次のコマンドを使います。テスト素材の書き出し後に同じパッケージ ID の ZIP を展開し、プロジェクトの依存関係と既存のメタファイルを照合します。両方の起動時に Tools と Hierarchy のメニュー名も検査します。VCC / ALCOM からの取得と更新は別途確認します。

```powershell
py -B scripts/check_unity_bridge.py --upgrade "C:\Program Files\Unity\Hub\Editor\2022.3.22f1\Editor\Unity.exe"
```

詳細ログを確認する場合:

```powershell
py -B scripts/check_unity_bridge.py --verbose "C:\Program Files\Unity\Hub\Editor\2022.3.22f1\Editor\Unity.exe"
```

Pass 1（`BridgeTests.ExportFixtures`）で Unity 自身の `AssetDatabase.ExportPackage` を使ってテキストおよび副作用のない最小 C# スクリプトの `.unitypackage` を一時プロジェクト内に書き出し、元ファイルを削除してから Pass 2（`BridgeTests.Run`）で全フェーズを実行する。

## 検証できたこと（Unity 2022.3.22f1 実機バッチモード・全 275 項目通過）

### Phase 0: ユニット・契約検証（127 項目）

- 既存の `InspectReply` / `CanAutoPrepare` / `InspectView` / `PrepareReply` / `SessionState` 復元・有効期限・`Settled` 検証（82 項目）を維持。
- `DesktopStamp` の境界検証: ドット付き、stem のみ、Windows / Unix パス、大文字 `.UNITYPACKAGE`、日本語・空白・括弧付きファイル名を受理し、空文字・`null`・31/33 桁・非 16 進・ハイフン欠落・接頭辞の大小不一致・途中一致を拒否。
- 完了通知データ（`ImportQueue.DesktopResult`）の構造検証: リフレクションと `JsonUtility.ToJson` により、公開フィールドが `stamp` / `pid` / `outcome` の 3 つのみ（Rust 側 `Receipt` の `#[serde(deny_unknown_fields)]` と一致）であり、`completed` / `cancelled` / `failed` の各 JSON 形式が契約通りであることを確認。
- トークンなし（`!Bridge.HasToken()`）時の保護: `DesktopKey` へ書き込まないこと、`cancelled` / `failed` で不要な再走査を要求しないこと、`completed` のみ再走査印（`CompletedKey`）を立てることを確認。
- 無関係な同名通知とキャンセル・失敗の扱い:
  - 表示名（`names[i]`）と一致してもステージ済みファイル名（`paths[i]`）が異なる通知（`completed` / `cancelled` / `failed`）を無視。
  - `opened == false && opening == false`（SHA-256 照合中など開く前）の同一 stem 通知を無視。
  - 次の待機項目（`index + 1`）の stem 通知を無視。
  - `completed == true` 記録後の遅延 `cancelled` / `failed` / 重複 `completed` を無視（最初の確定結果を維持）。
  - stem の大文字小文字不一致（`Ordinal`）を無視。
  - 複数件待機列での `cancelled` / `failed` で残り全件を停止し、対象名と日本語理由（`キャンセル` / `失敗`）を `StoppedKey` に残し、`CompletedKey` を立てないこと。
  - `ImportQueue.Clear()` で残りを止めて再走査印を立て、エラー文言を残さないこと。
  - `opening == true` が `issuing == false` のまま残った場合（呼び出し途中のドメイン再読み込み相当）に安全停止すること。
  - `NeedsManualAdvance` が `false` の間に `OpenNext()` を呼んでも進まないこと、Unity 2022.3.22f1 で `UnityEditor.PackageImport` 型が取得できること。

### Phase 1 / 1b: 実 Unity テキストパッケージ往復（ASCII / 日本語・空白付きファイル名）

- `VRCLibMan-<32hex>-Fixture.1.unitypackage` および `VRCLibMan-<32hex>-衣装 テスト (v1.2).unitypackage` を Unity で書き出して再取り込み。
- Unity 2022.3.22f1 の実際の `AssetDatabase.importPackageCompleted` がフルパス（拡張子なし）で日本語・空白・括弧を壊さず返し、`DesktopStamp` 照合と 1 秒待機後の待機列完了（`ConsumeCompleted() == true`）まで正常動作することを確認。

### Phase 2: 実 Unity `importPackageFailed` による複数件停止

- 破損したアーカイブ（`VRCLibMan-<32hex>-CorruptFixture.unitypackage`）を 2 件待機列の先頭で取り込み。
- 実 Unity の `AssetDatabase.importPackageFailed`（`reason=Failed to unpack package contents`）が発火し、コールバック引数から `DesktopStamp` を抽出でき、待機列が即座に停止（`「CorruptFixture.unitypackage」の取り込みに失敗したため、残りの取り込みを停止しました。`）、2 件目（`Assets/VRCLibManAfterReload.txt`）が取り込まれないことを確認。

### Phase 3: 安全な C# スクリプト取り込み → 実コンパイル・実ドメインリロード → 2 件目への連続進行

- 2 件待機列 `[ScriptFixture.1.unitypackage (C# スクリプト), AfterReload.unitypackage (テキスト)]` で 1 件目を取り込み。
- **実測された Unity 2022.3.22f1 のイベント順序**:
  1. `Assets/VRCLibManScriptFixture1.cs` の展開・コンパイル後、**`importPackageCompleted` より先に `AssemblyReloadEvents.beforeAssemblyReload` が発火**（この時点で `SessionState` の `QueueKey` は `index: 0, opened: true, completed: false`）。
  2. 実際の AppDomain 再読み込みが発生（メモリ上のドメイン識別子が変化、`beforeAssemblyReload` 記録あり、`ImportedScriptFixture1.Version == 1` が新ドメインにロード）。
  3. 新ドメインで `[InitializeOnLoad] static ImportQueue()` が `AssetDatabase.importPackageCompleted` を再購読し、再読み込み後に発火した完了通知を受信して `completed: true` を保存（リロード直後の `index: 0` を維持し、早すぎる進行をしない）。
  4. リロード直後の遅延 `cancelled` / `failed` 通知が無視されることを確認。
  5. 再読み込み後 1 秒以上のアイドル待機を経て `index: 1` へ進行し、別スレッドで 2 件目の SHA-256 を照合後、`UpdateVerify()` が実際に `UnityEditor.PackageImport` ウィンドウを開いた（`Resources.FindObjectsOfTypeAll` で 1 件検出）。
  6. `PackageImport` が開いている間の無関係通知が無視されること、およびウィンドウを直接閉じても（`importPackageCancelled` が出ない）勝手に完了扱いにならないことを確認した上で、2 件目を完了させ全 2 件の正常終了とファイル展開を確認。

### Phase 4　再読み込み後の完了通知と、遅れて届いた結果の扱い

- 実スクリプト（`ScriptFixture.2`）によるドメインリロード直前（`beforeAssemblyReload`）に `SessionState["VRCLibMan.ImportQueue.DesktopResult"]` へ `{"stamp":"...","pid":<PID>,"outcome":"completed"}` を配置（`!Bridge.HasToken()` のため HTTP 送信は `ReadToken()` で即中断し `127.0.0.1:17321` へは未接続）。
- 再読み込み直後に、同じ送信に対するキャンセルと失敗、別の送信に対する完了を続けて記録する。`SessionState` とメモリ上の `desktopResult` の両方が最初の完了を保持することを確かめる。
- 逆順も試す。キャンセルまたは失敗の直後に同じ送信の完了が届いても、先に確定した結果を保持する。いずれのケースも認証情報を作らず、印と連携の有効性を確認した後の保存処理をテストから直接呼ぶ。
- Unity の更新とコンパイルが 1 秒以上止まった後、通常の待機処理が保留中の結果を消去するところまで確認する。ほかに待機列がない状態で、最初の結果が完了のときだけ再走査印（`ConsumeCompleted() == true`）が立つ。

### Phase 5: `opening == true` の実ドメインリロード跨ぎ安全停止

- `ScriptFixture.3` による実ドメインリロード直前に `opening: true` の状態を `SessionState` に配置。
- 再読み込み後に `ImportQueue` が `issuing == false` を検知して待機列を消去し、安全停止メッセージを残すこと（`ConsumeCompleted() == false`）を確認。

### Phase 6: 未オープン（`opened == false`）状態の実ドメインリロード後再開と SHA-256 不一致停止

- `ScriptFixture.4` による実ドメインリロード直前に、誤った SHA-256 を持つ `opened: false, opening: false` の待機列を配置。
- 再読み込み後に `static ImportQueue()` の `EditorApplication.delayCall` から `BeginVerifyCurrent()` が自動再開し、バックグラウンドの SHA-256 照合で不一致を検知して安全停止（`一致しない`）することを確認。

### Phase 7: `PackageImport` 画面未検出時の 15 秒安全停止

- `opened: true` かつ `PackageImport` ウィンドウが存在しない状態で `WindowWaitSeconds`（15 秒）経過後、`Import 画面の表示や取り込みの終了を確認できません。残りの取り込みを停止しました。` で自動停止することを確認。

## 検証中に見つかった問題への対応

- **完了通知の上書き**　アプリへの送信を待つ間は最初に確定した結果を保持する。遅れたキャンセル・失敗や別の印で上書きしない。再読み込み後も保留中の通知を復元する。
- **同名ファイルの取り違え**　両方にディレクトリが含まれる場合、区切り文字と拡張子の有無を揃えてパス全体を照合する。別のディレクトリの同名ファイルが完了・失敗・キャンセルされても、待機中の項目を進めたり止めたりしない。Unity がファイル名だけを返す場合は従来どおり拡張子を除いて照合する。
- **不要な再走査**　アプリに返す結果がキャンセル・失敗のときは再走査を要求しない。
- **取り込み画面での識別**　新しい一時コピー名は元の名前を先頭に置き、印を末尾に付ける。以前の印が先頭にある形式も読み取れる。どちらもラベルが空のものや小文字 16 進 32 桁以外の印は受け付けない。
- ファイル名とディレクトリの境界は Phase 0、通知の競合と再走査の条件は Phase 4 で検証する。実際の認証済み通信で通知を故意に衝突させる試験はしていない。

別途、専用ポートを使った Windows の対話操作では、[完了通知による自動継続、キャンセル後の停止と再開](verification.md)を確認した。

## 未確認の範囲（今回の検証対象外・環境制約）

- **正規のデスクトップアプリ（`127.0.0.1:17321`）との実際の HTTP 往復と認証**: `/unity/hello` の HMAC 検証・実トークンでの `POST /unity/import-result` 送信・アプリ側待機画面の自動継続・15 秒タイムアウト後の手動進行 UI は未確認（実口・実トークンへ接続しない制約のため）。
- **GUI 操作を伴う対話検証**: Unity エディタの実際の Import ダイアログでの「Import」「Cancel」「× 閉じる」クリック操作、コンパイルエラーを含むスクリプトパッケージの取り込み後の挙動は未確認。
- **他バージョン・他 OS**: Unity 6（`6000.0.x`）、macOS、Linux 実機は未確認。
