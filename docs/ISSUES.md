# ISSUES — GitHub Issue 化タスク一覧

[ARCHITECTURE.md](./ARCHITECTURE.md) / [BEHAVIOR.md](./BEHAVIOR.md) を Issue 駆動で実装するための起票原稿。

## 0. 起票の前提と手順

1. **GitHub Issues が無効化されている**(前段調査で `has_issues=false` を確認済み、リポジトリ YusukeIwaki/headless_mdm_kit は PRIVATE)。最初の手順はリポジトリ Settings で Issues を有効化すること。担当・時期は未決(ARCHITECTURE U-15)。
2. 次に §1 のラベルを `gh label create` で一括作成する(既存はデフォルトラベル 10 件のみでカスタムはゼロ。デフォルトの扱いは §1.3)。
3. §3 の一覧を ID 順に起票する。ID(I-01 等)は原稿内の参照用であり、実際の Issue 番号に読み替える際は「依存」列の ID も置換する。各 Issue 本文には該当する BEHAVIOR の項目 ID と ARCHITECTURE の節をリンクする。
4. マイルストーン案: M1=登録→起床→Connect の一周(I-01〜I-16 の P0)、M2=コマンド拡充+プロファイル適用、M3=DDM、M4=コンソール完成+実サーバー接続検証。起票時に作成する。

## 1. ラベル設計

命名規約: `<軸>:<値>` の接頭辞方式。全 Issue に `area:` と `type:` と `priority:` を最低 1 つずつ付ける。

### 1.1 area(対象領域)

| ラベル | 色 | 説明 |
|---|---|---|
| `area:core` | `#5319E7` | アクター/スケジューラ/永続化/設定などの基盤 |
| `area:mdm` | `#0052CC` | CheckIn/Connect/コマンド/プロファイル(MDMv1) |
| `area:ddm` | `#006B75` | 宣言型デバイス管理(同期・適用・ステータス) |
| `area:apns` | `#1D76DB` | 疑似 APNs と起床経路 |
| `area:console` | `#0E8A16` | Web コンソール/Control API/画面モック |
| `area:crypto` | `#B60205` | SCEP/ACME/Keychain/CMS 署名/TLS |
| `area:stubmdm` | `#FBCA04` | 内蔵スタブ MDM サーバー(任意) |
| `area:infra` | `#C5DEF5` | CI/テスト基盤/リポジトリ運用 |

### 1.2 type / priority / status / その他

| ラベル | 色 | 説明 |
|---|---|---|
| `type:feature` | `#A2EEEF` | 新機能(デフォルト enhancement の後継) |
| `type:bug` | `#D73A4A` | 不具合(デフォルト bug と同色) |
| `type:task` | `#CFD3D7` | 調査・整備・リファクタ等の作業 |
| `type:docs` | `#0075CA` | ドキュメント(デフォルト documentation と同色) |
| `type:spike` | `#F9D0C4` | 検証用プローブ(結果を Issue に残して閉じる) |
| `priority:p0` | `#B60205` | 一周(登録→起床→コマンド)が回るために必須 |
| `priority:p1` | `#D93F0B` | 実サーバー検証で通常必要 |
| `priority:p2` | `#FBCA04` | 任意・後回し・対象外分岐 |
| `status:blocked` | `#000000` | 未決事項・外部要因で進行不可(理由を本文に明記) |
| `status:needs-decision` | `#D876E3` | 製品判断待ち(ARCHITECTURE の U-XX を参照) |
| `epic` | `#3E4B9E` | 複数 Issue の親(チェックリストで子を束ねる) |

### 1.3 既存デフォルトラベルの扱い(推奨)

前段調査で確認した既存 10 件(bug、documentation、duplicate、enhancement、good first issue、help wanted、invalid、question、wontfix、accessibility)は削除していない。推奨: bug→`type:bug`、documentation→`type:docs`、enhancement→`type:feature` に寄せ、旧ラベルは削除する。duplicate/invalid/wontfix/question/good first issue/help wanted/accessibility は運用ラベルとして残す。削除は不可逆操作のため、実行時に確認を取ること。

### 1.4 作成コマンド例

```bash
gh label create "area:core" --color 5319E7 --description "アクター/スケジューラ/永続化/設定などの基盤"
# 以下同様に §1.1/§1.2 の全ラベル。Issue 作成は §3 の順で:
gh issue create --title "I-01 のタイトル" --label "area:infra,type:task,priority:p0" --body "..."
```

