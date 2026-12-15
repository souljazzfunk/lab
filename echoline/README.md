# EchoLine

Mac で再生中の動画や通話にリアルタイム字幕を重ねます。履歴をさかのぼっている間も下部に最新の字幕が届きます。

## 起動

Apple シリコン搭載の Mac、macOS 26 以降、macOS 26 SDK 以降を含む Xcode または Command Line Tools が必要です。このディレクトリで実行します。初回ビルド時に話者判定用の Core ML モデル（約 21 MB）を Hugging Face から取得し、SHA-256 を照合します。

```sh
./build.sh
mkdir -p ~/Applications
ditto build/EchoLine.app ~/Applications/EchoLine.app
open ~/Applications/EchoLine.app
```

UI は macOS の優先言語に従います（日本語・英語対応）。パネルで音声の言語を選び「開始」（Start）を押します。初回は必要に応じて Apple の音声認識モデルをダウンロードします。macOS の確認画面でシステムオーディオ録音を許可してください。音が出ていても波形が動かないときは「システム設定 → プライバシーとセキュリティ → 画面収録とシステムオーディオ録音」で EchoLine の許可を確認し、アプリを起動し直します。

## 読み返す・聞き直す

- 上にスクロールするか時計ボタンで履歴を開きます。「最新に戻る」で閉じます。
- 「10」の矢印で直前の 10 秒を再生します。履歴の再生ボタンで直近 60 秒の中からその行の音声を聞けます。元の動画や通話の音も流れ続けるので、必要に応じて元の動画を一時停止してください。
- 各行のコピーボタンで字幕をクリップボードに送れます。
- 左上の四方向矢印や波形をドラッグして位置を変えます。ウィンドウの端や角をドラッグすると幅と高さが変わり、次回起動時もそのサイズを使います。
- スライダーのボタンで文字サイズ（17〜120 pt）と背景の不透明度（0〜100%）を調整できます。字幕は表示領域に収まる分だけ最新の行から表示します。
- × で隠しても認識は続きます。メニューバーの吹き出しから再表示、クリック透過の切り替え、停止、終了ができます。

## 話者の区別

約 1 秒ごとに直近 10 秒の声の特徴を比較して、ライブ字幕と各履歴行に色と番号を付けます。発話が続くと判定が修正されることがあります。同時に話す声、短い相づち、雑音の多い場面では、話者が混ざったり番号が付かなかったりします。

話者の区間検出と特徴抽出には pyannote の Community-1 を Fluid Inference が Core ML に変換したモデルを使います。出典とライセンスは [ModelCredits.txt](ModelCredits.txt) を参照してください。

## データの扱い

Core Audio のプロセスタップで EchoLine 自身を除くシステム音声を取り込み、Apple の SpeechAnalyzer と Core ML で端末内で処理します。直近 60 秒の音声、字幕履歴（最大 1,000 行）、話者の特徴量をメモリに保持します。停止後も確認でき、「…」メニューの「履歴と音声を消去」または終了で消えます。再開時や言語変更時は音声バッファが新しくなります。

## 検証

```sh
xcrun swiftc -target arm64-apple-macosx26.0 Sources/Captions.swift Sources/SystemAudio.swift Sources/Replay.swift Sources/Speakers.swift Tests/Checks.swift -o build/checks
./build/checks
```
