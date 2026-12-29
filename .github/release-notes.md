{{PRODUCT_NAME}} {{APP_VERSION}}（同梱の拡張は {{EXTENSION_VERSION}}）

## GitHub 版のダウンロード

- Windows: `{{PRODUCT_NAME}}_{{APP_VERSION}}_x64-setup.exe`（未署名の NSIS インストーラ）
- Mac: `{{PRODUCT_NAME}}_{{APP_VERSION}}_aarch64.dmg`（Apple Silicon、macOS 14 以降）
- Chrome / Edge 拡張は [Chrome ウェブストアからインストール](https://chromewebstore.google.com/detail/libmanor/gngehcinnoepbclfdenmnicbdbhpchol)できます。手動で導入する場合は `vrclibman-booth-export-{{EXTENSION_VERSION}}.zip` も使えます。
- Unity エディタ拡張を初めて使う場合は、VCC / ALCOM に次の URL を登録し、プロジェクトの管理画面から「{{PRODUCT_NAME}}」を追加してください。登録済みの場合は一覧を更新してください。アプリから直接追加したプロジェクトでは重ねて入れる必要はありません。

  ```text
  https://github.com/KeisXR/{{PRODUCT_NAME}}/releases/latest/download/vpm.json
  ```

## v{{APP_VERSION}} の変更

{{CHANGES}}

## 再分類のおすすめ

{{RECLASSIFY_NOTE}}

GitHub 版の初回導入には上記の exe / dmg を使用します。更新用の `.app.tar.gz`・`.sig`・`latest.json` は直接開く必要はありません。

GitHub 版でアプリ内更新が使えない場合は、上記のインストーラーで手動更新できます。同じアプリの更新ではライブラリと設定を引き継ぎます。

## 注意

- GitHub で配布する Windows インストーラーは未署名です。SmartScreen が「Windows によって PC が保護されました」と出すことがあります。「詳細情報」から「実行」を選んでください。
- Mac 版は ad-hoc 署名だけで、Apple の署名も公証もしていません。Gatekeeper に止められたら、Finder で右クリックして「開く」を選ぶか、システム設定の「プライバシーとセキュリティ」で「このまま開く」を選んでください。それでも開けないときは、`/Applications` に置いたあとで `xattr -dr com.apple.quarantine /Applications/{{PRODUCT_NAME}}.app` を実行してください。
- `vrclibman://` は、Mac では .app を `/Applications` に置いたときだけ動きます。
- Linux は公式サポート・配布の対象外です。ソースからビルドする場合は [Linux 向けガイド](https://github.com/KeisXR/{{PRODUCT_NAME}}/blob/v{{APP_VERSION}}/docs/linux.md) を参照してください。
- Chrome ウェブストア版の拡張機能はブラウザが更新します。アプリに同梱の拡張機能を使う場合は、「設定 → BOOTH」に表示されるフォルダを拡張機能管理画面の「パッケージ化されていない拡張機能を読み込む」で選ぶと、アプリの更新に合わせて更新されます。ZIP 版は展開して直下に `manifest.json` があるフォルダを読み込み、更新のたびに新しい ZIP を同じ場所に上書きして「再読み込み」を押してください。

## ライセンス

{{PRODUCT_NAME}} は Mozilla Public License 2.0（MPL-2.0）で公開しています。ソースコードはこのリポジトリ、条件は `LICENSE` を参照してください。アプリと拡張 zip にも `LICENSE` を同梱しています。
