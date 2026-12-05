# BEHAVIOR — デバイス挙動タスク目録

シミュレータ 1 台が取るべき挙動の完全な目録。アーキテクチャは [ARCHITECTURE.md](./ARCHITECTURE.md)、作業分割は [ISSUES.md](./ISSUES.md)。

## 0. 読み方

- 優先度: **P0** = これがないと「登録 → 起床 → コマンド処理」の一周が回らない/主要ユースケースが成立しない。**P1** = 実 MDM サーバー検証で通常必要になる範囲。**P2** = 任意・後回し・対象外プラットフォーム向け(応答分岐だけ持つものを含む)。
- 出典の略号:
  - `DM:<path>` = apple/device-management(release、iOS 27.2 スキーマ)の該当 yaml。https://github.com/apple/device-management
  - `DOC:<slug>` = Apple Developer Documentation(DeviceManagement)。https://developer.apple.com/documentation/devicemanagement
  - `APNS` = Sending notification requests to APNs。https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns
  - `MDMB:<file>` = jessepeterson/mdmb の実装。https://github.com/jessepeterson/mdmb
  - `推測` = 一次資料に明文がなく、実装判断として置いたもの。
- 各項目の ID はテスト/Issue から参照する固定 ID。

## 1. 登録(Enrollment)

