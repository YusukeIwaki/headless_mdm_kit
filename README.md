# headless_mdm_kit — iOS MDM デバイスシミュレータ (Bun)

[jessepeterson/mdmb](https://github.com/jessepeterson/mdmb) のような iOS MDM デバイスシミュレータを
Bun 単一プロセス (async/await) で実装したもの。設計の正本は [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)、
挙動目録は [docs/BEHAVIOR.md](./docs/BEHAVIOR.md)、作業分割は [docs/ISSUES.md](./docs/ISSUES.md)。

1プロセスで N 台のデバイスをシミュレートし、中断・再開 (状態は SQLite に永続化)、
デバイスファーム風 Web コンソール、宣言型デバイス管理 (DDM)、疑似 APNs による起床配送を持つ。
内蔵スタブ MDM サーバーにより外部サーバーなしで自己完結デモが可能で、
実 MDM サーバーへは `.mobileconfig` 登録で接続できる (差し替え点は ARCHITECTURE §11)。

## 起動方法

```bash
bun install
bun run src/main.ts        # または: bun run start
```

起動後、ブラウザで http://127.0.0.1:8787/ を開く。
「デモ: 生成+スタブ登録+DDM同期」ボタンで、デバイス生成 → スタブ MDM へ登録
(Authenticate/TokenUpdate) → DeviceInformation コマンド (疑似 APNs 起床 → Connect) →
DDM 宣言同期 (パスコードポリシー/管理対象アプリ/ステータス購読) までを一括実行できる。

テスト: `bun test` (E2E 縦切り: 生成→登録→Connect→DDM→再起動復元) / 型検査: `bun run typecheck`

## 主なエンドポイント (同一リスナ、ARCH §1)

| パス | 内容 |
|---|---|
| `/` | Web コンソール (デバイス一覧+画面モック、1台/複数台アクション、配布設定・イベント閲覧) |
| `/api/devices` 等 | Control API (生成/詳細/登録/アクション/プロファイル/イベント) |
| `/api/stream` | 状態差分の WebSocket 配信 |
| `POST /3/device/<token-hex>` | 疑似 APNs (APNs 互換形状、`{"mdm":"<PushMagic>"}` で起床) |
| `POST /__sim/wake`、`GET /__sim/push-log` | シミュレータ専用 (手動起床、到達ログ) |
| `/stub-mdm/*` | 内蔵スタブ MDM (**テスト/デモ用ハーネス**。CheckIn/Connect 受信、コマンドキュー、DDM 宣言、登録プロファイル配布。製品の MDM サーバーは別リポ `headless_mdm_server`) |

外部 MDM へ登録する場合は、そのサーバーが発行する登録用 `.mobileconfig` を
コンソールの登録 API (`POST /api/devices/:udid/enroll` に plist 本体を POST) へ投入する。
MDM サーバー側のプッシュ送信先を疑似 APNs へ向けられない場合は、コンソールの「今すぐ接続」
(手動起床) がフォールバックになる。

## 設定 (env)

`PORT` (8787) / `HOST` (127.0.0.1) / `SIM_DB` (data/simulator.db) / `SIM_PUBLIC_URL` /
`SIM_MAX_OUTBOUND` (32) / `SIM_DDM_FULL_REPORT_MS` / `SIM_TLS_INSECURE=1` /
`SIM_ALLOW_HTTP_MDM=0` で http 登録を禁止 / `SIM_STUB_MDM=0` でスタブ無効化。

## 実装範囲と拡張ポイント

現時点は「エンドツーエンドで動く最小縦切り」。モジュール境界は ARCHITECTURE §12 通りで、
後段の機能実装は新規ファイル追加中心に拡張できる:

- MDM コマンド: `src/mdm/handlers/<request-type>.ts` を追加し `handlers/index.ts` に1行登録
  (実装済: DeviceInformation, ProfileList, Install/RemoveProfile, DeviceLock, EraseDevice,
  InstalledApplicationList, Install/RemoveApplication, Settings 一部, ClearPasscode,
  Restart/ShutDown, LostMode, DeviceConfigured, DeclarativeManagement。未知は Error 応答)
- DDM 宣言: `src/ddm/handlers/<type>.ts` + `DECLARATION_HANDLERS` 1行
  (実装済: passcode.settings, app.managed, status-subscriptions。他は汎用保存+コンソール表示)
- プロファイル Payload 適用: `src/profile/payloads/` + `PAYLOAD_APPLIERS`
- Identity 取得 (実 SCEP/ACME): `src/contracts/transport.ts` の `IdentityProvider` を実装
  (現状はローカル鍵生成による模擬。Mdm-Signature (CMS) 署名と mTLS 証明書提示も未実装 — ARCH U-04)
- 契約型は `src/contracts/` に凍結 (ARCH §12 ルール1)、DB スキーマは `src/persistence/schema.ts`

## 依存ライブラリ (導入したもの)

ランタイム依存は plist 処理のみ: `plist@5.1.2` (XML plist、名前付き import 必須)、
`bplist-creator@0.5.0` / `bplist-parser@0.7.0` (バイナリ plist)。
永続化は Bun 同梱の `bun:sqlite` (WAL)。開発用に `typescript` / `@types/bun`。

## 注意

- 秘密鍵は平文で `data/simulator.db` に保存される (ローカル検証専用。ARCH U-10)。
- コンソールに認証はない。localhost 限定で使うこと (ARCH U-11)。
- 実 APNs・Apple Device CA 署名を要する OTA Phase1/ADE の本物検証は再現不能 (mdmb と同様)。