## 2. 依存関係の全体像

```text
I-01(基盤) ─┬─ I-02(plist) ─┬─ I-05(登録) ─ I-06(CheckIn) ─ I-07(Connect) ─ I-08/09/10(コマンド)
             ├─ I-03(永続) ──┘        │                       │
             ├─ I-04(アクター) ───────┴─ I-11(疑似APNs) ───────┤
             └─ I-13(crypto検証) ─ I-14(SCEP) ─ I-05           ├─ I-17〜(DDM、I-07/10 後)
I-12(スタブMDM、任意) ─ I-07/I-11 と相互                        └─ I-24〜(コンソール、I-04 後すぐ並行可)
I-30(実サーバー接続) ← M1 完了後
```

## 3. Issue 一覧

本文要旨には要点と完了条件(受入)を含める。BEH=BEHAVIOR.md 項目、ARC=ARCHITECTURE.md 節。

### 3.1 基盤(M1)

| ID | タイトル | 本文要旨 | ラベル | 依存 |
|---|---|---|---|---|
| I-01 | リポジトリ基盤: Bun プロジェクト初期化と契約凍結 | package.json/tsconfig、ディレクトリ骨格(ARC §12)、`src/contracts/*` の型と `persistence/schema.ts` を置き凍結を宣言。bun test が空で通ること。受入: `bun run src/main.ts` で Bun.serve が起動して 404 を返す | area:infra, type:task, priority:p0 | - |
| I-02 | plist コーデック(XML/バイナリ、data/date 変換) | `plist`(名前付き import)+`bplist-creator/parser` で往復。apple/device-management の examples をフィクスチャ化。受入: 実例 plist の parse→build→parse が等価(BEH の前提 T 相当) | area:core, type:feature, priority:p0 | I-01 |
| I-03 | 永続化: bun:sqlite(WAL プローブ含む)+BlobStore とリポジトリ実装 | ARC §6 の表をスキーマ化。WAL 可否をプローブし結果を記録。受入: kill 後に再起動してデバイス・保留結果・タイマーが復元されるテスト(B-ST-08) | area:core, type:feature, priority:p0 | I-01 |
| I-04 | DeviceActor/Registry/スケジューラ(タイマーヒープ+セマフォ) | ARC §2/§3。直列キュー、再試行バックオフ、restore イベント。受入: 100 台生成して一斉 wake でも同時 HTTP が設定値以下、同一デバイス処理が直列(B-CON-11/12) | area:core, type:feature, priority:p0 | I-01, I-03 |
| I-13 | 【spike】Bun fetch の mTLS と CMS(PKCS#7)ライブラリ検証 | cert/key 提示、Mdm-Signature 相当の detached 署名生成を実機プローブ。ARC U-04 の判断材料を Issue に残す。受入: 可否と採用ライブラリの結論 | area:crypto, type:spike, priority:p0, status:needs-decision | I-01 |
| I-14 | Keychain と SCEP クライアント(GetCACaps/GetCACert/PKIOperation、PENDING 再試行) | B-ENR-04/05。鍵・証明書・Identity の保存、Subject 変数置換。受入: テスト用 SCEP(スタブまたはモック応答)から証明書取得し永続化・復元できる | area:crypto, type:feature, priority:p0 | I-03, I-13 |

### 3.2 MDM プロトコル(M1〜M2)

| ID | タイトル | 本文要旨 | ラベル | 依存 |
|---|---|---|---|---|
| I-05 | .mobileconfig 導入エンジン(検証・依存順ソート・置換) | B-ENR-01/02/03/08/12、B-PRF-01。署名は剥がして受理(U-05)。受入: example1.plist 相当の登録プロファイルで SCEP→MDM の順に処理され登録情報が保存される | area:mdm, type:feature, priority:p0 | I-02, I-14 |
| I-06 | CheckIn クライアント(Authenticate/TokenUpdate/CheckOut)+MdmTransport | B-CHK-01/02/04/10/11、ARC §5.1。署名/Mdm-Signature は I-13 の結論に従う。受入: テスト用モックサーバー(I-12 完成後は内蔵スタブ)相手に登録→token 更新→削除で CheckOut が送られる | area:mdm, type:feature, priority:p0 | I-05 |
| I-07 | Connect ループ(保留結果の再送、ErrorChain 自動生成、NotNow 自発再ポーリング) | B-CON-01〜12、B-ERR-01/02/03/10。受入: 切断を挟んでも結果が 1 回は届き、空ボディで終了する。ロック中の非保証コマンドが NotNow になる | area:mdm, type:feature, priority:p0 | I-06, I-04 |
| I-08 | クエリ応答: DeviceInformation(86 項目射影)/ProfileList/InstalledApplicationList | B-CMD-01/02/07。AccessRights 連動と未知キーの扱い(推測である旨をテスト名に明記)。受入: Queries の要求分だけ返る | area:mdm, type:feature, priority:p0 | I-07, I-05 |
| I-09 | 主要コマンド: InstallProfile/RemoveProfile/DeviceLock/EraseDevice/ClearPasscode/DeviceConfigured/Settings/アプリ 3 種 | B-CMD-15/16/18/20/27/28/29/33/36。1 コマンド 1 ファイル(ARC §12 ルール 2)。受入: 各コマンドで状態と画面投影素材が変わり Acknowledged/Error が妥当 | area:mdm, type:feature, priority:p0 | I-07, I-08 |
| I-10 | コマンド拡充 P1 群と判定基盤(対象外/権限/監視対象) | B-CMD-03〜06、08、13、17、19、21、22、30、31 と B-CON-09、B-ERR-05。受入: macOS 専用が未知扱いでなく対象外 Error になる(B-CMD §4.6) | area:mdm, type:feature, priority:p1 | I-09 |
| I-15 | プロファイルペイロード適用(制限/Wi-Fi/証明書/Passcode)と期限削除 | B-PRF-02〜05。受入: 制限プロファイルで Restrictions 応答が変わる | area:mdm, type:feature, priority:p1 | I-09 |
| I-16 | 残コマンド P2 群+CheckIn 任意種(BootstrapToken/GetToken/ReturnToService) | B-CMD-09〜12、23〜26、32、34、35、37、B-CHK-06/07/08。Get/Set は不透明 blob。受入: 対象種が Error でなく仕様応答になる | area:mdm, type:feature, priority:p2 | I-10 |
| I-31 | コマンド対応表の自動検証(apple/device-management 列挙との突合) | B-CMD-39。yaml の requesttype 列挙とハンドラ登録の欠落を検出するスクリプト/テスト。受入: 67 種全てにハンドラか対象外分岐が存在する | area:mdm, type:task, priority:p1 | I-10 |
| I-32 | User Enrollment 分岐と疑似 ADE モード | B-ENR-13/14、B-CHK の識別子分岐。受入: ユーザ登録で UDID 等が送られないこと、疑似 ADE で削除不可・AwaitingConfiguration 開始ができる | area:mdm, type:feature, priority:p2 | I-06 |
| I-33 | PKCS#12/ACME identity 取得 | B-ENR-06/07。ACME の HardwareBound 差異をイベント記録。受入: PKCS#12 同梱プロファイルで登録できる | area:crypto, type:feature, priority:p2 | I-14 |
| I-34 | OTA 3 フェーズ(検証無効化サーバー向け、任意) | B-ENR-15。署名が偽造不能である制約を明記。実施可否は需要判断 | area:mdm, type:feature, priority:p2, status:needs-decision | I-05 |

### 3.3 疑似 APNs / スタブ MDM(M1)

| ID | タイトル | 本文要旨 | ラベル | 依存 |
|---|---|---|---|---|
| I-11 | 疑似 APNs: APNs 互換受信+合体保存+WakeBus 配送+到達ログ | B-PSH-01〜05、ARC §7。受入: `POST /3/device/<token>` で対象だけが起床し、古い PushMagic は無音破棄され、電源 off 中は 1 件保持される | area:apns, type:feature, priority:p0 | I-04, I-06 |
| I-12 | 内蔵スタブ MDM サーバー(任意導入、U-02 判断後に着手可否) | CheckIn 受理+コマンドキュー+疑似 APNs 起床(+簡易 SCEP)。単体で M1 を一周でき、I-06〜I-09 のテスト相手になる。受入: 外部サーバーなしで 登録→コマンド→応答 がコンソールから回る | area:stubmdm, type:feature, priority:p0, status:needs-decision | I-02, I-11 |
| I-35 | 起床フォールバック(webhook アダプタ/定期 Connect) | ARC §7.3。製品毎アダプタは対象サーバー確定後。受入: ポーリング設定で疑似 APNs 未経由でもコマンドが処理される | area:apns, type:feature, priority:p1 | I-11 |
| I-36 | 【spike】APNs ヘッダ完全表の一次確認と疑似 APNs 厳密度の固定 | ARC U-06。公式表をブラウザで確認し §7.2 のエラー対応表を確定する | area:apns, type:spike, priority:p1 | I-11 |

### 3.4 DDM(M3)

| ID | タイトル | 本文要旨 | ラベル | 依存 |
|---|---|---|---|---|
| I-17 | DDM 同期クライアントと Manifest 差分/宣言ストア永続化 | B-DDM-01〜05、B-CHK-05。受入: 同一 DeclarationsToken で再取得せず、404 で宣言が消え、再起動後に再 fetch なしで復元される | area:ddm, type:feature, priority:p0 | I-07, I-03 |
| I-18 | 述語エンジン(NSPredicate サブセット)+状態変化での再評価 | B-DDM-06/07/17。対応範囲の限界をテストと文書に明記(U-08)。受入: `@status(device.model.family)` 例で apply/un-apply が切り替わる | area:ddm, type:feature, priority:p0 | I-17 |
| I-19 | 適用エンジン(apply 種別+combinetype 汎用マージ) | B-DDM-08/10。スキーマから combinetype 表を生成/保持。受入: passcode.settings の number-max 等のマージが仕様例通り | area:ddm, type:feature, priority:p0 | I-17 |
| I-20 | 型別ハンドラ第 1 群: passcode.settings / app.managed / status-subscriptions / management.test | B-DDM-09。app.managed は状態機械と理由コード、画面反映まで。受入: 宣言投入でホーム画面と passcode 適合が変わる | area:ddm, type:feature, priority:p0 | I-19 |
| I-21 | 型別ハンドラ第 2 群: softwareupdate.* と疑似 OS 版数カタログ | B-DDM-09。期限タイマーと install-state、加速時計対応(U-13)。受入: enforcement 期限で疑似版数が切り替わり status が追随する | area:ddm, type:feature, priority:p1 | I-19, I-04 |
| I-22 | legacy 宣言(ProfileURL 取得 → MDMv1 適用委譲)と Asset 取得/検証 | B-DDM-09/11/12。SHA-256 等の検証失敗を理由コード化。受入: legacy 宣言で実プロファイルが ProfileList に現れる | area:ddm, type:feature, priority:p1 | I-19, I-15 |
| I-23 | ステータスエンジン(差分報告/FullReport/client-capabilities/status 62 種プロバイダ) | B-DDM-13〜16、B-ERR-08。受入: 購読外の変化では送らず、変化時のみ差分が送られ、FullReport が周期送信される(加速確認) | area:ddm, type:feature, priority:p0 | I-17, I-20 |
| I-37 | 【decision】名乗る iOS 版数と DDM 対応範囲の確定(U-08 一式) | supported-payloads、49 種の実ハンドラ範囲、述語範囲、casing、暗黙購読、原子性を決定し BEHAVIOR へ版数注記を入れる | area:ddm, type:task, priority:p1, status:needs-decision | I-30 と相互 |
| I-38 | DDM 残 Configuration の汎用対応拡充(account.*/network.*/security.* 等) | B-DDM-10 の段階追加。種別毎に子 Issue 化してよい | area:ddm, type:feature, priority:p2 | I-19 |

### 3.5 コンソール(M1 から並行可 → M4)

| ID | タイトル | 本文要旨 | ラベル | 依存 |
|---|---|---|---|---|
| I-24 | Control API(デバイス CRUD/登録/アクション単体・一括/イベント閲覧) | ARC §10.2、B-CONSOLE-01。一括は部分失敗を配列で返す。受入: curl で 3 台生成→一括 wake→成否が台別に返る | area:console, type:feature, priority:p0 | I-04, I-06 |
| I-25 | 画面モック射影(ScreenProjector)と WS 差分配信 | ARC §10.1、B-CONSOLE-02。受入: DeviceLock でロック画面文言、アプリ導入でアイコン、Erase で初期画面に戻る | area:console, type:feature, priority:p0 | I-09(素材)、I-24 |
| I-26 | Web UI: デバイスファーム一覧(仮想スクロール/複数選択)とデバイス詳細 | ARC §10。受入: 100 台でも一覧が破綻せず、フィルタ全選択で一括操作できる(数値目標は推測、実装時に計測) | area:console, type:feature, priority:p0 | I-24, I-25 |
| I-27 | 配布設定ビューア(プロファイル要約/DDM 宣言・実効設定・StatusReport) | ARC §10.3。未知ペイロードは生ツリー表示。受入: InstallProfile と宣言適用の結果が読み取り専用で辿れる | area:console, type:feature, priority:p1 | I-15, I-23(表示素材) |
| I-28 | スタブ利用時のコマンド起票 UI(`/stub-mdm/*` 名前空間) | I-12 有効時のみ。外部接続時は無効化されることを UI で明示する | area:console, type:feature, priority:p1 | I-12, I-24 |
| I-39 | コンソールの認証/公開範囲の判断と対応 | ARC U-11。初版 localhost 前提を文書化し、必要なら Bearer+TLS 前提にする | area:console, type:task, priority:p2, status:needs-decision | I-26 |

### 3.6 検証・運用・文書

| ID | タイトル | 本文要旨 | ラベル | 依存 |
|---|---|---|---|---|
| I-29 | 中断・再開の統合テスト(kill → 再起動 → 未報告再送/タイマー復元/DDM 復元) | B-ST-08、B-CON-05、B-DDM-04。受入: テストがプロセス再起動を挟んで green | area:core, type:task, priority:p0 | I-07, I-17 |
| I-30 | 実 MDM サーバー接続検証(対象選定+APNs 宛先差し替え可否+CheckIn 一次確認) | ARC U-03/U-09、B-CHK-10、B-ERR-03/05 の確定作業を含む。受入: 対象 1 製品で登録→コマンド→DDM 同期が通る、または通らない条件が文書化される | area:mdm, type:task, priority:p1, status:needs-decision | I-09, I-11(M1) |
| I-40 | 負荷/ベンチマークモード(mdmb 相当の一斉接続計測) | ARC §2.2 のセマフォ設定を活用し所要時間統計を出す任意機能 | area:core, type:feature, priority:p2 | I-07 |
| I-41 | README と運用ドキュメント(起動/設定/外部 MDM 接続手順/制約) | 非目標と未決事項の明記、本リポのスコープ(シミュレータ+コンソールのみ、サーバー側は別リポ `headless_mdm_server`)の明記 | area:infra, type:docs, priority:p1 | M1 |
| I-42 | CI(bun test+型検査)とコントリビューション規約 | contracts 凍結ルールの機械的チェック(import 境界)を含むか検討 | area:infra, type:task, priority:p1 | I-01 |
| I-43 | 【decision・決定済み】リポジトリ方針 | MDM サーバー側は別リポジトリ `headless_mdm_server` へ分離。本リポは iOS シミュレータ+デバイスファーム風管理画面のみ(ユーザー決定)。対応する GitHub Issue があればクローズする | area:infra, type:task, priority:p1 | - |
| I-44 | 秘密情報の静止時保護(U-10)と加速時計(U-13)の判断・対応 | 初版平文の警告文書化だけでも可。加速時計は DDM テスト効率に直結するため導入推奨 | area:core, type:task, priority:p2, status:needs-decision | I-03 |

## 4. Epic の束ね方(任意)

Issue 数が 40 超のため、次の epic で束ねると進捗が追いやすい(本文に子のチェックリストを持つ通常 Issue でよい)。

| epic | 子 |
|---|---|
| E1 基盤・一周(M1) | I-01〜I-09、I-11〜I-14、I-24〜I-26、I-29 |
| E2 コマンド/プロファイル拡充(M2) | I-10、I-15、I-16、I-31〜I-34 |
| E3 DDM(M3) | I-17〜I-23、I-37、I-38 |
| E4 接続検証・運用(M4) | I-27、I-28、I-30、I-35、I-36、I-39〜I-44 |

## 5. 起票時の注意

- 各 Issue の完了条件には対応する BEHAVIOR 項目 ID をテスト名へ含める(例: `test("B-CON-05 ...")`)。
- `status:needs-decision` の Issue(I-12、I-13、I-30、I-34、I-37、I-39、I-44)は ARCHITECTURE §14 の未決事項と対応する。決定したら両方を更新する。
- 本一覧の優先度は BEHAVIOR の P0/P1/P2 と一致させてある。食い違う場合は BEHAVIOR を正として本一覧を直す。

