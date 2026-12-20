# LibManor Web デモ

[ブラウザで試す](https://keisxr.github.io/LibManor/) · [デスクトップ版](https://github.com/KeisXR/LibManor/releases)

[LibManor v2.0.0](https://github.com/KeisXR/LibManor/tree/a8828f5b2e986f8affb28ea3f61da1e750d18fe2) の画面を見本データで試せます。BOOTH へのログインや Unity のインストールは不要です。デモで編集したライブラリは再読み込みで元に戻ります。

## デモのソースとビルド

このブランチの [web-demo.patch](web-demo.patch) は、正式版に加えたデモ用の変更一式です。Node.js の LTS と Git で次のようにビルドできます。

```sh
git clone --branch v2.0.0 https://github.com/KeisXR/LibManor.git
cd LibManor
git restore --source=origin/gh-pages -- web-demo.patch
git apply web-demo.patch
npm ci
npm run build:demo
```

生成された `dist-artifacts/web-demo/index.html` は単体で開けます。

[Mozilla Public License 2.0](LICENSE) · [第三者のライセンス](THIRD_PARTY_NOTICES.md)
