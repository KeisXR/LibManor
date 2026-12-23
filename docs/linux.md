# Linux 向けガイド

Linux は公式サポートおよび GitHub Releases での配布対象外です。既存の Linux 向け実装コード（`browser_linux.rs`、`presence_linux.rs`、`browser_surface.rs` 内の Linux 分岐など）は残していますが、実機での動作確認とリリースバイナリの提供は行っていません。

自分でビルドして試す場合は、以下の手順と注意点を参照してください。

## 前提環境と必要なパッケージ

Ubuntu 22.04 相当以降の glibc 系デスクトップを対象としています。Node.js（LTS）と Rust（rustup）に加えて、GTK 3 / WebKitGTK 4.1 の開発用パッケージを導入します。

```sh
sudo apt-get update
sudo apt-get install --no-install-recommends -y \
  build-essential curl wget file pkg-config \
  libwebkit2gtk-4.1-dev libgtk-3-dev libxdo-dev \
  libssl-dev libayatana-appindicator3-dev librsvg2-dev \
  patchelf libfuse2 xdg-utils desktop-file-utils dbus
```

Ubuntu 24.04 など新しい環境で AppImage を動かす場合は、`libfuse2` の代わりに `libfuse2t64` が必要になることがあります。

## 自前ビルド手順

```sh
npm ci
npm run tauri build
```

`src-tauri/tauri.linux.conf.json` の設定により、AppImage が `src-tauri/target/release/bundle/appimage/` に生成されます。

## データの保存先と既知の注意点

- **アプリデータ**: `$XDG_DATA_HOME/app.libmanor.desktop`（未設定時は `~/.local/share/app.libmanor.desktop`）
- **常駐とトレイ**: `libayatana-appindicator` と D-Bus の `org.kde.StatusNotifierWatcher` を使います。GNOME では AppIndicator 対応拡張が必要になる場合があります。トレイを利用できない環境ではメインウィンドウを表示し、ウィンドウを閉じるとアプリも終了します。
- **ログイン時起動**: `$XDG_CONFIG_HOME/autostart/VRCLibMan.desktop`（未設定時は `~/.config/autostart`）に実行パスを登録します。
- **AppImage と更新**: 通常のビルドではアプリ内更新は無効です。また Linux 版の配布物がないため、公開リリースからの自動更新は行われません。
- **右パネルの内蔵ブラウザ**: GTK の `GtkOverlay` / `GtkLayout` を用いて重ね合わせています。デスクトップ環境や Wayland / X11 の違いにより表示が合わない場合は、別ウィンドウへ移して使用してください。
- **未検証の機能**: Unity の検出・「Unityで開く」、通知のクリック動作、強制ダークモード、ブラウザ拡張の連携などは実機で検証していません。
