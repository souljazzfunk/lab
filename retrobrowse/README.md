# RetroBrowse — 古い iPad 用のリモートブラウザ

iPad mini 2 の iOS 12.5 Safari で開けなくなったサイトを、別の PC の Chromium で表示する試作です。iPad にアプリを入れず、Safari で RetroBrowse を開いて使います。PC は起動したままにしてください。

## どう動くか

iOS 12 時代の iPad では、別のブラウザアプリを入れても通常は OS が提供する WebKit を使うため、描画エンジンそのものの古さは解消しません（[App Store Review Guidelines 2.5.6](https://developer.apple.com/app-store/review/guidelines/#software-requirements)）。HTML を変換して送り直す方式も、JavaScript に依存するサイトでは互換性が落ちます。

RetroBrowse は **サーバー側の Chromium でサイトを丸ごと実行**し、その画面だけを JPEG で iPad に送ります。iPad が実行するのは HTML/CSS と ES5 の操作画面だけです。タップやキー入力は同じ WebSocket で Chromium に転送します。接続ごとに別の Chromium を起動し、切断時に閉じます。画面が変わったときだけ JPEG を送信し、iPad の縦横の切り替えに合わせて表示領域を変更します。

## 起動 — 自宅の PC / Mac（Docker）

1. PC に [Docker](https://docs.docker.com/get-docker/) を用意し、このリポジトリの `retrobrowse/` に移動します。
2. macOS / Linux のターミナルで以下を実行します。パスワードには自分で決めた長く推測されにくい文字列を入力してください。Sandbox を有効にしたまま Chromium を起動するため、Playwright の seccomp プロファイルを使います。

   ```sh
   docker build -t retrobrowse .
   curl -fsSLO https://raw.githubusercontent.com/microsoft/playwright/v1.65.2/utils/docker/seccomp_profile.json
   printf 'RetroBrowse password: '
   read -rs RETROBROWSE_PASSWORD
   printf '\n'
   export RETROBROWSE_PASSWORD
   docker run --rm --init --shm-size=1g \
     --security-opt seccomp=seccomp_profile.json \
     -e RETROBROWSE_PASSWORD -v retrobrowse-data:/data -p 8080:8080 retrobrowse
   ```

3. iPad を PC と同じ信頼できる Wi‑Fi につなぎ、Safari で `http://PCのLAN内IPアドレス:8080/` を開きます（例: `http://192.168.1.20:8080/`）。パスワードを入力します。必要なら Safari の共有メニューで「ホーム画面に追加」します。

PC 自身で使うだけなら Node.js 22 以降でも起動できます。既定では localhost のみ、パスワード不要です。Linux で Chromium のシステムライブラリが足りない場合は、`npx playwright install --with-deps chromium` を使ってください。Chromium の sandbox が使えない環境では無効化せず、上の Docker 手順を使用してください。

```sh
npm ci
npx playwright install chromium
npm start
```

ローカルでは `http://127.0.0.1:8080/` を開きます。Node で LAN 公開する場合は `RETROBROWSE_HOST=0.0.0.0` と `RETROBROWSE_PASSWORD` の両方を設定します。日本語が□になる場合は PC 側に日本語フォントを入れてください。Docker イメージには Noto CJK が入っています。

### 自宅の外から使う場合（VPS を含む）

**HTTP で直接つなぐのは、信頼できる自宅 Wi‑Fi 内だけにしてください。** パスワード、画面、入力内容は HTTP では暗号化されません。**ポート 8080 をインターネットに直接公開したり、ルーターで転送したりしないでください。**

外から使う場合は、暗号化された [Tailscale](https://tailscale.com/) のプライベートネットワーク、または iOS 12 が接続できる TLS（HTTPS）リバースプロキシを使ってください。iOS 12 に現行の Tailscale アプリを入れられない場合は、対応するルーターを使うか、HTTPS を選んでください。ホスト上のプロキシに接続する構成なら Docker のポート指定は `-p 127.0.0.1:8080:8080` とします。

HTTPS 終端を使う場合は Docker に `-e RETROBROWSE_SECURE_COOKIE=1` を追加します。プロキシでは元の `Host` と `Origin` を保持し、`/session` の WebSocket Upgrade を通してください。ログイン失敗を繰り返すと、接続元 IP ごとに一時的にブロックされます。プロキシ経由では同じ IP として扱われることがあるので、プロキシ側でも接続元を絞ってください。

ログインは約 1 年間保持され、接続時に期限が更新されます。同じパスワードと署名鍵があればサーバー再起動後もログインし直す必要はありません。Docker では上記の名前付きボリュームを再利用してください。Node では既定で `retrobrowse/.retrobrowse-data/` に鍵を保存します（`RETROBROWSE_DATA_DIR` で変更可能）。パスワードを変えたり鍵を削除したりすると、ログインし直す必要があります。

閲覧先サイトの Cookie と localStorage も同じデータディレクトリの `site-storage.json` に保存し、次の接続や再起動後に引き継ぎます。接続中は定期的に保存するため、強制終了直前の変更は失われることがあります。保存データは同じサーバーの利用者間で共有され、サイトへのログイン情報を含む場合があります。このディレクトリは信頼できる利用者だけが扱ってください。
パスワードを以前の値に戻しても、古いログインは復活しません。旧形式の署名鍵からの移行時も一度ログインし直してください。

このサービスは自分用です。ログインできる人はサーバーから接続できるサイトを開けるため、第三者に提供せず、機密サービスやクラウドのメタデータへの通信をネットワーク側で遮断してください。

## 操作と制限

- 下部に URL または検索語を入力し、「Go」をタップします。戻る・進む・再読み込みも下部にあります。
- 「Full-screen mode」で下部ツールバーを隠し、画面下端に大きく薄い操作ボタンを一列に表示できます。←・→ はブラウザの「Back」「Forward」です。↑・↓ はタップで表示高さの約 85% をスクロールし、長押しでページの先頭・末尾へ移動します。↓ の右にあるタブアイコンは、開いているタブの数を表示し、タップするとタブ一覧が開きます。右下の「Show toolbar」で通常表示に戻れます。表示モードはこのブラウザに保存されます。
- ページをタップしてリンクや入力欄を選びます。ドラッグはスクロール、長押しは右クリック相当です（Safari 本来の長押しメニューは表示されません）。下部の ↑・↓ は、短くタップすると表示領域の約 85% ずつスクロールします。長押しすると ↑ はページの先頭へ、↓ は末尾へジャンプします。
- 2 本指を広げるとページを拡大し、つまむと 1 倍まで戻せます。拡大中に 2 本指を同じ方向に動かすと表示位置が移動します。
- ページの同じ要素や段落をダブルタップすると、その幅に合わせて拡大し、もう一度ダブルタップすると 1 倍に戻ります。リンクやボタンなどの操作要素、または別々の要素をタップした場合は、拡大せずに両方のタップをサイトに送ります。
- サイトの入力欄をタップすると、RetroBrowse の入力欄に自動でフォーカスします。iOS でキーボードが出ない場合は、下部のキーボードアイコン（「Keyboard」）をタップしてください。ここで入力した文字はサイトの入力欄に届きます。日本語入力は変換確定後に送ります。
- サイトが新しいタブでリンクを開くと、開いたタブに切り替わります。タブアイコンから一覧を開き、切り替えたり閉じたりできます（最大 8 タブ）。開いたばかりのタブで履歴がない場合、「Back」で元のタブに戻れます。
- URL 欄の横の ☆ で現在のページをブックマークに追加し、★ でもう一度押すと削除できます。「Bookmarks」一覧では、タイトルを押すと現在のタブ、＋ を押すと新しいタブで開き、× で削除します。空白ページや空の URL 欄からも一覧を開けます。HTTP/HTTPS のページを最大 100 件まで保存でき、同じサーバーにつないだ端末で共有されます。保存先はデータディレクトリ内の `bookmarks.json` です。再起動後も使うには同じディレクトリ（Docker では同じボリューム）を再利用してください。
- サーバー側 Chromium は、現行の iPadOS Safari に近いデスクトップ用 UA とタッチ対応を使い、iPad の表示幅に合わせます（縦 768・横 1024 CSS ピクセル）。レスポンシブなサイトは、その幅に応じてレイアウトが変わります。描画エンジンは Chromium のままなので、Safari と完全に同じではありません。
- 接続が切れると自動で再接続します。開いていた HTTP/HTTPS の URL と選択中のタブは、RetroBrowse を開いたブラウザのタブごとに保存され、再接続時に開き直します。タブごとの保存内容がない場合（ホーム画面からの再起動など）は、ブラウザに残っている最後の保存内容を使います。4,096 文字を超える URL は復元対象外です。戻る・進むの履歴、未送信の入力、sessionStorage や IndexedDB は復元されません。
- サイトによっては自動操作検知で拒否されることがあります。画面共有方式のため、音声・DRM 動画・ダウンロード・ファイル選択・ページ内のスクリーンリーダー操作には対応しません。動画や高速なアニメーションには不向きです。
- `RETROBROWSE_DPR=2` で高精細表示にできます（既定は 1）。CPU と通信量が増えるため、まずは既定値でお試しください。既定の同時接続は 2（`RETROBROWSE_MAX_SESSIONS`）、ポートは 8080（`PORT`）。

## 開発時の確認

```sh
npm run lint    # クライアント JavaScript を ES5 として構文解析
npm test        # Chromium とローカルサイトで WebSocket・JPEG・操作・ログインを確認
node smoke.js https://github.com/microsoft/playwright /path/to/retrobrowse-shot.png
node smoke.js https://ja.wikipedia.org/wiki/IPad_mini /path/to/ipad-portrait.png portrait
```

スモークテストは iPad の Safari 12 UA と、横 1024×768 または縦 768×1024 の画面を設定したデスクトップ Chromium でクライアントを開きます。UA と画面サイズのみの代理確認で、iOS 12 Safari の実機確認とは異なります。
