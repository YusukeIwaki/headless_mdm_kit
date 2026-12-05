# ARCHITECTURE — iOS MDM デバイスシミュレータ(Bun 単一プロセス)

- 対象: jessepeterson/mdmb のような iOS MDM デバイスシミュレータを Bun 単一プロセスで実装する。
- 本書は設計の正本。デバイスが取るべき挙動の目録は [BEHAVIOR.md](./BEHAVIOR.md)、作業分割は [ISSUES.md](./ISSUES.md)。
- 本リポジトリのスコープは **iOS デバイスシミュレータ+疑似 APNs+デバイスファーム風コンソールのみ**。MDM サーバー側は別リポジトリ `headless_mdm_server` で扱い、本書では接続先(対向)としてのみ言及する。

## 0. 設計方針(要約)

| 論点 | 決定 | 根拠 |
|---|---|---|
| ランタイム | Bun ≥1.4 単一プロセス、`Bun.serve` 1 リスナで HTTP/WS を多重化 | ワークスペースで Bun 1.4.0 稼働確認済み。前段調査: `Bun.serve`/`server.publish`/`bun:sqlite` 往復・`node:crypto`/`node:http2` 利用可能を確認 |
| 並行モデル | デバイス毎にスレッド/プロセスを持たない。1 デバイス = 状態オブジェクト + 直列化された async ジョブキュー(アクター) | mdmb の goroutine ワーカープールはベンチマーク専用。本製品は「常駐し、起こされた台だけ動く」ため台数比例コストをメモリ上の状態だけに抑える |
| 永続化 | `bun:sqlite`(WAL)単一ファイル + 大容量 blob はファイル配置(DB にハッシュ参照) | mdmb の bbolt 単一ファイル方式の Bun 等価。トランザクションで「状態遷移と保留結果」を原子的に保存でき、中断・再開要件に合う |
| 疑似 APNs | 内部イベントバス + 外部境界に APNs 互換 HTTP 受信(`POST /3/device/<token>`)。デバイス側セマンティクス(PushMagic 照合 → Connect)は本物と同一に保つ | 前段調査(登録/APNs 担当)のハイブリッド推奨を採用。プッシュは起床信号 `{mdm:PushMagic}` のみでペイロード運搬不要 |
| プロトコル正本 | apple/device-management(release, iOS 27.2 スキーマ)+ Apple Developer Documentation | 前段調査で全 yaml(mdm/checkin 9 件・mdm/commands 67 件・declarative/*)本文を確認済み |
| plist | `plist`(名前付き import)+ `bplist-creator`/`bplist-parser`(いずれも Bun 実動作確認済み) | 前段調査で往復成功。既定 import は Bun で失敗するため名前付き import 固定 |
| mdmb から踏襲 | Device/Keychain/ProfileStore/MDMClient(Transport 分離)の 4 部品、SCEP→Authenticate→TokenUpdate の登録順、Connect 再帰ループ+例外時 ErrorChain 自動生成、偽 PushToken 方式 | 前段調査(mdmb 担当)。mdmb は Mac 向け・3 コマンドのみの最小実装であり DDM/コンソール/疑似 APNs/常駐化は新規設計 |

### 非目標(初版)

- 実 APNs への接続、本物の Apple Device CA 署名を要する OTA Phase1/ADE の本物検証(原理的に再現不能。mdmb README Limitations も同旨)。
- 画面の自由タッチ・実アプリ実行。コンソールの画面モックは状態の射影表示に限る(§10)。
- macOS ユーザーチャネル(UserAuthenticate 等)。iOS デバイスチャネルのみ。

## 1. 全体構成

```text
                         ┌──────────────────────── Bun 単一プロセス ────────────────────────┐
  ブラウザ ──HTTP/WS──▶  │ Console API + 静的配信 (Bun.serve routes)                          │
                         │        │                                                          │
                         │        ▼                                                          │
                         │ ControlService ──▶ DeviceRegistry ──▶ DeviceActor × N (状態機械)    │
                         │        │                    │    ├─ MdmClient (CheckIn/Connect)   │
                         │        │                    │    ├─ DdmEngine (同期/適用/報告)      │
                         │        │                    │    ├─ ProfileEngine / Keychain      │
                         │        │                    │    └─ ScreenProjector (画面モック)  │
  MDM サーバー ──APNs互換HTTP──▶ PseudoApns (受信・合体・保存) ──WakeEvent──▶ DeviceActor        │
  (外部 or §11 スタブ)   │        │                                                          │
                         │        ▼                                                          │
                         │ Persistence (bun:sqlite, WAL) + BlobStore (data/blobs/)           │
                         └───────────────────────────────┬──────────────────────────────────┘
                                                         │ HTTPS (mTLS / Mdm-Signature)
                                                         ▼
                                              MDM サーバー (CheckInURL / ServerURL)
                                              SCEP/ACME サーバー / Asset 配信 URL
```

リスナは 1 つに集約しパスで分ける。ポート分離が必要な配備(APNs 互換だけ別ポート等)は `Bun.serve` を複数立てる設定で吸収する(同一プロセス内、ハンドラ共有)。

| パス接頭辞 | 用途 | 認証(初版案) |
|---|---|---|
| `/`、`/assets/*` | Web コンソール静的ファイル | なし(ローカル前提。§14 U-11) |
| `/api/*` | コンソール用 Control API(§10) | ローカル前提。将来 Bearer |
| `/api/stream` | コンソール用リアルタイム配信(WebSocket) | 同上 |
| `/3/device/<token>` | 疑似 APNs 受信(APNs HTTP API 写像、§7) | `apns-topic` 等ヘッダ受理のみ検証は緩い(§7) |
| `/__sim/*` | シミュレータ専用(手動起床、到達ログ等) | 同 `/api` |
| `/stub-mdm/*` | 内蔵スタブ MDM(**テスト/デモ用ハーネス**。製品としての MDM サーバーは別リポ `headless_mdm_server` であり本リポには含まない: §11、U-02 決定済み) | デバイス証明書想定だが初版は無検証可 |

## 2. 実行モデル(台数非依存の非同期実行)

### 2.1 DeviceActor

- デバイス 1 台 = `DeviceActor` 1 個。内部に単一の Promise チェーンによる直列キューを持ち、**同一デバイスの処理は常に直列**(状態競合を構造的に排除)、デバイス間は並行。
- アクターはイベントでだけ起動する: `WakeEvent`(疑似 APNs/手動)、`TimerEvent`(DDM FullReport、再試行、ソフトウェア更新期限等)、`ConsoleAction`(ロック、アンロック、パスコード設定等)、`InboundResult` は持たない(MDM はプッシュ駆動でサーバーから直接は来ない)。
- アイドルなデバイスのコストは状態オブジェクト+タイマーヒープのエントリのみ。N=1,000 でも待機コストはほぼ線形メモリのみ(目標値であり実測は実装後、推測)。

```ts
// src/contracts/actor.ts (凍結対象: §12)
type DeviceEvent =
  | { kind: "wake"; topic: string; pushMagic: string; apnsId?: string; source: "apns" | "manual" | "poll" }
  | { kind: "timer"; timerId: string }
  | { kind: "action"; action: ConsoleAction }
  | { kind: "restore" };               // 起動時復元後の自発処理(未報告結果の再送等)
interface DeviceActor {
  enqueue(ev: DeviceEvent): void;        // 直列キューへ投入、完了は待たない
  run(ev: DeviceEvent): Promise<void>;   // テスト/コンソールの同期実行用
  snapshot(): DeviceSnapshot;            // 読み取り専用の現在状態(コンソール射影用)
}
```

### 2.2 グローバルスケジューラと同時実行制御

- タイマーはデバイス毎の `setTimeout` ではなく単一のタイマーヒープ(`Scheduler`)で管理し、最速の期限にだけ実タイマーを張る。永続化された期限は再起動時に再登録する(§6)。
- 外向き HTTP(CheckIn/Connect/SCEP/Asset 取得)は全体でセマフォ制御する(`maxConcurrentOutbound`、既定 32・設定可)。一斉起床(N 台同時プッシュ)でもソケット枯渇と対向サーバー過負荷を防ぐ。ベンチマーク用途では設定で引き上げる(mdmb の `-w` 相当)。
- CPU 負荷の高い処理(大きな plist 解析、CMS 署名、RSA 鍵生成)はイベントループを塞ぐ。初版は同期実行を許容し、計測の上で必要なら Bun `Worker` へ逃がす(未決 U-12)。鍵生成は登録時のみで頻度が低い。

### 2.3 バックプレッシャ/失敗時

- Connect 結果の再送、CheckIn の再試行は指数バックオフ+上限を持ち、タイマーイベントとしてスケジュールする(プロセスを止めない)。
- 1 デバイスの例外はそのアクター内で捕捉し ErrorChain 化/ログ化する。プロセス全体を落とさない(mdmb の堅牢ループを踏襲)。

## 3. デバイス状態機械

```text
                 register(mobileconfig 投入 or コンソール作成)
  (なし) ─────────────────────────────▶ created
 created ──installProfile──▶ enrolling ──Authenticate 200──▶ enrolling(継続)
 enrolling ──TokenUpdate 200──▶ enrolled ──┐
 enrolled ──erase──▶ erasing ──▶ created(初期化済) または return-to-service
 enrolled ──removeProfile(MDM)──▶ unenrolling ──CheckOut 試行──▶ created
 enrolled ──401 受信──▶ unenrolled 相当: MDM プロファイル削除 ──▶ created
 どの状態でも ──プロセス停止──▶ (永続化から復元)
```

直交する副状態(状態機械とは別軸で保持し、NotNow 判定・画面モック・述語評価が参照する):

| 副状態 | 値 | 影響 |
|---|---|---|
| `lockState` | `unlocked` / `locked` / `locked-before-first-unlock` | NotNow 返却条件、画面モック |
| `awaitingConfiguration` | bool | Setup Assistant 停止中。`DeviceConfigured` で解除 |
| `lostMode` | off / on(+メッセージ等) | 画面モック、`DeviceLocation` 可否 |
| `passcode` | present / absent(+疑似値) | DDM `passcode.is-compliant/is-present`、`ClearPasscode` |
| `ddmEnabled` | bool(不可逆、一度 true で false に戻らない) | DDM エンジン起動 |
| `supervised` / `enrollmentType` | bool / `device`・`user`・`account-device` 等 | コマンド可否、送信禁止フィールド分岐 |
| `pendingResult` | Connect 未報告結果 0..1 件 | 再開後の再送(§5) |
| `power` | on / off / restarting(演出用) | コンソール操作、RestartDevice/ShutDownDevice の疑似実行 |

状態遷移の完全な目録は [BEHAVIOR.md §6](./BEHAVIOR.md)。遷移は必ず「永続化 → 外部副作用(送信)」の順で行う(§6.3)。

## 4. 登録(Enrollment)処理

本命はプロファイルベース Device Enrollment(mdmb と同じ入口)。処理順は実機および mdmb の Payload 依存順ソート(SCEP→MDM)を踏襲する。

```text
.mobileconfig 投入(コンソール / API / ファイル)
  → PlistCodec で解析、TopLevel 検証(PayloadType=Configuration, PayloadVersion=1 等)
  → Payload 分類+依存順ソート: 証明書(CA) → identity 取得(SCEP/ACME/PKCS#12) → com.apple.mdm → その他
  → SCEP: 鍵生成 → GetCACaps/GetCACert → CSR(PKCS#10 を PKCS#7 で包む) → 証明書取得(PENDING は Retries/RetryDelay)
  → Keychain に鍵・証明書・Identity を保存
  → MDM payload 保存(Topic/ServerURL/CheckInURL/AccessRights/SignMessage/ServerCapabilities/
     CheckOutWhenRemoved/IdentityCertificateUUID)
  → CheckIn: Authenticate → (成功で) TokenUpdate(Token/PushMagic は疑似値を生成して永続化)
  → enrolled
```

- 検証ルール(mdmb `ValidateProfileInstall` 踏襲): MDM payload は 1 個まで、登録済みの再登録は拒否、MDM 経由再配布時は ServerURL 一致必須、同一 PayloadIdentifier は置換。
- 署名付きプロファイルの CMS 検証、暗号化(`EncryptedPayloadContent`)復号の扱いは未決(U-05)。初版は「署名は剥がして受理し SignerCertificates を記録、検証はしない」を推奨案とする。
- User Enrollment は `enrollmentType` 分岐(UDID 等の禁止フィールドを送らず EnrollmentID を使用)。ADE はデバイス側の見え方(supervised、削除禁止、AwaitingConfiguration)のみ再現する疑似 ADE モード(§14 U-07)。

## 5. MDM CheckIn / Connect 処理

### 5.1 Transport 層(`MdmTransport`)

mdmb の `protocol/transport.go` と同様、署名と HTTP の詳細をここへ閉じ込める。

```ts
interface MdmTransport {
  checkIn(msg: CheckInMessage): Promise<CheckInResponse>;  // PUT CheckInURL(欠落時 ServerURL)
  connect(report: ConnectReport): Promise<MdmCommand | null>; // PUT ServerURL、空ボディで null
}
```

- CheckIn: HTTP PUT、plist 本体、`SignMessage=true` 時は `Mdm-Signature`(Base64 CMS detached 署名)ヘッダ付加。メソッド/Content-Type の一次資料上の明文は前段調査で未確認だが、mdmb 実装(PUT + `application/x-apple-aspen-mdm-checkin`)を採用する(§14 U-03)。
- Connect: HTTP PUT ServerURL、`Content-Type: application/x-apple-aspen-mdm; charset=UTF-8`、XML plist。3xx は追従するが開始 URL は毎回 MDM payload のものを使う。
- クライアント認証: identity 証明書による mTLS が本物。Bun `fetch` の TLS オプションで cert/key を提示する想定だが実経路は未検証(U-04)。実サーバーが SignMessage 方式のみで足りるか(mTLS 必須サーバーの有無)も対象サーバー依存で未決。抽象化により後から差し替え可能にする。
- TLS サーバー検証: ローカル MDM 向けにカスタム CA / 検証緩和を設定可能にする(mdmb に欠けていた点)。

### 5.2 CheckIn クライアント

送信種別は 9 種(Authenticate/TokenUpdate/CheckOut/UserAuthenticate/DeclarativeManagement/Set・GetBootstrapToken/GetToken/ReturnToService)。うち本製品の対象範囲と優先度は [BEHAVIOR.md §2](./BEHAVIOR.md)。共通事項:

- 200 以外は失敗として状態機械へ反映する(Authenticate 失敗 = 登録失敗)。401 は MDM プロファイル削除(管理離脱)として扱う(Apple 文書の明記)。
- CheckOut は best-effort(失敗しても削除続行・再送しない)、`CheckOutWhenRemoved=true` 時のみ。
- TokenUpdate は Token/PushMagic/UnlockToken の変更時に再送できる。値はデバイス状態として永続化する。

### 5.3 Connect ループ

```text
WakeEvent(PushMagic 照合 OK)
  → pendingResult があればそれを、無ければ Status=Idle を PUT
  → 応答: 空ボディ → 終了 / コマンド plist{CommandUUID, Command{RequestType,...}} → 実行
  → 結果 dict{CommandUUID, Status, UDID, ErrorChain?, 固有キー} を pendingResult として永続化
  → 次の PUT で報告し、2xx を受けたら pendingResult を消す(ループ継続)
```

- 切断/非 200 の間は結果を保持し再接続で再送する(重複報告は CommandUUID で対応付けられる前提)。中断・再開を跨いでも同じ。
- コマンド実行は `CommandDispatcher` が RequestType で振り分ける(全 67 種の目録と優先度は [BEHAVIOR.md §3](./BEHAVIOR.md))。判定順: 形式検証(CommandFormatError)→ 対応 OS/権限(AccessRights)/監視対象要否(Error)→ NotNow 条件 → 実行(Acknowledged/Error)。
- ハンドラ例外時は Status=Error + ErrorChain を自動生成してループを継続する(mdmb 踏襲。mdmb の内部コード 99998/99999 は流用せず、ドメイン/コード体系は BEHAVIOR §7 で定義)。
- NotNow を最後に返して切断された場合、条件変化(アンロック等)でデバイスが自発 Connect する。iOS で NotNow を返さない保証コマンド(DeviceInformation 等 8 種)は分岐で除外する。

### 5.4 プロファイル/状態の適用

`ProfileEngine` が plist 検証・PayloadIdentifier 置換・種別毎の状態反映を行う。未知 PayloadType は保持して ProfileList で返す(動作はしない)。クエリ系コマンド(DeviceInformation 約 86 項目、ProfileList、InstalledApplicationList 等)は状態 DB からの射影で応答を生成する(`QueryProjector`)。Settings コマンドの 20 Item は状態更新+画面モック反映に直結させる。

## 6. 永続化(中断・再開)

### 6.1 方式と理由

- `bun:sqlite` 単一ファイル(既定 `data/simulator.db`、WAL モード)+ blob ディレクトリ `data/blobs/`。
- 理由: (1) 追加依存なしで Bun に同梱。(2) 「状態遷移+保留結果+宣言ストア更新」を 1 トランザクションで原子化でき、 kill -9 相当の中断でも不整合を避けられる。(3) mdmb の bbolt 単一ファイル運用感(配布・バックアップが容易)を継承できる。(4) 台数増加時もインデックスで足り、JSON ファイル群より一括操作が速い。
- WAL の Bun 上動作は未検証のため、実装初期にプローブで確認する(ISSUES の基盤タスクに含めた)。使えなければ通常ジャーナルで代替可能。

### 6.2 スナップショット対象

| 対象 | 内容 | 保存先 |
|---|---|---|
| デバイス基本 | UDID、EnrollmentID、シリアル、モデル、OS/ビルド、名前、supervised、enrollmentType | `devices` |
| 登録情報 | MDM payload 全キー、Topic、URL 群、AccessRights、ServerCapabilities | `devices` / `enrollments` |
| 疑似 APNs 資格 | Token、PushMagic、UnlockToken | `enrollments` |
| Keychain | 鍵(PKCS#8)、証明書(DER)、Identity 参照、SCEP 署名者 | `keychain_items`(blob 参照可) |
| プロファイル | 生 plist バイト、PayloadIdentifier/UUID、ペイロード要約、SignerCertificates、IsEncrypted | `profiles` + blobs |
| 状態機械 | 状態、副状態(§3)、pendingResult、再試行カウンタ・次回期限 | `devices` / `timers` |
| 導入物 | アプリ一覧・状態、証明書一覧、Settings 反映値、デバイス情報 86 項目の素材値 | `device_state`(JSON) |
| DDM | DeclarationsToken、宣言実体(Identifier→Type/ServerToken/Payload)、active/valid/reasons、実効設定、購読集合、最終送信 StatusItems、FullReport 最終送信時刻、ddmEnabled | `ddm_*` |
| 疑似 APNs | token 毎の最新未達プッシュ(合体済)、到達ログ(直近 N 件) | `push_pending` / `push_log` |
| イベントログ | 遷移・送受信・エラー(コンソール表示と監査用、ローテーション有) | `events` |

### 6.3 書き込み規約

- **送信前に保存する**: Connect 結果は PUT 前に pendingResult として commit する。CheckIn 前に遷移意図を保存し、応答で確定する。
- 再開時: 全デバイスを復元 → タイマー再登録 → `pendingResult` 保持デバイスと未達プッシュ保持デバイスへ `restore` イベントを投入する。
- 秘密鍵の静止時暗号化は未決(U-10)。初版推奨は平文+ファイル権限(ローカル検証ツール前提)、と明記する。

## 7. 疑似 APNs 設計

### 7.1 起床フロー

```text
MDM サーバー ──POST /3/device/<token-hex> {mdm:PushMagic}──▶ PseudoApns
  PseudoApns: token→デバイス解決、token 毎に最新 1 件だけ保存(APNs 的合体)、expiration 破棄
            → WakeEvent を対象 DeviceActor へ(同一プロセス内はイベントバス直接配送)
  DeviceActor: PushMagic が現登録の値と一致する場合のみ Connect 開始(不一致は無音で破棄)
```

デバイス側の条件を本物と一致させることで、起床経路だけを差し替える検証(§11)が可能になる。プロファイル削除後の旧 PushMagic プッシュを聞かない挙動も同じ仕組みで再現される。

### 7.2 API 形状(本物 APNs HTTP API の HTTP/1.1+JSON 写像)

| 項目 | 仕様 |
|---|---|
| 送信 | `POST /3/device/<token-hex>`。ヘッダ `apns-topic`、`apns-push-type: mdm`、`apns-id`、`apns-expiration`、`apns-priority` を受理。ボディは `{"mdm":"<PushMagic>"}` のみが正規形 |
| 成功応答 | `200` + `apns-id` ヘッダ |
| エラー応答 | APNs 互換の `{reason: ...}` + 対応ステータス(BadDeviceToken=400、BadTopic=400、PayloadEmpty=400、PayloadTooLarge=413、TopicDisallowed=403 等。完全表は未決 U-06 の確認後に固定) |
| 保存規則 | token 毎に最新 1 件のみ保持し合体する。デバイスが「圏外/電源 off」相当のときは保持し、復帰時に 1 度だけ配送。expiration 経過で破棄 |
| 購読(外部用) | WebSocket `/api/stream` 系とは別に将来のプロセス分離用として予約する。初版は同一プロセス内のため未実装でよい(インターフェースのみ定義) |
| シミュレータ専用 | `POST /__sim/wake {udids: string[]}`(コンソールの一括起床。PushMagic 照合は行う)、到達ログ取得 `GET /__sim/push-log?udid=` |

```ts
interface PushIngress {            // MDM サーバー側境界(APNs 互換 HTTP ハンドラが実装)
  send(tokenHex: string, headers: ApnsHeaders, payload: { mdm: string }): Promise<PushReceipt>;
}
interface WakeBus {                // デバイス側境界(初版は in-process 実装)
  wake(deviceUdid: string, ev: WakeEvent): void;
}
```

### 7.3 フォールバック起床

実 MDM が APNs 送信先(api.push.apple.com 固定)を差し替えられない場合に備え、起床経路を 3 段用意する: (1) APNs 互換受信(本命)、(2) MDM の webhook/ログを購読して WakeEvent へ変換するアダプタ(製品毎)、(3) mdmb 式の手動/定期 Connect(コンソールの「今すぐ接続」+デバイス毎ポーリング間隔)。(2)(3) は `WakeBus` への別入口として実装し、デバイス側コードは不変に保つ。

## 8. DDM(宣言型デバイス管理)処理

同期は REST ではなく **CheckIn ラップ型**(MessageType=DeclarativeManagement、Endpoint 文字列で操作を区別)が実仕様。前段調査で依頼文の REST パス想定は否定されている。

```text
APNs 起床 → Connect → コマンド DeclarativeManagement 受信
  初回: DDM エンジン有効化(ddmEnabled=true、不可逆。解除は全宣言削除で代替)
  Data(base64 TokensResponse JSON)あり → DeclarationsToken 比較
  Data なし → CheckIn Endpoint=tokens で取得
  一致 → 終了 / 不一致 → Endpoint=declaration-items で Manifest 取得
    → 新規 Identifier / ServerToken 不一致のみ Endpoint=declaration/<種別>/<Identifier> で取得
      (取得は Promise 並行可。404 は当該宣言を削除)
    → Manifest に無い端末側宣言を削除(un-apply) → 新規/変更を検証 → 適用(適用順序は直列)
    → 述語再評価 → management.declarations 等の差分を Endpoint=status で報告
```

部品分割(詳細な挙動目録は [BEHAVIOR.md §5](./BEHAVIOR.md)):

| 部品 | 責務 |
|---|---|
| `DdmSyncClient` | CheckIn 4 操作(tokens/declaration-items/declaration/status)。応答は plist でなく生 JSON |
| `DeclarationStore` | §6.2 の DDM 永続化、Manifest 差分計算 |
| `PredicateEngine` | NSPredicate サブセットの解析/評価(`@status(name)`、比較、AND/OR/NOT)。parse 不能/eval 不能/false を理由コードで区別 |
| `ApplyEngine` | apply 種別(combined/multiple/single)とキー別 combinetype(boolean-or、number-max 等)による実効設定算出 + 型別ハンドラ |
| `AssetFetcher` | Reference.DataURL 取得(MDM 認証/None)、ContentType/Size/SHA-256 検証、credential のデシリアライズ |
| `StatusEngine` | status item 値プロバイダ、購読集合に対する差分報告、約 24h 周期 FullReport(シミュレータでは加速設定可が望ましい: 推測)、ドット名→入れ子 dict 変換 |

型別ハンドラの初版範囲(passcode.settings、app.managed、softwareupdate.*、legacy、status-subscriptions を実ハンドラ、その他は汎用保存+コンソール表示)は推奨案であり未決(U-08)。未知 Type/未知キーは落とさず valid=invalid + 理由コードで保持する(拡張性)。

## 9. (予約)疑似 OS 状態

デバイス情報クエリ、画面モック、DDM 述語/status が参照する「疑似 OS 状態」は単一の `SimOsState` としてデバイス毎に保持する: ハードウェア情報(モデル/容量/バッテリー等)、ネットワーク(Wi-Fi/キャリア/MAC 等)、アプリ、証明書、壁紙、Bluetooth 等の Settings 反映値、OS 更新カタログ(疑似版数。実仕様の GDMF 依存は再現しない)、現在時刻オフセット(テスト用加速時計の要否は未決 U-13)。生成規則は mdmb の `New()`(UDID=大文字 UUID、シリアル 12 文字)を iOS 値へ置換して踏襲する。

## 10. Web コンソール(デバイスファーム風)

### 10.1 画面モック描画方式

実画面のエミュレーションはしない。デバイス状態から画面モデルへ射影する純粋関数で描く。

```ts
// src/console/screen.ts
type ScreenModel =
  | { kind: "off" }
  | { kind: "setup"; awaitingConfiguration: boolean }        // Setup Assistant
  | { kind: "lock"; message?: string; lostMode: boolean }    // ロック画面(DeviceLock/LostMode 文言)
  | { kind: "passcode" }                                     // パスコード入力(演出)
  | { kind: "home"; wallpaper?: string; apps: AppIcon[]; banners: Banner[] };
projectScreen(s: DeviceSnapshot): ScreenModel
```

- クライアントは DOM/CSS で iPhone 風フレームに ScreenModel を描画する(壁紙は Settings/Profile の画像 data を blob 配信、アプリアイコンは bundle ID から生成するプレースホルダ+名前)。
- 反映元: InstallApplication/app.managed の状態(ダウンロード中リング等)、DeviceLock の Message/PhoneNumber、EnableLostMode、壁紙 Settings、EraseDevice 後の初期化、AwaitingConfiguration。
- 自由なタッチ操作は提供しない(要件)。画面上の操作は定義済みアクション(ロック解除、パスコード入力モック、再起動等)のボタンに限る。
- 一覧画面は仮想スクロール+サムネイル描画間引きで N 台に対応する(全台の画面を毎フレーム描かない)。状態変化は WebSocket で差分配信する。

### 10.2 Control API(単体/一括操作)

操作対象は 2 種を区別する: **デバイスアクション**(シミュレータ局所操作。実機の利用者/環境の振る舞い)と **MDM コマンド起票**(サーバー側の行為。外部 MDM 接続時は本製品からは起票できず、内蔵スタブ利用時のみ可能: §11/U-02)。API は前者を中心にし、後者はスタブ有効時の別名前空間にする。

| メソッド/パス | 内容 | 一括 |
|---|---|---|
| `GET /api/devices?filter=` | 一覧(要約+画面モデル) | - |
| `POST /api/devices` | 生成 `{count, template}`(モデル/OS/supervised 等) | count |
| `GET /api/devices/:udid` | 詳細(状態、登録情報、画面、DDM 適用状況) | - |
| `DELETE /api/devices/:udid` / `POST /api/devices/delete {udids}` | 削除(登録中は CheckOut 試行の有無を選べる) | ✓ |
| `POST /api/devices/:udid/enroll` | .mobileconfig アップロードで登録開始 | 同一ファイルを複数台へは `{udids}` 版 |
| `POST /api/actions` | アクション実行 `{udids: string[]|"all", action, params}` | ✓ |
| `GET /api/devices/:udid/profiles` | 配布設定の閲覧(プロファイル・ペイロード要約、宣言一覧と実効設定) | - |
| `GET /api/devices/:udid/events` | イベントログ(送受信 plist/JSON の閲覧を含む) | - |
| `WS /api/stream` | 状態差分・画面差分・ログの配信 | - |

アクション種別(`ConsoleAction`): `wake`(今すぐ Connect)、`token-update`、`lock`/`unlock`、`set-passcode`/`clear-passcode-sim`、`power-on/off`、`restart-sim`、`set-awaiting-configuration`、`change-os-version`(述語/status 再評価の誘発)、`install-app-sim`/`remove-app-sim`(利用者操作の模倣)、`reset`(工場初期化相当)、`unenroll`(プロファイル削除模倣)。一括実行は対象毎の成否を配列で返し、部分失敗を許す。mdmb の `-uuids all|列挙|stdin` の対象選択モデルを UI の複数選択+フィルタ全選択へ転用する。

### 10.3 配布設定の閲覧

プロファイルはトップレベル情報+ペイロード一覧(種別、Identifier、主要キーの要約、未知種別は生 plist ツリー)を表示する。DDM は宣言一覧(active/valid/reasons)、実効設定、最後に送った StatusReport を表示する。いずれも読み取り専用(変更は MDM サーバー側の行為)。

## 11. 実 MDM サーバー接続時の差し替え点

| 差し替え点 | インターフェース | 外部(実/OSS)MDM 時 | 内蔵スタブ時(テスト/デモ用ハーネス) |
|---|---|---|---|
| CheckIn/Connect 送信 | `MdmTransport`(§5.1) | 実 URL へ HTTPS。mTLS/Mdm-Signature/TLS 検証はサーバー要件で切替 | 同一プロセス内でも HTTP 経由にし、実経路と乖離させない |
| 起床経路 | `WakeBus` への入口(§7.3) | APNs 互換受信 / webhook アダプタ / 定期 Connect のいずれか | スタブが疑似 APNs へ直接 POST する |
| APNs 宛先差し替え可否 | (サーバー製品依存) | NanoMDM/MicroMDM 等 OSS は要個別検証(未検証: U-09)。向けられなければ (2)(3) へ | 自前なので可 |
| SCEP/ACME | `IdentityProvider` | 実 SCEP サーバーへ本物クライアント | スタブ同梱の簡易 SCEP か自己署名発行 |
| コマンド起票 UI | `/stub-mdm/*` 名前空間 | 無効(サーバー側管理画面/API が担う) | コンソールからキュー投入可能 |

## 12. ディレクトリ構成・モジュール境界(並行実装用)

原則: **契約(型とインターフェース)を先に凍結し、実装はディレクトリ単位で所有者を分ける**。他モジュールの内部ファイルは import せず、各ディレクトリの `index.ts` 公開面と `src/contracts/` のみを import する。共有状態への書き込みは `persistence` のリポジトリ経由に限る。

```text
headless_mdm_kit/
├─ package.json / tsconfig.json / bunfig.toml
├─ docs/  ARCHITECTURE.md  BEHAVIOR.md  ISSUES.md
├─ data/  simulator.db(WAL)  blobs/            # 実行時生成(.gitignore)
├─ src/
│  ├─ main.ts                 # 起動配線のみ(凍結後は最小変更)
│  ├─ config.ts               # 設定型+読み込み
│  ├─ contracts/              # ★凍結対象: 型とインターフェースのみ、実装なし
│  │  ├─ device.ts            # DeviceSnapshot, SimOsState, 状態機械の型
│  │  ├─ actor.ts             # DeviceEvent, DeviceActor, ConsoleAction
│  │  ├─ mdm.ts               # CheckInMessage, ConnectReport, MdmCommand, ErrorChain
│  │  ├─ ddm.ts               # Declaration, TokensResponse, StatusReport, Reason
│  │  ├─ push.ts              # PushIngress, WakeBus, ApnsHeaders
│  │  └─ transport.ts         # MdmTransport, IdentityProvider
│  ├─ plist/                  # PlistCodec(XML/バイナリ、data/date 変換)【所有: 基盤】
│  ├─ persistence/            # schema.ts(★凍結), repositories, BlobStore【基盤】
│  ├─ core/                   # Scheduler(タイマーヒープ), Semaphore, EventLog【基盤】
│  ├─ device/                 # DeviceActor 実装, DeviceRegistry, 状態機械, SimOsState 生成【core】
│  ├─ keychain/               # Keychain, SCEP/ACME/PKCS#12 クライアント, CMS 署名【crypto】
│  ├─ mdm/                    # MdmTransport 実装, CheckInClient, ConnectLoop,
│  │                          # CommandDispatcher, handlers/(コマンド毎ファイル), QueryProjector【mdm】
│  ├─ profile/                # ProfileEngine(検証・置換・適用), payloads/(種別毎ファイル)【mdm】
│  ├─ ddm/                    # DdmSyncClient, DeclarationStore, PredicateEngine,
│  │                          # ApplyEngine, handlers/(宣言型毎ファイル), AssetFetcher, StatusEngine【ddm】
│  ├─ push/                   # PseudoApns(APNs 互換 HTTP), WakeBus 実装, フォールバック起床【apns】
│  ├─ stubmdm/                # 内蔵スタブ MDM(テスト/デモ用ハーネス): CheckIn/Connect 受信、コマンドキュー【stub】
│  ├─ console/                # Control API ハンドラ, ScreenProjector, WS 配信【console】
│  └─ web/                    # 静的フロントエンド(HTML/CSS/JS、ビルド不要を基本とする)【console】
└─ test/                      # bun test。モジュール境界に沿って配置、フィクスチャは test/fixtures/
```

競合回避ルール:

1. `src/contracts/*` と `persistence/schema.ts` は最初の基盤タスクで凍結する。変更は全担当への周知を伴う単独コミットに限る。
2. コマンドハンドラは `mdm/handlers/<request-type>.ts`、宣言ハンドラは `ddm/handlers/<type>.ts`、ペイロード適用は `profile/payloads/<type>.ts` と 1 種 1 ファイルにし、登録は各ディレクトリ内のレジストリ表 1 行追加で済ませる(他人のファイルを編集しない)。
3. `main.ts` の配線と `console` のルート表は追記型の配列にし、同時編集の衝突面を 1 行単位に抑える。
4. テストフィクスチャ(plist/宣言 JSON の実例)は `test/fixtures/` に出典コメント付きで蓄積し、モジュール横断で再利用する。

主要モジュールの公開インターフェース(抜粋。完全な型は実装時に contracts へ):

| モジュール | 公開面 | 依存してよい相手 |
|---|---|---|
| `plist` | `parsePlist(bytes): unknown`, `buildPlist(value): Uint8Array` | なし |
| `persistence` | `DeviceRepo`, `ProfileRepo`, `DdmRepo`, `PushRepo`, `EventRepo`, `BlobStore` | contracts |
| `device` | `DeviceRegistry.create/get/all`, `DeviceActor`(§2.1) | contracts, persistence, core |
| `mdm` | `createMdmTransport(device)`, `runConnectLoop(actor)`, `dispatchCommand(cmd, ctx)` | contracts, plist, keychain, profile |
| `ddm` | `handleDeclarativeManagementCommand(ctx, data?)`, `reevaluate(actor)`, `collectStatus(actor)` | contracts, mdm(CheckIn 経由のみ), profile(legacy 委譲) |
| `push` | `apnsHttpHandler`, `wakeBus` | contracts, device(Registry 経由) |
| `console` | `controlApiHandler`, `projectScreen` | contracts, device, persistence(読み取り) |
| `stubmdm` | `stubMdmHandler`, `queueCommand(udid, cmd)` | contracts, plist, push |

## 13. 設定・起動

```bash
bun run src/main.ts            # 既定: http://127.0.0.1:8787、data/simulator.db
```

主な設定(env または設定ファイル): ポート/ホスト、DB パス、`maxConcurrentOutbound`、DDM FullReport 周期(加速用)、デバイス毎ポーリング起床間隔、TLS(CA/検証緩和)、スタブ MDM 有効化、ログレベル。HTTPS 終端(Bun.serve tls)は未検証のため、必要時はリバースプロキシ前提を初版推奨とする(U-11)。

## 14. 未決事項(判断不能 → 推奨案併記)

| ID | 事項 | 推奨案(暫定) | 影響 |
|---|---|---|---|
| U-01 | MDM サーバー側の扱い | 決定済み: 別リポジトリ `headless_mdm_server` へ分離。本リポはシミュレータ+コンソールのみ | リポ構成全体 |
| U-02 | 内蔵スタブ MDM サーバーを初版に含めるか(単体でコマンド実行デモ/テストが可能になる) | 決定済み: **テスト/デモ用ハーネスとして残す**(ユーザー決定)。製品の MDM サーバーは別リポ `headless_mdm_server` であり、スタブは実サーバー接続時の代替ではない | コンソールの「コマンド実行」はスタブ利用時のみ可能 |
| U-03 | CheckIn の HTTP メソッド/Content-Type の一次確認(旧仕様書) | mdmb 実装(PUT + checkin 用 Content-Type)を暫定採用し、実サーバー接続試験で確定 | Transport |
| U-04 | Bun fetch での mTLS(cert/key 提示)と SignMessage の要否配分、CMS(PKCS#7)ライブラリ選定 | プローブタスクを最優先に置く。CMS は Bun/Node 互換ライブラリ調査から | keychain/transport 全体 |
| U-05 | 署名/暗号化プロファイルの検証・復号範囲、OTA Phase1 署名の再現範囲 | 初版は署名を剥がして受理(検証なし)、暗号化は Error。OTA は検証無効化サーバー向け任意 | profile |
| U-06 | APNs ヘッダ完全表(apns-push-type=mdm 時の必須/既定)と疑似 APNs の厳密度 | 公式表をブラウザで確認後に §7.2 を固定。当面は緩く受理 | push |
| U-07 | ADE/Account-driven 登録の再現範囲(ABM 側モック要否、well-known 発見後フロー) | デバイス側の見え方のみ(疑似 ADE)。Account-driven は後回し | 登録 |
| U-08 | DDM: 名乗る iOS 版数と client-capabilities 範囲、49 種 Configuration の実ハンドラ範囲、NSPredicate 対応範囲、StatusReason casing(Code/code)、management.declarations 暗黙購読、Activation 原子性(スキーマ vs WWDC21 の矛盾) | 版数は接続先サーバー決定後に固定。ハンドラは §8 推奨範囲。casing は小文字(実例 JSON 優先)。原子性は「1 つの失敗は他を妨げない」スキーマ優先 | ddm |
| U-09 | 主要 MDM(NanoMDM/MicroMDM/商用)が APNs 送信先を疑似 APNs へ向けられるか | 対象サーバーを 1 つ決めて接続試験するタスクを立てる | push/検証計画 |
| U-10 | 秘密鍵・トークンの静止時暗号化 | 初版は平文+ファイル権限とし文書に警告 | persistence/keychain |
| U-11 | コンソールの認証・HTTPS・公開範囲 | 初版は localhost 限定・認証なし。公開する設計にはしない | console |
| U-12 | CPU 負荷処理の Worker 分離要否(鍵生成/CMS/大 plist) | 実測後に判断 | core |
| U-13 | テスト用加速時計(FullReport 24h、更新期限、再試行間隔の一括短縮) | 時刻係数を設定化する(推奨: 導入) | core/ddm |
| U-14 | Bootstrap Token / GetToken / ReturnToService の実装要否(主に macOS/iOS 26 ADE) | 不透明 blob の預託・取得のみ P2 で用意し既定 off | checkin |
| U-15 | GitHub Issues が無効化されている(has_issues=false)。有効化の担当・時期 | ISSUES.md の作成手順で有効化を第 1 手順とする | 運用 |
| U-16 | 古典 OS 更新コマンド(AvailableOSUpdates 等)の現行存続(schema に Removed 表記) | DDM softwareupdate を本命とし古典は P2 | mdm |

## 15. 出典

- apple/device-management(release ブランチ、iOS/macOS 27.2 スキーマ): `mdm/checkin/*.yaml`、`mdm/commands/*.yaml`、`mdm/profiles/*.yaml`、`declarative/**`、`examples/` — https://github.com/apple/device-management
- Apple Developer Documentation(DeviceManagement): check-in / sending-mdm-commands-to-a-device / handling-notnow-status-responses / integrating-declarative-management 等 — https://developer.apple.com/documentation/devicemanagement
- Sending notification requests to APNs — https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns
- WWDC21 10131(宣言型管理)— https://developer.apple.com/videos/play/wwdc2021/10131/
- jessepeterson/mdmb(README + 全 Go ソース)— https://github.com/jessepeterson/mdmb
- ワークスペース実機確認(Bun 1.4.0、bun:sqlite、`plist`/`bplist-*` 往復)は前段調査による。