| ID | 挙動 | 優先度 | 出典 |
|---|---|---|---|
| B-ENR-01 | .mobileconfig(XML plist)を解析し TopLevel を検証する(PayloadType=Configuration、PayloadVersion=1、PayloadIdentifier/PayloadUUID 必須)。不正なら導入失敗として記録し、サーバーへ何も送らない | P0 | DM:mdm/profiles/TopLevel.yaml, CommonPayloadKeys.yaml |
| B-ENR-02 | PayloadContent を分類し依存順(証明書 → identity 取得 → com.apple.mdm → その他)で処理する | P0 | MDMB:internal/device/profiles.go(classifyAndSortProfilePayloads) |
| B-ENR-03 | 検証ルール: MDM payload は 1 個まで、登録済み状態での新規登録は拒否、MDM 経由の再配布は ServerURL 一致必須、同一 PayloadIdentifier は既存を置換する | P0 | MDMB:profiles.go(ValidateProfileInstall) |
| B-ENR-04 | CA 証明書ペイロードを Keychain に保存し、以降の TLS 検証チェーンに使える形にする | P1 | DOC:deploying-device-management-enrollment-profiles |
| B-ENR-05 | SCEP: 鍵生成(RSA、Keysize 1024/2048/4096)→ GetCACaps/GetCACert → CSR(Subject の変数置換、Challenge)→ PKIOperation → identity 証明書を Keychain へ保存。PENDING 時は Retries(既定 3)/RetryDelay(既定 10 秒)で再試行 | P0 | DM:mdm/profiles/com.apple.security.scep.yaml、MDMB:scep.go/scepclient |
| B-ENR-06 | PKCS#12 ペイロード(PayloadContent+Password)から identity を取り込む | P1 | DM:mdm/profiles/com.apple.security.pkcs12.yaml |
| B-ENR-07 | ACME ペイロードで identity を取得する。HardwareBound=true は再現不能のため false 相当として扱い差異をイベントに残す | P2 | DM:mdm/profiles/com.apple.security.acme.yaml |
| B-ENR-08 | com.apple.mdm を保存する: IdentityCertificateUUID、Topic(com.apple.mgmt. 接頭辞検証)、ServerURL、CheckInURL(欠落時 ServerURL)、AccessRights、SignMessage、CheckOutWhenRemoved、ServerCapabilities、UseDevelopmentAPNS、EnrollmentMode/AssignedManagedAppleID(account-driven 時) | P0 | DM:mdm/profiles/com.apple.mdm.yaml |
| B-ENR-09 | MDM payload 導入直後に Authenticate、導入成功で TokenUpdate の順に CheckIn する(§2) | P0 | DM:mdm/checkin/{authenticate,tokenupdate}.yaml、MDMB:mdmclient.go |
| B-ENR-10 | 署名付きプロファイル: 署名を剥がして内容を取り込み SignerCertificates を記録する(検証範囲は ARCHITECTURE U-05) | P1 | DOC:deploying-…(検証要否は推測) |
| B-ENR-11 | 暗号化プロファイル(EncryptedPayloadContent): 初版は導入失敗として扱う(U-05 確定後に再評価) | P2 | 推測(製品判断) |
| B-ENR-12 | 未知 PayloadType は警告のみで保存する(ProfileList には現れるが動作しない) | P0 | MDMB:profiles.go |
| B-ENR-13 | User Enrollment 分岐: UDID/SerialNumber/IMEI/MEID 等の禁止フィールドを送らず EnrollmentID を使い、AccessRights を無視する | P1 | DM:mdm/checkin/*.yaml の userenrollment フラグ群 |
| B-ENR-14 | 疑似 ADE モード: supervised=true、MDM プロファイル削除禁止(PayloadRemovalDisallowed 相当)、AwaitingConfiguration=true で開始できること。本物 ADE(Apple CA 署名)は対象外と明記 | P2 | MDMB:README Limitations、DM の supervised/requiresdep |
| B-ENR-15 | OTA 3 フェーズ(Profile Service → SCEP → MDM): Phase1 の属性応答を生成する。内蔵デバイス証明書署名は偽造不能のため、検証無効化サーバー向け任意機能として分離 | P2 | iPhoneOTAConfiguration(Apple アーカイブ文書)、MDMB:README |
| B-ENR-16 | Account-driven 登録(.well-known/com.apple.remotemanagement 発見以降): 一次情報未読のため対象外(発見エンドポイントの存在のみ確認済み) | P2 | Apple Platform Deployment(account-driven enrollment) |
| B-ENR-17 | 登録解除: MDM プロファイル削除 → CheckOutWhenRemoved=true なら CheckOut を試行(best-effort)→ 登録情報・DDM 状態を全消去し created へ戻る | P0 | DM:mdm/checkin/checkout.yaml |
| B-ENR-18 | サーバーから 401 を受けたら MDM プロファイルを削除して管理離脱する | P1 | DOC:managing-connections |
| B-ENR-19 | バックアップ復元の模倣: 同一デバイス復元では管理が復活し TokenUpdate を再送、別デバイスでは復活しない(コンソール操作として用意するかは任意) | P2 | DOC:managing-connections |

## 2. CheckIn(全 9 種)

共通: CheckInURL(欠落時 ServerURL)へ PUT plist。`SignMessage=true` 時は Mdm-Signature ヘッダ(Base64 CMS detached)を付加。デバイス登録では UDID、ユーザ登録では EnrollmentID を識別子に使う。成功は HTTP 200。

| ID | MessageType / 挙動 | 優先度 | 出典 |
|---|---|---|---|
| B-CHK-01 | **Authenticate**: 導入時に 1 回。必須 MessageType/Topic/DeviceName/ModelName/Model(+デバイス登録では UDID、ユーザ登録では EnrollmentID)。任意 OSVersion/BuildVersion/ProductName/SerialNumber/IMEI/MEID(権限連動)。200 以外は登録失敗。この時点では導入完了とみなさない | P0 | DM:mdm/checkin/authenticate.yaml |
| B-CHK-02 | **TokenUpdate**: 導入成功直後に初回、以後随時再送可。必須 Token(data)/PushMagic/Topic/UDID|EnrollmentID。任意 UnlockToken、AwaitingConfiguration。疑似 Token/PushMagic は生成して永続化し再開時も保持する。値が変わったら再送する(サーバーの初回受信前はプッシュ不可) | P0 | DM:mdm/checkin/tokenupdate.yaml |
| B-CHK-03 | AwaitingConfiguration=true で TokenUpdate した場合、`DeviceConfigured` コマンドまで Setup Assistant 停止状態を維持する | P1 | DM:tokenupdate.yaml、commands の DeviceConfigured |
| B-CHK-04 | **CheckOut**: プロファイル削除時に best-effort 送信(失敗しても削除続行・再送なし)。CheckOutWhenRemoved=true の時のみ | P0 | DM:mdm/checkin/checkout.yaml |
| B-CHK-05 | **DeclarativeManagement**: Endpoint = `tokens` / `declaration-items` / `declaration/{activation\|asset\|configuration\|management}/{Identifier}` / `status`。Data(base64 JSON)は status のみ。応答は生 JSON、宣言なしは 404 で該当宣言を削除する(詳細 §5) | P0 | DM:mdm/checkin/declarativemanagement.yaml |
| B-CHK-06 | **SetBootstrapToken / GetBootstrapToken**: ServerCapabilities に com.apple.mdm.bootstraptoken がある場合のみ。不透明 blob の預託(欠落/0 長は削除指示)/取得として実装し既定 off | P2 | DM:mdm/checkin/{set,get}bootstraptoken.yaml |
| B-CHK-07 | **GetToken**: com.apple.mdm.token 必須。TokenServiceType(com.apple.maid/com.apple.watch.pairing)を送り TokenData を受ける | P2 | DM:mdm/checkin/gettoken.yaml |
| B-CHK-08 | **ReturnToService**: ユーザ操作/タイムアウト契機に送信し、応答 Enabled=true で自動消去 → 再登録シーケンスを模す | P2 | DM:mdm/checkin/returntoservice.yaml |
| B-CHK-09 | **UserAuthenticate**: macOS ユーザーチャネルのみ。iOS シミュレータでは実装しない(対象外を明記) | P2(対象外) | DM:mdm/checkin/userauthenticate.yaml |
| B-CHK-10 | CheckIn の HTTP メソッド/Content-Type は mdmb 実装(PUT、`application/x-apple-aspen-mdm-checkin`)に従う。実サーバー接続試験で一次確認する(ARCHITECTURE U-03) | P0 | MDMB:protocol/transport.go(一次資料の明文は未確認) |
| B-CHK-11 | Authenticate/TokenUpdate への応答ボディは原則無視する(200 で空か plist かは未確認。UserAuthenticate 等の応答キー有りのものは仕様通り処理) | P0 | MDMB:transport.go(応答ボディ無視) |

## 3. Connect(コマンド取得・結果報告)

| ID | 挙動 | 優先度 | 出典 |
|---|---|---|---|
| B-CON-01 | プッシュ受領(PushMagic 照合 OK)で ServerURL へ TLS 接続し HTTP PUT plist を送る。Content-Type は `application/x-apple-aspen-mdm; charset=UTF-8`。初回は Status=Idle | P0 | DOC:sending-mdm-commands-to-a-device |
| B-CON-02 | TLS: サーバー証明書を検証し identity 証明書でクライアント認証する(実装経路は ARCHITECTURE U-04)。3xx は追従するが開始 URL は毎回 MDM payload の URL | P0 | DOC:同上 |
| B-CON-03 | 応答コマンド plist `{CommandUUID, Command{RequestType,...}}` を実行し、結果 dict(必須 CommandUUID/Status/UDID、任意 ErrorChain+固有キー)を次回 PUT で報告する | P0 | DOC:同上 |
| B-CON-04 | サーバーの 200+空ボディ(0 バイト、空 plist ではない)でループを終了する | P0 | DOC:同上 |
| B-CON-05 | 実行中の切断/非 200 では結果を保留(永続化)し、2xx が返るまで次回接続で再送する。同一結果が 2 回届くことを許容する(CommandUUID で対応付け) | P0 | DOC:同上 |
| B-CON-06 | Status は 5 値を使い分ける: Acknowledged / Error(ErrorChain 必須相当)/ CommandFormatError(形式不正)/ Idle(初回のみ)/ NotNow(実行不能) | P0 | DOC:同上 |
| B-CON-07 | NotNow: ロック直後(初回アンロック前)・Setup Assistant 中等の条件で返す。失敗コマンドはキャッシュしない。最後に送った Status が NotNow で切断された場合、条件変化(アンロック等)で自発的に再ポーリングする(push 不要) | P0 | DOC:handling-notnow-status-responses |
| B-CON-08 | iOS で NotNow を返さない保証コマンド 8 種(DeviceInformation、ProfileList、DeviceLock、EraseDevice、ClearPasscode、ProvisioningProfileList、InstalledApplicationList、Restrictions)は常に実行する | P0 | DOC:同上 |
| B-CON-09 | 判定順: 形式不正 → CommandFormatError。未知 RequestType → Error。iOS 対象外(macOS 専用)/AccessRights 外/監視対象限定の未充足 → Error(ErrorChain に理由)。この順序自体は設計判断(推測)であり、実機の厳密な順序は未確認 | P0 | DM:各 command yaml の supportedOS/accessrights、判定順は推測 |
| B-CON-10 | ハンドラ例外時も Status=Error+ErrorChain を生成してループを継続する(プロセスを落とさない)。mdmb は ErrorChain 99998/99999 を使用。本製品の体系は §7 | P0 | MDMB:mdm.go(Connect) |
| B-CON-11 | Connect 開始契機は 3 系統: 疑似 APNs 起床、コンソール/手動 wake、NotNow 後の自発再ポーリング・定期的ポーリング(設定可)。すべて同一コードパスに入る | P0 | 設計(ARCHITECTURE §7.3) |
| B-CON-12 | 再試行は指数バックオフ+上限。プロセス再開後は保留結果のあるデバイスから再開する | P1 | 設計(推測を含む) |

## 4. MDM コマンド(全 67 種)

出典は全て DM:mdm/commands/*.yaml(requesttype 全件抽出で 67 件を確認)。要求/応答キーの詳細は各 yaml の payloadkeys/responsekeys が正本であり、ここではデバイス側の作用と優先度を定める。権限(AccessRights)/監視対象/requiresdep の充足判定は全コマンド共通(B-CON-09)。

### 4.1 情報取得(クエリ)— 状態からの射影で応答

| ID | RequestType | 作用(デバイス側) | 優先度 |
|---|---|---|---|
| B-CMD-01 | DeviceInformation | Queries 配列のキーだけを QueryResponses に射影して返す(約 86 種: UDID/DeviceName/OSVersion/BuildVersion/Model/SerialNumber/IMEI/バッテリー/容量/IsSupervised/AwaitingConfiguration/キャリア・MAC 群/PushToken 等、各キーに AccessRights 連動あり)。未知/権限外キーは含めずエラーにしない(この点は明文なし=推測)。NotNow 保証対象 | P0 |
| B-CMD-02 | ProfileList | 導入済みプロファイルを CommonPayload 形式(PayloadUUID/Identifier/Version/DisplayName/IsManaged/PayloadContent 要約等)で返す。ManagedOnly を尊重。NotNow 保証対象 | P0 |
| B-CMD-03 | CertificateList | Keychain の証明書一覧を返す | P1 |
| B-CMD-04 | Restrictions | 現在実効の制限(com.apple.applicationaccess 等の適用結果)を返す。NotNow 保証対象 | P1 |
| B-CMD-05 | SecurityInfo | 疑似セキュリティ情報(パスコード有無等)を返す | P1 |
| B-CMD-06 | ProvisioningProfileList | 導入済みプロビジョニングプロファイル一覧。NotNow 保証対象 | P1 |
| B-CMD-07 | InstalledApplicationList | Identifiers/ManagedAppsOnly/Items で絞り込み、アプリ状態(Version、BundleSize、Installing、DownloadFailed 等)を返す。NotNow 保証対象 | P0 |
| B-CMD-08 | ManagedApplicationList | bundle ID キーの dict で管理対象アプリ状態を返す | P1 |
| B-CMD-09 | ManagedMediaList | 管理対象メディア一覧(Books 等)を返す | P2 |
| B-CMD-10 | UserList | ユーザ一覧(Shared iPad 系)。単一ユーザ疑似応答か Error かは対象版数決定後 | P2 |
| B-CMD-11 | AvailableOSUpdates / OSUpdateStatus | 疑似 OS 更新カタログから返す。schema に Removed 表記あり現行存続は要確認(U-16) | P2 |
| B-CMD-12 | ActivationLockBypassCode | 疑似バイパスコードを返す(生成・保持) | P2 |
| B-CMD-13 | DeviceLocation | Lost Mode 中のみ疑似位置を返す。それ以外は Error | P1 |
| B-CMD-14 | ContentCachingInformation | macOS 中心。iOS では Error 分岐のみ | P2 |

### 4.2 プロファイル/プロビジョニング

| ID | RequestType | 作用 | 優先度 |
|---|---|---|---|
| B-CMD-15 | InstallProfile | Payload(data)を §1 の導入エンジンで実際に適用し Acknowledged/Error。MDM payload を含む場合は B-ENR-03 の規則(ServerURL 一致等)を適用 | P0 |
| B-CMD-16 | RemoveProfile | Identifier(PayloadIdentifier)で削除。PayloadRemovalDisallowed 等の削除不可条件では Error。MDM プロファイル自体の削除は登録解除フロー(B-ENR-17)へ | P0 |
| B-CMD-17 | InstallProvisioningProfile / RemoveProvisioningProfile | プロビジョニングプロファイルの保持/削除(内容検証は最小限) | P1 |

プロファイル適用の詳細は §4.7。

### 4.3 アプリ/メディア

| ID | RequestType | 作用 | 優先度 |
|---|---|---|---|
| B-CMD-18 | InstallApplication | iTunesStoreID/Identifier/ManifestURL のいずれかで疑似インストール状態機械(→ State/RejectionReason 応答)。画面モックへアイコンと進捗を反映。Setup Assistant 中は NotNow(iOS16〜監視対象は条件付き可) | P0 |
| B-CMD-19 | InstallEnterpriseApplication | ManifestURL 経由の疑似インストール | P1 |
| B-CMD-20 | RemoveApplication | Identifier で削除(管理対象でない場合は Error 相当) | P0 |
| B-CMD-21 | ManagedApplicationConfiguration / ManagedApplicationAttributes | アプリ毎の構成/属性 dict を保存し状態に反映 | P1 |
| B-CMD-22 | ManagedApplicationFeedback | 保存済みフィードバック dict を返す(コンソールから投入可能にする) | P1 |
| B-CMD-23 | ValidateApplications | 疑似検証結果(IsValidated の更新)を返す | P2 |
| B-CMD-24 | ApplyRedemptionCode / InviteToProgram(VPP) | 受理して疑似状態を進める。InviteToProgram は Setup Assistant 中 NotNow | P2 |
| B-CMD-25 | ActiveNSExtensions / NSExtensionMappings | 疑似一覧を返す | P2 |
| B-CMD-26 | InstallMedia / RemoveMedia | メディア保持/削除 | P2 |

### 4.4 デバイス制御

| ID | RequestType | 作用 | 優先度 |
|---|---|---|---|
| B-CMD-27 | DeviceLock | lockState=locked。Message/PhoneNumber をロック画面モックへ表示。NotNow 保証対象 | P0 |
| B-CMD-28 | EraseDevice | 状態初期化(プロファイル/アプリ/アカウント消去)→ created 相当へ。PreserveDataPlan/ReturnToService 指定を尊重。NotNow 保証対象。§6 の消去遷移に従う | P0 |
| B-CMD-29 | ClearPasscode | サーバー同梱の UnlockToken 前提でパスコードを absent にする。NotNow 保証対象。DDM passcode status へ波及 | P0 |
| B-CMD-30 | RestartDevice / ShutDownDevice | power 副状態の疑似遷移(off→on 演出、再起動後は locked-before-first-unlock 経由) | P1 |
| B-CMD-31 | EnableLostMode / DisableLostMode / PlayLostModeSound | lostMode 副状態と画面モックを変更。DeviceLocation 可否に連動 | P1 |
| B-CMD-32 | ClearRestrictionsPassword | 疑似制限パスコードを消去 | P2 |
| B-CMD-33 | DeviceConfigured | AwaitingConfiguration を解除してセットアップ完了状態へ | P0 |
| B-CMD-34 | UserConfigured | ユーザチャネル(Shared iPad/macOS)。iOS 単一ユーザでは Acknowledged 固定か Error かを版数決定後に固定 | P2 |
| B-CMD-35 | RefreshCellularPlans | eSIM 疑似状態の更新受理 | P2 |

### 4.5 設定/OS 更新/DDM 連携

| ID | RequestType | 作用 | 優先度 |
|---|---|---|---|
| B-CMD-36 | Settings | Settings 配列の 20 Item(Wallpaper/DeviceName/Bluetooth/DataRoaming/TimeZone/SoftwareUpdateSettings 等)を 1 回限り適用し、Item 毎の成否を返す。ユーザ後変更可の性質通り、コンソール操作で上書きできる。AccessRights=AllowSettings(2048)必須 | P0 |
| B-CMD-37 | ScheduleOSUpdate / ScheduleOSUpdateScan | Updates[] へ UpdateResults[] を返し疑似更新状態機械を進める。DDM softwareupdate 本命化により P2(U-16) | P2 |
| B-CMD-38 | DeclarativeManagement | 初回は DDM エンジン有効化(不可逆)、以降は同期トリガー。Data(base64 TokensResponse)があれば使い、無ければ tokens 取得から始める。Acknowledged 応答(§5) | P0 |

### 4.6 macOS 中心(iOS では Error 応答分岐のみ)

以下は RequestType を受理して iOS 対象外の Error(ErrorChain、理由=未対応)を返すこと自体を挙動とする(P2)。未知コマンド扱いにはしない。

AccountConfiguration、SetAutoAdminPassword、DeleteUser、LogOutUser、UnlockUserAccount、SetFirmwarePassword、VerifyFirmwarePassword、SetRecoveryLock、VerifyRecoveryLock、RotateFileVaultKey、EnableRemoteDesktop、DisableRemoteDesktop、LOMDeviceRequest、LOMSetupRequest、RequestMirroring、StopMirroring、TriggerEnhancedLogCollection、CancelEnhancedLogCollection、ClearActivationLockBypassCode。

注: 前段調査のコマンド一覧では上記+§4.1〜4.5 の合計が 67 件。実装時は DM:mdm/commands/*.yaml のファイル列挙を正本として世代差分を確認する(B-CMD-39、P1: 対応表の自動生成/検証スクリプト)。

### 4.7 プロファイルペイロード適用(127 種)

| ID | 挙動 | 優先度 | 出典 |
|---|---|---|---|
| B-PRF-01 | トップレベル+共通キー検証、PayloadIdentifier による置換/追加、PayloadScope 等の保持 | P0 | DM:mdm/profiles/TopLevel.yaml, CommonPayloadKeys.yaml |
| B-PRF-02 | 実効状態へ反映する種別(初版推奨): 制限(com.apple.applicationaccess → Restrictions 応答と画面/挙動)、Wi-Fi(com.apple.wifi.managed → 接続中ネットワーク表示)、証明書群(→ CertificateList/Keychain)、Passcode 系(→ パスコードポリシー疑似判定) | P1 | DM:mdm/profiles/*.yaml(127 件) |
| B-PRF-03 | 上記以外の既知種別は「保持+コンソール表示+ProfileList 返却」のみとし、実効反映は種別毎に段階追加する | P1 | 推測(段階対応の製品判断) |
| B-PRF-04 | RemovalDate/DurationUntilRemoval/PayloadExpirationDate の期限到来で自動削除する(タイマー駆動) | P2 | DM:TopLevel.yaml |
| B-PRF-05 | TargetDeviceType が iPhone/iPad 以外専用のプロファイルは導入エラーを返す | P2 | DM:TopLevel.yaml(エラー化は推測) |

## 5. DDM(宣言型デバイス管理)

出典: DM:declarative/**、DM:mdm/checkin/declarativemanagement.yaml、DM:mdm/commands/declarativemanagement.yaml、DOC:integrating-declarative-management、WWDC21 10131。アーキテクチャ上の部品分割は ARCHITECTURE §8。

| ID | 挙動 | 優先度 |
|---|---|---|
| B-DDM-01 | 同期クライアント: CheckIn PUT(plist: MessageType/Endpoint/UDID|EnrollmentID/Data)で tokens / declaration-items / declaration/<種別>/<Identifier> / status の 4 操作を行う。応答は生 JSON。declaration の 404 は当該宣言の削除、status の応答は 200 空ボディ | P0 |
| B-DDM-02 | コマンド DeclarativeManagement: 初回で ddmEnabled=true を永続化(不可逆)。Data があれば TokensResponse として解釈、無ければ tokens 取得。DeclarationsToken 一致で即終了する早期分岐を持つ | P0 |
| B-DDM-03 | Manifest 差分: 新規 Identifier と ServerToken 不一致のみ宣言実体を取得する(並行取得可)。Manifest に無い端末側宣言は un-apply して削除。適用順序は削除 → 適用の直列 | P0 |
| B-DDM-04 | 永続化: DeclarationsToken、宣言実体、active/valid/reasons、実効設定、購読集合、最終送信 StatusItems、FullReport 最終送信時刻を保存し、再開時に再 fetch なしで復元・差分報告できる | P0 |
| B-DDM-05 | 検証: DeclarationBase 必須キー(Type/Identifier/ServerToken/Payload)欠落、未知 Type → Error.UnknownDeclarationType、未知 Payload キー → Error.UnknownPayloadKeys、参照欠落 → Error.MissingConfigurations/MissingAssets、Activation 未参照 → Info.NotReferencedBy* として valid/reasons に記録し落とさない | P0 |
| B-DDM-06 | Activation(com.apple.activation.simple): StandardConfigurations を有効化する。1 つの Configuration の失敗は他を妨げない(現行スキーマ優先。WWDC21 の atomic 表現との矛盾は U-08) | P0 |
| B-DDM-07 | 述語エンジン: NSPredicate サブセット(`@status(name)`、文字列/数値/真偽リテラル、==/!=/</>/<=/>=、AND/OR/NOT。IN やカスタム演算子は U-08)を評価する。状態変化のたびに全 Activation を再評価し配下を apply/un-apply。parse 不能 → Error.UnableToParsePredicate、eval 不能 → Error.UnableToEvaluatePredicate、false → Info.Predicate | P0 |
| B-DDM-08 | 競合解決: apply 種別(combined 17 種/multiple 27 種/single 5 種)とキー別 combinetype(boolean-or/and、number-max/min、enum-first/last、set-union/intersection、array-append、first)で実効設定を算出する汎用層を持つ | P0 |
| B-DDM-09 | 型別ハンドラ(初版推奨範囲、U-08 で確定): passcode.settings(実効ポリシーで疑似適合判定 → passcode.is-compliant/is-present)、app.managed(状態機械 queued→downloading→installing→managed/failed、Required は削除不可、画面反映)、softwareupdate.settings / softwareupdate.enforcement.specific(TargetLocalDateTime のタイマー、install-state 遷移、期限で疑似 OS 版数を切替、疑似カタログに無い版数は待機)、legacy / legacy.interactive(ProfileURL 取得 → §4.7 の MDMv1 適用層へ委譲、PayloadIdentifier/UUID 一致時の MDM プロファイル引継ぎ)、management.status-subscriptions(購読集合の set-union 更新)、management.test(テスト用エコー) | P0(左記)/P1(残り) |
| B-DDM-10 | その他 Configuration 49 種(account.*、network.*、security.*、safari.*、*.settings 群 等)は汎用保存+実効設定算出+コンソール表示+対応 status list 生成までを初版範囲とし、個別の副作用は段階追加 | P1 |
| B-DDM-11 | Asset 7 種(credential.acme/certificate/identity/scep/userpassword、data、useridentity): Reference.DataURL を取得(Authentication=MDM 時はデバイス証明書 TLS、None は素通し)し ContentType/Size/Hash-SHA-256 を検証、credential はデシリアライズして参照元へ供給。失敗を Error.AssetCannotBe{Downloaded,Verified,Deserialized} に分類。未取得 Asset を要する Configuration は有効化保留 | P1 |
| B-DDM-12 | Management 3 種(organization-info、properties、server-capabilities)を保持しコンソールへ表示。properties は述語/`@management` 参照の素材になり得る(対応範囲 U-08) | P1 |
| B-DDM-13 | ステータス報告: 購読集合+暗黙項目について前回送信値と比較し、変化した項目だけ StatusReport(StatusItems 入れ子 dict、取得不能は Errors[])で送信する。ドット名→入れ子変換、配列項目の `_removed` 表現を含む | P0 |
| B-DDM-14 | 暗黙購読: management.client-capabilities(supported-versions/features/payloads を実装範囲と一致させる)は常時報告。management.declarations(全宣言の identifier/server-token/active/valid/reasons)も常時報告を推奨(暗黙か否かは U-08) | P0 |
| B-DDM-15 | FullReport: 約 24 時間毎に FullReport=true の全量送信。シミュレータでは周期を設定で加速できること(加速は推測に基づく製品機能) | P1 |
| B-DDM-16 | status item 62 種の値プロバイダ: device.*(モデル/OS/シリアル等)、mdm.*(enrollment-type、push-magic、push-token、is-awaiting-configuration 等)、passcode.*、app.managed.list、softwareupdate.*、account.list.*、security.certificate.list、test.* 等を SimOsState に紐付ける | P0(主要)/P1(残り) |
| B-DDM-17 | ライフサイクル連動: OS 版数変更・パスコード設定/消去・アプリ導入削除などの状態変化を述語再評価(B-DDM-07)と差分報告(B-DDM-13)へ流す。同一 Identifier の新 ServerToken は旧実効状態を un-apply してから再適用 | P0 |
| B-DDM-18 | 登録解除で宣言・適用状態・トークンを全消去する。DDM 無効化コマンドは存在せず、全宣言削除が代替である | P0 |

## 6. 状態遷移(デバイス全体・副状態)

主状態: `created → enrolling → enrolled → (unenrolling → created) / (erasing → created)`。出典: 本製品の設計(ARCHITECTURE §3)。

| ID | 遷移/規則 | 優先度 |
|---|---|---|
| B-ST-01 | enrolling は Authenticate 送信から TokenUpdate 成功まで。失敗したら created へ戻り、理由をイベントに残す | P0 |
| B-ST-02 | enrolled でのみ Connect ループと DDM 同期が動く。未登録デバイスへの wake は無視する | P0 |
| B-ST-03 | EraseDevice: Acknowledged 報告後に状態を初期化する(報告前に消すと結果が送れない)。消去対象はプロファイル/アプリ/DDM/アカウント類、デバイス同一性(UDID/シリアル)は保持する。ReturnToService 指定時は再登録シーケンスへ進む | P0 |
| B-ST-04 | lockState: DeviceLock/コンソール操作で locked、再起動後は locked-before-first-unlock → 初回アンロックで unlocked。NotNow 判定と画面が参照する | P0 |
| B-ST-05 | AwaitingConfiguration: TokenUpdate で申告し DeviceConfigured で解除。この間 Setup Assistant 画面を表示し、一部コマンドは NotNow | P1 |
| B-ST-06 | パスコード: コンソールで設定/変更でき、ClearPasscode と DDM passcode 判定・status に即時反映する | P0 |
| B-ST-07 | 電源 off の間は wake を配送せず疑似 APNs に保持させる(最新 1 件)。電源 on で保持分を 1 度処理する | P1 |
| B-ST-08 | プロセス再開: 全副状態・保留結果・タイマーを復元し、未報告結果の再送と未達プッシュ処理から再開する | P0 |

## 7. エラー応答体系

| ID | 規則 | 優先度 | 出典 |
|---|---|---|---|
| B-ERR-01 | Connect の Status=Error では ErrorChain(配列、各要素 ErrorCode/ErrorDomain/LocalizedDescription/USEnglishDescription、先頭が最上位)を必ず付ける | P0 | DOC:sending-mdm-commands-to-a-device |
| B-ERR-02 | 形式不正(必須キー欠落、型不正、plist 解析不能)は CommandFormatError を返し Error と混同しない | P0 | DOC:同上 |
| B-ERR-03 | 未知 RequestType は Error。mdmb は ErrorChain 12021/MCMDMErrorDomain「Unknown command」を使う。本製品も実サーバー互換のため同系コードの採用を検討する(確定は接続試験時) | P0 | MDMB:commands.go |
| B-ERR-04 | 内部例外用 ErrorChain のドメイン/コードは本製品専用ドメイン(例: `SimMDMErrorDomain`)で統一し、未知(12021 系)と区別する | P1 | 推測(設計判断) |
| B-ERR-05 | 権限不足(AccessRights)/監視対象限定/requiresdep 未充足は Error とし、ErrorChain に不足条件が読める説明を入れる(正確な実機コードは未確認) | P0 | DM:各 command yaml(コード値は推測) |
| B-ERR-06 | CheckIn の非 200: Authenticate は登録失敗、TokenUpdate は再試行対象、CheckOut は無視、DDM status は次回同期で再送、declaration の 404 のみは正常系(削除)として扱う。401 は B-ENR-18 | P0 | DOC:check-in、DM:checkin 群(細部は推測を含む) |
| B-ERR-07 | DDM の理由コードは仕様の語彙をそのまま使う: Error.ActivationFailed、Error.AssetCannotBe{Deserialized,Downloaded,Verified}、Error.ConfigurationCannotBe{Applied,Deserialized}、Error.Configuration{Failed,IsInvalid,NotSupported}、Error.InvalidPayload、Error.Missing{Assets,Configurations,State}、Error.PredicateFailed、Error.UnableTo{Evaluate,Parse}Predicate(+WithCustomOperator)、Error.UnknownDeclarationType、Error.UnknownPayloadKeys、Info.NotReferencedBy{Activation,Configuration}、Info.Predicate、Info.UnsupportedSettings、item 固有(Error.AppStoreDisabled 等) | P0 | DM:declarative/declarations/declarationbase.yaml、各 status item |
| B-ERR-08 | StatusReport.Errors のキー casing(Code/Description/Details vs code/description/details)は実例 JSON の小文字を暫定採用し、接続先サーバーで検証する(ARCHITECTURE U-08) | P1 | DM:declarative/status/statusreason.yaml と examples の不一致 |
| B-ERR-09 | 疑似 APNs は APNs 互換の `{reason}` エラーを返す(BadDeviceToken 等)。完全表は U-06 確認後に固定 | P1 | APNS |
| B-ERR-10 | ネットワーク失敗時はエラーとしてサーバーへ報告せず、再試行とイベント記録に留める(切断時の結果保持 B-CON-05 と対) | P0 | DOC:sending-… |

## 8. 疑似 APNs / コンソール連動の挙動

| ID | 挙動 | 優先度 | 出典 |
|---|---|---|---|
| B-PSH-01 | `POST /3/device/<token>` で `{mdm:PushMagic}` を受け、token → デバイスを解決して WakeEvent を配送。200+apns-id を返す。`aps` キーを含むボディは MDM 用として受理しない | P0 | DOC:sending-…、APNS |
| B-PSH-02 | token 毎に最新 1 件だけを保持・合体する。デバイスが電源 off 等で配送不能な場合は復帰時に 1 度だけ配送し、expiration 経過分は破棄する | P0 | APNS(best-effort/最新 1 件保存) |
| B-PSH-03 | デバイス側は PushMagic が現登録の値と一致した場合のみ Connect する。削除後の旧関係プッシュ、他 Topic のプッシュは無音で破棄する | P0 | DM:tokenupdate.yaml |
| B-PSH-04 | 到達/破棄/起床の結果を到達ログに残し、コンソールでデバイス毎に閲覧できる | P1 | 設計 |
| B-PSH-05 | コンソールの一括 wake(`/__sim/wake`)も PushMagic 照合を通す(実経路と挙動を分けない) | P0 | 設計 |
| B-CONSOLE-01 | コンソール操作(ロック/アンロック、パスコード設定、電源、OS 版数変更、アプリの利用者導入/削除)はすべて通常の状態変化イベントとして処理し、NotNow 再ポーリング、DDM 再評価/差分報告、画面モックへ一貫して波及させる | P0 | 設計 |
| B-CONSOLE-02 | 画面モックは状態の射影のみ(off/setup/lock/passcode/home)。配布設定の閲覧はプロファイル要約と DDM 実効設定を読み取り専用で出す | P0 | 設計(ARCHITECTURE §10) |

## 9. 対象外・未確定(本目録に含めないもの)

- macOS ユーザーチャネル一式(UserAuthenticate、ユーザチャネル Connect、UserConfigured 本実装)。
- Shared iPad のマルチユーザ本実装(UserList 等は分岐のみ)。
- 本物 APNs/Apple CA 前提フロー(ADE のクラウド側、OTA Phase1 署名、Account-driven の完全フロー)。
- 名乗る iOS 版数に依存する項目の最終確定(対応コマンド/宣言/status の範囲、client-capabilities)は ARCHITECTURE U-08 の決定後に本目録へ版数注記を追加する。
- 古典 OS 更新コマンドの存続確認(U-16)、実コマンド毎 ErrorChain コードの正確な値(B-ERR-05)。


