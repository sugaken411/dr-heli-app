# dr-heli-app（AW109 EMS / ドクターヘリ運用DX）

⚠️ このリポジトリは公開（GitHub Pages）。パスワード・トークン・秘密鍵・スプレッドシートIDなどの秘密情報はここに書かない。

## 構成
- フロント: 静的HTML 11画面（portal / index=症例登録 / search=事案検索 / checklist / report / debriefing / debrief_search / library / summary / management / admin）。GitHub Pagesで配信。
- バックエンド: `Code.gs`（Google Apps Script Webアプリ）。DBは1つのスプレッドシート（`getActiveSpreadsheet`）。資料集のみ別スプレッドシート（`LIBRARY_DB_ID`）。
- `sw.js`: Service Worker（network-first＋キャッシュ）。`script.google.com` へのリクエストは素通し。
- 認証: メール＋パスワード → HMAC署名トークン（`signToken`/`verifyToken`）。署名鍵はScript Propertiesのみ。固定PIN・緊急管理者PINは廃止済み（復旧はスプレッドシート直接編集）。

## 守ること
- **認証情報をClaudeが入力・使用しない**（ログイン画面にもAPI直叩きにも。テストアカウントでも同様）。動作確認が要る場合はユーザーにログインしてもらう。
- GASへの通信は必ずタイムアウト付き（20〜30秒、`AbortController`）。素の `fetch()` を増やさない。成功後に自動で画面遷移させず、選択モーダル（`showNavChoice`）を使う。
- `Code.gs` を直したらApps Scriptへデプロイ（デプロイ→管理→編集→新バージョン）。**「更新しました」のトーストは成功を保証しない。必ずcurlで本番エンドポイントを検証する。**
- 静的ファイル（HTML/sw.js）はpushだけで反映。GAS再デプロイは不要。

## スプレッドシートのタブ
- 連動中: DB_事案 / DB_デブリーフィング / DB_日報 / DB_お知らせ / DB_QA / マスタ_基本設定 / マスタ_処置項目 / システム_取扱説明書 / 点検マスタ_{ME,日常,ナースバック,ヘリ内,定期,ヘリバック,待機物品,バックボード} / DB_点検_{同8種}
- 未実装（準備中・消さない）: 点検マスタ_期限切れ / DB_点検_期限切れ（薬剤等の期限管理）
- 人向け資料（アプリは読まない）: システム_マニュアル / シート管理
- 新しいタブを足したら `Code.gs` の参照（`getSheetFlexible` / `TYPE_TO_SHEET_MAP`）と上記一覧を更新する。

## 既知の落とし穴
- 症例の特定は `findRowIndexBySysId`（sysId=UUID か 要請番号）。クライアントはsysIdを送る。
- 酸素/呼吸器/圧迫のタイムラインは専用列がなく、「システムデータ」JSONの `timeline` に保存して復元する。
- 事案検索→編集の遷移は `location.href` 経由でService Workerを通る。ここが固まる事故が過去にあった。
- GASはコールドスタートで初回応答が遅い（朝一など）。

## Driveの整理
- プロジェクトフォルダ「heli関連」: 現役のDB・資料のみ置く。旧資料は「ヘリDX/_旧資料（開発初期アーカイブ）」、別プロジェクト（Zello・OJT）は「Zello・OJT関連（別プロジェクト）」へ。
- 旧デブリーフィング13件（2026年7月分）は別ファイル「dr-heli-app_アーカイブ（旧デブリーフィング）」に退避済み。現行DBへの統合は未判断。
