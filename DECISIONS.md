# HIIRAGI 開発ドキュメント（横断・経緯記録）

> **このドキュメントの役割**
> 複数のClaudeチャット（Stripe実装・明細リニューアル等）が並行して走っているため、
> 全体像・意思決定の背景・今後の予定を1か所に集約する。
>
> **使い方（重要）**
> - **「なぜそう決めたか」「全体で今なにが動いているか」「次になにをやるか」** はこのドキュメントを見る。
> - **「今のコードが実際どうなっているか」という事実確認は、必ずClaude Codeに聞く。**
>   ドキュメントは書いた瞬間から古くなるが、コードは常に現在の真実。両方を使い分ける。
> - 各チャットでの作業が一区切りついたら、末尾の「作業ログ」に追記し、必要なら上部の「現状スナップショット」を更新する。
> - 新しいチャットを始めるときは、まずこのドキュメントを読み、それからコードの現状をClaude Codeに確認してもらう。

---

## 0. プロジェクト基本情報

- **HIIRAGI** = バイク整備工場向けマルチテナントSaaS
- 技術: Next.js 16 + TypeScript + Supabase + Vercel
- リポジトリ: GitHub `HIIRAGITECH/hiiragi`（private, main直コミット運用）
- 本番URL: https://app.hiiragi-tech.app
- 開発支援: Claude Code v2.1.x（Supabase MCP接続）
- **DB運用（重要・2026-09 以降）**: **dev プロジェクトは Supabase 解約済み。今後は prod 単独運用**。
  - 事前検証用の dev DB は無い＝**DBに依存する検証・スキーマ変更は本番一発勝負**になる。認証・RLS・RPC・
    マイグレーション等「本番でしか試せない変更」は、使い捨てダミーデータでの本番1周確認を前提に慎重に進める。
  - prod MCP は**読み取り専用**（SELECT/EXPLAIN は可・書き込み不可）。本番スキーマ変更は小野寺が SQL Editor で手動実行。
  - 純粋な表示/CSS/フロント変更は `tsc`・`eslint`・`next build` の通過を実機検証の代わりとし、デプロイ後に本番で目視確認する。
- 開発者: 1人（ソロfounder）
- 主要テストユーザー: ヒデヨシテクニカルサプライ様

---

## 1. 現状スナップショット（常に最新を保つ）

最終更新: 2026-11-28（**金額表 Google スプレッドシート連携 第2段＝シート→アプリの一括反映**・**prod DB 適用済み（commit_sheet_import・台帳登録済み）／本番反映／実機未検証**＝シートで編集した部品マスター・作業メニューを、確認画面（控え/シート/アプリの今の**3者比較**）を経て**アプリへ一括取り込み**する。書き出し時に非表示タブ `_控え`（1行=1件のスナップショット＝比較の base）と `_リスト`（ドロップダウン）を作り、部品/作業メニュータブは**隠しID・計算列のみ警告保護**に変更。取り込みは `loadImportPlan`（読むだけ）→確認画面でグループ表示（①要確認→②新規部品→③売り方追加→④新規メニュー→⑤変更あり→⑥変更なし→⑦取り込まない）→新規RPC **`commit_sheet_import`**（SECURITY INVOKER・1トランザクション・所有者＋`deleted_at IS NULL`・**楽観ロック**・**ホワイトリスト列のみ**・**汎用売り方1枚**・在庫列/履歴は不触）。控えが読めなければ中止、シートから消えた行は削除しない。詳細は§4 2026-11-28（第2段）。第1段＝**金額表/部品マスターの書き出し（アプリ→シート一方向）**も本番反映済み＝部品マスター・作業メニューの金額表と、基準日の決算在庫を、ユーザー自身の Google ドライブのスプレッドシートへ**ボタンで書き出す**。正はアプリ・シートは見る/決算用で双方向自動同期は不採用。既存 Google 連携を再利用し **`drive.file` スコープのまま・追加なし・再同意不要**／**GCP で Sheets API 有効化済み**。アプリが作ったシートのみ操作し、**Drive appProperties の目印 `hiiragi_kind=price_sheet`** で特定（DB変更なし）。説明/部品/作業メニュー＝毎回まるごと書き直し（警告のみ保護）・ユーザー追加タブには触れない／在庫_YYYY-MM-DD＝基準日選択で新規作成・上書きなし（`stock_movements` の in/out/adjust 合計で再構成・評価額は追跡部品のみ×現在原価）。**業務テーブルは RLS 通常クライアントで読むだけ・新コードに DB 書き込み/RPC 無し・`refresh_token` はブラウザに渡さず boolean のみ**。掛率/業販価格は `lib/parts/pricing.ts`、メニュー売値は `lib/work-menus/pricing.ts` に集約し既存画面も利用（式は同一）。残＝本番実機確認／第2段＝シート編集→「アプリに反映」→差分確認→一括確定RPC（`commit_paste_stock_in` 流儀）。詳細は§4 2026-11-28）
※前回 2026-09-12（**部品在庫の貼り付け入庫**・prod DB適用済み／実機未検証＝仕入先の納品書のタブ区切り表（品番/品名/数量/単価/希望小売価格）を貼り付けて一括入庫する機能。`external_code`＝仕入れ品番で照合し、1件=既存/0件=新規/2件以上=候補選択。確認画面を「手を動かす順」にグループ分け（①要選択②新規③原価変更あり④原価変更なし・各件数バッジ）。**更新は原価(cost_price)と在庫数(stock_quantity)のみ・定価(list_price)/掛率(markup_rate)には一切書き込まない**。入庫は加算のみで既存の在庫RPCは無改修。確定は新規RPC `commit_paste_stock_in`（SECURITY INVOKER・1トランザクション）。二重投入は納品書番号で警告（非ブロック）。新設 `parts_stock_in_batches`＋`stock_movements.batch_id`（nullable追加）。詳細は§4 2026-09-12）
※前回 2026-09-09（**部品在庫の商品画像**・prod DB適用済み／コード反映＝部品(親 `parts_inventory`)に画像を最大5枚・任意でぶら下げる `parts_inventory_images` を新設。二階(variants)には持たせない＝画像は物理部品の写真で売り方ごとに変わらないため。非公開バケット `part-images` に保存し表示は署名付きURL（EC公開時に原価と一緒に漏れる経路を作らないため／DBはパスのみ保持）。編集画面に画像欄（D&D並べ替え・個別削除・クライアント側で長辺1600pxに縮小）、一覧に代表画像のサムネイル列（画像なしはプレースホルダー）。5枚上限はDB側でも担保（CHECK＋トリガ、`pg_advisory_xact_lock` を使い **在庫RPCが触る `parts_inventory` の行ロックは取らない**）。**在庫RPC・`parts_inventory` の既存カラムは無改修。** ⚠️ **実機動作は未検証**（デプロイ後に本番で1周確認が必要）。**dev は Supabase 解約済みで事前検証不可**。詳細は§4 2026-09-09）
※前回 2026-07-23: **売上計上月**機能・dev/prod両方反映＝経営者判断で受注ごとに「何月分の売上とするか」を上書きできる `orders.sales_month`(date・月初1日・nullable) を新設。null は従来どおり invoiced_at の月で集計＝後方互換。受注詳細に「売上計上月」小セクション（請求済/入金済のみ・`<input type=month>` モーダル・別月なら「（変更あり）」）。集計は **/dashboard/sales と /dashboard(KPI) の2箇所**を `lib/sales/filter.ts` の `.or()` 2枝（sales_month優先・未設定は invoiced_at）に切替。**マイページ/PDFには無改修＝漏洩させない**（RPC/型/描画に足さない）。prodはSQL Editor手動適用・台帳登録済（既存14件は sales_month=null で無影響）。commit `459d8c3`。詳細は§4 2026-07-23）
※前回 2026-07-08: マイページの見積セクション折りたたみ・本番反映＝`invoice_status∈{請求済,入金済}` かつ `work_status=完了` のとき見積セクションをネイティブ `<details>` で折りたたみ「（参考）お見積り内容 ▼」に。**AND条件**で「請求済だが作業未完了」は従来通り展開。コードのみ・DB変更なし・commit `26ea874`。詳細は§4 2026-07-08
※前回 2026-06-26: 帳票出力を刷新・本番反映＝納品書/領収書を追加し4種化＋複数選択を1つにまとめるPDF結合(pdf-lib)、受注詳細の帳票出力をチェックボックスのポップアップ化。振込期限・件名の入力をPaymentDueModalから帳票ポップアップへ移行(updateInvoiceMeta)・PaymentDueModal廃止。DBスキーマ変更なし・commit `d582a6d`/`2310707`/`38f796f`。詳細は§4 2026-06-26
※前回 2026-06-23: マイページ改修フェーズA本番反映＝「作業状況」の明細再掲を廃止し進捗フェーズバー（受注受付→お見積り→ご了承・作業開始→作業中→作業完了）に置換、支払い情報を了承段階から前倒し表示。コードのみ・DB変更なし・commit `9d1f38f`。発送情報（フェーズB）は実装→dev検証まで完了したが見送り・巻き戻し＝§7参照）
※前回 2026-06-22: マイページURL 404バグ修正（Vercel `NEXT_PUBLIC_SITE_URL` 設定）＋認証メール日本語化＋受注の顧客検索コンボボックス化＋special_freeのmypage有効化。

| 領域 | 状態 |
|---|---|
| 受注・見積・請求・顧客・部品在庫・作業メニュー・入金・売上・PDF・ダッシュボード | ✅ 本番稼働中（SaaSの基本機能は一通り揃っている） |
| お客様マイページ（作業状況の共有URL） | ✅ dev・prod両方反映完了・本番稼働（2026-06-20 prod適用・障害復旧）。受注ごとURLトークン／45日／ログイン不要／閲覧のみ。ステータス連動表示・課金連動（options.mypage）＋管理者バイパス・SECURITY DEFINER関数で最小権限読み取り（DB 2本=20260618000000/20260618010000・prod適用済・関数EXECUTEはservice_roleのみ）。エンドユーザー向けプライバシー表示をフッターに追加（コーポレートサイト https://hiiragi-tech.app/privacy へリンク・2026-06-20）。**発行URLのドメイン不具合（app.抜きで404）を2026-06-22に解消＝Vercel `NEXT_PUBLIC_SITE_URL` 設定**。**見積セクションは `請求済/入金済` かつ `作業完了` のとき `<details>` で折りたたみ「（参考）お見積り内容 ▼」に（見積/請求の明細重複を解消・前払い等の未完了は展開維持）＝2026-07-08 `26ea874`** |
| 受注明細：部品在庫から追加 | ✅ 完了・本番反映済み（Step 1 / commit a60e1bf） |
| 在庫の確保・消費（ステータス連動） | ✅ 完了・本番反映＋dev実値検証済み（Step 2 / commit 2a7fec8）。UI表層の目視のみ任意で残 |
| Stripe Billing | 🚧 mainマージ済み（`08f8b1e`、stripe-保存_0604=8e6ad48 を取込）・ビルド通過・dev動作未確認。**prod DBにStripe列適用済み（2026-06-20）**。**課金アクセス制御（完全ロック型）を実装・本番反映済み（2026-06-21）＝trial切れ・suspendedで/lockedへ、billingは例外、管理者バイパス、残7日警告バナー、special_free対応**。Stripe本番化の残（liveキー・本番Webhook・本番price・billing金額980→580）は未対応 |
| 課金アクセス制御（完全ロック型） | ✅ 実装・本番反映済み（2026-06-21）。middleware＋getAccessStateで`evaluateAccess`判定。有効でない契約（trial切れ・status=suspended）は/dashboard配下を見せず/lockedへ誘導（billing・lockedは例外で通す）。管理者（ADMIN_EMAIL）は常にバイパス。trialは期限で判定（status=activeのままでも切れる）、paid/special_freeはstatusで判定。残7日で毎日警告バナー。**既存3ユーザーはspecial_free/activeで恒久無料有効化済み＝ロックされない** |
| 管理画面リニューアル（/admin） | ✅ mainにマージ済み（`08f8b1e` に同梱）。/admin・/admin/users/[id] が main で利用可能 |
| 車種別定価（利益エンジン） | 🚧 Step 3-1（テーブル）・3-2a（variant登録UI）・3-2b（明細への⭐呼び出し＋定価反映）完了・本番反映済み。利益エンジンが本番で稼働。次はStep 3-2c（スナップショット・任意） |

---

## 2. 進行中のワークストリーム（並行チャットの地図）

> 2026-06-04 夜にリポジトリ全体を棚卸しした結果（Claude Code調査）。

| ワークストリーム | 状態 | 在りか | 残課題・備考 |
|---|---|---|---|
| 受注明細リニューアル（在庫連携） | Step1/2完了、Step3も実用上完成 | main | このチャット。下記ロードマップ参照 |
| Stripe Billing / サブスク課金 | ✅ mainマージ済み（2026-06-17・`08f8b1e`）・ビルド通過・dev動作未確認 | main（stripe-保存_0604=`8e6ad48` を取込／backupタグ `backup-before-stripe-merge`=`b853f87` 残置） | ①dev動作確認（前回5/31はテスト課金成功まで到達済み） ②trial期限到達時のアプリ側アクセスロック未実装 ③prodにStripe2カラム＋service_role GRANT未適用 ④Vercel本番デプロイ＋本番Webhook＋本番price ID |
| 管理画面リニューアル（/dashboard/admin → /admin） | ✅ mainマージ済み（2026-06-17・`08f8b1e` に同梱） | main | **Stripeとは独立した別機能**。ユーザごとのplan/status/options（mypage/line_notify/hp_integration）を手動編集するUI。`subscriptions.options.mypage` トグルはマイページ実装時の課金連動に再利用予定 |
| 車種別定価 / 利益エンジン（Step 3） | ✅ 実用上完成・本番稼働 | main | Step3-1/2a/2b完了。明細で車種別定価が⭐表示＆反映。3-2c（スナップショット）は「今は不要」判断 |
| 業販対応（法人/個人で明細の見せ方を変える） | ✅ 完成・本番稼働 | main | 顧客区分→マスター掛け率→明細業販反映→画面個人/法人切替→PDF個人/法人切替まで全通し。個人=単価1列、法人=単価/業販/参考定価＋合計欄に参考定価税込併記。PDFも同様。残課題=PDF複数ページのヘッダ繰り返し（別テーマ・下記） |
| メニュー単機能化／部品在庫一本化 | 🚧 段1（メニューを1金額の項目に）本番反映済 | main | メニュー＝売値1・原価1・掛け率1の単一項目に。旧カラムは後方互換で温存（DROP未）。次=段2（明細の列を金額1列に統合・「技術料」へ文言変更・PDF・旧カラムDROP） |
| マイグレーション台帳の整合性回復 | 第1・2段階完了（実用上OK） | dev/prod両方 | prod台帳18→19本でリポジトリと整合。db pushで新規分を足せる状態。残=F06/F13重複・dev側ズレ・孤児（第3段階・急がない） |

### 把握済み・本番稼働中の主要機能（棚卸しで確認）
認証 / 受注・見積（カンバン+テーブル）/ 受注明細（Step1・2入り）/ 顧客管理 / 部品在庫マスター（原価・売価・品番・発注点）/ 作業メニュー・セット・業務カテゴリ / 入金管理 / 売上集計 / 店舗設定 / 請求書PDF（react-pdf）/ KPIダッシュボード / 簡易管理画面（/dashboard/admin）/ 業務カテゴリ自動seed / レガシーid採番トリガ削除（車両登録不能問題の恒久対策）。

---

## 2.5. 次にやることリスト（TODO・状態つき）

> 最終更新: 2026-07-16。散在する「残課題」を1か所に集約した横断TODO。優先度・着手判断は各項目の状態欄に従う。
> 詳細な経緯は §3ロードマップ・§4意思決定ログ・§7アイデア帳を参照。

### 部品カテゴリ
- ✅ **段階1〜3 完了・本番反映済み**：テナント別・最大3階層のカテゴリ作成（段階1）／部品への紐付け＝カスケード選択（段階2）／一覧のカテゴリ絞り込み＝左ツリー＋右一覧・件数バッジ（段階3・2026-07-16 `5216ea2`）。カテゴリ機能は一通り稼働。
- ⏸ **保留（小野寺判断）**：縦長の畳み（ぶら下がり価格の折りたたみ）。段階3の絞り込みを実務で使い、**まだ冗長なら着手**。今は絞り込みで様子見。

### 宙に浮いている・要確認（着手前に事実確認）
- ❓ **マイページ（`orders.mypage_token`）の prod 反映状況を要確認**：過去に別チャットで「dev完成・prod未反映」のエラー履歴あり。着手・依頼の前に**本番DBの反映状態を確認**する（現状スナップショットでは本番稼働扱いだが、要現物確認）。

### 大きい工事（要設計・腰を据えて）
- ⬜ **合計請求書＋入金管理の作り直し**：現状は「**いつ**入金したか（`paid_at`）」は記録するが「**いくら**」を記録せず全額入金扱い。部分入金の記録・未入金の繰り越し・**入金テーブル新設**が必要。データモデルから設計し直す大工事。
- 🚧 **Stripe課金**：ブランチは**mainマージ済みと判明**（backup タグ `backup-before-stripe-merge` あり）。現状確認込みで着手する。残＝dev動作確認・liveキー・本番Webhook・本番price・billing金額調整（§2ワークストリーム参照）。

### 将来対応（規模が育ってから・SQL記録済み）
- ⬜ **orders の集計用インデックス追加（E案・2026-10-26 記録）**：**1テナントが数千〜万件規模になったら実施**。
  現状は prod 全51行で planner が index を使わず seq scan（当月売上クエリ 0.224ms）＝**今は入れても効果ゼロ**。
  売上集計/ダッシュボードの月次集計（`user_id` ＋ `sales_month`／`invoiced_at` で絞る `.or()` 2枝）が重くなってきたら、
  本番の SQL Editor で以下を実行（prod MCP は読み取り専用のため手動）。`CONCURRENTLY` でテーブルロックを避ける。
  ```sql
  CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_user_sales_month_idx
    ON public.orders (user_id, sales_month);
  CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_user_invoiced_at_idx
    ON public.orders (user_id, invoiced_at);
  -- 任意（請求済/入金済に絞る部分index）:
  CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_user_billed_invoiced_idx
    ON public.orders (user_id, invoiced_at)
    WHERE invoice_status IN ('請求済','入金済');
  ```
  適用後は `EXPLAIN (ANALYZE)` で Index Scan に切り替わったか確認し、本節へ「適用済み」を追記する。
  詳細な背景は §4 2026-10-26（売上集計の月移動改善）を参照。

### 小さめ・寝かせ中
- ⬜ **社内品番をPDF/明細に出す**：`OrderItem.part_number`（フィールド追加）＋PDF列描画。二階建て化以降の継続残課題。
- ⬜ **PDFヘッダ繰り返しの罫線**：複数ページ時、2ページ目の見出し文字が出ない。寝かせ中。
- ⬜ **メニュー単機能化 段2**：旧カラムのDB DROP（現在は後方互換で温存中）。明細の列を金額1列に統合・「技術料」へ文言変更・PDF対応も含む。
- ⏸ **受注明細から新規部品登録**：保留。

> 凡例: ✅完了 ／ 🚧着手中・一部完了 ／ ⬜未着手 ／ ⏸保留 ／ ❓要確認

---

## 3. ロードマップ（受注明細リニューアル）

- ✅ **Step 1**: 部品在庫から明細に追加（最優先要望）
- ✅ **Step 2**: ステータス連動の在庫確保／消費
- 🚧 **Step 3**: 車種別定価（利益エンジン）。**Step 3-1（テーブル）・3-2a（variant登録UI）・3-2b（明細への⭐呼び出し＋定価反映）完了（2026-06-07・本番反映・本番で稼働確認済み）**。
  3-2bの挙動: 受注の車両の `model` を `vehicle_tags` と照合（正規化後の完全一致／記号・大小・全角半角は吸収／makerは未使用）。
  一致したvariantに⭐＋「車種別 ¥定価」を表示し、選ぶと `parts_cost` に定価が入る（明細に品番は出さない）。
  一致が無ければ部品在庫の `sale_price` を使用（売価が空なら0になる点に注意）。車両未設定なら⭐は出ない。
  照合ヘルパー `normalizeForVehicleMatch` は items-form.tsx 内。OrderItem構造は不変（マイグレーション無し）。
  残り: Step 3-2c（明細へ品番・定価を `linked_variant_id` 等でスナップショット保存。出どころの追跡・組ごとの集計用）。
  → **2026-06-07時点で「今は不要」と判断**。定価の過去保護は3-2bで達成済み（明細に数字で焼き付く）。
  出どころ追跡・集計が実際に欲しくなったら作る。OrderItemにフィールド追加＝マイグレーションを伴うため、必要性が出てから。
  **Step 3 は実用上完成（利益エンジン本番稼働）。**
  同じ部品でも「車両の車種」ごとに純正パーツ価格が異なり、
  その差が利益になる。受注に車種を持たせ、部品の車種別定価から自動で売価を埋める方向。
  **設計方針（重要）**:
  - 全テナント共通の機能として作る。「アカウントで出し分け」「メールアドレスで分岐」はしない（脆く、後で広めにくい）。
  - 「車種別定価を登録した部品にだけ機能が現れる」＝データの有無で自然に出し分け。
    使わない工場には透明。最初に使うのは小野寺さんだけ、という状態が自然に成立する（＝自分で先に試せる）。
  - ON/OFFトグルにもしない（「分からない機能」を増やすだけ）。
  - 「賢いデフォルト」志向: ユーザーに選ばせず、車種に応じた定価を先回りで埋める。嫌なら変えられる。
    面倒くさがりでも勝手に利益が乗るUIにする。
  - **焦って作らない領域**: データ構造（車種をどう持つか）を一度決めると変更コストが高い。
    まずスプレッドシートで2階（車種別品番・定価）を育て、構造が見えてからアプリ化する。
    - **【現在地・2026-07 追記】** 上記は当初方針。実際には二階建て（`parts_inventory_variants`）は
      Step 3（3-1/3-2a/3-2b）までアプリ化完了・**本番稼働済み（2026年6月）**。スプレッドシートに残しているのは
      「明細に化けない部分」＝測定値・作業手順・サス技術DB（②）のみで、部品＋車種別品番・定価はアプリに移行済み。

  **データ構造（数日かけて固めた到達点・2026-06-07）**:
  - **部品は寸法で1行（在庫は割らない）**。1つの物理部品（例: スライドメタル T1.0 L20、43/47/15のブッシュ）に対し、
    「品番＋定価＋適合車種タグ（複数可）」の"組"を複数ぶら下げる（1対多）。
    例: スライドメタル T1.0 L20 ← ①3XV-23135-20/¥5,590/TZR初期型 ②3MA-23135-10/¥4,160/TZR
        ③51121-39A40/¥1,400/[グース, GSX400, …]。1つの品番に複数車種がタグでぶら下がるのも可。
  - 仕入れは寸法（一番安い品番）、請求は車種（その車種の組の定価）、品番は発注・廃番管理用。**3つの軸は役割が違うだけで競合しない**。
  - 受注の車種でヒットした組を、車種別定価つきで明細に出す（= Step1の「部品在庫から追加」の車種版。Step1/2の土台を再利用）。
  - 明細に出るのは部品名＋定価のみ。原価・粗利は社内用（Step1で実装済みの分離がそのまま利益モデルになる）。
  - **データは仕事のたびにその都度追加**（全車種を最初から網羅しない）。足す操作は極限まで軽く（受注作業中にワンタップで追加できる形）。

  **車種の表記ゆれ対策（2026-06-07）**:
  - 立派な「車種マスター」という土台は**作らない**（当面は1テナント1人入力の想定なので過剰）。
  - 「正確に入力する」前提で割り切る（名前が違えば出ないのはシステムとして当然）。
  - ただし軽い補助は付ける: ①記号/大文字小文字/空白を無視したゆるい照合（GSXR1000≒GSX-R1000）、
    ②過去入力した車種名のサジェスト（打ち直さず選べる→結果的にゆれない）。
  - **将来 複数人入力が本格化したら**、車種マスター＋名寄せ統合（似た候補の警告・項目の統合）を再検討。今はやらない。
  - 補足: AIで主要車種の辞書初期データを用意し、メーカー・排気量で絞って選ばせる案は有力だが、これも複数人運用が見えてから。

  **スコープの線引き（重要）**:
  - アプリが引き受けるのは「明細に化ける構造化部分」＝部品＋車種別品番・定価まで。
  - スプリングレート/シム構成/油面/エア抜き回数などの測定値・作業手順メモは**アプリにフル機能の表計算を作らない**。
    自由記述欄やスプレッドシートに任せる（「アプリ内スプレッドシート」は重すぎ・明細に化けず・Googleで足りる、ため不採用）。
  - サスペンション技術データベース（②）は小野寺さん特化の事業ノウハウ。同じ「車両にぶら下げる」土台の上に後から乗せられるので、今は急がない。
- ⬜ （以降は運用しながら決定。業販/定価＝顧客タイプ別の出し分けも、車種別定価と関連して再検討）

---

## 4. 意思決定ログ（なぜそう決めたか・追記型）

### 2026-11-28 ── スプレッドシート→アプリの一括反映（第2段）・**prod DB 適用済み／本番反映／実機未検証**

> **並行チャット向け注記**：第1段（アプリ→シート書き出し）の続き。`sheet-export-actions.ts` の書き出しを改修（控え・リスト・保護・カテゴリ1列化）し、取り込み一式を新設。部品/作業メニュー画面のグリッドUI化が別チャットで進行中のため、金額計算の共有化以外は既存画面に触れていない。

**方針**：正はアプリ。シートで編集→アプリへ**一方向で「取り込む」**（自動双方向同期はしない）。確定するまで DB に書かず、確認画面で人が内容を見て取り込む（貼り付け入庫と同じ流儀）。

**3者比較（控えタブ）**：書き出すたびに非表示タブ `_控え` に「書き出し時点の値（1行=1件・`[kind,id,json]`）」を保存＝比較の base。取り込みは列ごとに **シート / 控え / アプリの今** を比較し、`シート≠控え かつ アプリ=控え`→反映／`シート=控え`→何もしない（アプリ側の変更を残す）／`両方変化かつ食い違い`→要確認（シートの値かアプリの値を選ぶ）。更新日時は在庫増減でも変わるため衝突判定に使わず、控えで判定。**控えが読めない/壊れている/旧形式のときは推測で進めず取り込み中止**（「最新にする」で作り直す）。1セル上限(5万字)回避のため控えは1行1件で保存。

**新規行の推測と行き先変更**：売り方IDが重複（行コピー）/ 売り方IDなし・部品IDあり→その部品へ売り方追加／IDなし→仕入れ品番→部品名で照合（正規化は貼り付け入庫と同一 trim+NFKC+小文字。1件=追加・0件=新規部品・複数=要確認）。作業メニューはIDなし＝新規。確認画面で各新規行の行き先（新規部品／既存へ売り方追加／取り込まない）を変更できる。部品共通項目（名前・原価・カテゴリ等）は売り方行で重複するため**部品単位でマージ**（1行だけ変更→その値／複数行で相違→要確認）。

**確認画面のグループ**：①要確認（入力エラー・衝突・新規の行き先・汎用重複）→②新規部品→③売り方追加→④新規メニュー→⑤変更あり（「原価 2,650 → 2,684」形式）→⑥変更なし（件数）→⑦取り込まない（シートから消えた／アプリで削除済み＝件数＋内訳。**削除はアプリで行う**）。**①が未解決の間は確定不可**。

**確定RPC `commit_sheet_import(jsonb)`（安全策）**：`LANGUAGE plpgsql / SECURITY INVOKER / search_path=public`。① `auth.uid()` 必須。②既存行は `id = … AND user_id = auth.uid() AND deleted_at IS NULL` で `SELECT … FOR UPDATE`、**削除済み・不在は STALE**。③**楽観ロック**＝確認画面で見た「アプリの今」(expected) を payload に含め現在値と照合、1つでも違えば STALE で**全ロールバック**（画面に「もう一度読み込んでください」）。④**更新はホワイトリスト列のみ**（payload の既知キーだけ読み既知列だけ書く）。⑤**汎用売り方（車種空）は1部品1枚**＝売り方 INSERT/更新後に有効な汎用が2枚以上なら RAISE（確認画面でも事前に弾く）。⑥在庫列（`stock_quantity`/`reserved_quantity`）・`deleted_at`・`stock_movements` には一切触れない。⑦**全部かゼロか**。⑧戻り値＝更新/追加件数。`GRANT EXECUTE TO authenticated`。

**作業メニューの旧列整合**：売値表示は旧列（`default_labor_cost`＋`default_parts_cost`）合計を優先するため、RPC経由の更新・新規でもアプリの `toLegacyCompat`/`deriveLegacyCategory` と同じ値を旧列（`default_labor_cost=売値`・`default_parts_cost=0`・`parts_cost_price=0`・`category`・`tax_free`）に入れる（TS 側 `menuSetWithLegacy` で計算して payload に含め RPC が書く）。

**NOT NULL 空欄の扱い（アプリ入力と統一）**：`cost_price`/`reorder_point`/売値/原価＝空欄→0、`track_stock`/`show_in_detail`＝空欄→false（`pickBool` と同じ・show は DB 既定 true だがフォール未チェック=false に合わせる）、`vehicle_tags`＝空→`[]`。`name`/`work_name`/税区分/業務カテゴリが空は①要確認（入力エラー）で DB まで行かせない。数値の負値は 0/null に丸め（`pickNumber`/`pickNullableNumber` と同一）。

**案B（新規部品の汎用なし）**：車種が入っている新規部品行は汎用（車種空）の売り方を持たない＝車種不一致の受注で価格が出ないため、確認画面に注意表示（確定はブロックしない）。

**細目**：紐づく部品名は現行アプリの編集画面で変更不可（`updateWorkMenu` が `linked_part_id` を常に null 化）＝**取り込み対象にせず表示専用・警告保護**。新規の `display_order` は**末尾**採番（アプリの新規登録は先頭採番だがここは末尾で統一）。カテゴリは部品タブで「大 › 中 › 小」の1列に統合しパスで解決。**変更履歴（誰がいつ）は残さない判断**（第1段と同じ・正はアプリの現値、必要なら将来テーブル追加）。掛率/業販・メニュー金額の換算は `lib/parts/pricing.ts`・`lib/work-menus/pricing.ts` を再利用（式は画面と同一）。OAuth スコープは `drive.file` のまま（追加なし）。

**本番反映の手順**：prod DB へ小野寺が SQL Editor で `supabase/prod-apply/20261128000000_create_commit_sheet_import.PROD.sql` を適用（検証 DO$$・台帳登録済み）→ その後 feature/sheet-import を main にマージ（`tsc`/`eslint`/`next build` 通過）。migration と prod-apply は同一の関数本体。**実機での1周確認は未実施**（害のない変更＝部品メモ1件→戻す、で試す）。

### 2026-11-28 ── 金額表/部品マスターの Google スプレッドシート書き出し（第1段・アプリ→シート一方向・ボタン起動）・**本番反映／実機未検証**（コードのみ・DB無改修）

> **並行チャット向け注記**：`app/dashboard/parts-inventory/variants-section.tsx` と `app/dashboard/work-menus/work-menus-table.tsx` の金額計算を共有ヘルパーに寄せる**軽微なリファクタ**を含む（式は一字一句同一）。部品在庫/作業メニューの**グリッドUI化**が別チャットで進行中のため、表示・レイアウトのリファクタはしていない。

**方針（なぜ一方向か）**：正は**アプリ**。シートは「見る・決算に使う」ための書き出し先。**双方向の自動同期は不採用**。理由＝①打ち間違いが即本番に効く ②dev 環境が無く事前検証できない ③在庫数はアプリが自動で動かす（受注連動）ので人が触る前提にできない ④同時編集時にどちらを正とするか機械的に決められない。**第2段（シートで編集→「アプリに反映」→差分確認→一括確定RPC）は、第1段を実務で使ってから設計**する。確定は `commit_paste_stock_in` と同じ流儀（`auth.uid()` 入口チェック＋行ごと `FOR UPDATE`＋jsonb 配列）を踏襲予定。

**仕組み（認証・スコープ）**：既存の Google 連携（`lib/google/drive.ts` の `getAuthorizedClient()`）をそのまま再利用。**OAuth スコープは `drive.file` のまま＝追加なし・既存連携テナントの再同意不要**。`drive.file` でも「アプリが作成したファイル」は Sheets API で読み書きできるため、本機能は**アプリが作ったスプレッドシートのみ**を操作する。**GCP で Google Sheets API を有効化済み（2026-11-28）**。Sheets は googleapis 同梱の `google.sheets('v4')`。

**シート特定（DB変更なし）**：作成時に Drive の `appProperties` に目印 `hiiragi_kind=price_sheet` を付与し、毎回 `files.list` でその目印・ゴミ箱でないスプレッドシートを検索。0件→マイドライブ直下に「HIIRAGI 金額表」を**共有なし**で新規作成（既定タブを「説明」に流用）／2件以上→最終更新が新しいものを使い画面に注意表示。**ユーザーが名前変更・フォルダ移動しても目印で発見**できる。シート特定のための列は DB に増やしていない。

**タブ構成**：
- 「説明」「部品」「作業メニュー」＝**毎回まるごと書き直し**（`values.clear`→書き込み）。見出し行固定・金額は数値型＋桁区切り・隠し列は右端に非表示・**全面「警告のみ」保護**（手で直せるが「アプリが上書きします」と警告）。**ユーザーが足したタブには一切触れない**。
- 【部品】1行＝有効な売り方(variant)1件。売り方0件の有効部品も1行（売り方列は空）。削除済みは除外。並び＝カテゴリ→部品 display_order→売り方 display_order。隠し列に部品ID/売り方ID/各更新日時（第2段の差分・衝突検知の種）。旧列 `internal_code`/`sale_price` は出さない。
- 【作業メニュー】有効メニューのみ。売値/原価/粗利/掛率(%)/税区分(課税・車検非課税)/紐づく部品名。
- 「在庫_YYYY-MM-DD」＝**基準日を選んで新規作成**・同名は `_2`/`_3`・**既存の在庫タブは上書きしない**（保護なし＝手書きOK）。基準日の在庫数＝`stock_movements` の `in/out/adjust` の符号付き `quantity` を `created_at ≤ 基準時刻(その日 23:59:59 JST)` で合計して再構成（**`adjust` は差分記録であることをコードで確認済み**＝合計方式で正しい。1000件ごとページング）。評価額＝在庫数×**現在**の原価、**追跡する部品のみ**（追跡しない部品は空欄＝参考値）。最下部に「評価額合計（追跡する部品のみ）」。

**起動**：**ボタンのみ**（部品在庫一覧＝貼り付け入庫の導線の並び＋設定のGoogle連携欄）。Google 未連携なら設定への案内リンクを出す。**定期実行は無し**（`vercel.json`/cron/`pg_cron` いずれも基盤ゼロのため、入れるなら別途新設が必要）。

**安全**：業務テーブル（parts/variants/work_menu/stock_movements/categories）は **RLS 有効の通常クライアントで読むだけ**（`getUser()` 由来の user_id・service_role は業務テーブルに使わない）。**新コードに Supabase の insert/update/delete/rpc は無し**（grep 確認済み）。`refresh_token` はブラウザに渡さず、**連携済みか否かの boolean のみ**をクライアントへ渡す。作成シートは**共有なし**で、受注写真フォルダ（anyone-reader 共有あり）とは別物。

**リファクタ（画面と値を一致させるため）**：掛率%・業販価格は `lib/parts/pricing.ts`（`markupRateToPercent`＝`Math.round(rate*1000)/10`、`variantBusinessPrice`＝`Math.round(list_price*rate)`）、メニュー売値/原価/粗利は `lib/work-menus/pricing.ts` に集約。既存画面 `variants-section.tsx`・`work-menus-table.tsx` も同関数を利用（**式は一字一句同一**・端数処理も不変）。

**残**：①**本番での実機確認**（dev 無し・コードのみ反映のため未検証） ②第2段（シート→アプリ取り込み・衝突検知は隠し列の更新日時を使う予定）。

**ローカル確認の前提**：`.env.local` に `SUPABASE_SERVICE_ROLE_KEY` が必要（Google トークン取得が admin client 経由のため）＋ `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`/`GOOGLE_REDIRECT_URI`。

**検証**：`tsc --noEmit` / eslint（変更ファイル）/ `next build` 通過。新規 `lib/google/sheets.ts`・`lib/parts/pricing.ts`・`lib/work-menus/pricing.ts`・`app/dashboard/parts-inventory/sheet-export-actions.ts`・`price-sheet-export.tsx`、変更 `parts-inventory/page.tsx`・`settings/page.tsx`・`variants-section.tsx`・`work-menus-table.tsx`。ブランチ `feature/price-sheet-export`（`5825297`）を `--no-ff` で main に取り込み。

### 2026-11-05 ── 受注一覧カード（`orders-table.tsx` の BoardCard）に「アーカイブ」ボタンを追加・**本番反映**（コードのみ・DB無改修）

> **並行チャット向け注記**：`app/dashboard/orders/orders-table.tsx` の **BoardCard にアーカイブボタンを1つ追加**した。
> 受注一覧の「グリッドUI化」設計が別チャットで進行中のため、今回はボタン追加のみでレイアウト/構造のリファクタはしていない。

**要望**：アーカイブは従来 受注詳細（`[id]/page.tsx`）にしかボタンが無かった。一覧カードからもできるように。

**小野寺判断（確定）**：カードごとにボタン（一括選択・チェックボックス方式は作らない）／詳細画面と同じ確認メッセージを出す。

**実装（最小変更・`orders-table.tsx` のみ）**
- BoardCard 下部の操作ボタン群（編集 / URLコピー・発行 / 削除）の **「削除」の直前**に「アーカイブ」を追加。
- 部品は詳細画面と同一の `lib/components/delete-button.tsx` の `DeleteButton` を流用：
  `action={archiveOrderFormAction}`（`actions.ts` の既存関数）/ `hidden={{ id: o.id }}` /
  `confirmMessage` は詳細画面と同一文言（`受注「○○」をアーカイブしますか？（一覧から非表示になります）`）/
  `label="アーカイブ"` / `className="wos-btn-ghost wos-btn-xs"`（サイズはカード内の他ボタンに合わせ xs）。
- 一覧は `is_archived=false` のみ表示＋`updateArchived` が `/dashboard/orders` を revalidate 済み＝アーカイブ後は
  カードが自然に一覧から消える。カードクリック（詳細遷移）の誤発火は既存の `closest("a, button")` ガードで防止
  （`DeleteButton` は `<form><button>` 構造のため、ボタン押下・確認キャンセル時とも詳細へ遷移しない）。

**触っていないもの**：`actions.ts`（`updateArchived` / `archiveOrderFormAction` の中身）・DB・ステータス・在庫・
アーカイブ一覧画面（`archive/`）・受注詳細画面・他ボタンの挙動。

**検証**：`tsc --noEmit` / eslint（変更ファイル）/ `next build` 通過。スマホ幅では、URLコピー/発行ボタンも出る場合に
左のボタン群が4つ（編集/URL/アーカイブ/削除）になり `flex gap-1.5`（折返し無し）で横に詰まる。xs サイズのため 375px 幅
程度なら収まる想定だが、極端に狭い幅では窮屈になり得る＝レイアウト調整は進行中のグリッドUI化側で検討（今回は不介入）。commit `8ec8fa3`。

### 2026-11-05 ── 帳票PDFで「備考」見出しだけがページ末尾に取り残される問題を修正（表示のみ・低リスク）・**本番反映**（コードのみ・DB無改修）

> **症状**：見積書・請求書・納品書PDFで、ページ下部に見出し「備考」1行分の余白しか残らないと、
> 見出しだけが前ページに残り、本文が次ページ先頭へ送られて分断される（実例：26MB-0030 の納品書）。
> 明細行・合計欄・振込先は既に `wrap={false}` 済みだったが、備考ブロックだけページ跨ぎ制御が無かった。

**原因**：`lib/pdf-react/InvoiceDocument.tsx` の備考ブロック（`notesBox` 内の見出し＋本文）に
ページ跨ぎ制御が無く、改ページが見出しと本文の間に落ちると見出しだけ取り残された。

**採った方式（小野寺判断＝A案：見出しと本文の冒頭をくっつける）**
- 第一候補だった「見出し `<Text>` への `minPresenceAhead`」は **@react-pdf 4.5.1 では wrapping View に
  付けても期待どおり効かず**（架空データ検証で、付けても見出しが取り残されたまま＝無指定と同挙動）、不採用。
- 実装：見出し＋本文の冒頭 **3行（LEAD_LINES）** を `wrap={false}` の `View`（上罫線・`marginTop` を含む）で
  一塊にし、そこに余白が足りなければ **罫線・見出しごと次ページへ送る**。残りの本文は後続の `<Text>` に流し、
  長文はページを跨いで最後まで描画する。改行・空行の保持は前回の `sanitizeMultilineText`（`\n`）をそのまま使用。
- **B案（備考全体を `wrap={false}`）は不採用**：1ページを超える長文の備考が丸ごと欠ける恐れがあるため。

**検証（dev DB 無し・prod 非接触。架空データを一時 Next ルートで `renderToBuffer` →
pdfjs-dist でページ毎にテキスト抽出。一時物はコミットせず削除済み）**
- (a) 1ページ目末尾に見出し1〜2行分の余白：修正前（`minPresenceAhead` 無/有どちらも）は見出しが前ページに
  取り残されたが、修正後は見出し＋本文がまとめて次ページへ（見積/請求/納品の3種で確認）。
- (b) 備考が余裕で収まる：従来どおり1ページ目に見出し＋本文（見た目不変）。
- (c) 50行（空行7つ）の長文：本文がページを跨ぎ、全43行（＝50−空行7）が欠けずに描画・空行も保持。
  納品書の複数ページ時も「続き」ヘッダと重ならず（30mm 上余白の下に本文が出る）。
- `tsc --noEmit` / eslint（変更ファイル）/ `next build` 通過。

**触っていないもの**：DB・保存・入力欄・計算・明細・合計・振込先・領収書(`ReceiptDocument`)・マイページ・
`printable-document.tsx`・`sanitizeText` / `sanitizeMultilineText` の中身。変更は `InvoiceDocument.tsx` のみ。commit `7a0b09e`。

### 2026-11-05 ── 帳票PDFの備考欄で改行が消える問題を修正（表示のみ・低リスク）・**本番反映**（コードのみ・DB無改修）

> 受注の備考（`estimate_notes` / `invoice_notes`）に改行を入れても、PDF（見積書・請求書・納品書）では
> 改行が消えて横1行につながっていた。HTML印刷プレビュー（`printable-document.tsx`、`whitespace-pre-wrap`）は
> 正しく改行されており、PDF側だけの問題だった。

**原因**
- `lib/pdf-react/InvoiceDocument.tsx` の `sanitizeText()` が `s.replace(/[\x00-\x1f]+/g, " ")` で
  改行（`\n`=0x0A）・`\r` を含む全制御文字を半角スペースに潰していた。備考の描画もこれを通っていた。

**修正（最小変更・InvoiceDocument.tsx の1ファイルのみ）**
- 備考専用の `sanitizeMultilineText()` を新設：`\r\n`/`\r`→`\n` に統一、`\n` 以外の制御文字（TAB 0x09 含む
  0x00-0x09・0x0b-0x1f）は従来どおり半角スペースへ、ユーザー入力の空行（連続改行）はそのまま保持。
- 備考の描画1箇所（`<Text style={styles.notesBody}>`）だけ `sanitizeText`→`sanitizeMultilineText` に差し替え。
  react-pdf の `<Text>` は `\n` を改行として描画するため、split して複数 `<Text>` を並べる方式は不要だった。

**触っていないもの**
- 既存の `sanitizeText()` と他9箇所の呼び出し（品名・顧客名・件名・領収書 `ReceiptDocument` 等）は一切変更なし。
- DB・保存処理・入力欄・計算・明細・マイページ・`printable-document.tsx` は無改修。

**検証**：`tsc --noEmit` / eslint（変更ファイル）/ `next build` 通過。commit `1ebf1e6`。

### 2026-10-26 ── 売上集計の「月移動が遅い」改善（A+B+C 実施・D見送り・E将来用）・**本番反映済み**（コードのみ・DB無改修）

> `/dashboard/sales` の前月/翌月切替が遅い件を調査し、**原因は DB ではなくアプリ/ネットワーク側**と特定。
> 即効・低リスクの A+B+C を実施した。DB規模が極小のためインデックス追加(E)は現時点で効果ゼロ＝将来用に記録のみ。

**調査で分かった事実（prod 実測・読み取り専用／dev は解約済みで prod のみ）**
- orders は**全51行**（請求済46・sales_month設定5件・3テナント・最大テナント33行）。items(jsonb) は平均928B・最大2.3KB・
  テーブル全体256kB。当月売上クエリの `EXPLAIN (ANALYZE)` は **Seq Scan・Execution Time 0.224ms**（planner は
  この規模では index を使わず seq scan を選ぶ）。**＝DB・インデックス・items は犯人ではない**。
- 既存 index: `orders_pkey (user_id,id)` / `orders_invoiced_at_idx` / `orders_is_archived_idx` / `orders_mypage_token_key`
  （`sales_month` は未index）。`lib/sales/filter.ts` の `.or()` 2枝は未index列を含むが、51行では無関係。
- **月切替のホットパス**（searchParams 変更＝同一ルート遷移なので layout は再実行されない）:
  ① `proxy.ts`→`lib/supabase/proxy.ts`：`auth.getUser()`（Authへ往復）＋`subscriptions` 1行SELECT（DB往復）。
  ② `sales/page.tsx`：`auth.getUser()`（またAuthへ往復・proxyと重複）＋`Promise.all([orders, categories])`（既に並列）。
  → レンダリング前に**Supabaseへ直列で約3往復**＋`loading.tsx` が無く切替中は前画面のまま無反応に見えた。これが体感遅延の実体。
- ダッシュボード(`/dashboard` KPI)も同構造（`Promise.all` 6本・items全件取得→JS集計）だが、同じく DB規模が小さく実害は認証往復とレンダリングが主。

**A（実施）── `loading.tsx` スケルトン追加**
- `app/dashboard/sales/loading.tsx` と `app/dashboard/loading.tsx` を新設（どちらも従来は無かった）。遷移の瞬間に骨格を
  即表示し「押したら即反応」する体感にする。実コンテナ class（`wos-pagehead`/`wos-card`）と既存CSS変数のみ＝slate基調・
  ダークモード維持。**Next.js 16 では動的ルートは loading.js がある場合だけ shell が prefetch 対象になる**ため、Bの前提にもなる。

**B（実施）── 前月/翌月リンクの `prefetch={true}`**
- Next.js 16 の `<Link prefetch>` 既定(null)は動的ルートを loading 境界までしか温めない。**`true` にすると「データ込みの
  全ルート」を先読み**するため、前月/翌月の orders クエリまで背景取得され、クリック時のサーバー往復が消えて切替がほぼ瞬時になる。
  `sales/page.tsx` の前月/翌月 `<Link>` に `prefetch={true}` を付与。クエリは純粋な読み取りで副作用なし・51行で背景取得も軽量。
  **prefetch は本番のみ動作**（dev では体感変化なし）。

**C（確認のみ・今夜は変更しない）── Vercel と Supabase のリージョン一致**
- Supabase prod: `https://jnhhrdsfsgjquiyxydzv.supabase.co`（ref から region は判別不可）。
- Vercel: リポジトリに `vercel.json` 無し・`.vercel` 設定も手元に無し＝**関数リージョンは Vercel ダッシュボード設定依存で、
  コードからは確定できない**。認証往復が効くのはこの区間なので、**両者のリージョンが地理的に一致しているか要確認**
  （理想は両方 Tokyo＝Supabase `ap-northeast-1` / Vercel `hnd1`。太平洋跨ぎだと1往復+150〜250ms×約3回で体感が悪化）。
  確認場所: Vercel → Project → Settings → Functions → Region ／ Supabase → Project Settings → General → Region。
  **不一致でも今回は報告のみ・変更しない**（リージョン移設は別途判断）。

**D（見送り）── 認証往復の削減（`getUser()` 重複削減 / `getClaims()` ローカルJWT検証化）**
- 実レイテンシを最も削れる案だが、**dev 環境が無くなった今、認証領域の変更は本番一発勝負**になるため今回は見送り。
- 将来やる場合の検証手順案（1〜2行）: **使い捨てのテスト用テナントを本番に1つ用意**し、`getClaims()` 置換後に
  (1)正常ログイン・(2)未ログイン→/loginリダイレクト・(3)trial切れ→/locked・(4)管理者バイパス の4系統を本番で1周確認してから既存ユーザーに展開する。

**E（将来用・記録のみ）── インデックス追加**
- 現状51行では planner が使わず**効果ゼロ**。**1テナントが数千〜万件規模になったら**実施する（§2.5「将来対応」にSQL記録）。

**検証・反映**
- `tsc --noEmit`／`eslint`（新規2＋変更1ファイル）／`next build`（Compiled successfully・静的36/36）通過。dev解約済みのため
  prefetch/loading の体感はデプロイ後に本番で確認する（prefetch は本番のみ動作）。
- ブランチ `perf/sales-month-nav` → `main` マージ＆push → Vercel 自動デプロイ。**DB/マイグレーションなし（コードのみ）**。

### 2026-10-26 ── 管理番号（受注ID）の見切れ・斜体風フォントを全画面で修正・**本番反映済み**（コードのみ・DB無改修）

> 受注の管理番号「26MB-0001」（9文字）が複数画面で「26MB-000」と末尾1文字欠けて表示され、
> さらに斜体風の特殊フォントに見えていた。欠けると **0001〜0009 が全て「26MB-000」に潰れて区別不能**で、
> 全行同じ番号に見える実用上の障害だった。管理番号はこのアプリの主キー（`orders.id` が YYMB-0000 形式の
> テキストPK）なので、1文字でも欠けると別受注と区別がつかない。**表示だけの修正・DB/保存/計算/PDF は無改修**。

**原因（共通）**
- 表示コードが `orders.id` を **UUID 前提の `id.slice(0, 8)`** で切っていた（過去 UUID だった頃の名残）。
  9文字の管理番号を8文字に切ると末尾が欠け、連番 0001〜0009 がすべて「26MB-000」になる。
- フォント `wos-serif-num`（`font-family: var(--font-serif)` ＋ `font-style: italic`）が斜体風の正体。
  本来 ID 表示用に当てていたが、管理番号には不向き。

**修正（受注管理番号の表示4箇所のみ）**
- `slice(0, 8)` を除去し **常に全桁表示**（桁が増えて 26MB-0100 等になっても切れない）。
- フォントを、受注一覧(`orders-table.tsx`)が既に使っている通常フォント **`wos-num`（tabular-nums・非斜体）
  ＋ `text-[var(--color-accent)]`（リンク色）** に統一。斜体 serif をやめた。配色は既存CSS変数のため
  **ダークモード対応は維持**・slate基調も不変。
- 対象: `app/dashboard/sales/sales-interactive.tsx`（売上集計の受注明細）/ `app/dashboard/customers/[id]/history-tab.tsx`
  （顧客詳細の整備履歴）/ `app/dashboard/payments/payments-table.tsx`（入金管理）/ `app/dashboard/orders/[id]/page.tsx`
  （受注詳細ヘッダ「No. {id}」。元から全桁だが斜体 serif だったのを wos-num に統一）。

**触っていない（スコープ外と判断）**
- 受注一覧 `orders-table.tsx`（元から `wos-num`＋全桁＝正しい）・アーカイブ `archive-table.tsx`（`font-mono`＋全桁）・
  ダッシュボード `page.tsx`（全桁・フォールバック表示）は **既に全桁表示で無問題**＝無改修。
- **顧客コード（`customers.id` の `slice(0,8)` 短縮表示・customers 一覧/詳細ヘッダ）は対象外**。あれは UUID の
  先頭8桁を人間向けラベルにした別物で、管理番号ではなく、連番潰れも起きない（先頭8桁が各顧客で異なる）。
- マイページ・PDF・RPC・型・DB・在庫・Stripe は一切無改修。

**検証・反映**
- `tsc --noEmit`／`eslint`（変更4ファイル）／`next build`（Compiled successfully）通過。
- **dev は Supabase 解約済みのため実データでの dev 目視は不可**。ただし変更は「slice除去＋className変更」のみで、
  本番稼働中の受注一覧が同一パターン（`wos-num`＋accent＋全桁 `o.id`）で正常描画している実証済みの作りに揃えた。
- ブランチ `fix/management-number-display` → `main` に **fast-forward マージ＆push**（`fc7e09e..a2d954c`）。
  Vercel の GitHub 連携で本番（`https://app.hiiragi-tech.app`）へ自動デプロイ。**DB/マイグレーションなし（コードのみ）**。

### 2026-09-23 ── 受注明細を「スプレッドシート風グリッド＋作業内容セルの候補表示」に刷新（PC幅のみ・**DB/保存/計算/在庫/PDF は無改修**・実装のみ／ブランチ `feature/order-items-grid`／実機未検証）

> 受注詳細の明細を、見た目だけスプレッドシート風の表（グリッド）にし、作業内容セルに打つと
> 部品在庫と作業メニューの候補が出る入力補助を追加した。**機能・保存内容・計算・在庫・PDF は一切変えない**
> ことを最優先ルールとして着手（Phase 0 で計画→承認、Phase 1 で実装、Phase 2 で型/lint/build 通過）。

**触っていない（＝壊さないと約束した領域。すべて無改修）**
- `OrderItem` 型・`orders.items`（JSONB）の中身・DB（マイグレーション追加なし）。
- 保存処理 `updateOrderItems`（保存ボタン方式・保存単位＝明細全体）。
- 在庫RPC（reserve/release/consume/unconsume）とその呼び出しタイミング・在庫確保済み/消費済みの編集警告。
- 合計・税・粗利の計算（`lib/orders/totals.ts`）。見積書・請求書PDF（原価・間接材料が顧客に出ない仕組み）。
- 行を作る `rowFromPart` / `rowFromMenu`・車種別定価/業販掛け率の解決ロジック（**候補決定時もこの2関数を呼ぶ**）。
- スマホ幅（767px以下）の表示と動き（`.wos-item-row` の1列縦積みのまま）。Stripe/サブスク。

**作ったもの（見た目＋候補のみ）**
- **PC幅（md=768px以上）だけグリッド表示**：各業務カテゴリ別セクションの中身を、列ヘッダー（#/種別/作業内容/
  数量/金額/小計/操作）＋罫線（`divide-x`）のマス目に。**小計を「行の下の別行」から「列」へ移動（表示のみ）**。
  入力欄はPC幅で枠・角丸を消してセルの壁に見た目を委ね、フォーカス時だけ枠を戻す。**md未満は従来の縦積み箱型のまま**
  （新CSSはすべて `md:` 限定・globals.css の767px以下ルールは無改修）。業販/定価バッジは金額列ヘッダーに1つ集約。
- **「まとめ表示（親子）」は現状の“結合1行”のまま**・罫線だけ付ける（小野寺判断＝Q。字下げ2行化は現行表示から
  変わるため不採用。表示・開閉・ドラッグ・保存の挙動を完全維持）。
- **「＋1行」「＋5行」ボタン**：従来の「＋ 明細行を追加」と同一の空行（`emptyRow`）を1/5行足す（旧ボタンを置換）。
- **作業内容セルの候補表示（新規コンポーネント `work-name-suggest.tsx`）**：
  - 出どころ＝部品在庫＋作業メニュー（作業セットは出さない）。検索対象＝部品:名前/internal_code/external_code/
    variant.part_number、メニュー:work_name/part_name。候補に「部品/作業」バッジ、部品は品番・在庫数の色バッジ
    （既存 `stockStatus` と同基準＝赤欠品/黄要発注/緑OK/灰追跡なし）・単価を表示。
  - **日本語変換(IME)**：変換中の Enter は横取りせず変換確定のみ（`isComposing`/keyCode 229 を両方判定）。候補は
    変換確定後に表示（半角英数は即時）。表示中は↓↑選択・Enter決定・Esc閉じ・クリック決定。**候補が出ていない時の
    Enter は従来どおりフォーム送信**（`<form action>` の挙動を維持）。
  - **決定時**＝親が既存 `rowFromPart`/`rowFromMenu` で行を作り、編集中の行を置き換える（新規行を増やさない）。
    カテゴリ振り分けは既存ボタンと同一（部品→常に「整備」／メニュー→そのメニューの業務カテゴリ）。同一カテゴリは
    その場で位置維持して置換、別カテゴリはそのカテゴリ末尾へ移動（＝モーダル追加と同じ）＝Q回答どおり。
  - 在庫に無い部品のその場登録は作らない（要望どおり）。候補を選ばず打っただけなら従来の手入力行。

**作らなかったもの**：Tab/Enterのセル移動、表からの貼り付け、同時編集の上書き防止、受注一覧のグリッド化、在庫ルール変更。

**変更ファイル**
- 新規 `app/dashboard/orders/[id]/work-name-suggest.tsx`（候補ドロップダウン＋IME判定のみ。行生成は持たない）。
- `app/dashboard/orders/[id]/items-form.tsx`（グリッドの見た目・ヘッダー・小計列・+1/+5行・候補配線 `pickSuggestion`・
  表示用ヘルパー `partNumbersByPart`/`partInsertPrice`/`menuInsertPrice`）。`app/globals.css` は**無改修**（新装飾はすべて `md:`
  ユーティリティで完結。767px以下の縦積みルールに触れないため）。**actions.ts・totals.ts・型・DB・PDF は無改修。**

**検証・反映状況**
- `tsc --noEmit`／`eslint`（変更2ファイル）／`next build`（Compiled successfully・静的36/36）通過。
- **⚠️ 実機（画面）動作は未検証**。dev DB は解約済みのため、**本番で「使い捨てダミー受注1件」を使い、
  ステータスを一切動かさず（在庫が動くため）明細の追加・保存・再読込だけを確認 → 済んだら削除**する方針
  （`deleteOrder` は orders 行の単純削除で、stock_movements/parts_inventory への FK・トリガ無し＝在庫・他データに
  影響しないことをコードで確認済み）。**本物の受注では試さない**（候補が出ていない時の Enter が保存送信のため）。
- ブランチ `feature/order-items-grid` に実装（main 未マージ・未デプロイ）。

**2026-09-24 追記（実機フィードバック対応・B案）**：数字セルが最初から "0" 表示で「4500 と打つと 45000」になる問題を修正。
新コンポーネント `GridNumberInput`（items-form.tsx 内）で、**PC幅(md以上)だけ**フォーカス時に値が "0" なら**表示だけ**空にし
（0以外は何もしない）、フォーカスを外すと表示を戻す。**親の state（保存データ）は「打った時（onChange）」しか変えない**設計＝
focus→blur で何も打たなければ保存内容は完全に不変（`labor_cost` に 0 が紛れ込む等もなし）。空欄のまま保存されても従来の
`Number()||0` 正規化で 0 保存（保存の中身・計算・合計・粗利は無改修）。対象＝**金額(unit_price)・数量・まとめ行の工賃/部品代/
作業数量/部品数量**。対象外＝**原価・定価**（元々 "" で「—」表示）と**割引・預かり金**（`moneyDefault` が既に "" で「—」表示＝
問題が起きない）。スマホ幅は `matchMedia` で対象外＝従来どおり。tsc/eslint/build 通過。

**本番反映済み（2026-09-24）**：`feature/order-items-grid`（`304a76c` グリッド化＋候補表示／`c51b2e5` 0クリアB案）を
`main` へ **fast-forward マージ＆push**（`d720c55..c51b2e5`）。衝突なし（main は分岐点から未進行）。Vercel の GitHub 連携で
`main` push → 本番（`https://app.hiiragi-tech.app`）へ自動デプロイ。実機（PC）で候補表示・IME・グリッド・0クリア・保存往復まで
確認済み。**DB/マイグレーションは無し（コードのみの反映）**。`.env.local` は Git 非追跡のため反映に含まれない（本番の接続情報は
Vercel 環境変数側）。

### 2026-09-13 ── EC 販売用の在庫引当 RPC（受注非依存・負数ガード付き）を新設・**マイグレーション作成のみ／prod 未適用**

> 既存の在庫RPC（reserve/release/consume/unconsume/deduct 系）は **すべて orders への紐付けが必須**で、
> 受注に紐づかない在庫確保ができない。さらに **負数ガードが無く**、在庫不足でも減算が通り stock_quantity /
> reserved_quantity がマイナスになる（社内運用は「買う→すぐ使う」で実害なしだが、EC は同時注文で売り越しが起きる）。
> そこで **受注非依存・負数ガード付きの `ec_*` 4本を新規追加**する。マイグレーション
> `supabase/migrations/20260913000000_create_ec_stock_rpc.sql` を作成。**prod 未適用**（小野寺が SQL Editor で手動実行）。

**新設した4本（すべて SECURITY INVOKER・search_path=public・parts_inventory.user_id = auth.uid() 所有者チェック）**
- `ec_reserve_stock(p_part_id uuid, p_qty numeric) returns jsonb` … `stock_quantity - reserved_quantity >= p_qty`
  のときだけ `reserved_quantity += p_qty`。足りなければ在庫不足エラー（ERRCODE=P0004）。
- `ec_release_stock(...)` … `reserved_quantity -= p_qty`。`GREATEST(...,0)` で負数クランプ。実際に解放できた数を返す。
- `ec_consume_stock(...)` … 出荷。`stock_quantity` と `reserved_quantity` を同時に減算。双方 `GREATEST(...,0)` でクランプ。
- `ec_unconsume_stock(...)` … 出荷取消。`stock_quantity` と `reserved_quantity` を p_qty ぶん復元（加算のみ＝負数リスクなし）。

**設計判断**
- **「条件付きUPDATEの行数0＝失敗」だけにしなかった理由**：行数0 では「部品が無い / 他テナント / track_stock=false /
  在庫不足」を区別できない。要件で **track_stock=false は固有エラーを返す**必要があるため、対象行を
  `SELECT ... FOR UPDATE` で1行だけロックして状態を読み、原因別に例外を投げてから UPDATE する方式にした。
  行ロックにより **同一部品への同時注文は直列化**され、二重引き当て（売り越し）は起きない（要件「同時実行への対応」を満たす）。
- **失敗は例外（RAISE EXCEPTION）で返す**：既存 RPC と同じ流儀。クリーンにロールバックし、呼び出し側は ERRCODE で
  在庫不足（P0004）・EC対象外（P0003）・未認証（P0001）・部品なし（P0002）・数量不正（22023）を判別できる。
- **track_stock=false は EC 販売対象外**：4本すべてで `track_stock=true` を必須にし、false なら P0003 を返す（引当しない）。
- **負数ガードの方式はクランプ**：release/consume で `GREATEST(現在値 - p_qty, 0)` を採り、実際に減らせた数を
  jsonb（released/consumed）で返す。過剰解放・過剰消費でも列を破壊しない（EC の売り越し防止は reserve 側で担保）。
- **stock_movements への履歴は記録する**：既存 RPC と同じく reserve/release/out/in を追記（`related_order_id` /
  `related_order_text_id` は null＝受注非依存）。stock_quantity は保存列で movements から算出しないため、
  **既存の在庫計算ロジックには影響しない**（追記のみ）。

**デッドロック回避（ロック順序）**
- `ec_*` は 1コールにつき parts_inventory を **1行だけ**ロックする（受注RPCのように複数明細行を跨がない）。
  単一資源のロックはロック順序の循環を作れないため、複数行をロックする既存の受注RPCと同時に走っても
  **デッドロックしない**。ロックは常に parts_inventory 行 → stock_movements へ INSERT の順（既存と同順序・
  stock_movements は追記のみで行ロック競合を生まない）。

**制約の遵守（すべて満たしている）**
- 既存RPC6本（reserve_order_stock / release_order_reservation / consume_order_stock / unconsume_order_stock /
  deduct_order_stock / reverse_order_stock_deduction）には**一切触れていない**。
- 既存カラムの変更・削除なし（このマイグレーションはカラムを1つも変更しない＝関数の CREATE と GRANT のみ）。
- 既存の在庫計算ロジックは無改修。DECISIONS §3（部品は寸法で1行・track_stock で EC を区別）とも整合。

**運用上の留意（要検討・今回のスコープ外）**
- 本 RPC は **SECURITY INVOKER + auth.uid() 所有者チェック**（要件どおり）のため、**実行はテナント本人の認証コンテキストが前提**。
  EC ストアフロントの非ログイン顧客（auth.uid()=null）から直接は呼べない。EC バックエンドがテナント所有者として
  呼ぶ経路を用意するか、非ログイン公開が必要になったら別途 SECURITY DEFINER のラッパを足す設計になる
  （§2026-09-09 の画像署名と同じ「公開が要るなら別口を足す」方針）。今回は要件の SECURITY INVOKER を厳守し、この点は保留。

**適用（未実施）**
- マイグレーションは作成済み・**prod 未適用**。prod MCP は読み取り専用のため小野寺が SQL Editor で手動実行する。
  dev は解約済みで適用先は prod のみ。適用手順と確認用 SELECT は別途提示済み（本チャット）。事後に本節へ「適用済み」を追記する。

### 2026-09-12 ── 部品在庫の「貼り付け入庫」（納品書のタブ区切り表を一括入庫）・**prod DB適用済み／実機動作は未検証**

> 部品を仕入れても入庫登録が面倒で行われず、在庫数が実態と合っていない。仕入先（主にカスタムジャパン）の
> 納品書PDFから起こしたタブ区切り表（品番／品名／数量／単価／希望小売価格）を貼り付けて、既存部品の入庫と
> 新規部品の登録＋初期入庫を **確認画面を経て一括確定** できるようにした。**マイグレーションは prod へ適用済み**
> （prod MCP は読み取り専用のため、小野寺が SQL Editor で手動実行。dev は解約済み＝適用先は prod のみ）。

**照合（DECISIONS §3 と一貫）**
- 照合キーは **`parts_inventory.external_code`＝「仕入れ品番（社外品番）」**（フォームのラベルと一致）。正規化は trim＋NFKC＋小文字化。
- 1件一致＝既存部品／0件＝新規候補／2件以上＝自動で決めず候補を出してユーザーに選ばせる（選ぶまで確定不可。
  「どれでもない（新規登録）」も選べる）。現状 prod は external_code 重複ゼロだが、仕様として重複解決を実装。

**確定前に必ず確認画面（4パターン）**
- ①既存・原価変更なし → 入庫数量のみ。②既存・原価変更あり → 「原価 2,650 → 2,684 円」の差分＋**「この原価に更新する」
  チェック（既定ON）**、参考として納品書の希望小売価格とアプリ側の現在の定価を併記（表示のみ）。③新規 → 品名・仕入れ品番・
  原価を納品書値で初期表示しその場で編集・登録（track_stock 既定OFF・希望小売価格は定価に入れない）。④重複 → 候補を並べて選択。
- 行ごとに「取り込む」トグルで除外可。数量が読めない行は自動除外し件数を通知。ヘッダー行・空行は無視。
- **確認画面は「手を動かす必要が大きい順」にグループ分けして表示**（各グループに件数バッジ）:
  ①選択が必要（品番重複・確定ブロック）→②新規登録→③既存・原価変更あり→④既存・原価変更なし→（最下部）取り込まない。
  グループは行の状態から都度算出＝重複行で候補を選ぶ/新規に切り替えると即座に該当グループへ移動する。

**制約の遵守（重要）**
- **定価(list_price)・掛率(markup_rate) には一切書き込まない**。定価は parts_inventory には無く二階(variants)が持つ
  「アプリ側で決めた売値」で、メーカー希望小売価格とは無関係。新規部品は空の汎用 variant を1枚だけ作る（`list_price=null`）。
- **更新するのは原価(cost_price)と在庫数(stock_quantity)のみ**。入庫は在庫数の**加算のみ**で、既存の在庫RPC
  （reserve/release/consume/unconsume/deduct 系）・reserved_quantity・在庫数の計算ロジックには**一切触れていない**。
  加算＋`stock_movements` への `'in'` 記録という既存 `registerStockIn` と同じ流儀を踏襲。
- **「確定」を押すまでDBに一切書き込まない**（解析・照合・編集はすべてクライアント側。書き込みは確定時の RPC 1回だけ）。
- **既存カラムの変更・削除なし（追加のみ）**。`stock_movements.batch_id`（nullable）を追加したが、既存の入庫/棚卸/出庫の
  挿入は batch_id を指定せず null のまま＝無影響。

**二重投入の防止**
- 納品書番号(`delivery_note_no`)を任意入力。入力欄の blur 時に同番号の既存バッチを引き、あれば警告バナー
  （**強制ブロックはしない**）。DB側に UNIQUE は張らない（同番号の再入庫を運用判断で許すため）。

**原子性（全部かゼロか）**
- 確定は **SECURITY INVOKER の新規 RPC `commit_paste_stock_in(text,text,text,jsonb)` 1本**で1トランザクション実行。
  途中失敗なら全ロールバック。既存の在庫RPCは**新規RPCとは別物**で無改修（制約「既存の在庫RPCに触れない」を遵守）。
  RLS＋所有確認は invoker 権限で評価され、他テナントには触れない。既存部品行は `FOR UPDATE` で直列化。

**新設DB（prod 未適用）**
- `parts_stock_in_batches`（入庫バッチ＝納品書1回ぶん。明細は `stock_movements(batch_id)` 側が担う）＋RLS4本＋
  部分index。`stock_movements` に `batch_id`（nullable FK・ON DELETE SET NULL）＋部分index。RPC `commit_paste_stock_in`。
- migration `supabase/migrations/20260912000000_create_paste_stock_in.sql`。

**変更ファイル**
- DB: 上記 migration（未適用）。型: `lib/types.ts`（`StockInBatch`・`StockMovement.batch_id`）。
- 画面: `app/dashboard/parts-inventory/paste-in/page.tsx`（部品ロード）、`paste-in-form.tsx`（貼付・解析・照合・確認UI）、
  `paste-in-actions.ts`（`commitPasteStockIn`＝RPC呼出・`lookupDeliveryNote`＝重複警告）、一覧 `page.tsx` に「貼り付け入庫」導線追加。
- **`actions.ts`（本体・価格カード・既存の入庫/棚卸）は無改修。`parts_inventory`・`parts_inventory_variants` の既存カラムも変更なし。**

**検証・反映**
- `tsc --noEmit`・`next build`（新ルート `/dashboard/parts-inventory/paste-in` を確認）・`eslint`（変更ファイル）通過。
- **prod DB 適用済み（2026-09-12・SQL Editor 手動実行）＋台帳登録（`20260912000000`）済み**。確認クエリでグリーン確認：
  `parts_stock_in_batches` の RLS 有効（relrowsecurity=true）／RLSポリシー4本（SELECT/INSERT/UPDATE/DELETE）／
  `stock_movements.batch_id` が nullable・uuid・ON DELETE SET NULL／`commit_paste_stock_in` が SECURITY INVOKER で
  authenticated が EXECUTE 可／`supabase_migrations.schema_migrations` に `20260912000000` 登録済み。
- **⚠️ 実機（画面）動作は未検証**。確認できているのは上記の DB 構造だけで、貼り付け→解析→照合→確認画面のグループ分け
  →確定（既存入庫の加算・原価更新ON/OFF・新規登録＋初期在庫・重複選択の強制・二重投入警告・**定価/掛率が不変であること**）は
  いずれもコードのデプロイ後に本番で1周確認する。

### 2026-09-10 ── 部品在庫に「在庫を追跡するか」の区分（track_stock）を追加（表示のみ・在庫ロジック無改修）

> 現場の部品はほぼ「買う→すぐOHで使う」流れで棚に置かず、入庫登録もしないため在庫数はマイナスのまま。
> 発注点判定では全21件（活性）が常時「欠品／要発注」表示になっていた（実害なし・正常運用だがノイズ）。
> 一方で今後 EC で売る部品（FG Gubellini の補修部品）は売るために在庫を持ち数量を正確に保ちたい。
> この2種類を **`parts_inventory.track_stock`（真偽値）** で区別する。

**決定**
- **既定は「追跡しない」(`track_stock=false`)**。マイグレーションは `NOT NULL DEFAULT false` で ADD COLUMN し、
  **既存の全行（当時 23 行）も自動的に false で初期化**（＝全部品が従来の欠品表示から外れる）。EC 用に持つ
  部品だけ編集画面で ON にする運用。「大半は追跡しない」という現場実態に既定を合わせた。
- **追跡しない部品**：在庫数は表示するが、発注点判定・欠品/要発注バッジ・「発注が必要」アラート・
  ダッシュボードの要発注 KPI の対象から外す（一覧では中立の「追跡なし」グレーバッジ）。
- **追跡する部品**：従来どおり `stock_quantity <= reorder_point` で発注点判定・欠品表示。
- 一覧フィルタに **「追跡する部品のみ」** を追加。編集/新規フォームに **「在庫を追跡する」チェックbox** を追加。

**触っていないこと（制約の遵守）**
- **在庫RPC（reserve/release/consume/unconsume/deduct 系）・在庫数(`stock_quantity`)の計算ロジックは一切未改修**。
  変えたのは **表示上の扱い（バッジ・フィルタ・要発注カウント）だけ**。既存カラムの変更・削除もなし（追加のみ）。
- 二階建て(variants)・受注(orders)・PDF・棚卸/入庫にも非干渉。
- 定数デフォルトの ADD COLUMN は Postgres 11+ でメタデータのみの変更＝テーブル書き換えなしで安全。

**適用（DB先・コード後／prod は手動）— 本番反映済み**
- マイグレーション `supabase/migrations/20260910000000_add_track_stock_to_parts_inventory.sql` を作成。
- **prod MCP は読み取り専用のため、本番適用は小野寺が SQL Editor で手動実行済み**。事後確認結果＝
  `col_default=false / is_nullable=NO / total_rows=23 / untracked_rows=23 / tracked_rows=0`（＝既存全行が
  track_stock=false で初期化・期待どおり）。`supabase_migrations.schema_migrations` に `20260910000000` も登録済み。
- dev は解約済みのため適用先は prod のみ。
- **画面の動作確認はデプロイ後に実施予定（この commit 時点では未検証）**。追跡ON/OFFの切替・「追跡なし」バッジ・
  「追跡する部品のみ」フィルタ・要発注アラート/KPI/サイドバー数の除外を、デプロイ後に目視確認する。

### 2026-09-09 ── 部品在庫の商品画像（親側・最大5枚・任意・非公開バケット）・**prod DB適用済み／実機動作は未検証**

> 部品在庫に商品写真を持たせ、一覧・編集画面でサムネイル表示できるようにした。
> 将来ECサイト側から同じ画像を参照する前提で設計している。
> **prod にのみ適用（dev は Supabase 解約済みのため適用先が無い＝以降 dev 検証という選択肢は取れない）。**
> **DBの構造は確認クエリでグリーン。ただし実機の画面動作はコード未デプロイのため未検証**（下記「検証」参照）。

**【判断①】画像は親 `parts_inventory` に持たせる（`parts_inventory_variants` には持たせない）**
- 画像は「**物理部品そのものの写真**」であり、車種別の呼称＝売り方(variant)ごとには変わらない。
  同じスライドメタルの写真が、TZR用の品番と グース用の品番で別物になることはない。
- §3 の到達点「**部品は寸法で1行（在庫は割らない）／売り方だけを二階にぶら下げる**」と一貫する。
  一階＝物理的実体（原価・在庫・仕入れ品番・カテゴリ・**画像**）、二階＝売り方（社内品番・定価・掛率・車種）。
  §3 と矛盾しないことを実装前に確認済み。
- 副次効果: variant を増やしても画像を重複登録しなくて済む（枚数上限も部品単位で素直に数えられる）。

**【判断②】1部品あたり最大5枚・0枚も許容（画像は任意）**
- 部品マスターは「仕事のたびにその都度追加」（§3）なので、**画像必須にすると登録が止まる**。任意。
- 上限5枚は **DB側でも担保**した（アプリのバリデーションだけに頼らない）:
  - `CHECK (display_order >= 0 AND display_order < 5)` … 取り得る並び位置を5種類に限定。
  - BEFORE INSERT/UPDATE トリガ `parts_inventory_images_guard()` … `count(*) >= 5` で弾く。
  - **同時INSERTのすり抜け対策に `pg_advisory_xact_lock(part_id)` を使い、`parts_inventory` の
    行ロック（`SELECT … FOR UPDATE`）は意図的に使わない**。在庫RPC（reserve/release/consume/
    unconsume/deduct 系）が `parts_inventory` を UPDATE するため、**画像側からそこにロックを
    持ち込まない**＝在庫処理と原理的に競合させない、という線引き。在庫RPCは1行も触っていない。
- 同トリガで「画像の `user_id` は必ず親部品の所有者と一致」も見る。RLS の `user_id = auth.uid()`
  だけでは「自分の user_id で他テナントの part_id を指す行」を防げない（FKはテナントを見ない）ため。
  §2026-07-15 の `resolveCategoryId`（アプリ側で所有者検証）と同じ思想を、画像ではDB側にも置いた。

**【判断③】バケットは非公開（`part-images`, public=false）**
- **EC公開時に「原価と一緒に漏れる経路」を作らないため**。画像を公開URLで置くと、公開のために
  作った経路にそのまま社内情報（原価・仕入先）を通す作りへ引きずられやすい。
- 表示は**署名付きURLを都度発行**する。DBに持つのは `storage_path` だけで **URLは保存しない**
  （署名は失効するので保存する意味がなく、配信経路を後から差し替えられる）。
- 署名の発行口を `lib/parts/images-server.ts` の1か所に集約。**EC の非ログイン公開が必要になったら、
  service role で署名する専用ルートか公開用ミラーバケットを別に足す**（この関数は触らない）方針。
- ポリシーは既存 `shop-assets` と**完全に同じ形**に揃えた（先頭フォルダ = `auth.uid()` の4本）。
  パス形式 `<user_id>/<part_id>/<uuid>.<ext>`。MIME は jpeg/webp/png、上限3MB。

**【判断④】画像は「更新する」の一括保存に乗せず、操作した時点で即確定**
- 本体＋価格カードは単一 submit で一括保存（2026-06-24の流儀）だが、画像は実体を **Storage へ
  直接アップロード**するためフォームの submit と足並みを揃えられない。設定画面のロゴ/印鑑
  （`image-upload.tsx`）と同じ「アップロード → server action で登録 → `router.refresh()`」に揃えた。
- そのため画像セクションは**本体フォームの外**（独立カード）に置き、画面にも「選択・削除した時点で
  保存されます」と明記した。**新規登録画面には出さない**（part_id が無いため）。登録 → 編集画面で追加。
- 整合性: アップロード成功 → DB登録失敗 のとき、server action が**アップロード済み実体を消す**
  （Storageに迷子を残さない）。逆にDB削除成功 → 実体削除失敗は致命傷にせず、迷子を残すだけに留める。

**変更ファイル**
- DB（prod適用済み）: `supabase/migrations/20260909000000_create_parts_inventory_images.sql`（テーブル＋RLS4本＋
  ガードトリガ＋index3本）、`20260909010000_create_part_images_bucket.sql`（バケット＋storage.objects ポリシー4本）。
- 型: `lib/types.ts`（`PartImage` / `PartImageWithUrl`）。
- 共通: `lib/parts/images.ts`（定数・パス組立/検証。client/server 共用）、`lib/parts/images-server.ts`
  （署名付きURL発行の唯一の入口・`loadPartImages`・`loadPrimaryImageUrls`）。
- 画面: `app/dashboard/parts-inventory/image-actions.ts`（新規・register/delete/reorder）、
  `part-images-section.tsx`（新規・D&D並べ替え＋個別削除＋クライアント側リサイズ）、
  `[id]/edit/page.tsx`（画像セクション追加）、`page.tsx`＋`parts-inventory-table.tsx`（一覧に「画像」列）。
- **`actions.ts`（本体・価格カード・在庫）は無改修。`parts_inventory` の既存カラムも変更・追加なし。**

**クライアント側リサイズ（原寸のまま上げない）**
- 長辺 1600px に収めて再エンコード（WebP優先 → JPEG → PNG フォールバック、品質0.82）。
  `createImageBitmap(..., {imageOrientation:"from-image"})` で EXIF の向きを反映し、
  再エンコードの副次効果で **EXIF（撮影場所等）も落ちる**。JPEGフォールバック時に透過が黒く
  ならないよう、描画前に白で塗る。

**一覧のサムネイル**
- 各部品の代表画像＝`display_order` 最小の1枚。テナント分を1クエリで取り、`createSignedUrls`（複数版）で
  **まとめて署名**（部品数ぶんの往復にしない）。画像が無い部品は**プレースホルダー（枠だけの箱）**を出し、
  行の高さがガタつかないようにする。列は「並び」の右に幅16の「画像」列を追加（ぶら下がり価格行の colSpan を 5→6 に追随）。

**検証**
- `tsc --noEmit`・`next build`・`eslint`（変更ファイル）通過。
- **prod DB適用（2026-09-09・SQL Editor で2本とも実行）＋台帳登録（`20260909000000`/`20260909010000`）済み。**
  バケットも Dashboard ではなく `20260909010000` の SQL で作成した。
- prod の**構造**を確認クエリでグリーン確認：`parts_inventory_images` 存在／RLS 有効＋ポリシー4本／
  ガードトリガ1本 enabled='O'／`CHECK (display_order >= 0 AND display_order < 5)`／FK 2本とも ON DELETE CASCADE／
  `storage.buckets` に `part-images`（`public=false`）／`storage.objects` の `part_images_*` ポリシー4本／既存行 0 件。
- **⚠️ 実機（画面）動作はすべて未検証。** 確認できているのは上記の DB 構造だけで、
  **アップロード・D&D並べ替え・個別削除・5枚上限で止まること・一覧のサムネイル・画像なしのプレースホルダー・
  他テナントから見えないこと は、いずれも一度も動かしていない**。コードのデプロイ後に本番で必ず1周確認する。
- **dev での事前検証はできない**：dev の Supabase は解約済み（本件着手時点で MCP も権限エラーで接続不可だった）。
  以降このリポジトリの DB 変更は「prod に直接適用 → 本番で確認」しか経路が無い点に留意する
  （＝加算的・後方互換で、既存機能に触れない変更に限る運用がこれまで以上に重要）。
### 2026-07-23 ── 売上計上月（経営者判断の会計分類）・dev/prod両方反映

> 整備工場の実務では「6/30締めのつもりが請求書発行操作は7/2になった」等、請求書発行日
> （`invoiced_at`）の月と、経営者が意図する売上計上月がズレるケースが頻繁にある。従来は売上集計が
> `invoiced_at` の月固定だったため7月分に入ってしまう。そこで受注ごとに「何月分の売上とするか」を
> 上書きできる `orders.sales_month` を新設。**調査→dev検証→prod反映まで一気通貫。commit `459d8c3`。**

**新フィールド（加算的・後方互換）**
- `orders.sales_month date NULL`（default なし）。**月初1日 `YYYY-MM-01` を格納**。
  - **null = 従来どおり `invoiced_at` の月で集計**（既存全受注は null＝無影響。dev5件/prod14件とも null）。
  - 内部管理用・顧客非公開。migration `20260723000000_add_sales_month_to_orders.sql`＋`schema.sql` 同期。
  - 型＝date を採用（論点A）：同テーブルの `payment_due_date` が date という先例と整合。「日」の無意味さは
    アプリ層で吸収（UIは年月のみ・サーバーで day=01 に正規化）。GRANT/RLS 追加不要（列追加はメタデータのみ）。

**集計切替＝2箇所ある（重要）**
- **実コードは DATE_TRUNC ではなく `.gte/.lt` の範囲フィルタ**だった。COALESCE 相当を PostgREST で書くため
  `lib/sales/filter.ts` の `salesMonthOrFilter()` で **`.or()` 2枝**に統一：
  ①`sales_month.eq.<月初>`（経営者が明示割当＝invoiced_at が別月でも取り込む）／
  ②`and(sales_month.is.null, invoiced_at.gte.<start>, invoiced_at.lt.<end>)`（未設定は従来判定）。
- 適用先は **`/dashboard/sales`（売上集計）と `/dashboard`（KPI 今月/前月売上）の両方**。片方だけだと数字がズレるため
  必ず両方。ヘッダ文言も「売上計上月（未設定なら請求書発行日）の月で集計」に更新。
- **再割当が正しく成立**することを dev の SQL で全4ケース検証（7月発行→6月上書きは6月のみ・7月から消える 等）。

**受注詳細UI（`sales-month-section.tsx` 新規）**
- 帳票出力セクションの直前に「売上計上月」小セクション。**`invoice_status ∈ {請求済,入金済}` のときだけ表示**。
- 発行日（読取専用・JST年月）と計上月（既定＝`sales_month ?? invoiced_at の月`）を対で表示。
  上書きが発行日の月と異なるとき「**（変更あり）**」を控えめに表示（論点C＝経営者判断の可視化）。
- `<input type="month">` のモーダル（`document-output` のポータル/refresh流儀）。「**クリア**」で null に戻せる。

**サーバーアクション**
- `updateSalesMonth(id, 'YYYY-MM'|null)` 新設：月初1日に正規化して update／null・空でクリア。
  `/dashboard/orders/[id]`・`/dashboard/sales`・`/dashboard` を revalidate。ステータス遷移とは独立（`updateInvoiceMeta` と同じ流儀）。
- `updateInvoiceStatus` の**「未請求」戻し分岐で `sales_month=null` もリセット**（論点B）。理由＝最も近い類似項目
  `invoice_subject`/`payment_due_date` が未請求戻しで null リセットされる既存挙動に**一貫**させる（「残す」特例を作らない）。
  請求済/入金済分岐は無改修（デフォルト null＝発行日の月に従うので初期値焼き込み不要）。

**マイページ/PDFに漏らさない＝「足さないこと」が対策**
- `mypage_get_by_token` は `SELECT *` ではなく**明示allowlist**（sales_month を返さない）。`MypageRpcRow`/`MypageOrder`
  型にも無い。よって **`lib/mypage/load.ts`・RPC・PDF は無改修**が正解（うっかり RPC に列を足さない限り構造的に漏れない）。
- 請求書PDFルートは `orders` を `select("*")` で取るが、react-pdf は明示フィールドのみ描画＝**配線しなければ印刷されない**。

**検証・反映**
- dev：migration適用・`tsc --noEmit`/`next build` 通過・`.or()` 再割当をSQLで全ケース検証・小野寺氏のブラウザ目視（未請求で非表示／請求済で既定＝発行日の月／別月変更で「変更あり」／売上集計・KPIの移動／未請求戻しでnull／マイページ非漏洩）完了。
- prod：**本番MCPは読み取り専用**のため SQL Editor で BEGIN/COMMIT 手動適用＋台帳(`20260723000000`)登録。事後 `col_ok=1/date/ledger_ok=1`、既存14件 `sales_month=null` を確認（無影響）。
- lint：変更ファイルはクリーン（残る既存エラーは `customer-combobox.tsx`・`app/locked/page.tsx` のベースライン・本件無関係）。

### 2026-07-20 ── お客様マイページオプションの Stripe 連携（独立subscription方式・dev実装）

> 「基本プラン ¥1,980（30日トライアル）＋ マイページオプション ¥980（トライアル対象外・即課金）」を課金と紐付けた。
> **コード変更のみ・dev(qajrjtdwmxgmvzxecqvg)にmigration適用済み。prod・本番Stripeは未着手（テストモードのまま）。**

- **【最重要の技術判断】per-item trial は Stripe に存在しない**：SDK 22.2.0 の型で確認。`trial_end`/`trial_period_days`
  は **subscription 単位**のみ（`SubscriptionCreateParams.Item` に `trial_end` は無い）。よって「1つの subscription 内で
  base はトライアル・option は即課金」は**実装不可能**。→ **オプションを基本とは別の subscription として管理する方式**を採用（小野寺さん合意）。
- **課金構造**：
  - 基本プラン … 従来どおり。DBトリガーの30日トライアル → `/dashboard/billing` の Checkout で契約（即課金）。`stripe_subscription_id` に保存。
  - マイページオプション … **独立した Stripe subscription**。追加した瞬間に即課金・トライアルなし。`stripe_mypage_subscription_id`（本migrationで追加）に保存。基本のトライアル状態に一切影響しない。**日割り(proration)は独立subのため不要**（当月分から丸ごと課金）。
- **カード登録タイミング**：サインアップ時はカード不要（現状維持＝HP「クレカ登録不要で30日無料」を堅持）。オプション追加時に
  Checkout でカード取得＋即課金。既存オプションsubが「解約予約中」なら Checkout せず予約解除（`cancel_at_period_end=false`）で継続。
- **解約（removeMypageOption）**：期間末まで有効・返金なし（`cancel_at_period_end=true`）。最終利用日は `options.mypage_cancel_at`(jsonb)
  に記録し UI に「解約予約中（○/○まで）」表示。実失効は期間末の `customer.subscription.deleted` で `options.mypage=false`。
- **Webhook**：`checkout.session.completed` / `customer.subscription.created|updated|deleted` を price 構成（`classifyPriceIds`）で
  base / mypage に振り分け、**担当列を厳密分離**（base=plan/status/stripe_subscription_id、mypage=options.mypage/stripe_mypage_subscription_id）。
  片方のイベントで他方を上書きしない。
- **アクセス制御は変更なし**：マイページ機能は既に `canUseMypage()`（`options.mypage===true` or 管理者）でサーバーガード済み
  （発行/再発行 `mypage-actions.ts`）。今回のwebhook同期で `options.mypage` が正しく立つ/落ちることで課金連動が完成。
  顧客閲覧ページ `/mypage/[token]` は従来どおり非ゲート（発行済みURLは解約後も顧客が開ける設計）。
- **変更ファイル**：`supabase/migrations/20260720120000_add_mypage_subscription_to_subscriptions.sql`（`stripe_mypage_subscription_id`列＋部分ユニークindex・dev適用済）、
  `lib/types.ts`（`SubscriptionOptions.mypage_cancel_at`・`Subscription.stripe_mypage_subscription_id`）、`lib/stripe.ts`（`classifyPriceIds`）、
  `lib/billing/options.ts`（`getMypageOptionState` 新規）、`app/dashboard/billing/{actions.ts,billing-form.tsx,page.tsx}`、`app/api/stripe/webhook/route.ts`。
- **dev実機テスト（2026-07-20・4242）で判明・修正したバグ**：`applyMypageSubscription` を `upsert(onConflict:user_id)` で
  書いていたが、`subscriptions.plan` は NOT NULL かつ default 無しのため、行が既存でも upsert が組み立てる INSERT 行で
  `null value in column "plan"` 違反 → webhook 500 → **Stripeで¥980課金成功なのにアプリ側 options.mypage が立たない**最悪ケースになった。
  → マイページ同期は plan/status を触らない前提なので **upsert を update に変更**（行はサインアップ時トリガーで必ず存在）。
  再送で再同期し、`options.mypage=true`/`stripe_mypage_subscription_id`/`stripe_customer_id` 同期・base不可侵をdev実データで確認。
  Stripe側は当初から正常（別sub `sub_...`・trial_end=null・invoice amount_paid=980 paid）。
- **dev一気通貫テスト（2026-07-20）全経路グリーン**：追加(別sub・trialなし・¥980即paid)／解約予約(`mypage_cancel_at`セット・`mypage=true`継続)／
  解約取消／期間末失効(`subscription.deleted`→`mypage=false`・id消去)、いずれもbase(plan/status/基本sub)不可侵をStripe実データ＋dev DBで確認。
- **【解消済・2026-07-20】prod migration 適用済み**：`stripe_mypage_subscription_id` 列＋部分unique index を prod SQL Editor で
  BEGIN/COMMIT 適用・台帳(`20260720120000`)登録。検証 `columns_ok/indexes_ok/ledger_ok` すべて1。既存3行(special_free)無傷。
- **本番go-live作業（2026-07-20 夜・実施済み）**：
  - コード：`d3d53da`(feat) → `ab91f95`(webhook fix) → `49fe817`(docs)。main へ push 済み・Vercel デプロイ済み。
  - prod DB：`stripe_mypage_subscription_id` 列＋index 適用・台帳登録済み（上記）。
  - Stripe本番Webhook：`hiiragi-workshop-os-prod`（`we_1TuxWyHPj20V4ytKbZfyTpBN`）／URL `https://app.hiiragi-tech.app/api/stripe/webhook`／
    5イベント（`checkout.session.completed`・`customer.subscription.created|updated|deleted`＋`invoice.payment_failed`。後者はコード未処理=default無視で無害）。
  - Vercel本番env：`STRIPE_SECRET_KEY`(sk_live)・`STRIPE_WEBHOOK_SECRET`(本番whsec)・`STRIPE_PRICE_MYPAGE`=`price_1TcpoEHPj20V4ytKdWL49KE0`
    （CLIでlive照合済：livemode=true・¥980・active）。`STRIPE_PUBLISHABLE_KEY`/`NEXT_PUBLIC_APP_URL` も追加されたが**コード未参照**（無害）。
    ※ Onoderaさんの決済導線URLは `NEXT_PUBLIC_SITE_URL`＋ヘッダfallbackで動く（`NEXT_PUBLIC_APP_URL`は使われない）。
  - 動作確認：Onoderaさんテナント（**Special Free**）で `/dashboard/billing` が special_free 表示（課金導線・オプション欄とも非表示）＝**設計どおり**。
    既存 special_free 3名に影響なしを確認。
- **【解消済・2026-07-20】基本プラン価格の変数名**：一時 `STRIPE_PRICE_STANDARD` で登録され誤り（コードは `STRIPE_PRICE_BASIC`）だったが、
  Vercelで `STRIPE_PRICE_BASIC` にリネーム＋再デプロイ済み。本番の live price は CLI照合で
  基本=`price_1TcpnqHPj20V4ytK7UN5zxH7`(¥1,980)・マイページ=`price_1TcpoEHPj20V4ytKdWL49KE0`(¥980) の2本が存在。
  Vercel `STRIPE_PRICE_BASIC` の値が前者と一致することを目視確認する前提（env中身はコードから読めないため）。
- **⚠️ 未検証：本番live決済フローは一度も実行していない**。Onoderaさんが Special Free で課金導線が出ないため、`¥980追加`/`¥1,980申込` の
  実課金は未証明。→ **新規テナント（DBトライアル）で ¥980 を1回通し、prod DB の `options.mypage=true`/`stripe_mypage_subscription_id` を
  確認する**のが本番稼働の最終ゲート（後日）。dev では全経路グリーン（上記）だが本番liveは別物として必ず1回検証。
- **ロールバック手順**：機能を戻すなら `git revert 49fe817 ab91f95 d3d53da`（webhook/billing/型が撤去され、billingは基本プラン申込のみに戻る）。
  prod の追加列 `stripe_mypage_subscription_id` は nullable 追加のみ＝**残置して無害**（旧コードは参照しない）。Vercelのlive env は削除で即無効化可。
- `npm run build`/`tsc --noEmit` 通過。
- **本番前 読み取り監査（2026-07-20・実課金なし）でグリーン確認した項目**：
  - prod：サインアップトリガー `auth_users_create_subscription` 有効(O)・無条件・`create_default_subscription`=SECURITY DEFINER＝新規サインアップで trial 行が確実に作成される。
  - prod権限：`has_table_privilege` で service_role の INSERT/UPDATE/SELECT=true＝**webhook書き込みが本番でも通る**（relacl=全ロールarwdDxtm）。authenticated SELECT=true＝billing/middleware読取OK。RLSは `subscriptions_owner_select`(authenticated・user_id=auth.uid) の1本。
  - prod制約：plan CHECK(free/paid/trial/special_free)・status CHECK(active/suspended) は webhook が書く値(paid/free・active/suspended)と整合。`user_id` UNIQUE index 有＝upsert onConflict機能。id/options/status に default 有。
  - Stripe live：Webhook `we_1TuxWy…`=enabled・livemode・URL正・4処理イベント+`invoice.payment_failed`。live price 基本`price_1Tcpnq…`(¥1,980)・マイページ`price_1Tcpo…`(¥980)。
  - アドバイザ：subscriptions/Stripe関連の指摘ゼロ。
- **監査で残った留意点（launchブロッカーではない）**：
  - 【中】**基本プラン(¥1,980)のcheckout→webhook→plan=paid はdev/prodとも未実行**（devで検証したのはオプション経路のみ）。構造は健全だがe2e未証明→サインアップ試験で基本もCheckout到達まで確認推奨。
  - 【低】addMypageOption は「オプションsub未存在」時に毎回Checkout生成＝超高速二重完了で二重契約の理論リスク（UIは単一ボタン+リダイレクトで実際には起きにくい）。将来idempotency追加余地。
  - 【低】`invoice.payment_failed` はコード未処理（default無視）。失効自体は subscription.updated 経由で成立するが、督促メールはStripe側の自動メール設定に依存→Stripeダッシュボードで失敗時顧客メールをON推奨。

### 2026-07-16 ── 受注ページ高速化 その2：ステータス変更後の再取得から重いカタログを外す（在庫ロジック無改修・本番反映）

> ステータス変更が遅い主因＝「変更後に受注詳細ページを丸ごと再レンダーする際、**連動表示に不要な重いカタログ**
> （部品/variants/メニュー/セット/set_items/set_parts/カテゴリ/間接材＝**8本**）まで毎回取り直してブロックしていた」こと。
> 調査で「連動表示（バッジ・一覧カンバンの列移動・在庫バナー・帳票メタ）はすべて**受注行＋在庫フラグ由来で、重いカタログは
> 連動表示に不要**」と確定済みなので、カタログを Suspense に追い出しても連動表示は正しく出る。
> **最優先＝在庫の確実さ。在庫ロジックは一切触らない。楽観的更新もしない。** commit `27e5a26`（main ff・push済）。DB変更なし。

**シェル／カタログの分離（Suspense）**
- 受注詳細を「①受注行由来の軽いシェル」と「②明細ピッカー用カタログ（Suspense）」に分割：
  - **シェル（`page.tsx`）**：ステータスバー・顧客/車両・メモ・帳票出力・マイページ・明細の枠。取得は**軽いものだけ**
    （顧客・車両・Drive連携・マイページ可否・baseUrl）。カタログを待たない。`notFound()` は Suspense 前に置き 404 を維持。
  - **カタログ（新規 `order-items-section.tsx`）**：async サーバーコンポーネントが8本を取得し `ItemsForm` に供給。
    `<Suspense fallback=スケルトン>` で包む。ピッカーの DB フィルタ・並び・原価マップ導出は従来ロジックをそのまま移設。
- **`ItemsForm` 内部・保存・明細計算（calculateTotals）・PDF・作業セット・カテゴリ・D&D・在庫バナー
  （reserved_at/consumed_at）は一切変更していない。** カタログの「供給経路」だけを Suspense 子へ移動。

**在庫の確実さ（最優先事項）を1ミリも変えていない**
- ステータス変更の server action・`revalidatePath`・在庫RPC（reserve/consume/release/unconsume）は**未変更**。
- 楽観的更新はしない。**サーバーが在庫RPCを確実に実行し、その確定結果を待って表示する今の挙動を完全維持**。
  在庫RPC失敗時の status ロールバックも従来どおり。在庫数・予約数・在庫バナーの表示/計算は不変。

**なぜ連動表示が破綻しないか**
- サーバーが真実の源のまま。ステータス変更後の再レンダーで、**シェル（ステータスバー等）はカタログを待たずに更新**され、
  カタログは非ブロッキングで後追い（server action は transition なので Suspense 境界は再レンダー中も直前の内容を保持＝
  ItemsForm はフォールバックに戻らず in-place 更新、ローカル明細編集も保持）。連動表示（バッジ・カンバン列移動・在庫バナー・
  帳票メタ）は**受注行由来なので自動で正しい**。クライアントに業務ロジック（在庫・請求）を複製しない＝ちぐはぐが原理的に起きない。

**見込み・判断・残注意**
- 見込み：ステータス変更後の待ち時間から**カタログ8本の取得がブロック要因として外れる**。開くときもシェルが先に描画され体感改善。
- 判断：在庫バナーは `ItemsForm` 内にあるため Suspense 内側に残す（シェルへ抽出すると ItemsForm 改変になる）。バナーはカタログ
  再解決後に更新＝バッジよりわずかに遅れるが**常にサーバー確定値で正しい**。速さより確実さを優先した割り切り。
- **本番反映後、在庫関連（見積=了承済で確保／作業=完了で消費／取消で復元／RPC失敗でロールバック）が従来どおりであることを
  小野寺氏が実物で必ず確認**してから次へ（速さより確実さ）。tsc/build/eslint 通過。

### 2026-07-16 ── 受注ページ高速化 その1：認証(getUser)の重複集約（挙動不変・往復削減・本番反映）

> 受注詳細を開くのが1〜2秒かかる件の調査で、**同一リクエスト内で `supabase.auth.getUser()`
> （GoTrueへのネットワーク往復・ローカルデコードではない）が3〜4回・一部直列**で呼ばれているのが主因の一つと判明
> （prod実データは極小＝受注11/部品16/variants20、受注取得は orders_pkey Index Scan 1.5ms＝**DBは無罪**、
> 犯人はアプリ層の往復回数と認証検証の直列化）。今回は「1回取得して使い回す」に集約する純粋な高速化。
> commit `7e9a7f4`（main ff・push済）。**DB変更なし・挙動不変。**

**getUser の集約（詳細ページ：実質 3〜4回 → 1回）**
- 従来：proxy(middleware)で1回 → ページ先頭で1回 → `Promise.all` の後に **`canUseMypage()`（内部 `isAdmin()`→getUser、
  非管理者はさらに getUser＋subscriptions）が直列**でぶら下がる、で計3〜4回。うち後半は Promise.all の尾に直列。
- `isAdmin(user?)` / `canUseMypage(user?)` を**後方互換で拡張**：呼び出し側が取得済み user を渡せば getUser を
  再実行しない。**引数なし（undefined）の既存呼び出しは従来どおり自前取得**（admin画面・`dashboard/layout`・
  `mypage-actions` 等は無改修で不変動作）。`user===undefined` を「未指定」の番兵にし、`null` 明示は「未ログイン」として扱う。
- 受注詳細ページは**先頭で1回だけ getUser**し、その user を `canUseMypage(user)` に渡す。
- proxy（middleware）の認証は**今回触らない**（セキュリティ境界の変更は別途・慎重に）。

**直列の尾を排除（Promise.all へ合流）**
- 詳細ページ：直列でぶら下がっていた `getSiteUrl()`（headers のみ・DBなし）と `canUseMypage(user)` を、
  既存の12本 `Promise.all` に**合流**（尾レイテンシを消す）。両者とも order に依存しないので安全に並列化できる。
- 一覧ページ（`orders/page.tsx`）：同パターンで `getSiteUrl` / `canUseMypage(user)` を `Promise.all` 並列化＋user 手渡し。

**parts_inventory の二重取得を統合（往復−1）**
- 従来は詳細ページで parts_inventory を**2回**取得：①原価マップ用 `id,cost_price` 全件、②ピッカー用 `*` の
  アクティブ表示可（`deleted_at IS NULL`＋`show_in_detail`＋`display_order→created_at`）。
- **全件 `*` を1回**取得し、原価マップ（全部品）とピッカー一覧を **JS 側で導出**。ピッカーの DB フィルタ・並びは
  JS で厳密に再現（`filter(deleted_at===null && show_in_detail)`→`sort(display_order || created_at.localeCompare)`）。
  原価マップは間接材料が非表示/削除部品を参照しうるため**全部品を母集合**にする点も従来どおり維持。

**挙動不変・無影響**
- 認証判定・権限・マイページ可否・明細・ステータス・在庫・PDF・表示は従来どおり。管理者/非管理者いずれも不変。
- `tsc --noEmit`・`next build`・eslint 通過。**本番反映済み。体感速度は小野寺氏が本番で確認。**

**見込み・次段階**
- 見込み：詳細ページの getUser 往復 3〜4回→1回＋直列の尾の並列化＋parts 往復−1で、**開く体感が短縮**する見込み
  （認証往復が直列で効いていたため）。**ステータス変更の遅さ（現在パスrevalidateによるページ丸ごと再レンダー）は
  本件の範囲外**＝別途「その2」で楽観的更新/再レンダー回避を検討（§2.5 TODO・調査レポート参照）。

### 2026-07-16 ── 部品カテゴリ 段階3：一覧のカテゴリ絞り込み（左ツリー＋右一覧・件数バッジ・DB変更なし・本番反映）

> 段階1・2で作った `part_categories`（最大3階層）と `parts_inventory.category_id` を使い、部品在庫一覧を
> カテゴリで絞り込めるようにする。左に読み取り専用カテゴリツリー（件数バッジ付き）＋右に該当部品一覧。
> 目的＝「部品を探しやすく・登録済みか一目で分かる」。**DB変更なし（表示のみ・ノーマイグレ）**。
> commit `5216ea2`（main ff・push済）。新ファイル `category-filter-tree.tsx`。

**子孫解決＝方式②（クライアント木展開・調査で決定）**
- 上位カテゴリ（大・中）で絞ると配下の子孫すべての部品を集める必要がある。方式は①再帰CTE(DB) と
  ②クライアント木展開 の2案。**②を採用**。理由：
  - **ノーマイグレで済む**。①は supabase-js から `WITH RECURSIVE` を直接投げられず、RPC関数（DBオブジェクト）
    新設＝マイグレが必要で「表示のみ」方針に反する。②はDB変更ゼロ。
  - `part_categories` は左ツリー描画のため結局全件フェッチするので、子孫id集合の算出はメモリ上で無料。
  - 規模が小さい（数十件）ので性能面で①の優位が効かない。既存の `childrenOf` マップ展開
    （`category-select.tsx`／`part-categories-manager.tsx`）と**同型**で保守者が読める。
- 実装：`page.tsx` が `part_categories` を `level→sort_order` 順で追加フェッチ→テーブルへ渡す。テーブルは
  `childrenOf` を組み、選択ノードの**子孫id集合（自ノード含む）**を算出、既存 `filtered`(useMemo) に述語を1本追加。

**選択状態＝URL `?category=<id>`（include_deleted と同じ流儀）**
- 無指定=すべて表示 / `none`=未分類(`category_id IS NULL`) / それ以外=カテゴリid。`page.tsx` が
  `searchParams.category` を読んで `selectedCategory` を渡す。ツリーは `router.push` でURL更新（サーバー再
  フェッチ目的ではなく**選択の永続化**＝リロードで保つ）。絞り込み自体はクライアント側。

**件数バッジ＝子孫含む件数**
- 各カテゴリに配下合計を表示（大分類に総数が出る＝「登録済みか一目で分かる」に直結）。`countDescendants` と
  同型の後順走査で subtree 合計を算出。**母集合は表示中の行セット（`rows`＝include_deleted 状態を尊重）**で、
  **検索・発注フィルタには連動させない**（登録件数の意味を保ち、クリックでちらつかせない）。左件数と右一覧はズレない。

**既存挙動との共存（無改造）**
- **カテゴリ選択も `isFiltering` 扱いにした**だけで、既存の「フィルタ中はDnD無効」「件数テキスト(登録件数↔N件中M件)」
  判定が自動一致。検索(名前・品番・仕入先)・発注フィルタ・include_deleted・DnD並べ替え・**二階建て価格・在庫・
  各モーダル・列構成は一切変更なし**。カテゴリは左ツリーと述語1本を足すだけ。
- **カテゴリ未登録テナントは左ツリーを描画せず**（`categories.length===0`）、従来どおり右一覧のみに縮退＝破壊なし。
- レイアウトは外側を左右 flex に（左=`category-filter-tree`・幅固定/独自スクロール、右=既存テーブルほぼそのまま）。

**後方互換・無影響**
- 既存部品は `category_id=NULL`＝「未分類」に集まり従来どおり表示。段階2の SET NULL によりダングリング参照なし
  （削除カテゴリを指す部品は未分類に落ちるだけ）。段階2で先行付与の部分index を利用（新規index不要）。
- **作業カテゴリ(work_item_categories)には触れていない。** 縦長の畳み（ぶら下がり価格の折りたたみ等）は今回スコープ外。

**検証**
- `tsc --noEmit`・`next build` 成功・eslint クリーン。実物（左ツリー右一覧の使い勝手・件数・URL永続・既存機能の
  非破壊）は**小野寺氏が本番で確認**。

### 2026-07-15 ── 部品カテゴリ 段階2：部品にカテゴリを紐付け（カスケード選択・DB先・コード後・本番反映）

> 段階1で作った `part_categories`（自己参照ツリー・最大3階層）を部品本体(一階)に紐付ける。
> 部品の登録・編集画面で大→中→小のカスケード選択を追加。一覧の絞り込み＋縦長解消＝段階3（未着手）。
> commit `1cf2147`（main ff）。DB=`20260715010000_add_category_id_to_parts_inventory.sql`。

**DB（加算的・後方互換）**
- `parts_inventory.category_id uuid NULL REFERENCES part_categories(id) **ON DELETE SET NULL**` を追加。
  - 段階1の申し送りどおり、**カテゴリ削除で部品を壊さず未分類(null)に戻す**。`part_categories` はハード削除＋
    CASCADE(枝ごと)なので、親カテゴリを消すと子孫も消え、それらを指す部品はすべて未分類に戻る。
  - nullable・デフォルトなし＝**既存の全部品は未分類で従来どおり**（移行不要）。ADD COLUMN はメタデータのみで安全。
  - 段階3の絞り込み用に部分index `parts_inventory(user_id, category_id) WHERE deleted_at IS NULL` を**先行付与**。
  - カラム追加のため追加GRANT不要（既存 parts_inventory 権限を継承）。
- prod適用済み（SQL Editor手動・事前0/1・本体Success・事後 uuid/YES/SET NULL/1 を小野寺氏が確認）。

**カテゴリ選択UI（カスケード・途中確定・未分類）**
- `category-select.tsx`：大→中→小の3セレクト。大選択で中が有効化、中選択で小が有効化。子が無い階層は自動無効化。
- **保存値は「選んだ末端の id」（`small ?? mid ?? big`）**。大だけ・大中だけでも確定可（途中確定）。未選択は null（未分類）。
- 編集時は `initial.category_id` から**祖先を辿って選択パス(大中小)を復元**（末端idだけから3セレクトを埋める）。
- 配置は部品本体の属性として `part-form.tsx` に追加（二階建て価格エディタとは別セクション）。new/edit ページが
  `part_categories` を取得して `PartForm` に `categories` を渡す。

**サーバー（安全化）**
- `readPartPayload` に `category_id` を追加。**保存直前に `resolveCategoryId` で所有者検証**：送られた id が
  「このユーザーが所有する存在するカテゴリ」のときだけ採用し、他テナントの id・保存中に消えた id は **null(未分類)に
  丸める**（エラーにしない）。DBのFKはテナントを見ないため、ここでクロステナント参照を防ぎ、SET NULL の思想と一貫。
- `createPart`／`updatePart`／`updatePartAndVariants` の全保存経路に適用。**複製(duplicatePart)もカテゴリを引き継ぐ**
  よう select に `category_id` を追加。

**判断した点・無影響**
- 不正/消滅カテゴリは「エラーにせず未分類に丸める」方針（`resolveCategoryId`）＝ON DELETE SET NULL と一貫。
- 段階3用の部分indexを段階2で先行付与（加算的で無害・絞り込みを速くする）。
- **二階建て(variants)・価格解決・在庫(stock_movements)・受注(orders)・PDF には一切非干渉**。カテゴリは部品本体に
  列を1つ足すだけ。**作業カテゴリ(work_item_categories)にも触れていない。**

**検証（dev実データ）**
- 「部品を中分類に紐付け → 親カテゴリ削除(子もCASCADE消滅) → 部品は生存し category_id が NULL に戻る」を確認(残存0)。
- FK delete_rule=SET NULL・nullable・indexを確認。`tsc --noEmit`・`next build` 成功。

**次段階**
- 段階3＝一覧のカテゴリ絞り込み（左ツリー＋右一覧）＋縦長解消（ぶら下がり畳み等）。原則ノーマイグレ（表示のみ）。
  上位カテゴリで絞る際の**子孫解決**（再帰CTE or クライアントでツリー展開）が設計論点。

### 2026-07-15 ── 部品カテゴリ 段階1：3階層カテゴリの器＋管理画面（DB先・コード後・本番反映）

> 部品在庫を「テナントが自由に作る大／中／小（最大3階層）」で分類する新機能。段階1は**カテゴリの
> データ構造＋管理画面まで**。部品への紐付け＝段階2、一覧の絞り込み＋縦長解消＝段階3（未着手）。
> commit `b9c7a6e`（main ff）。DB=`20260715000000_create_part_categories.sql`。

**背景（なぜやるか）**
- 部品在庫一覧が縦に長く探しづらい。主因は「1部品＝2行（本体＋全幅のぶら下がり価格行）」構造で、
  車種別variantが多いほど無限に伸びること。**カテゴリで絞れば表示件数が減る**のが最大の狙い（縦長解消は段階3）。

**設計（確定した姿）**
- **専用テーブル `part_categories` を新設**（作業カテゴリ `work_item_categories` とは**物理的に別・完全独立**）。
  ※構造は結果的に「自己参照ツリー」で既存と似るが、要件に対する正しい選択が一致しただけ。混在させない。
- **自己参照ツリー**：`parent_id`（大＝NULL）、`level`（1=大/2=中/3=小）、`sort_order`。
  - `CHECK(level BETWEEN 1 AND 3)` で**4階層目をDB拒否**。
  - `CHECK((level=1かつ親なし) OR (level>1かつ親あり))` で「親なしの中」等の不整合をDB拒否。
  - テナントは**1〜3階層を自由に**（中・小は任意）。分類の軸（部位/メーカー/種類）も自由。**デフォルトseedなし**。
- **RLS 4本**（`user_id=auth.uid()`・`TO authenticated`）＋ **DML GRANT を authenticated/service_role に明示**
  （直近 `work_menu_set_parts` の最新流儀。prodのdefault privileges非依存で **42501 を確実回避**）。
- **level はサーバーが親から算出**（`actions.ts`）。クライアント申告を信用せず `level<=3` をサーバーで弾き、
  DBの`CHECK`が二重に守る。UIも小分類(level3)には子追加ボタンを出さない（三重ガード）。

**判断した点（想定外・申し送り）**
- **「既存 categories / `/dashboard/categories`」は実在しなかった**。実体は `work_item_categories`
  （サイドバー「カテゴリ管理」）。それを設計の手本にした。
- **削除＝ハード削除＋`ON DELETE CASCADE`**（`deleted_at` なし）を採用。理由：段階1は部品参照が無く木が
  自己完結／仕様のカラム列挙に`deleted_at`が無い／木のソフト削除（親だけ非表示で子が浮く）を回避。
  **→ 段階2で `parts_inventory.category_id` を足す際は、部品側を `ON DELETE SET NULL` 等で守ること**（重要な申し送り）。
- 管理導線は**新ルート `/dashboard/part-categories`＋サイドバー「部品カテゴリ」を新設**。既存「カテゴリ管理」
  （作業用）とは別行で並存させ、混同を避けた。

**検証（dev実データ）**
- 3階層作成OK／4階層目は`check_violation`で拒否／親なしlevel2も拒否／大削除で中・小がCASCADEで消える／残存0件。
- RLS有効・4ポリシー・CHECK2本・GRANT付与を確認。`tsc --noEmit`・`next build` 成功。
- **prod適用済み**（SQL Editor手動・事前0/1・本体Success・事後 rls=true/policy=4/check=2/grant付与 を小野寺氏が確認）。

**無影響**
- `work_item_categories`／`/dashboard/work-item-categories`／`orders.items` 系には一切触れず。新テーブル・
  新ルート・サイドバー1行の**加算のみ**。

**次段階**
- 段階2＝部品への紐付け（`parts_inventory.category_id` 追加・登録/編集画面でカテゴリ選択）。
- 段階3＝一覧のカテゴリ絞り込み（左ツリー＋右一覧）＋縦長解消（ぶら下がり畳み等）。

### 2026-07-10 ── 受注明細の作り直し（全体・設計と段階分けの総括）

> 個別の実装詳細は後続の「段階1」「段階2」「段階3」エントリ参照。ここは**なぜ作り直したか・
> 何が分かって・どう分割したか**の総括。段階1〜3すべて本番反映済み（DB変更なし）。

**背景（作り直しの動機）**
- 受注明細が「**作業内容＋部品名＋金額1つ**」を1行に同居させる構造で、作業と部品が混ざっていた。
  一方、マスター側は「作業メニュー」と「部品在庫（二階建て価格解決＝車種一致→汎用・個人定価/業者業販）」に
  分かれて進化しており、**明細の持ち方がマスターの構造と乖離**していた。手入力のしやすさも不足していた。

**設計（確定した姿）**
- **手入力を主役**に。**種別（作業/部品）**を選ぶ簡易入力＋**「詳細」展開（freee式）**。
- 金額に**業販/定価バッジ**（受注の顧客区分で明示）。
- **1行まとめ**＝作業1＋部品1を1行表示（**作業名と部品名を両方表示**・工賃/部品代/小計＝他店式）。
- **原価・利益は内部のみ**（お客様帳票には出さない）。

**重要な発見（＝全面作り直しを回避できた理由）**
- 事前調査で、新設計の**約9割は既存実装で実現済み**と判明：行の種別判定（work_name/part_name/linked_part_id）、
  部品在庫の二階建て価格解決（`effectiveVariantByPart`/`rowFromPart`）、作業セット保存/展開、在庫連携。
- さらに**本番実データがクリーン**（9受注137行・作業と部品の同居は実質1行のみ・間接材料0）と確認。
- 結論：**心臓部の全面作り直しは不要**。「手入力まわりの整理（段階1・2）＋新機能2つ（バッジ・1行まとめ）」で完結し、
  **既存明細データの移行も不要（すべて後方互換）**にできた。

**段階分け（すべて本番反映済み・各DB変更なし）**
- **段階1**：業販/定価バッジ。判定は**受注の顧客区分に統一**（business=業販/personal・未設定=定価）。表示のみ。
- **段階2**：手入力の簡易入力（種別・名前・数量・金額）＋**「詳細」展開**（原価/定価/業販/行のマスター登録）。
  税区分は詳細に出さない（既存税ロジックは維持）。種別セレクタは手入力行のみ（マスター由来は固定）。
- **段階3**：1行まとめ。方針は**【表示結合】**＝データは作業行・部品行を**別々のまま保持**し、`parent_uid` で
  グループ化、**表示・PDFのときだけ1行結合**。作業1＋部品1に制限。

**段階3の効果（表示結合を選んだ理由）**
- データが別行のままなので **`calculateTotals`/`calculateProfit`/`calculateListPriceTotals`・在庫連携
  （reserve/consume）・原価利益は完全無改修**。
- **既存明細は `parent_uid` 無し＝まとめOFF**で従来どおり別行表示＝**無損失・後方互換**。
- **DB変更なし**（`parent_uid`/`uid` は `orders.items` jsonb 内で完結・DDL不要）。

**検証**
- 見積書PDF（`26MB-0002`）で、結合行「**オーバーホール＋オイルシール 工賃¥10,000／部品代¥1,000＝¥11,000**」が
  **1行表示**、他行は別行、**複数ページで崩れず**、**合計に正しく反映**されることを確認。

**残確認（次回）**
- 段階3の**画面操作**：部品2つ目の制限・まとめ解除・金額不変・（自店式別行の）在庫連携・既存受注の表示/PDF の最終確認。

### 2026-07-11 ── 明細作り直し 段階3：1行にまとめる（表示結合・作業1＋部品1・DB変更なし・本番反映）

**位置づけ**
- 明細作り直しの**最終段階3**。「1行にまとめる」を**表示結合**方式で実装（段階1バッジ・段階2簡易入力＋詳細に続く）。

**DB変更の要否（結論：不要・jsonb内で完結）**
- グルーピング識別子 `uid`（親作業行）・`parent_uid`（子部品行→親の uid）を **`orders.items` jsonb 内のキーとして追加**。`orders.items` は plain jsonb・CHECK制約0・triggerは `assign_order_id`/`touch_updated_at` のみでキーを検査しない、と本番で確認。よって **DDL・データ移行・prod手動SQL は一切不要**（過去の `list_price`/`indirect_materials` 追加と同じ流儀）。**DB先・コード後は該当せず、コードのみ push**。

**表示結合の設計（データは別行のまま＝計算・在庫無改修）**
- 作業行・部品行は**データ上ずっと別々の行**（各自の kind・金額・原価・在庫リンクを保持）。画面・PDF の**表示時だけ** `parent_uid`→`uid` の対応を解決して1行に結合。ゆえに `calculateTotals/Profit/ListPrice` も在庫RPC（reserve/consume）も**完全無改修**。
- 共通ヘルパ `toDisplayUnits(items)`（`lib/orders/sections.ts`）で OrderItem[] を `single | merged{work,part}` の表示単位に畳む。**親が実在する子だけ結合**（親を消した/名前を空にした孤児は単独表示へフォールバック＝画面とPDFで判定一致）。作業1つにつき結合部品は**先頭1つのみ**（作業1＋部品1）。
- 識別子は UI 側 `_uid`（"row_N" 連番）を安定 ID として流用。保存時、**子から参照された作業行にだけ** `uid` を、**結合部品行に** `parent_uid` を焼き付ける（まとめOFF行は一切付けない＝既存明細と同一形・**後方互換/無損失**）。読込時 `seedRowUidCounter` で保存済み uid の最大 N までカウンタを進め、新規 uid の衝突を防止。

**編集UI（items-form.tsx）**
- 作業行（種別=作業）の詳細に「🔗 この作業に部品を1つまとめる」チェック。ONで作業行の直後に空の部品子行を挿入し、**結合行（他店式）**として `[#][作業内容][部品名][工賃][部品代][詳細/×]`＋下段に「小計（工賃＋部品代の合算・表示のみ）＋業販/定価バッジ」を描画。**作業名と部品名を両方表示**（小野寺確認済み）。詳細に工賃原価/部品原価/作業数量/部品数量/「まとめ解除」/マスター登録/補足。
- **まとめ解除**＝子の parent_uid を外して別行に戻す（データは元から別なので無損失）。結合行の×は作業＋部品を両方削除。**D&D は表示単位で動かし結合部品は親に追従**（units ベースに再実装）。部品在庫からの追加は従来どおり別行（自店式・複数可）。
- **判断**：結合する子部品は当面「手入力部品」（在庫リンクなし）。在庫連携したい部品は従来どおり「部品在庫から追加」で別行（自店式）にすると reserve/consume が効く。混同を避けるためこの切り分けにした。

**PDF・印刷HTML（慎重対応）**
- react-pdf（`InvoiceDocument.tsx`）と印刷HTML（`printable-document.tsx`）の両方で `toDisplayUnits` を使い結合描画。**既存の列（品名/数量/単価/小計、法人は業販/参考定価）を一切変えず**、結合行は品名セルに「作業名＋部品名＋『工賃¥X／部品代¥Y』内訳」を積み、数量・単価は空欄、小計＝工賃＋部品代の合算を表示。**列レイアウトを増やさない**ことで react-pdf のページ跨ぎ崩れリスクを回避（既存の複数行セル＝work_name+part_name+note と同じ `wrap={false}` の実績挙動に乗せる）。まとめOFF行は従来どおり。
- **PDFの実物確認は小野寺氏が本番で必須**（見積・納品・請求、個人/法人、複数ページ）。

**スコープ/検証**
- 変更：`lib/types.ts`（OrderItem += uid/parent_uid）・`lib/orders/sections.ts`（toDisplayUnits）・`actions.ts`（parseItems で read/persist）・`items-form.tsx`（結合UI・units D&D）・`InvoiceDocument.tsx`・`printable-document.tsx`。新ブランチ `feature/meisai-stage3-merge-row`。`tsc --noEmit`／`eslint`（対象）／`next build`（✓ Compiled・34/34）通過。DB変更なしのためコードのみ main へ ff。

### 2026-07-11 ── 明細作り直し 段階2：手入力を主役に、簡易入力＋「詳細」展開（DB変更なし・本番反映）

**位置づけ**
- 明細作り直しの **段階2**（段階1＝業販/定価バッジ完了の次）。手入力を主役にした入力体験へUI再構成。**DB構造・保存データは不変**。

**決めたこと（本番反映・`items-form.tsx` 1ファイル・DBマイグレなし）**
- **簡易入力行を [# / 種別 / 名前 / 数量 / 金額＋バッジ / 詳細・×] に再構成**。旧2段グリッド（作業内容＋部品名の2入力＋原価/業販/参考定価/小計の下段）を廃止し、**種別トグル（作業/部品）＋単一「名前」欄**にした。金額欄には段階1の業販/定価バッジを継続表示。行の小計は直下に控えめ表示。
- **種別（kind: labor/part）はUI専用・非保存**。`ItemRow` に `kind` を追加したが `toItem` では書かず、保存は従来どおり **work_name / part_name / linked_part_id** で表現。`toRow` が既存フィールドから種別を推定（work_name空かつ部品名/在庫リンク有り→部品、他→作業＝段階1の分類ルールと同一）するため、**保存→再読込で種別が自然に復元**。名前欄は種別に応じて work_name か part_name を編集し、種別切替時は入力済みの名前を移送してもう片方を空にする。
- **マスター由来の行（linked_part_id / source_menu_id 有り）は種別トグルを無効化**（在庫・メニュー連携を勝手に壊さないため）。
- **「詳細」パネル（行ごとに折りたたみ）** に freee 式で **原価（社内・帳票非表示）／定価（list_price、今回から行編集可能に）／業販（法人=金額×数量の確認表示・個人=定価である旨）／「☆ この行をマスター登録」（既存 openMenuModal を流用）／補足（＋補足を内包）** を格納。**税区分は詳細に出さない**（既存税区分ロジックは `toItem`/`parseItems` で従来どおり維持）。補足に既存文言がある行は詳細を自動展開して中身を隠さない。
- **「行のセット化ボタン」= 既存の ☆ 行単位マスター登録を詳細に移設**と解釈（受注全体のセット化 `SaveAsSetButton`＝`saveOrderAsSet` は別導線として不変）。単一行→新規セット生成の新サーバー処理は段階2では作らない（スコープ最小・無リスク）。
- **完全にUI再構成のみ**：`calculateTotals/Profit/ListPrice`、`parseItems`/`toItem` の保存形、PDF、在庫RPC、作業セット、D&D（`_uid` キー据置）に手を入れていない。金額は従来どおり `unit_price`（更新は既存 `updateUnitPrice`＝labor_cost へ書き unit_price 同期）。
- **スコープ/検証**：新ブランチ `feature/meisai-stage2-simple-detail`。`tsc --noEmit`／`eslint`（対象ファイル）／`next build`（✓ Compiled・34/34 生成）通過。dev確認は挟まず本番で小野寺氏確認。
- **次段階**：段階3＝「1行まとめ」（作業に部品1つを付随して1行表示・PDFも1行結合）。方針は **parent_uid のグルーピング＝表示結合で計算/在庫は無改修**。ここで初めて新フィールド（parent_uid 等）を扱う想定。

### 2026-07-11 ── 明細作り直し 段階1：単価に「業販/定価」バッジ（表示のみ・本番反映）

**位置づけ**
- 「受注明細の作り直し」の段階分けのうち **段階1**。作り直しは調査→計画済み（要点は後述）。今回はその最初の
  実装ステップ＝「今その行に入っている金額が業販価格なのか定価なのかを、明細上で一目で分かるようにする」だけ。

**決めたこと（本番反映）**
- 受注明細フォーム（`app/dashboard/orders/[id]/items-form.tsx`）の各行**単価欄のラベル横**に、小さなバッジ
  `PriceKindBadge` を出す。**業者受注（`customer_type==='business'`）＝「業販」（オレンジ）／個人・未設定＝「定価」（グレー）**。
- **判定基準は受注の顧客区分のみに統一**。理由：部品行は二階建て価格解決で business=業販価格／personal=定価が既に
  `unit_price` に入っており、作業行も `rowFromMenu` で business かつ `markup_rate` 有りなら業販価格が入る（無ければ定価のまま）。
  行ごとの掛け率有無でバッジを出し分けると「業者なのに定価表示」が混ざって直感に反するため、**受注単位で業販/定価を明示**する
  既存の業販UI（法人=単価/業販/参考定価の3列化）と足並みを揃えた。
- **完全に表示専用**：金額の値・計算（`calculateTotals/Profit/ListPrice`）・保存（`parseItems`/`toItem`）・PDF・
  在庫連携・作業セットには一切触れていない（バッジ用 `<span>` を足し、単価ラベルを `block`→`flex` に変えただけ）。
- **スコープ**：`items-form.tsx` 1ファイル。DBマイグレなし。新ブランチ `feature/meisai-stage1-price-badge` で実装し
  typecheck（`tsc --noEmit`）／build（`next build` ✓ Compiled）通過を確認して main にff。dev確認は挟まず本番で小野寺氏確認
  （DB変更なしの軽微な表示変更のため）。
- **次段階**：段階2＝手入力を主役にした簡易入力＋「詳細」展開（freee式：原価/定価/業販・行セット化ボタン）のUI再構成。
  さらに先に「1行まとめ（作業に部品1つ付随）」を **parent_uid のグルーピング＝表示結合で、計算/在庫は無改修** に閉じる方針
  （本番実データは9受注137行・両方持ちは実質1行のみ・間接材料0でクリーン、移行は後方互換読み取りで無損失にできる、と確認済み）。

### 2026-07-08 ── マイページ 見積セクションの条件付き折りたたみ（本番反映）

**背景・問題**
- マイページで「お見積り」セクションと「作業完了」セクションが**同じ `items` から同じ明細を描画**しており、
  請求フェーズでは同一内容が重複して見えて冗長だった（見積と請求の明細が「二重に見える」問題）。
- お客様に見せたい情報は請求フェーズでは「作業完了カード（＝確定内容）」＋「お支払い案内」であって、
  見積は**参考**の位置づけになる。見積を消すと情報が失われるので「隠すだけ・クリックで復元可能」にしたい。

**決めたこと（本番反映）**
- **折りたたみ条件は AND**：`(invoice_status === "請求済" || "入金済") && work_status === "完了"` のときだけ
  見積セクションをネイティブ `<details>/<summary>` で折りたたむ（デフォルト閉じ）。タイトルは
  **「（参考）お見積り内容 ▼」**、accent枠を外して控えめなトーン＝「積極的に見せる情報ではない」ことを暗示。
- **★AND にした理由（重要）★**：`請求済` 単独条件だと、「請求済だが作業未完了」（前払い・部品先取り等の運用）で
  作業完了カードが存在せず、見積を畳むと**展開画面から明細が完全に消える**。InvoiceSection（請求済）は金額サマリのみで
  明細を持たないため、明細の担い手は「作業完了カード」だけ。そこで **作業完了カードが明細を担っている状態のときに
  限って**見積を折りたたむ。未完了のケースは従来通り展開したまま残す。
- **未請求のうちは従来通り**：`invoice_status === "未請求"` は展開表示（`<Card title="お見積り" accent>`）を維持。
- **折りたたみ時も導入文（「ご承認ありがとうございます」等）は中身に保持**：開いたとき文脈が読める。
- **サーバーコンポーネントのまま実装**：ネイティブ `<details>` を使い `"use client"` を追加しない
  （クライアント境界を増やさない・6/23フェーズAの「フェーズごとに表示が変わる」設計思想を継承）。
  標準の三角マーカーは `list-none` ＋ webkit マーカー非表示で消し、`▼` を `group-open:rotate-180` で回転。
- **スコープ**：コードのみ・DB変更なし（`load.ts` / `phase.ts` / RPC `mypage_get_by_token` は不変）。
  変更ファイルは `app/mypage/[token]/mypage-view.tsx` の `EstimateSection` 1ヶ所のみ。
- **dev検証**：トークン有効な `26MB-0002` を一時的にステータス切替して同一URLで4状態を目視確認
  （①入金済+完了=折りたたみ ②未請求+完了=展開 ③請求済+作業中=展開＝AND ガード動作 ④請求済+完了=折りたたみ）→
  確認後に元（発行済/完了/入金済）へ復元。typecheck/lint（対象ファイル）/build 通過。
- commit `26ea874`（mypage-view.tsx）・Vercel自動デプロイ。

### 2026-06-26 ── 帳票出力の刷新（納品書・領収書追加＋まとめPDF）と請求情報入力のポップアップ移行

帳票まわりを3コミットで段階的に刷新し本番反映（`d582a6d`→`2310707`→`38f796f`）。本番確認OK。

**① 帳票4種化＋まとめPDF（commit `d582a6d`）**
- `lib/pdf-react/InvoiceDocument.tsx` の `PdfDocumentType` を estimate/invoice の2種から
  estimate/invoice/**delivery（納品書）/receipt（領収書）** の4値に拡張。title/lead/amountLabel の
  三項演算子を `DOC_LABELS` Record 化（estimate/invoice の文言は不変＝既存帳票に無影響）。
- 納品書＝請求書ベースで「納品書」「納品金額」。振込先・振込期限・件名・預かり金/差引請求額・備考は出さない
  （`!== "delivery"` ゲートを追加し estimate/invoice は従来挙動を維持）。
- 領収書＝明細を持たない専用レイアウト `ReceiptDocument`（宛名／領収金額(税込・内消費税併記)／「上記正に
  領収いたしました」／但し書き／収入印紙枠／発行者）。
- **まとめPDF**＝選んだ複数帳票を1ファイルに結合。単一Document内に複数Pageを並べると react-pdf の
  `pageNumber`（継続ヘッダ）が全体通し番号になり誤表示するため、**各typeを個別 `renderToBuffer`→pdf-lib で
  バイナリ結合**（`pdf-lib` 依存追加）。出力順は見積→納品→請求→領収。API `/api/invoice-pdf/[id]` を
  `?types=` 複数指定＋`?receiptNote=` に拡張、旧 `?type=` 単一は後方互換維持。
- 受注詳細の「帳票出力」をチェックボックスのポップアップ（`document-output.tsx`）化。HTMLプレビュー(印刷)は
  estimate/invoice 据え置き＝**納品書・領収書はPDF出力のみ**（二重実装の発散回避）。

**② 振込期限・領収日入力＋既定チェック解除（commit `2310707`）**
- ポップアップで請求書チェック時に「振込期限」、領収書チェック時に「領収日」入力欄を表示。領収日は
  `receiptDate` クエリ・**既定=操作日（今日）**。振込期限は `dueDate` クエリ。既定チェックを全解除（開いた
  時点で無選択）。この時点の dueDate は「PDF一時上書きのみ・受注は未更新」。

**③ 振込期限・件名をポップアップへ移行＋PaymentDueModal廃止（commit `38f796f`）＝役割の引っ越し**
- 振込期限・件名(`invoice_subject`)の入力を、ステータス変更時の `PaymentDueModal` から帳票ポップアップへ移管。
  新アクション **`updateInvoiceMeta(id, dueDate, subject)`** を追加し、「PDFを出力」時に受注の
  `payment_due_date`・`invoice_subject` を保存（**ステータスは変えない**）。保存後にPDFを生成するため
  一覧・入金管理・マイページ・請求書PDFすべてに反映（該当パスを revalidate）。振込期限の初期値は受注値、
  無ければ翌月末（従来既定 `calculateDefaultDueDate` を流用）。
- **PaymentDueModal 廃止**：請求済への変更を `order-status-bar.tsx`/`orders-table.tsx` でモーダルなし即時実行に。
  `updateInvoiceStatus` は期限/件名引数なしで呼ぶ＝**後方互換**（undefined で既存値維持／請求済化で `invoiced_at`
  設定は不変）。請求済化に `payment_due_date` 必須の依存は無し（null許容・PDF/入金管理とも null を処理）。
- **件名の救済**：`invoice_subject` は従来 PaymentDueModal でしか設定できず、モーダル廃止で設定不能になる回帰を
  避けるため振込期限と同じくポップアップへ移設（`updateInvoiceMeta` で同時保存）。
- **アーカイブ**：請求済化時のアーカイブ確認（`window.confirm`→`updateArchived`）を廃止。アーカイブは受注詳細の
  既存ボタン（`archiveOrderFormAction`/`restoreOrderFormAction`）で継続＝機能は維持（一覧からの即アーカイブ
  ショートカットのみ消失）。
- `lib/components/payment-due-modal.tsx` は `calculateDefaultDueDate` を流用するため**ファイル残置**
  （`PaymentDueModal` コンポーネント本体は未参照のデッドコード・削除は別タスク）。

**共通**：データ構造・計算（`calculateTotals` 等）・受注ピッカーに影響なし。DBスキーマ変更なし（既存
`payment_due_date`/`invoice_subject` 列を使用）。各段階で typecheck/build 通過、dev実機でPDF実物・ページ結合
（4種で4ページ）・日付反映・ルート配信を確認。新ブランチ運用（`feat/multi-document-pdf`→
`feat/document-popup-dates`→`feat/due-date-to-popup`）で main へ ff マージ。

### 2026-06-25 ── 部品在庫UIの作り直し（編集の価格1リスト化・更新ボタン1つ・一覧のぶら下がり価格＋D&D）

二階建て構造（§4 2026-06-24）はデータ的に完成したが、画面が内部実装（汎用＝車種空バリアント）を
そのまま出していてちぐはぐだった。**データ構造は変えず、見せ方だけを作り直した**（本番反映）。

**① 編集画面の価格UIを「価格カード1リスト」に統合**
- 「標準価格／車種別価格」の2セクション分けを廃止し、**価格カードを1リスト**で並べるだけにした。
  「標準／汎用」という語は画面に出さない（内部実装を露出しない）。
- **適合車種が空のカード＝全車種共通**。受注で車種一致が無いときに使われる。
- **【案A】全車種共通（車種空）カードは1部品につき1枚まで**。2枚目を保存しようとすると
  サーバー側バリデーションで弾く（何も保存しない）。車種を指定したカードは複数可。

**② 編集画面の更新ボタンを画面で1つに統合**
- 本体（原価・部品名・在庫等）用と価格用で更新ボタンが2つあり紛らわしかった。
  本体フォームと価格エディタを**同じ `<form>` に同居**させ（価格側はフォームを持たない
  `VariantEditorFields` に変更）、**単一の「更新する」**で本体＋価格を**まとめて保存**する。
- 新サーバーアクション **`updatePartAndVariants`**：本体・価格を先に両方バリデーション
  （本体=部品名必須／価格=案A）→どちらか不正なら何も保存せずエラー→本体 update→価格カードを
  DBと突き合わせて 更新/挿入/ソフト削除（display_order=並び順）。成功時は**部品一覧へ redirect**。
  旧 `saveVariants`／カードごとの個別更新ボタンは廃止（`variants-actions.ts` 削除）。
- 新規登録（`createPart` が本体＋汎用バリアント同時生成）は対象外＝従来どおり。

**③ 部品一覧の改善**
- **「明細(show_in_detail)」列・「定価」列・「発注点」列を本体行から削除**し、本体行を
  「部品名・原価・在庫・状態・操作」に整理（発注/欠品は状態バッジに集約）。
  show_in_detail / reorder_point のデータ・ロジックは残す（列表示だけ消す）。
- **各部品の直下に「ぶら下がり価格」を表示**：全車種共通（車種空）→車種別の順で、
  各バリアントの **適合車種・社内品番・定価・掛率・業販価格（=定価×掛率）** を小さく表示（表示のみ）。
- **並べ替えを ↑↓ ボタン → ドラッグ&ドロップ**に。導入ライブラリ **@dnd-kit**
  （`@dnd-kit/core` / `@dnd-kit/sortable` / `@dnd-kit/utilities`）。1部品=1 `<tbody>` をソート単位にし、
  新アクション `reorderParts(orderedIds)` が `display_order` を振り直して保存（↑↓と同じ保存先・リロード後も保持）。
  D&D はフィルタ解除かつ「非表示を含める」OFF の通常表示時のみ有効。

**影響範囲**
- **データ構造は変更なし**（UI・表示のみ）。受注ピッカー・PDF・計算（calculateTotals 等）に影響なし。
- カテゴリ分けは今回保留（次回検討）。
- **残課題（継続）**：社内品番が明細・PDF に流れない（`OrderItem` に品番フィールド無し・PDF 未描画。
  出すなら別タスクで `OrderItem.part_number` 追加＋PDF 列追加）。

### 2026-06-24 ── 部品在庫を「二階建て構造」化（本番反映）

**決めた構造**
- 部品在庫を **一階＝物理部品／二階＝売り方** の二階建てにする。
  - **一階（`parts_inventory`）＝物理部品**：部品名・**仕入れ品番（`external_code`）**・原価（`cost_price`）・在庫・`show_in_detail`。
    仕入れ品番と原価と在庫はここで共通。仕入れ先で原価が違うなら別部品として登録する運用。
  - **二階（`parts_inventory_variants`）＝売り方**：**社内品番（`part_number`・お客様に見せる品番）**・
    定価（`list_price`）・掛率（`markup_rate`）・業販価格（計算値）・車種（`vehicle_tags`）。1物理部品にN個ぶら下がる。
- **「汎用」＝`vehicle_tags` が空のバリアント**。専用フラグは作らず「車種空」で判定（パターン②）。
  普通に新規登録すると汎用1件が付く。車種別は必要なときだけ追加。社内品番は売り方ごとに変えられる。

**【決定】なぜこの形にしたか**
- **新カラムは不要だった**：既存スキーマ（variants の `part_number`/`list_price`/`markup_rate`/`vehicle_tags`、
  本体の `external_code`/`cost_price`/`show_in_detail`）で二階建てを表現できた。よって新テーブル・新カラム・
  GRANT 追加は無し。変更は「データ移行」と「UI・保存経路の組み替え」だけ＝影響範囲を最小化できる。
- **社内品番を本体→バリアントへ移送**、**売価（`sale_price`）→定価（`list_price`）へ移送**し、
  **売価欄は新規登録フォームから廃止**。受注の最終フォールバックは「汎用」が担うため売価は不要になった。
- **旧 `internal_code` / `sale_price` 列は物理 DROP せず残置**：ロールバック保険＋未移行行の表示フォールバック。
  新しい登録/更新経路ではこの2列に書き込まない（更新時に既存値を消さないため update 対象からも外す）。

**実装の要点**
- **新規登録**：本体 INSERT に続けて**汎用バリアント（車種空）1件を必ず同時生成**する経路を新設
  （従来 `createVariant` は親ID bind 前提で新規時に作れなかった）。
- **編集**：標準（車種空）を上・車種別を下に二段表示。`PriceMarkupGroup` を export して新規フォームでも流用。
- **受注ピッカー（`items-form.tsx`）**：**「車種一致を全走査で先に確定 → 無い部品だけ汎用フォールバック」の二段構え**。
  汎用は `display_order` が先頭になりやすいので、車種一致と汎用を別 Map に集めて「汎用を先に拾う事故」を防ぐ。
  明細に入る値＝**法人=業販価格（定価×掛率）／個人=定価**。⭐は車種一致のときだけ。
- **`show_in_detail` チェックを新規登録 UI から視覚的に非表示**（要素は DOM に残し `checked=true` のまま送信）。
  DOM ごと消すと `pickBool` が false を返し間接材料扱いになる不具合になるため、隠すだけ。データ・ロジックは不変。
- 複製（`duplicatePart`）も売り方バリアントを複製するよう拡張（新規部品の複製で売価が消える退行を防止）。

**移行（DB 先・コード後）**
- マイグレ `20260624000000_parts_two_floor_backfill_general_variant.sql`：各アクティブ部品に汎用バリアントを
  1件生成（`internal_code→part_number`、`sale_price→list_price`、`markup_rate=null`、`display_order=min-1`）。
  既にバリアントがある部品は車種別を残し汎用を補う。**冪等（`NOT EXISTS`）**で再実行しても二重生成しない。
- prod は SQL Editor で手動適用（`BEGIN…COMMIT`＋台帳登録）。**汎用5件生成・価格保全・消失ゼロ**を事後 SELECT で確認。
  prod は `internal_code` が全件 null（社内品番 未運用）だったため汎用 `part_number` は全 null（正常・欠落ではない）。
- 鉄則どおり **prod DB 適用 → コード push** の順。コード commit `e542de3`。

**残課題（別タスク）**
- **社内品番が明細・PDF に流れない**：`OrderItem` に品番フィールドが無く、PDF も品番を描画しない。
  明細・帳票に社内品番を出したい場合は `OrderItem.part_number` 追加＋PDF 列追加が必要。今回は未実装。

### 2026-06-24 ── マイページ作業写真：表示条件から work_status 縛りを撤去

**変更**
- マイページの作業写真セクションの表示条件を変更（本番反映）。
  従来「`photo_folder_url` 有り **かつ** `work_status ∈ {作業中, 完了}`」だったが、
  **work_status の縛りを撤去し「`photo_folder_url` 有りなら表示」**に。

**狙い**
- 写真フォルダを連携/作成した時点ですぐマイページに作業写真が出るようにする。
  従来は受付段階だと URL があっても出なかった。

**空フォルダ懸念は運用でカバー**
- 写真を入れるときにフォルダを作る運用のため、空フォルダが顧客に見えることはない。
  見積段階で写真が無いのは顧客も当然と認識。

- コードのみ・DB変更なし（`photo_folder_url` は既存 RPC が返却済み）。`PhotoSection`（mypage-view.tsx）1ヶ所のみ修正。

### 2026-06-23 ── 管理番号のテナント間重複：検討の結果「変更不要」と決定

**課題**
- 管理番号（受注ID・例 `26MB-0002`）がテナント（`user_id`）ごとの採番のため、別テナント間で同番が存在しうる。
  2026-06-22夜、info@ と circuit.dqn の両方に `26MB-0002` が存在し、対象特定に手間がかかった。

**検討（他社帳票SaaS = freee の採番方式を調査）**
- 結論：**テナント間の番号重複は業界標準でも問題視されていない**。freee は事業所（テナント）ごとに独立した
  採番ルールを持ち、他事業所との番号重複は一切気にしない設計。freee が防ぐのは「同一事業所内の重複」のみ
  （入金消込で支払い対象を判別できなくなるため）。
- HIIRAGI の現状は既にこの正しい構造：テナントごと独立した番号空間・同一テナント内は連番で重複なし。
  複合PK `(id, user_id)` でデータも一意。お客様・書類は token / user_id で区別され実害なし。
- 2026-06-22夜の「困った」は、開発時にデータを横断で見たときの特定の手間だけ。`user_id` で絞れば解決する。

**【決定】**
- **管理番号の体系は変更しない**。テナント識別要素の付加も不要。
  番号体系の変更は既存全受注に影響する大改修になるが、その必要がないと確認できた。
- §7 の「管理番号／品番のテナント間重複対策」項目は「検討済み・対応不要」に更新し、未対応タスクから外す。

### 2026-06-23 ── マイページ改修フェーズA（本番反映）：進捗フェーズバー・明細再掲廃止・支払い前倒し

**背景・問題**
- マイページの「作業状況」が明細(items)の `work_name` を全件リスト表示しており、見積書・請求書PDFと
  同じ作業内容の繰り返しで冗長だった（§7に起票していたテーマ）。お客様が知りたいのは「作業内容の列挙」
  ではなく「今どの段階か（受注→見積→了承→作業→完了）」だという整理。

**決めたこと（フェーズA・本番反映）**
- **進捗フェーズバーを新設**：`受注受付 → お見積り → ご了承・作業開始 → 作業中 → 作業完了` の5段階を
  ページ上部に表示し、現在地をハイライト。算出は純粋関数 `lib/mypage/phase.ts` の `resolvePhase` に分離
  （テスト容易・再利用しやすく）。`phase.test.ts` で飛びケースを網羅（テストランナーは未導入のため当面スペック）。
- **「最大到達点」方式**：work_status / estimate_status は独立に動き「飛び」がある（例：了承済を経ずに完了）。
  そこで直列ステップではなく、各ステータスから到達した最大フェーズを1つ選ぶ
  （完了=work完了 / 作業中=work作業中 / ご了承・作業開始=estimate了承済 / お見積り=estimate発行済 / それ以外=受注受付）。
  「到達点以下は全部到達済み」として描くので、途中フェーズが飛んでいても進捗バーは破綻しない。
- **作業状況の明細再掲を廃止**：作業中の `items` 箇条書きを削除。明細は「お見積り」「作業完了」セクションに
  残るため情報は失われない。
- **お支払い情報の前倒し**：従来 `invoice_status∈{請求済,入金済}` でしか出なかったお支払い案内を
  `estimate_status=了承済`（未請求）から「お支払いについて」カードで前倒し表示。狙いは「見積了承後すぐ振込みたい
  お客様に、作業完了を待たず金額・振込先を見せる」。
  - **金額の見せ方の判断**：見積も請求も同じ items から動的計算で確定スナップショットが無いため、了承段階では
    `totals.balance` を**「お見積り金額」**として表示し、**「最終のご請求額は作業完了後に確定します」**と明記。
    **期限は出さない**（期限は請求確定時に入る `payment_due_date` のため）。請求済になれば従来の期限付き案内へ切替。
  - 振込先（フッタ）の表示条件を「請求済」→「請求済 または 了承済かつ未請求」に緩和し、お支払い案内と一致させた。
- **スコープ**：コードのみ・DB変更なし（`load.ts` / RPC `mypage_get_by_token` は既存返却列で足りるため不変）。
  変更ファイル：`lib/mypage/phase.ts`(新規) / `lib/mypage/phase.test.ts`(新規) / `app/mypage/[token]/mypage-view.tsx`。
  commit `9d1f38f`・Vercel自動デプロイ。dev検証は5フェーズ巡回＋RPC実測＋実レンダリングで確認済み。

**見送ったこと（フェーズB＝発送情報・§7へ退避）**
- 発送情報（運送会社・伝票番号）の表示は、計画ではフェーズBとして実装→dev検証まで完了したが、本番には出さない
  判断となり**完全に巻き戻した**（コード・マイグレーションファイル・dev DBの列/RPC/台帳すべて原状復帰）。
  実装方法は確立済みのため、必要になれば再現できる（§7参照）。

### 2026-06-22 ── マイページURL 404バグ修正（NEXT_PUBLIC_SITE_URL）＋認証メール日本語化＋受注UI/設定改善

**マイページURL 404バグの修正（重要）**
- **症状**：受注の「URL発行」→コピーしたマイページURLを開くと404。本番のお客様向け機能で発生。
- **原因**：発行URLのドメインが `app.` 抜き（`https://hiiragi-tech.app/mypage/...`）になっていた。
  正しくは `https://app.hiiragi-tech.app/mypage/...`。`hiiragi-tech.app` はコーポレートサイト（別物・`/mypage` が無い）なので404。
  **トークン自体はDBと一致しており正常**＝問題はホスト名だけ。
- **真因**：Vercel本番の環境変数 `NEXT_PUBLIC_SITE_URL` が「キーだけ存在し値が空」だった（Apr 20にキー作成・値未入力）。
  `getSiteUrl()`（`lib/site-url.ts`）は `NEXT_PUBLIC_SITE_URL` を最優先で使うが、空のため
  リクエストヘッダ推測（`x-forwarded-host`）にフォールバックし、apexドメイン（app.抜き）を拾っていた。
- **対処**：Vercel の `NEXT_PUBLIC_SITE_URL` に `https://app.hiiragi-tech.app` を設定（Production and Preview）→再デプロイ。**コード変更なし**。
- **検証**：本番で受注のURL発行→コピー→開く→マイページ正常表示を確認。
- **影響範囲（重要）**：`getSiteUrl()` はマイページだけでなく、Stripe checkout戻りURL（`billing/actions.ts`）、
  パスワードリセット・サインアップ確認メールのリンク（`reset-password/actions.ts`・`signup/actions.ts`）でも使用。
  この修正でこれら全てのリンクが正しい `app.` ドメインになった（同根のバグを一括解消）。
- **教訓**：`NEXT_PUBLIC_` 変数はビルド時に焼き込まれるため、設定後は**再デプロイ必須**。
  「キーだけ作って値が空」は気づきにくい。`getSiteUrl()` がヘッダ推測にフォールバックして一見動くため発覚が遅れた。

**認証メールの日本語化**
- Supabaseダッシュボード（prod）の Auth > Email Templates で「Confirm sign up」「Reset password」を日本語化（件名・本文）。
  HIIRAGI TECH株式会社からの案内トーン、`{{ .ConfirmationURL }}` 変数は保持、`<br>` で改行を効かせた。**コード変更なし（Supabase設定）**。
- dev側プロジェクトのテンプレートは未設定（必要なら別途）。

**受注UI・設定の改善（commit `8455c81` / `2fb29b0`）**
- 受注カード：顧客名を主役化・管理番号を控えめに・カード全体クリックで詳細へ（集中ガード方式で内部ボタン/プルダウンと競合回避）。※`2fb29b0`は前セッションで実施・§6に記録済み。
- 受注新規登録の顧客選択をプルダウン→検索コンボボックス化（`customer-combobox.tsx` 新規。NFKC正規化で表記ゆれ吸収・キーボード/タッチ対応・車両連動維持）。
- 設定の店舗ロゴ説明文言を実態（PDF背景の透かし）に合わせて修正。

**special_freeユーザーのマイページ有効化**
- prod 3名（info@ / circuit.dqn / m.onodera.118）の `options.mypage` を `true` に（`jsonb_set` で他キー非破壊）。
  `line_notify` / `hp_integration` は実装が無いフラグと判明し `false` のまま据え置き（§7参照）。※前セッションで実施・§6に記録済み。

**受注フロー動線（請求済→入金済）**
- 調査の結果「請求済→自動アーカイブ」は誤解で、実際は請求済化時の確認ダイアログでオプトイン。
  入金は入金管理画面（`/payments`）でアーカイブ済も含めて処理できる設計。動線は既に存在するため、**コード変更なしで「解決」**とした。

### 2026-06-21 ── 課金アクセス制御（完全ロック型）実装・本番反映＋special_free正式サポート

- **背景**：§5の最重要残タスクだった「トライアル切れ・未課金時の機能ロックが無い（suspendedでも全機能が使える）」を解消。
  Stripe本番化の前提として、有効でない契約を弾く土台を先に入れる。
- **設計＝完全ロック型（2026-06-20合意）**：
  - 有効(valid)の定義 = `plan==='trial'` のとき `status==='active' && trial_ends_at が未来` ／
    それ以外（paid / special_free / free）は `status==='active'`。
  - **trialだけ期限で判定する理由**：トリガーが新規ユーザーを常に `status='active'` で作るため、status だけ見ると
    トライアルが永久に切れない。期限切れを効かせるため trial は `trial_ends_at` で判定する。
  - 有効でない契約は `/dashboard` 配下を見せず `/locked` へリダイレクト。**例外**＝`/dashboard/billing`（課金しないと
    解除できない）と `/locked` 自身は通す。管理者（`ADMIN_EMAIL`）は常にバイパス（DB無関係・警告も出さない）。
- **実装**：
  - `lib/subscription.ts`：純粋関数 `evaluateAccess(sub, nowMs)`（locked/trialDaysLeftを導出・テスト可能）＋
    `getAccessState()`（admin判定＋自テナント1行読み）。middleware（edge）からも import するため、server依存
    （next/headers系）は `getAccessState` 内で動的importし、edgeバンドルを汚さない。
  - `lib/supabase/proxy.ts`（middleware）：ゲート判定が要るのは `/dashboard` 配下か `/locked` のときだけ
    （それ以外はDB読みを省く）。RLSオーナー限定の subscriptions をユーザーCookie付きSSRクライアントで1行読む。
  - `app/locked/page.tsx`：ロック画面（ダッシュボードのシェルを継承しない独立画面）。trial切れ/停止中で文面出し分け。
    直リンクで来ても有効ならダッシュボードへ戻す（ループ防止）。
  - `app/dashboard/layout.tsx`：残り7日（1〜7日）で毎日「無料トライアルはあと N 日で終了します」警告バナー。
  - `app/dashboard/billing/page.tsx`：ステータス表示を `evaluateAccess` と整合（trialはstatus=activeでも期限切れなら「試用期間終了」）。
- **special_free を無料協力者区分として正式サポート**：
  - 「全員無料」はあくまで**今いる人**の措置。将来この協力者を課金ユーザーと**データ上で見分けられる**よう、
    `plan='special_free'` を正式採用（判定ロジックは paid と完全同一＝status のみ。区別はデータだけ）。
  - `evaluateAccess` に `paid || special_free` の**明示分岐**を追加（従来は else に落ちて暗黙的に正しかったが、コードで明示）。
  - billing画面では special_free ユーザーに申し込みフォームを出さず「特別無料プランでご利用中」の案内を表示（不自然回避）。
  - 型定義（`SUBSCRIPTION_PLANS`）・管理画面edit-form・PLAN_LABELは既に special_free 対応済みで変更不要。
  - DB：prod の `plan`/`status` は `text` 型でCHECK制約なし → special_free はそのまま入る（**DBスキーマ変更不要**）。
- **本番の有効化（手動SQL・順序＝先にデータ→後でコードデプロイ）**：コードデプロイでロックされないよう、
  先にprod既存ユーザー**全員（3名）**を `special_free / active` に手動UPDATE（SQL Editor）。`trial_ends_at`/`options`は現状維持。
  - `info@hiiragi-tech.app`（管理者・バイパス＋データも有効化で二重に安全。「管理者がtrial」の見た目の違和感も解消）
  - `circuit.dqn@gmail.com`（テスター）
  - `m.onodera.118@gmail.com`（小野寺氏 個人）
  - **理由**：まだ正式課金前のため現状の利用者からは課金しない。special_free 区分にしておくことで、
    将来「無料協力者」と「正規課金ユーザー」をデータ上で区別できる（判定ロジックは paid と同一・status のみ）。
- **新規ユーザーは現状維持**：トリガー `create_default_subscription` は引き続き `trial / active / now()+30日` を自動付与。
  全員無料は既存ユーザー限定で、新規は通常のトライアル→課金フローに乗せる。
- `npm run build` 通過。DB変更なし（判定に使う列は既存・prod反映済み）。Vercel自動デプロイ。

### 2026-06-20 ── Stripe土台 prod反映（stripe列）

- **経緯**：マイページ障害対応時の棚卸しで、subscriptions の `stripe_customer_id` /
  `stripe_subscription_id` がprod未反映と判明していた（黄・Stripe本番稼働前に必須）。
  Stripe本番化に着手するにあたり、まず土台としてこの列をprodに適用。
- **適用内容**：`20260531120000_add_stripe_to_subscriptions` 相当を
  prod SQL Editorで手動適用（単一トランザクション・冪等）。
  - `stripe_customer_id` / `stripe_subscription_id` 列（text）
  - 部分ユニークindex 2本（`subscriptions_stripe_customer_id_uidx` /
    `subscriptions_stripe_subscription_id_uidx`・`WHERE ... IS NOT NULL`）
  - 台帳に `20260531120000`（name=`add_stripe_to_subscriptions`）登録
- **検証完了**：`columns_ok` / `indexes_ok` / `ledger_ok` すべて true。
- **prod確認で判明した補足**：
  - service_role の subscriptions DML権限はprodで既に充足（ACL=`arwdDxtm`）。
    `grant_subscriptions_to_service_role`（`20260531140000`）は機能的に不要だった
    （Supabaseベースライン付与で既に有り。台帳に記録が無いだけ）。
  - `create_subscriptions` テーブル・トライアル自動付与トリガー
    （`auth_users_create_subscription`）はprodで稼働中。RLS（本人SELECT）も有効。
- **重要**：列を足しただけで**Stripeはまだ本番稼働していない**
  （live キー・本番Webhook・本番price 未設定）。残タスクは §5 にリスト化。

### 2026-06-20 ── マイページにエンドユーザー向けプライバシー表示を追加（本番反映）

- **内容**: `app/mypage/[token]/mypage-view.tsx` のフッター（店舗情報ブロックの下）に、
  お客様向けの控えめなプライバシー表示（`PrivacyNote`）を追加。見出し「このページについて」＋
  箇条書き5項目（情報は店舗が登録・管理／URL所持者のみ閲覧・有効期限あり／HIIRAGIによる表示／
  プライバシーポリシーへの導線／問い合わせは店舗へ）。
- **リンク先**: 「プライバシーポリシー」を https://hiiragi-tech.app/privacy への外部リンクに
  （`target="_blank" rel="noopener noreferrer"`・下線程度の軽いスタイル）。
  privacy 文書はコーポレートサイト（別リポジトリ `hiiragi-tech-hp`）に既に本番公開済み（2026-06-18）。
- **スタイル**: フッター基調（`text-xs` / `--color-ink-light`）に揃え、箇条書きのみ `text-left` で
  スマホでも読みやすく。威圧感のない見た目。
- **DB変更なし**（コードのみ）。prod DB反映は不要・Vercel自動デプロイで完結。
- `npm run build` 通過・dev実機確認済み。

### 2026-06-20 ── マイページ機能 prod反映（本番障害復旧）

- **経緯**：マイページのコードは6/18にmainへpush・本番デプロイ済みだったが、
  prod DBへのマイグレーション2本が未適用のまま放置されていた。
  別チャット（業販対応）で本番受注一覧を開いた際に
  「column orders.mypage_token does not exist」で受注一覧が全滅する障害が発生。
- **原因**：コードは `mypage_token` 列を参照するが、prod DBに列が無い（コードとDBの食い違い）。
  「dev完成・prod反映は別作業」のラグが顕在化したもの。
- **対応**：以下2マイグレーションをprodにSQL Editorで手動適用（単一トランザクション・BEGIN/COMMIT）。
  - `20260618000000_add_mypage_token_to_orders`（`mypage_token`/`mypage_expires_at`列＋部分UNIQUE index）
  - `20260618010000_create_mypage_get_by_token`（SECURITY DEFINER関数）
- **検証完了**：列2・index・関数・台帳2件すべてprodに存在を確認。
  関数のEXECUTE権限も service_role のみ（anon/authenticated/public=false）でdevと完全一致。
  本番受注一覧の表示も復旧を確認。
- prod MCPはread_only維持・書き込みは手動SQLの運用ルールに従った。
- **【教訓】devでDB変更を伴う機能を完成させたら、コードを本番デプロイする前または同時に
  prod DBへのマイグレーション適用を必ずセットで行う。** コードだけ先行デプロイすると
  「列が無くて即落ち」の本番障害になる。特に複数チャット・複数PCで本番を並行して
  触る場合、prod反映の有無が伝わりにくいので要注意。

### 2026-06-18 ── お客様マイページ機能 dev完成

- **方式**: URLトークン（受注ごと・45日・ログイン不要・閲覧のみ）。設計確定は6/17。
- **DB**: `orders` に `mypage_token` / `mypage_expires_at` 追加（migration `20260618000000`）。
  `mypage_token` に部分ユニークインデックス（発行済みのみ一意・未発行NULLは対象外）。
- **表示**: `app/mypage/[token]/`（サーバーコンポーネント・公開ルート）。ステータス連動で
  見積／作業中／完了／請求／入金を出し分け：
  - `estimate_status=発行済/了承済` → 見積セクション（明細＋金額）
  - `work_status=作業中` → 「作業を進めております」、`work_status=完了` → 「作業完了」＋最終明細
  - `invoice_status=請求済` → お支払い金額・振込期限・振込先（手動操作がトリガー）
  - `invoice_status=入金済` → お礼＋入金確認日
  - `photo_folder_url` あり（作業中/完了）→「作業写真を見る」リンク
- **表示はPDF非貼付・画面に明細HTML表示（案A）**。原価粗利・お客様の住所/電話・内部メモ（intake notes・
  estimate_notes）は非表示（invoice_notesのみ表示可）。モバイルファースト・max-width中央寄せ。
- **【セキュリティ・重要】service role読み取りは案B（SECURITY DEFINER 関数 `mypage_get_by_token`）で実装**
  （migration `20260618010000`）。`orders`/`customers`/`vehicles` に service_role の GRANT は付与せず、
  関数1つだけを公開窓口にする最小権限構成。鍵漏洩時も他テナント情報が芋づる式に漏れない。
  `search_path=''` 固定・全テーブルをスキーマ修飾、EXECUTE は service_role のみ
  （anon/authenticated/PUBLIC は REVOKE）。関数は「お客様に見せてよい列だけ」を返し、
  アプリ側 `toMypageItem` のサニタイズと合わせて二重防御。期限切れ判定は loader 側。
- **設計の土台（将来ログイン移行用）**: 「検証（誰に見せるか＝`loadMypageByToken`）」と
  「表示（何を見せるか＝`MypageView`）」を分離。表示は `customer` 軸で組み、`orders` は現状1件だが
  ログイン化で同顧客の複数受注に差し替え可能な構造。
- **【教訓】当初テーブル直読み（service role）で `42501 permission denied for table orders` → not_found に
  黙って化けた**。原因は業務テーブルに service_role SELECT GRANT が無いこと（Googleドライブ連携・Stripeと
  同じ根）。loader の error 握りつぶしも一因。→ rpc の error を `console.error` でログするよう改善済み。
- **課金連動**: `subscriptions.options.mypage=true` のテナントのみ発行ボタン（UI＋サーバーアクション
  `issueMypageToken`/`regenerateMypageToken` の両方でガード。判定は `lib/entitlements.ts` の `canUseMypage`）。
  管理者（`ADMIN_EMAIL`）は無制限。無効時は控えめなアップセル導線（/dashboard/billing）。
  失効（`revokeMypageToken`）は非ゲート。**表示ページ側は課金チェックせず**（発行済URLは期限まで有効＝
  お客様に店舗の課金状態は無関係、突然死を防ぐ）。
- **dev動作確認完了**: 発行→表示→ステータス連動（見積/作業/請求/入金）→振込先表示まで実機で確認。
  情報漏洩なし（原価・住所・電話が画面に出ないことを grep＋実機で確認）。
- **残**: prod反映（`20260618000000` + `20260618010000` + ordersカラム、SQL Editor手動）、
  Vercel本番確認、マイページのモバイル実機確認、プライバシーポリシー整備。

### 2026-06-17 ── Stripeブランチをmainに統合＋マイページ設計確定

**Stripe統合（完了）**
- 家PCローカルのみに存在した `stripe-保存_0604`（commit `8e6ad48`）をmainにマージ。
- 事前にrebaseでorigin最新（Googleドライブ連携入り）を取り込み。マージ衝突は `.mcp.json` 1ファイルのみ。
  → main側の `read_only=true` を採用（prod誤爆防止）。
- `npm run build` 一発通過（型衝突・APIバージョン不整合なし）。origin/mainにpush済み（`08f8b1e`）。
- backupタグ `backup-before-stripe-merge`（`b853f87`）を残置。
- 取り込まれた内容：`app/api/stripe/webhook`、`app/dashboard/billing` 一式、`lib/stripe.ts`、
  `app/admin` 一式、`subscriptions` 系3マイグレーション（20260531系）。
- **Stripe残タスク**：①dev動作確認（前回5/31はテスト課金成功まで到達済み）
  ②トライアル切れ・未課金時のアクセスロック未実装 ③prodにStripe2カラム＋service_role GRANT未適用
  ④Vercel本番デプロイ＋本番Webhook＋本番price ID。

**マイページ機能 設計確定（実装はこれから）**
- **方式**: URLトークン方式・案件（受注）ごと・有効期限45日・ログイン不要・閲覧のみ。
- 将来ログイン方式（全履歴マイカルテ）へ差し替え移行できる土台にする：
  ①表示ロジックを `customer_id` 軸で組む ②表示部分と認証部分を分離 ③`customers.email` を活用前提。
- **DB**: `orders` に `mypage_token (text)` / `mypage_expires_at (timestamptz)` を追加予定
  （前回ロールバック済み・再導入）。
- **発行**: 受注詳細＋一覧に「マイページURL発行」ボタン
  （レベル2＝URL生成＋コピー＋お客様向け文面テンプレ表示、メール自動送信はやらない）。
  再発行（失効）ボタンも付ける（漏洩対策）。
- **表示はステータス連動**（1案件1ページがライブで進む）：
  - `estimate_status=提示済` → 見積明細・見積書PDF
  - `work_status=作業中` → 進捗・写真
  - `invoice_status=請求済`（手動操作がトリガー）→ 請求情報・振込先・写真
  - → 請求情報と振込先は「請求済にする」手動操作で初めて表示。作業完了だけでは出さない
    （金額未確定で振込先が出る事故を防ぐため）。
- **PDFは貼らない方針**（採用案A）：明細・金額・合計は画面にHTML表示。住所・電話・原価粗利・内部メモは出さない。
  → 伏字PDFは作らない（PDF生成ロジックに触れず事故回避）。
  正式な住所入り請求書が必要な客には従来通り別途渡す。
- 承認ボタン等の書き込み機能は今回やらない（将来ログイン方式と一緒に実装）。
- **課金連動**: `subscriptions.options.mypage` が `true` のテナントだけ発行ボタンが出る。
  ただし管理者（`ADMIN_EMAIL` / info@）は全機能を無制限・無料で使える。
- **振込先は店舗設定に登録済み**（マイページでもそこから引く）。

**プライバシー文書（✅ 完了・2026-06-18公開）**
- ~~マイページ公開前に必要・別タスク。マイページ実装後に着手予定~~（当初記録／下記で対応済み）。
- **実際の対応**: コーポレートサイト（別リポジトリ `hiiragi-tech-hp`）に `privacy.md` / `terms.md` を作成し、
  https://hiiragi-tech.app/privacy ・ https://hiiragi-tech.app/terms で本番公開済み（2026-06-18）。
  マイページのエンドユーザー向けプライバシー表示も、この /privacy にリンクしている（2026-06-20追加）。
- マルチテナントの委託関係の整理・弁護士チェックは事業拡大時に改めて検討。

### 2026-06-15 ── Googleドライブ連携 段階4〜5-A（実装・dev動作確認済み・commit `92ec406` / `4d9dfaf`）

段階1〜3の基盤の上に、受注ごとの写真フォルダ作成と連携体験の仕上げを実装。dev確認済み・prod未反映。

- **受注子フォルダの自動作成（段階4・migration `20260615020000`）**: `orders` に `drive_folder_id text` を1本追加
  （採番トリガ `assign_order_id`・既存データ・RLS/GRANTには触れず ADD COLUMN のみ）。
  受注詳細の「📁 写真フォルダを作成」で、親「HIIRAGI受注写真」配下に子フォルダをワンクリック作成。
  `lib/google/drive.ts` の `ensureOrderFolder(userId, orderId)` が担う（冪等）。
- **子フォルダ命名**: `受注番号_顧客名様_車両名`（例 `26MB-0001_山田太郎様_CB400SF`）。
  - 受注番号は完全な `order.id`（`26MB-0001` 形式。ヘッダ表示の `slice(0,8)` は使わない）。
  - **顧客名に敬称「様」を一律付与**。顧客名がNULLなら様も付けない（"様"だけ残さない）。
  - 車両名は maker+model。顧客/車両が未登録なら該当セグメントを省略して名前が破綻しないようにする。
  - サニタイズ: `/ \ : * ? " < > |` を `_` に置換、連続空白・連続`_`・前後の余分記号を整理。
- **共有設定（anyone:reader）**: 子フォルダを「リンクを知っている人は閲覧可」にする。
  `ensureAnyoneReader` が **permissions.list → `type==='anyone'` 無ければ create** で冪等付与（重複createを回避）。
  新規作成時と既存フォルダ返却時の両方で確保（様なしで作った古いフォルダも押下時に共有を自己修復）。
  共有付与は best-effort（失敗してもフォルダ作成は壊さない）。`drive.file` スコープのまま実行可（追加スコープ不要）。
  保存する `photo_folder_url` は webViewLink（閲覧用リンク。お客様に渡せば閲覧できる想定）。
- **orders の書き込みは authenticated クライアント**（service_role ではなく）: この project は
  業務テーブルに service_role DML を付けない流儀。orders に GRANT を増やさず、RLS owner ポリシー＋
  `.eq("user_id")` 明示で安全に書く（`updateOrderItems` と同作法）。トークン側(`google_integrations`)のみ admin/service_role。
- **受注詳細UIの出し分け（段階4）**: 未連携=ボタン無効＋設定誘導 / 連携済み・未作成=「作成」/ 作成済=「開く」。
  既存の手貼りURL欄はフォールバックとして残置（自動作成と排他にしない）。fail-soft（`createOrderPhotoFolder`）。
- **連携時に親フォルダ自動作成（段階5-A）**: callback の upsert 成功直後に `ensureRootFolder` を **best-effort** 実行。
  「連携した瞬間に親フォルダもできる」自然な体験。親作成が失敗しても連携自体は success で返す
  （トークンは保存済み。後で settings/受注の作成ボタンから自己修復）。冪等なので再連携で二重作成しない。
- **settings の連携カード 状態別UI（段階5-A）**: 未連携=連携ボタン / 連携済み=「✅連携済み」＋連携先メール表示＋
  親フォルダを開くリンク（`https://drive.google.com/drive/folders/{root_folder_id}`、root未作成のみ作成導線）＋
  「連携を解除」ボタン。`disconnectGoogleIntegration` は自分の行を削除して未連携に戻す（admin/service_role、user_id明示）。
  **解除はトークン削除のみ**で Drive 上のフォルダ・写真は消さない。
- **残**: prod 反映（テーブル/GRANT/`orders.drive_folder_id` を SQL Editor手動、Vercel env、
  OAuthクライアントの prod リダイレクトURI、同意画面の本番公開）。

### 2026-06-15 ── Googleドライブ連携 段階1〜3（実装・dev動作確認済み・commit `caf5c4c`）

段階0の方針に沿って段階1〜3を実装し、dev（qajr…）で動作確認済み。prod未反映。

- **方式B（各店舗が自分のドライブ・各自持ち）**: 連携した店舗自身のGoogleドライブに保存する。
  `drive.file` スコープで完結（アプリが作成したファイル/フォルダのみ触れる）。**ピッカー不要**＝
  連携時にアプリが親フォルダ「HIIRAGI受注写真」を作り、以後その配下に受注子フォルダを作る。
  既存フォルダを選ばせる仕様にはしない（drive.file の最小権限と整合）。
- **テーブル `google_integrations`**（段階1・migration `20260615000000`）: `user_id` UNIQUE（1店舗1連携）、
  `provider`（'google'固定）、`refresh_token`/`access_token`/`token_expiry`、`root_folder_id`、`deleted_at`。
  RLS有効＋owner ポリシー4本（user_id=auth.uid()）。**refresh_token は当面平文**＋RLS＋service_role経由で保護
  （暗号化は後付け方針）。秘匿情報なので user_metadata ではなくテーブルに置く。
- **【教訓・重要】service_role には DML GRANT が必要だった**（段階2デバッグで判明・migration `20260615010000`）:
  連携成功後の保存が `42501 permission denied for table google_integrations` で失敗した。
  原因は **この project は全テーブルで DML を `authenticated` のみに付与し、`service_role` には付けない流儀**
  （orders/customers/parts_inventory_variants すべて service_role は REFERENCES/TRIGGER/TRUNCATE のみ）。
  業務テーブルは authenticated クライアント（RLS準拠）でアクセスするため service_role DML が不要だった。
  google_integrations だけ admin/service_role で書くため GRANT が要る。
  → **admin/service_role で書くテーブルを新設する際は `GRANT ... TO service_role` を必ずセットで追加する。**
  GRANT はRLSの手前のアクセス権なので、付けてもRLS（ポリシー4本）はそのまま機能する。
  Stripe の「service_role GRANT 未適用」（§5 既知の地雷）と同種の問題。
- **OAuth（段階2）**: `/api/google/oauth/start`・`/api/google/oauth/callback`（ともに runtime=nodejs）。
  - `access_type:"offline"` + `prompt:"consent"` で refresh_token を確実に取得。
  - **state（CSRF対策）**: ランダム値を httpOnly cookie に保存→callbackで照合。user.id は state とは独立に
    `getUser()` でサーバー再確認。
  - **refresh_token は再同意時しか返らない**ため、callback の upsert では「今回取得できた時だけ更新」し、
    **null で既存を上書きして消さない**（access_token/token_expiry/google_email は毎回更新）。
  - 保存は service_role（admin client）で user_id を明示して書く。
- **Drive（段階3）**: `lib/google/drive.ts`（server-only）。
  - `getAuthorizedClient(userId)`: refresh_token をセットした OAuth2 client を返す。API呼び出し時に
    googleapis が自動リフレッシュし、`tokens` イベントで新 access_token/expiry を保存（refresh_token は触らない）。
  - `ensureRootFolder(userId)`: **冪等**。既存 root_folder_id が Drive 上で実在（未ゴミ箱）か確認→OKなら返す、
    無い/削除済みなら作成して保存。親フォルダ未作成の店舗でも親ごと作られる。
  - 動作確認用の手動トリガ `/api/google/drive/ensure-root` と settings の最小導線で dev 確認済み。
- **受注子フォルダ命名（段階4で実装）**: `受注番号_顧客名_車両名`。`/``\` 等の不可文字はサニタイズ、
  顧客/車両がNULLなら該当部を省略しても破綻しないようにする。
- **教訓（googleapis 型）**: `google-auth-library` を直接 import すると googleapis-common 同梱コピーと型が
  二重化して衝突する。OAuth2Client 型は `createOAuthClient()` の戻り型から導出し、Credentials は
  `Auth.Credentials`（googleapis）を使う。
- **残**: ①callback への `ensureRootFolder` 統合（連携＝親フォルダ自動作成。段階4が通ってから最後に回す）
  ②OAuth同意画面の本番公開 ③prod へのテーブル/GRANT/列の反映（SQL Editor手動）。

### 2026-06-15 ── Googleドライブ連携 段階0（下準備・方針確定）

- **全体方針**: 受注詳細から「フォルダ作成ボタン」でGoogleドライブに案件フォルダを作る機能を全5段階で実装。
  段階0=下準備、段階1=テーブル、段階2=OAuthフロー、段階3=親フォルダ作成、段階4=受注詳細の作成ボタン。
  各段階で必ず止まって動作確認する（先走り実装しない）。
- **prod MCP read_only維持**: 段階0で `.mcp.json` の prod を `read_only=true` に戻した（commit `e6a3c67`）。
  prodへの書き込みはSQL Editor手動の既存運用を継続（既知の地雷・台帳修復の方針と一致）。
- **依存ライブラリ**: `googleapis` 単体を採用（`google-auth-library` は内包されるので明示追加しない）。
  Node runtime の route handler に閉じ込めればクライアントバンドルには載らない（バンドルサイズ懸念は実質ゼロ）。
  将来削りたければ `@googleapis/drive` サブパッケージに差し替え可。**段階1で `npm i googleapis` の1行のみ。**
- **スコープ**: `drive.file`（アプリが作成・開いたファイルのみ）。Drive全体権限は要求しない最小権限。
- **リダイレクトURIパス確定（重要）**: `/api/google/oauth/callback` で確定（変更なし）。
  段階2でこのパスにコールバックroute handlerを実装する前提。Google Cloud Console の承認済みリダイレクトURIには
  dev/prod両方を登録: `http://localhost:3000/api/google/oauth/callback` と
  `https://app.hiiragi-tech.app/api/google/oauth/callback`。完全一致照合のため両方必須。
- **必要なenv**（`.env.local`・dev値、prodはVercel環境変数）: `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` /
  `GOOGLE_REDIRECT_URI`。`GOOGLE_REDIRECT_URI`は環境ごとに1値（dev=localhost、prod=appドメイン）。
- **小野寺さんのConsole手作業（段階1着手の前提条件）**: ①Google Drive API有効化 ②OAuth同意画面（External/
  `drive.file`スコープ/自分をテストユーザー登録・当面「テスト」状態） ③OAuthクライアントID（Webアプリ）作成と
  上記リダイレクトURI両方の登録→Client ID/Secretを`.env.local`へ。**この作業完了の連絡を待ってから段階1に進む。**

### 2026-06-09 ── 業販対応 段2 明細の見せ方（設計確定・実装は次回）

- **個人明細**: 内容 / 数量 / 単価 / 小計（「工賃/部品代」の2列を「単価」1列に統合）。
- **法人明細**: 内容 / 数量 / 単価 / 業販 / 参考定価。
  - 単価 = 業販の単価（1個あたり）
  - 業販 = 業販の単価 × 数量（行の合計）
  - 参考定価 = 定価の単価 × 数量（行の合計）
  - **粒度が混在する**（単価=1個、業販/参考定価=合計）のは意図的。
    理由: 業者は1個単価も見たいが、商売判断には「業販の合計 vs 定価の合計」の対比が重要
    （業者は仕入れた部品をエンド客に参考定価で請求することがあるため、定価合計を知りたい）。
  - **掛け率は画面に出さない**（裏方）。
- **法人の合計欄**: 業販の税込合計 ＋ **参考定価の税込合計を併記**。
  → calculateTotals に「参考定価の合計」を新規追加（既存の業販合計＝unit_priceベースは不変）。
- **定価の保持**: OrderItem と ItemRow に `list_price?: number | null` 追加（jsonb・マイグレ不要）。
  rowFromPart=variant.list_price、rowFromMenu=default_unit_price を埋める。
  過去明細（list_price無し）は法人モードで定価欄を空にフォールバック（スナップショット保護の方針）。
- **文言**: 画面の「工賃」「部品代」→「単価」に統一。PDFの文言は段2-2で帳票影響を見て判断。
- **刻み方**: 段2-1=明細画面（今回設計）、段2-2=PDF 2ファイル（次回・取引先帳票なので画面確定後に着手）。
- **計算**: 個人の小計・合計は不変。法人は業販がunit_priceに入る既存実装で合計も正しい。
  追加は「参考定価の税込合計」のみ。

### 2026-06-09 ── メニューの単機能化／部品在庫への一本化（方向確定・実装は次回）

- **発端**: 業販対応の掛け率設計を詰める中で、小野寺さんが「1メニューに工賃と部品代が同居すると混乱する」と気づいた。
  さらに「部品在庫と作業メニュー（の部品機能）は本質的に同じものでは？」という核心的な発見に至った。
- **過去設計の確認**: 旧設計では「1メニュー＝1部品 or 工賃のみ」とし、部品もメニュー化して
  linked_part_id で部品在庫にリンクする二重構造だった（部品が「部品在庫」と「部品メニュー」の2箇所に出る）。
  これが混乱の元。
- **確定した方向（実装は次回）**:
  - **部品は「部品在庫」に一本化**。在庫・車種別定価(list_price)・掛け率(markup_rate)を持つ。受注では「部品在庫から追加」で呼ぶ。
  - **作業メニューは「部品以外の、名前のついた金額項目」**に。売値・原価・掛け率を1つずつ持つ。
    「工賃」という固定概念は持たない（工賃でも技術料でも、要は部品以外の費目）。
    1メニュー＝1金額。工賃/部品代の二重構造を廃止。
  - **セットは中身（メニュー＋部品）を束ねるショートカット**（金額は持たず参照のみ）。
  - 掛け率は第二歩-1で足した markup_rate 1本がそのまま機能（メニューが単一項目なので1本で足りる）。
  - 粗利は「メニューの売値−原価」で従来どおり出る。工賃/部品の内訳集計は実務で使っていないため不要。
- **移行影響（調査済み 2026-06-09）**: prod（ヒデヨシさんのデータ）には「両方あり」メニューが0件・全2件が工賃のみ。
  セット未使用・linked_part_id未使用・車検系メニュー0件。**本番データの移行は不要、コードのみで完結見込み**。
  dev には小野寺さんのテストメニュー（両方あり2件・部品代のみ1件）あり＝dev内で作り直せばよい（本番影響なし）。
- **なぜ今夜実装しないか**: この変更は集計・PDF・明細・既存データ・利益エンジンの広範囲に関わる。
  「データ構造を決める変更は速さより方向。焦らず育てる」の原則に従い、影響範囲を次回ちゃんと調査してから実装する。
- **業販対応との関係**: この単機能化が済むと、メニューの業販対応（2-2aのメニュー部分）が
  「メニュー＝単一項目に掛け率1本」で素直に直せる。だから単機能化を先に片付けてから業販対応の続きに戻る。

### 2026-06-08 ── 業販対応：顧客区分で明細の見せ方を変える（構想確定・実装これから）

- **背景**: 小野寺さんは過去にGASで「顧客を法人/個人で区分→明細の見せ方を変える」業務をしていた。
  現HIIRAGIにそれが無く、日々の業務で戸惑いがある。「ゆっくりでも実装したい」＝次にやること。
- **核心**: 法人（業者）相手は「定価を見せて、掛け後の業販価格で請求」。個人相手は「売価ひとつだけ」。
  相手が何を知りたいかが違う（法人=定価と卸値の両方、個人=払う額だけ）。
- **確定した設計**:
  - 顧客に「法人/個人」の区分を持たせる（これが全ての起点・第一歩）。
  - 明細の列を顧客区分で変える（**列数は揃えない**。過去GASの「列数固定」はスプレッドシートの制約だった。アプリなら自由）。
    - 法人: 数量 / 単価 / 業販 / 定価（4列）
    - 個人: 数量 / 単価 / 小計（3列）。定価も業販も見せない（個人への売価は1つでいい）。
  - 業販価格の入力: **掛け率を入れたら自動計算（定価×率）、その値を手で上書きも可**。率は行ごとに自由。
    掛け率は固定でない（工賃70〜80%、部品80〜100%等）ので、自動計算は「たたき台」、最終は手で調整。
  - 「備考」を明細列にはしない（既存の「+補足」欄と役割がダブるため）。
- **流用できる土台（既存）**: 車種別定価の `list_price` が「定価」に、既存の売価（parts_cost）が「単価」に使える。
  Step 3で作ったものがそのまま生きる。新規に要るのは「顧客区分」「業販価格の置き場所」「区分での見せ方切替」。
- **スコープ**: 受注・顧客・明細・PDF横断の大きな改修。Step3と同様に刻んで進める。
  第一歩=顧客の法人/個人区分（DB+登録UI）。これが無いと見せ方の切替ができない。

### 2026-06-04 ── 部品は「2階建て」構造（在庫＝1階／請求カタログ＝2階）★利益設計の核心

- **発見**: 同じ物理部品（例: 43/47/15のフロントフォークブッシュ）でも、**車両の車種ごと**に
  純正パーツリストの品番・定価が異なる（例: GSX-R1000で取れば安い、Vストローム1000だと高い）。
  仕入れは一番安い品番で行い、請求はその車の車種の純正定価で行うことで、差額が利益になる。
  これはHIIRAGIの利益エンジンそのもの。
- **構造の整理**:
  - **1階（在庫・自分が管理する単位）**: 寸法で1部品。棚に1種類。一番安いソースで仕入れる。在庫はここで数える。
  - **2階（請求カタログ・客に見せる単位）**: 同じ実体に車種別の品番＋定価がぶら下がる。
- **決定（在庫を割らない）**: `parts_inventory` は寸法で1行のまま（1行＝1在庫）。
  「同じ部品をメーカー別に複数行登録」はしない。在庫が割れて確保/消費の整合が壊れるため。
- **顧客への見せ方（名前）**: 在庫の `name` は寸法を含めない汎用名。請求時の車種別の見せ方は
  明細追加時に編集（Step 1で部品名・価格は編集可能にしてある）。将来は車種別定価で自動化（Step 3）。
- **当面の運用**: 2階（車種別品番・定価）はGoogleスプレッドシートで継続管理・充実させる。
  アプリには1階（在庫）だけ載せ、請求額はスプレッドシートを見て手打ち。
  → スプレッドシートが「車種別定価が実際どう増えるか」の実験場になり、Step 3の設計精度が上がる。

### 2026-06-04 ── 「自分で先に試す」を、特別扱いの分岐なしで実現する方針

- **小野寺の希望**: スピード重視。新機能はまず自分(info@)で試し、良ければ全ユーザーに開放したい。
- **決定**: 「info@のときだけ動く」というアカウント分岐は作らない。代わりに
  「機能は全員に存在するが、データを登録した人だけ使える」設計にする。
  → コードは全員共通のまま、最初に使うのは自分だけ、という状態が自然に成立する。
- **なぜ**: メールアドレスでの分岐は脆く（メール変更で壊れる）、後で広めるとき改修が必要になり、
  かえってスピードを落とす。「データの有無で出し分け」なら広めるときに改修ゼロ。
- **スピードの種類を区別**: 影響範囲が明確で後戻りできる変更は大胆に速く（Step 1・2のように）。
  一方、データ構造を決める変更（車種をどう持つか等）は速さより方向が大事。急がば回れ。

### 2026-06-04 ── 在庫モデル：2段階（確保→消費）に決定

- **決定**: 在庫の出入りを「受注ステータス連動の自動」に一本化する。
  - 見積 `estimate_status` → **了承済** で **確保**（`reserved_quantity +=`）
  - 作業 `work_status` → **完了** で **消費**（`stock_quantity -=`、確保があれば振替）
  - 各ステータスを戻すと自動で解除／取消（reserved_at / consumed_at で状態管理）
- **なぜ**: 「作業しようとしたら部品が無い」を防ぎたい（＝了承時点で確保したい）が、
  現実に棚から減るのは作業完了時。この業務実感に1対1で対応する。
- **操作は増やさない**: ボタンを足さず、ステータスを進めるだけで裏で在庫が動く設計。

### 2026-06-04 ── 受注の手動「在庫を引く」ボタンを引退

- **決定**: 受注詳細の手動在庫引きUI（StockDeductionSection）を非表示化。
  在庫移動はステータス連動に一本化。
- **なぜ**: Step 2で自動化されるため手動は不要に。本番で手動引き実績ゼロ＝移行リスクなし。
  「在庫を減らす蛇口」が手動・自動の2本あると二重引きの事故源になるため、1本に統一。
- **慎重策**: いきなり削除せず「UIから到達不能にする＋RPCは残置」。問題時のロールバック保険。
- **棚卸（adjustStock）・入庫（registerStockIn）は据え置き**。これらは在庫引きとは別機能で、
  自動化後はむしろ現実とのズレを直す安全弁として重要。

### 2026-06-04 ── 確保/消費の記録方式

- **決定**: `orders` に `reserved_at` / `consumed_at`（日時2本）を追加して状態管理。
  確保量は `stock_movements` 台帳に `reserve` / `release` 種別を追加して記録。
  在庫操作は原子的RPC（4本）で1トランザクション化。
- **なぜ**: 既存の `stock_deducted_at` と同じ流儀（日時null=未到達）で作法を揃える。
  台帳記録なら「確保した時点で何をいくつ押さえたか」が後の明細編集に影響されず残る。

### 2026-06-04 ── 部品の品番管理（アプリ改変なし）

- **決定**: フロントフォーク部品の「同寸法で複数品番が使い回せる」調達カタログは
  Googleスプレッドシートで継続管理。HIIRAGIには持ち込まない。
  HIIRAGIの `parts_inventory` には **寸法（使い回しの単位）で1部品** を登録する。
- **欄の使い分け**:
  - `name` = 顧客向け表示名（寸法を含めない。例「Φ43 ガイドブッシュ アウター」）
  - `internal_code` = 社内管理コード（寸法をそのまま。例「GB-OUT-43-47-15」）※PDF非表示
  - `external_code` = 代表メーカー品番、`memo` = 他品番・廃番代替
  - `cost_price` = 安いソースの仕入値、`sale_price` = 請求定価
- **なぜ**: PDFに出るのは `name` だけ。寸法を `internal_code` に素直に入れれば
  「自分は寸法で管理、客には非開示」が暗号化なしで成立する。

---

## 5. 既知の地雷・注意点（ハマりどころ）

- **【最重要・要対応】マイグレーション台帳が壊れている（dev/prod両方）**: 2026-06-04夜にprod接続で確認。
  記録簿（`supabase_migrations.schema_migrations`）と実体DBが大きく乖離している。
  - 台帳登録件数: **dev 24本 / prod 4本**。だが実体スキーマはdev/prodともほぼ全部入っている（SQL Editor直叩きの蓄積）。
  - 本番には24本相当のDDLが実際に効いているのに、台帳には4本しか記録されていない。
  - **危険**: 今後 `supabase db push` を打つと、台帳上「未適用」のDDLを再実行しようとし、エラー/上書き/破壊の恐れ大。
    → 現状 `db push` 運用は事実上不可能。
  - **方針決定（2026-06-07）**: 過去を完璧に清算するより「今後 db push で安全に足せる状態」を作るのが目標。
    repair（台帳に行を足すだけ・SQL本体は再実行しない。`statements` を空配列 `'{}'::text[]` で INSERT）を段階的に実施する。
  - **修復の進捗**:
    - ✅ 第1段階（2026-06-07完了）: 6/4の3本（drop_legacy_id_triggers / add_reserved_quantity_to_parts /
      status_linked_reserve_consume）を dev/prod 両方の台帳に登録。dev=MCP直INSERT、prod=SQL Editor手動INSERT。
      スキーマ実体は不変を確認。dev 24→27本、prod 4→7本。
    - ✅ 第2段階（2026-06-07完了）: ファイルF01〜F12のうち重複しない11本（F06/F13を除く）を prod 台帳に
      SQL Editor手動INSERTで登録。prod 7→18本。スキーマ実体は不変。これでリポジトリのファイルが
      （F06/F13の重複2本を除き）prod台帳と整合 → 今後 db push で新規マイグレーションを安全に足せる状態になった。
    - ⬜ 第3段階（やる/やらない要判断・急がない）: F06/F13の重複解消（prodに別timestampで二重記録あり）、
      dev側のtimestampズレ解消、孤児レコード整理。実害は薄いので後回し可。
      F06/F13の整理案: (i)prod古いversionをDELETE→ファイルversionでINSERT (ii)ファイル側をprod既存versionにリネーム (iii)放置。
  - **prodへの台帳書き込みは SQL Editor 手動で行う**: prod MCPは `read_only=true` を維持（誤爆防止）。
    書き込みが必要な操作はブラウザのSQL Editorで一度きり実行する運用。
  - 補足: `create_subscriptions` は dev(20260530162846)/prod(20260530162608) で version timestamp が異なり、同名でも別物扱い。
  - ⚠️ 別件: `create_shop_assets_bucket` は台帳にあるが dev/prod とも実体（バケット）が無い。画像保存機能が依存していないか別途要確認。
- **【棚卸し】prod未反映オブジェクトの全体確認（2026-06-20時点）**:
  マイページ障害を受けて、コードが参照するDBオブジェクト（全 `.from()`／`.rpc()`／`lib/types.ts`型）を
  prodで実体ベースに確認した結果。
  - **【解消済】mypage関連**（`mypage_token`/`mypage_expires_at`列・部分UNIQUE index・`mypage_get_by_token`関数）
    → 本日prod適用完了。関数EXECUTEはservice_roleのみでdev一致。
  - **【解消済・2026-06-20】`subscriptions.stripe_customer_id` / `stripe_subscription_id` の2列をprod適用**。
    - `20260531120000_add_stripe_to_subscriptions` 相当をprod SQL Editorで手動適用（列2＋部分UNIQUE index2＋台帳登録）。
      検証（columns_ok/indexes_ok/ledger_ok）すべて true。これでWebhook受信/ポータル表示時の42703（column does not exist）リスクは解消。
    - service_roleのGRANTは追加不要だった：prodは既にACL=`arwdDxtm`（Supabaseベースライン付与）で
      `20260531140000_grant_subscriptions_to_service_role` は機能的に不要。台帳にも登録していない（実体が既にあるため）。
  - **【要対応・別タスク】prod の anon 権限が dev と異なる（2026-06-20発見）**：
    - prod の `subscriptions` で `anon` ロールに full DML（ACL=`arwdDxtm`）が付いたまま。dev は `Dxtm` に絞り済み（read/write剥奪）。
    - 現状：RLS有効＋anon向けポリシー無し＋`auth.uid()=null` のため実害は無い（読めalso書けない）。
    - ただし dev で行ったハードニングが prod に未適用。将来の保険として prod の anon を dev同様に絞るべき。
      今回のStripe土台スコープからは外し、別タスクとして記録。
    - 他テーブルでも同様の anon 権限差がないか、是正時にあわせて確認すること。
  - **【問題なし】上記以外でコードが参照するテーブル・カラム・RPC関数はすべてprodに実在を確認**
    （`orders.drive_folder_id`・`customers.customer_type`・`parts_inventory_variants.markup_rate`・
    在庫系RPC `deduct/consume/reserve/release/reverse/unconsume_order_stock`・`google_integrations`列一式 等）。
    今回のような「即落ち」リスクはStripe以外に検出されず。
  - **【参考】dev/prodスキーマ乖離の認識**: prodには現行コードが参照しないレガシー列・テーブルが多数残存
    （`orders.order_number`/`qr_url`/`labor_total`/`shaken_jibai` 等の旧列、`products`/`users`テーブル等）。
    これらは障害源ではない（prodが「多い」方向の差分）が、dev/prodのスキーマが歴史的に乖離している事実は
    今後のmigration設計時に留意する。
- **【要対応・Stripe本番化の残タスク】土台（prod stripe列）＋アクセス制御は完了。以下が未対応（2026-06-21時点）**：
  - **【解消済・2026-06-21】アクセス制御（完全ロック型）を実装・本番反映**：trial切れ・`status=suspended` で
    `/dashboard` 配下を `/locked` へ誘導（billing・lockedは例外、管理者バイパス、残7日警告バナー、special_free対応）。
    middleware＋`getAccessState`の `evaluateAccess` 判定。詳細は §4 の 2026-06-21 エントリ。
    既存3ユーザーは special_free/active で恒久無料有効化済み＝デプロイ後もロックされない。
  - **本番モード設定（Vercel環境変数）**：live キー（`sk_live`/`pk_live`）・本番price ID・
    本番Webhookエンドポイント（`https://app.hiiragi-tech.app/api/stripe/webhook`）登録・
    本番 `STRIPE_WEBHOOK_SECRET` を設定。
    **`NEXT_PUBLIC_SITE_URL` は2026-06-22に設定済み（=`https://app.hiiragi-tech.app`・マイページ404修正で対応）＝この分は前進**。
  - **本番price作成**：Stripe本番モードで商品の価格を作成。**マイページオプションは580円に**（旧テストは980円）。
  - **`billing-form.tsx` のハードコード金額（¥1,980/¥980）を本番priceと一致させる**（980→580の修正含む）。
- **【解消済・2026-06-22】special_free ユーザーのマイページ有効化**：special_free 化した3名（info@ / circuit.dqn /
  m.onodera.118）の `options.mypage` を prod で `true` に（`jsonb_set` で `mypage` キーのみ更新・他キー非破壊）。
  非管理者2名が新たにマイページ利用可に（info@ は元々 `canUseMypage` バイパスだがデータ整合のため同時に true 化）。
  `line_notify` / `hp_integration` は実装が無いフラグと判明し `false` のまま据え置き（§7・実機能があるものだけ立てる運用）。
- **【要対応・別タスク・2026-06-22】認証メール不達の原因究明**：`m.onodera@sgfacendo.com` に確認メールが届かない（未着手）。
  Supabase組み込みメール送信はレート制限あり・本番非推奨の警告あり。**custom SMTP導入の検討を含め別途じっくり**。
  なお認証メール本文の日本語化自体は2026-06-22に完了済み（§4参照）＝今回は文面のみで、配信経路の課題は別。
- **【将来・可否調査未着手・2026-06-22】写真フォルダURLのQRコード化**：見積書・請求書にQRを貼り、お客様がスマホで
  写真フォルダ（`photo_folder_url`）にアクセスできるようにする案。実装可否の調査も未着手。
- **【確認済み・良好】受注明細リニューアル（Step1/2）は prod にも実体が揃っている**: 2026-06-04夜に確認。
  `reserved_at`/`consumed_at`/`reserved_quantity`/`related_order_text_id`、RPC6本、movement_type CHECK、
  レガシートリガ削除、RLS/PK構成、すべて dev/prod 一致。在庫・受注まわりは本番健全。
- **【確認済・2026-06-21】prod の create_default_subscription トリガ**: トリガ本体（新規ユーザ作成時の自動INSERT）は
  prodで稼働中。`plan='trial' / status='active' / trial_ends_at=now()+interval '30 days' / options全false` を付与
  （`ON CONFLICT (user_id) DO NOTHING`）。**意図通り＝新規ユーザーは引き続き30日トライアル自動付与（現状維持）**。
  「全員無料」は既存ユーザー限定の措置で、新規は通常のトライアル→課金フローに乗る。
- **【解消済み】Stripeブランチ（stripe-保存_0604）のマージ衝突**: 2026-06-17 に main へマージ完了（merge commit `08f8b1e`）。
  事前に origin 最新（Googleドライブ連携入り）を rebase で取り込んだ結果、実際の衝突は **`.mcp.json` 1ファイルのみ**で済んだ
  （事前予想していた orders系・`ensure.ts`・6/4の3マイグレの衝突は全て auto-merge で吸収された）。
  `.mcp.json` は main側の `read_only=true` を採用（prod誤爆防止）。`npm run build` も一発通過。
  参考: backupタグ `backup-before-stripe-merge`=`b853f87` を残置（万一の戻し用）。
- **`docs/原価粗利在庫管理_設計書.md` は歴史的資料（古い）**: 2026-05-22作成。Step1〜5は実装済みの「元ネタ」。
  この設計書の「在庫の引当2段階はやらない」という記述は**古く、今は逆**（DECISIONSで2段階reserve→consumeに決定済み）。
  惑わされないこと。Step6（月次粗利レポート）・Step7（棚卸し履歴UI）は未着手の可能性。設計書は 2026-06-17 の Stripe マージで main にも取り込まれた（`docs/原価粗利在庫管理_設計書.md`）。
- **旧 `deduct_order_stock` は型不整合で元々動いていなかった**: `orders.id` は text だが
  既存 `stock_movements.related_order_id` は uuid。Step 2で `related_order_text_id`(text) を
  追加して解決。過去「在庫引きが効いていない」前提で考えること。
- **明細は `orders.items`（jsonb・DB-FK無し）**: 部品は `linked_part_id` による論理参照のみ。
  部品は物理削除せずソフトデリート（`deleted_at`）運用（参照孤立を防ぐため）。
- **確保/消費済み受注の明細編集**: 自動差分はしない。編集時は一度ステータスを戻して→直す
  （ItemsFormが警告バナーで案内）。
- **旧 `type`/`tax_free` と新 `tax_category`/`item_category_id` が並走**: 計算ロジックは
  まだ旧フィールド依存の箇所あり（Step 6-2相当が未完）。金額・粗利ロジックを触るときは要確認。
- **【解決・2026-06-22】受注フロー：請求済→入金済の動線**: 当初「請求済→自動アーカイブで入金が一手間」と懸念したが、
  調査の結果「請求済→自動アーカイブ」は誤解で、実際は請求済化時の確認ダイアログでオプトイン。入金は入金管理画面（`/payments`）で
  アーカイブ済も含めて処理できる設計＝動線は既に存在する。**コード変更なしで「解決」**とした。
- **ローカルfeatブランチが大量残存**: feat/* が多数。多くはmainマージ済みのはずだが未整理。いつか棚卸しして削除を。
- **複数チャット並行によるマージ混乱に注意**: 作業前にこのドキュメントとコードの現状を確認。

---

## 6. 作業ログ（時系列・追記型）

> 各チャットの作業終了時に1エントリ追記。形式: 日付 / チャット / 内容 / commit。

- **2026-06-04** ｜ 明細リニューアル ｜ Step 1 実装（部品在庫から明細に追加・reserved_quantity列追加） ｜ commit `a60e1bf`
- **2026-06-04** ｜ 明細リニューアル ｜ Step 2 実装（ステータス連動の確保/消費・手動UI引退・RPC4本） ｜ commit `2a7fec8`
- **2026-06-04** ｜ 明細リニューアル ｜ Step 2 dev実値検証 完了（二重引きなし・ロールバック動作を確認。UI表層目視のみ任意で残） ｜ 検証のみ・コード変更なし
- **2026-06-04（夜）** ｜ 全体把握 ｜ 家PCのStripe作業を `stripe-保存_0604`（commit 8e6ad48）に退避保存→main同期→DECISIONS.mdをリポジトリに配置（commit 1db3982）→リポジトリ全体を棚卸しし本ドキュメントに全戦線・地雷を反映 ｜ commit 1db3982 ほか
- **2026-06-04（夜）** ｜ 全体把握 ｜ prod用MCPを read_only=true で `.mcp.json` に追加→dev/prodスキーマ差異を棚卸し。受注明細(Step1/2)はprodも実体一致で健全と確認。明確な欠落はStripe2カラムのみ。最大の地雷=マイグレーション台帳の乖離が判明 ｜ 調査のみ・コード変更なし（.mcp.jsonのみ編集） |
- **2026-06-05〜07** ｜ Step 3構想 ｜ 車種別定価のデータ構造を設計確定（部品1行に「品番＋定価＋適合車種タグ」の組を複数ぶら下げる／在庫は割らない／車種は正確入力前提＋軽いゆれ吸収・サジェスト、車種マスターは当面作らない／測定値等はスプレッドシートに任せる）。ロードマップに反映 ｜ 構想のみ・実装なし
- **2026-06-07** ｜ 台帳修復 ｜ 第1段階完了。6/4の3本をdev/prod両台帳に登録（statements空でSQL再実行なし）。dev=MCP直INSERT、prod=SQL Editor手動。スキーマ不変を確認。db push正常化に向けた第一歩 ｜ 台帳のみ・スキーマ変更なし
- **2026-06-07** ｜ 台帳修復 ｜ 第2段階完了。F01〜F12の重複しない11本をprod台帳にSQL Editor手動INSERT。prod 7→18本でリポジトリと整合。今後db pushで新規マイグレを安全に足せる状態に。残=F06/F13重複・dev側ズレ・孤児（第3段階・急がない） ｜ 台帳のみ・スキーマ変更なし
- **2026-06-07** ｜ Step 3-1 ｜ 車種別定価テーブル `parts_inventory_variants`（案A：品番＋定価＋vehicle_tags配列／GIN索引／RLS4／part_id・user_id CASCADE）を新設。dev=MCPでDDL＋台帳INSERTを原子適用、prod=SQL Editor手動。台帳もセット登録（dev28本/prod19本）。既存ズレには不干渉。lib/types.tsにPartsInventoryVariant追加。ファイル=supabase/migrations/20260607000000_create_parts_inventory_variants.sql ｜ 加算的（新テーブル1つ）
- **2026-06-07** ｜ Step 3-2a ｜ variant登録・編集UI実装（部品編集ページに「車種別定価」セクション同居・編集時のみ表示／一覧＋追加／車種タグはチップ入力Enter/カンマ確定・JSON送信／品番・定価・タグの3フィールドMVP／個別即保存）。新規=variants-actions.ts, variants-section.tsx、修正=[id]/edit/page.tsx。DB変更なし（3-1で適用済）。commit 6b5fab5で本番反映 ｜ コードのみ
- **2026-06-07** ｜ Step 3-2b ｜ 明細への車種別呼び出し。受注の車両modelとvehicle_tagsを正規化完全一致で照合→⭐＋「車種別¥定価」表示→選ぶとparts_costに定価反映（品番は明細非表示）。打ち消し線は出さない。normalizeForVehicleMatch追加（記号/大小/全半角吸収）。page.tsxでvariants並列取得しItemsFormにvehicle/allVariants渡す。OrderItem不変。本番で稼働確認済み。利益エンジン初回転 ｜ コードのみ
- **2026-06-07** ｜ 入力欄UX改善 ｜ ①数量入力を全7箇所step=1（矢印は1ずつ・小数は手入力可、inputMode維持）②金額のデフォルト0を空(−)に（値引/預り金/作業メニュー各定価。共通ヘルパー lib/forms/money-default.ts=0/null/負は空・正のみ表示）③部品原価はrequired解除＋空保存時confirm。計算・DB・保存ロジックは不変。commit ec68d93で本番反映 ｜ コードのみ
- **2026-06-08** ｜ 業販対応 第一歩 ｜ 顧客に法人/個人区分を実装。`customers.customer_type`（text・CHECK personal/business・DEFAULT personal・NOT NULL）。prodに死蔵していた同名列を再利用・完成（過去に作りかけ放置していたもの）。既存13件はpersonalにバックフィル。dev=MCP原子適用（台帳28→29）、prod=SQL Editor手動（台帳19→20）。customer-form.tsxに区分セレクト追加、actions.ts/types.ts更新。ファイル=supabase/migrations/20260608000000_add_customer_type.sql ｜ 加算的（1カラム）
- **2026-06-09** ｜ 業販対応 第二歩-1 ｜ 掛け率をマスターに追加。`parts_inventory_variants.markup_rate`＋`work_menu_items.markup_rate`（numeric NULL・CHECKなし＝120%等許容）。**保存は掛け率（小数）のみ、業販価格はDB非保存＝定価×掛け率で計算表示**（定価値上げ時は掛け率で追従）。掛け率↔業販の双方向入力UI（PriceMarkupGroup共通コンポーネント）をvariants-section/work-menu-formに追加。dev=MCP原子適用（台帳29→30）、prod=SQL Editor手動（台帳20→21）。ファイル=supabase/migrations/20260609000000_add_markup_rate.sql ｜ 加算的（2カラム） | （variantに持たせ部品本体には持たせない＝定価がvariant単位で違うため。工賃と部品は別々の掛け率＝単品に付く） |
- **2026-06-09** ｜ 業販対応2-2a＋メニュー単機能化 段1（本番反映） ｜ ①2-2a: 法人受注で部品/メニューを呼ぶと業販価格（定価×掛け率）が明細に入る。isBusinessをrowFromPart/rowFromMenuに渡し分岐。PartPickerModalに法人時「業販¥」表示。②メニュー単機能化 段1: メニューを「1金額の項目」に。work-menu-formを金額1・原価1・掛け率1・数量に簡略化（工賃/部品代2欄・部品リンクUI撤去）。default_unit_priceを売値に再利用、旧カラム（default_labor_cost等）はtoLegacyCompatで後方互換埋め（labor=売値/parts=0、DROPは段2）。markup_rateの意味を「工賃用」→「メニュー売値全体」に変更。rowFromMenuは売値をlabor_costスロットに暫定投入（段2で金額1列に統合）。DB/PDF不変。4ファイル（items-form/page/work-menu-form/work-menus-actions） ｜ コードのみ
- **2026-06-09** ｜ メニュー設計 方向確定 ｜ 「部品は部品在庫に一本化／メニューは部品以外の金額項目に単機能化／工賃概念を持たない」方向を確定（意思決定ログ参照）。本番移行不要を調査で確認 ｜ 記録のみ
- **2026-06-09** ｜ 業販対応 段2-1（本番反映） ｜ 明細画面を業販対応の最終形に。個人=内容/数量/単価/小計（工賃・部品代の2列を単価1列に統合）、法人=単価/業販(行合計)/参考定価(行合計)。OrderItem/ItemRowに`list_price`（1個あたり定価）追加（jsonb・マイグレ不要）。rowFromPart=variant.list_price、rowFromMenu=default_unit_priceで埋める。合計欄に法人時のみ「参考定価合計（税込）」併記＝`calculateListPriceTotals`新設（既存のcalculateTotals/calculateProfitは完全不変）。単価を常時編集可に統一。過去明細（list_price無し）は法人モードで参考定価「—」フォールバック。個人の計算は完全一致を本番確認。掛け率は画面非表示。4ファイル（types/totals/orders-actions/items-form）。DB・PDF不変 ｜ コードのみ
- **2026-06-09** ｜ 業販対応 段2-2（本番反映＝業販対応 完成） ｜ PDF（請求書・見積書）を個人/法人で出し分け。印刷用printable-document.tsxとreact-pdf InvoiceDocument.tsxを同時改修。個人=品名/数量/単価/小計、法人=品名/数量/単価/業販/参考定価。列幅%を両ファイルで統一（法人=46/8/14/16/16）。合計欄に法人時「参考定価合計（税込）」併記（calculateListPriceTotals流用）。「工賃/部品代」→「単価」に統一。react-pdfのヘッダ固定バグ（常に工賃/部品代表示）も修正。本番で個人/法人PDF実物確認OK。**これで業販対応が顧客区分→PDFまで全通し・完成** ｜ コードのみ
- **2026-06-09** ｜ 次テーマ ｜ PDF複数ページのテーブルヘッダ繰り返し（2ページ目以降に品名/数量/単価等の見出しが出ず読みづらい）。印刷用=thead繰り返し、react-pdf=fixed属性。業販対応とは独立した改善 ｜ 着手予定
- **2026-06-17** ｜ Stripe統合＋マイページ設計 ｜ `stripe-保存_0604` をmainにマージ（衝突は `.mcp.json` のみ・build通過・push済 `08f8b1e`）。マイページはURLトークン/案件ごと/45日/`invoice_status` 連動/PDF非貼付/案A表示で設計確定、実装は次回 ｜ commit対象：DECISIONS.md
- **2026-06-18** ｜ マイページ実装 ｜ お客様マイページをStep1〜4でdev実装・動作確認完了。Step1=DB（`orders`に`mypage_token`/`mypage_expires_at`＋部分ユニークIdx・`20260618000000`）、Step2=発行/再発行/失効アクション＋受注詳細・一覧の発行UI、Step3=公開表示ページ `app/mypage/[token]/`（検証層`lib/mypage/load.ts`と表示層`MypageView`を分離・ステータス連動）、Step4=課金ゲーティング（`lib/entitlements.ts`・UI＋アクション両ガード・管理者バイパス）。dev確認中に「service_role直読みで42501→not_found」を発見し、案B（SECURITY DEFINER関数 `mypage_get_by_token`・`20260618010000`）で最小権限読み取りに変更＋loaderのerrorログ化。公開ルートのため `lib/supabase/proxy.ts` に `/mypage` を未認証許可で追加 ｜ DBマイグレ2本（dev適用済・prod未反映）＋コード
- **2026-06-20** ｜ マイページ本番障害復旧＋prod反映漏れ棚卸し ｜ 別チャットで本番受注一覧が「column orders.mypage_token does not exist」で全滅する障害が発生。原因はコード（6/18本番デプロイ済）が`mypage_token`を参照するのにprod DBへmigration2本が未適用だったこと。対応＝`20260618000000`+`20260618010000`をSQL Editorで単一トランザクション手動適用→列2・index・関数・台帳2件・関数EXECUTE（service_roleのみ）をprodで検証し復旧確認。あわせてコード参照DBオブジェクトをprod実体ベースで全棚卸し→残る欠落は`subscriptions`のStripe2列のみ（黄・Stripe本番稼働前に要適用）、他は全て実在。prod MCPはread_only維持・書込は手動SQL ｜ prod DB手動適用（mypage2本）＋DECISIONS.md記録（コード変更なし）
- **2026-06-20** ｜ Stripe本番化 着手・土台prod反映 ｜ Stripe本番化に向け、まず`subscriptions`のStripe2列をprodへ適用（`20260531120000_add_stripe_to_subscriptions`相当）。SQL Editorで単一トランザクション手動適用＝`stripe_customer_id`/`stripe_subscription_id`列＋部分ユニークindex2本＋台帳`20260531120000`登録。検証（columns_ok/indexes_ok/ledger_ok）すべてtrueで完了。prod確認でservice_roleのDML権限は既に充足（ACL=`arwdDxtm`）＝GRANT migration（`20260531140000`）は機能的に不要と判明、anon権限差（prod=`arwdDxtm`／dev=`Dxtm`・RLSで実害なし）は別タスクとして記録。土台のみ完了でStripeは未本番稼働（liveキー・本番Webhook・本番price・アクセス制御が残・§5にリスト化） ｜ prod DB手動適用（stripe2列）＋DECISIONS.md記録（コード変更なし）
- **2026-06-21** ｜ 課金アクセス制御＋special_free ｜ 完全ロック型のアクセス制御を実装・本番反映。`lib/subscription.ts`新設（純粋関数`evaluateAccess`＋`getAccessState`・edge/server分離のため動的import）、`lib/supabase/proxy.ts`にmiddlewareゲート（/dashboard配下・/lockedのみDB読み）、`app/locked/page.tsx`ロック画面（trial切れ/停止で文面出し分け・直リンク復帰）、`app/dashboard/layout.tsx`に残7日警告バナー、`app/dashboard/billing/page.tsx`のステータス表示を`evaluateAccess`と整合＋special_free案内。special_freeを無料協力者区分として正式サポート（evaluateAccessで明示分岐・billingで申込フォーム非表示・型/管理画面/ラベルは既存対応済み）。**順序＝先にデータ有効化→後でコードデプロイ**：prod既存3ユーザー（info@含む）をSQL Editorでspecial_free/activeに手動UPDATE（trial_ends_at/options現状維持）してからpush。新規はトリガーで30日トライアル自動付与のまま（現状維持を確認）。DB変更なし・build通過・Vercel自動デプロイ ｜ コード（subscription.ts/proxy.ts/locked/layout/billing）＋prod手動UPDATE（3行）＋DECISIONS.md
- **2026-06-22** ｜ special_freeマイページ有効化＋受注カードUI改善 ｜ ①special_free 3ユーザー（info@/circuit.dqn/m.onodera.118）の`options.mypage`をprodで`true`に有効化（`jsonb_set`で`mypage`キーのみ更新・他キー非破壊／非管理者2名が新たにマイページ利用可に・info@は元々管理者バイパスでデータ整合のため同時にtrue化）。方針＝「special_freeは全オプション無料」だが、実機能があるのは`mypage`のみ＝結果的にmypageのみtrue。`line_notify`/`hp_integration`は実装が無いフラグと判明し`false`のまま（trueにしても「trueなのに何も起きない」紛らわしさを避ける・将来実装時に立てる）。②受注一覧カード（`orders-table.tsx` BoardCard）UI改善：お客様名を上段に移し`text-base font-semibold`で主役化／管理番号`No.`を下段へ`text-xs`に縮小・控えめ化（accent/warn延滞色は維持）／カード全体クリックで受注詳細へ遷移（`useRouter().push`・hover時に枠線accent化）。内部の操作要素との競合は、カード側`onClick`1か所で`e.target.closest("a,button")`ヒット時に遷移スキップする集中ガードで防止（操作要素は全て`<a>`/`<button>`・ステータスメニューはcreatePortalでカード外）＋テキスト選択中(`getSelection`)も遷移抑止。③Stripe本番化は今回見送り（専念できる日に実施・残タスクは§5に既存記録のまま）。コードのみ（DB変更なし）・build通過・Vercel自動デプロイ ｜ コード（orders-table.tsx）＋prod手動UPDATE（mypage 3行）＋DECISIONS.md
- **2026-06-22（夜）** ｜ マイページ404修正＋認証メール日本語化＋受注/設定UI ｜ ①**マイページURL 404バグ修正（重要）**：受注のURL発行→コピーしたマイページURLを開くと404。発行URLが`app.`抜き（`https://hiiragi-tech.app/mypage/...`＝コーポレートサイト・`/mypage`無し）になっていたのが原因（トークン自体はDB一致で正常）。真因はVercel本番の`NEXT_PUBLIC_SITE_URL`が「キーだけ存在・値が空」（Apr 20作成・未入力）で、`getSiteUrl()`（`lib/site-url.ts`）がヘッダ推測（`x-forwarded-host`）にフォールバックしapexを拾っていたこと。Vercelに`https://app.hiiragi-tech.app`を設定（Prod/Preview）→再デプロイで解消（コード変更なし）。本番で発行→コピー→正常表示を検証。`getSiteUrl()`はStripe戻りURL（`billing/actions.ts`）・パスワードリセット/サインアップ確認メールのリンク（`reset-password`/`signup/actions.ts`）でも使うため同根のバグを一括解消。②**認証メール日本語化**：Supabase prodの Auth>Email Templates で Confirm sign up / Reset password を日本語化（件名・本文・`{{ .ConfirmationURL }}`保持・`<br>`改行・コード変更なし）。dev側は未設定。③**受注/設定UI（commit `8455c81`）**：受注新規登録の顧客選択を検索コンボボックス化（`customer-combobox.tsx`新規・NFKC正規化で表記ゆれ吸収・キーボード/タッチ対応・車両連動維持）＋設定の店舗ロゴ説明文言を実態（PDF背景の透かし）に修正。④**受注フロー「請求済→入金済」**：調査の結果`/payments`でアーカイブ済も含め処理可能＝動線は既存と判明、変更なしで解決。⑤Stripe本番化は今回見送り（残は§5）。 ｜ Vercel環境変数（`NEXT_PUBLIC_SITE_URL`）＋Supabase設定（メールテンプレート）＋commit `8455c81`（customer-combobox/settings-form/order-form）＋DECISIONS.md
- **2026-06-22（夜）** ｜ 本番データ補正 ｜ 受注 26MB-0002（info@）に SGF向け一括請求の明細をDB直で追加（本番）。対象特定時に同番受注が複数テナントに存在し `user_id` で厳密に絞った（→§7に管理番号のテナント間重複対策を起票）。明細内容の詳細SQLは記録対象外 ｜ prod DB直編集（コード変更なし）＋DECISIONS.md
- **2026-06-23** ｜ マイページ改修フェーズA（本番反映） ｜ 「作業状況」が明細(work_name)を全件再掲し冗長だった件を、進捗フェーズバー（受注受付→お見積り→ご了承・作業開始→作業中→作業完了）に置換。算出は純粋関数 `lib/mypage/phase.ts` `resolvePhase`（最大到達点方式・飛びケース対応／`phase.test.ts` で網羅・ランナー未導入のため当面スペック）。作業中の明細箇条書きを廃止（明細は見積/完了に残る）。お支払い情報を `estimate_status=了承済` から前倒し表示（`totals.balance` を「お見積り金額」・期限なし・「最終のご請求額は作業完了後に確定します」注記／振込先も了承済から表示）。コードのみ・DB変更なし（load.ts/RPCは既存返却列で不変）。dev検証＝5フェーズ巡回＋RPC実測＋実レンダリングで確認。 ｜ commit `9d1f38f`（phase.ts/phase.test.ts/mypage-view.tsx）・Vercel自動デプロイ＋DECISIONS.md
- **2026-06-23** ｜ マイページ改修フェーズB（発送情報）＝実装したが見送り・巻き戻し ｜ 計画ではフェーズBとして発送情報（運送会社・伝票番号）を実装→dev検証まで完了（orders に shipping_carrier/tracking_number 2列追加＋RPC更新＋受注編集UI＋マイページ ShippingSection／dev で RPC返却・実レンダリング・空時非表示を確認）。その後「本番には出さない」判断となり**完全に巻き戻し**：コード6ファイルの発送変更を除去（フェーズAは保持）、マイグレーションファイル2本削除、dev DBの2列DROP＋RPCを元シグネチャに復元＋台帳から2版を削除、デモ発送データも列削除で消滅。build通過・git diff はフェーズAのみと確認。実装方法は§7に確立済みとして退避。 ｜ コード巻き戻し＋dev DB巻き戻し＋DECISIONS.md（本番反映なし）
- **2026-06-24** ｜ マイページ作業写真の表示条件変更（本番反映） ｜ 作業写真セクションの表示条件から `work_status` 縛りを撤去。従来「`photo_folder_url` 有り **かつ** `work_status∈{作業中,完了}`」→「`photo_folder_url` 有りなら表示」に。狙い＝写真フォルダを連携/作成した時点ですぐマイページに作業写真が出るようにする（受付段階でも表示）。空フォルダ懸念は運用でカバー（写真を入れるときにフォルダを作る運用＝空フォルダが顧客に見えない・見積段階で写真が無いのは顧客も当然と認識）。`PhotoSection`（mypage-view.tsx）1ヶ所のみ修正・他セクション不干渉。コードのみ・DB変更なし（`photo_folder_url` は既存RPCが返却済み）。dev検証＝26MB-0002を一時的に「受付」にし受付状態でも写真セクション＋リンクが出ることを確認後、元（完了）に戻した。build通過・Vercel自動デプロイ ｜ コード（mypage-view.tsx）＋DECISIONS.md
- **2026-06-24** ｜ 部品在庫 二階建て化（本番反映） ｜ 部品在庫を「一階＝物理部品／二階＝売り方」の二階建てに。一階(`parts_inventory`)=部品名・仕入れ品番(`external_code`)・原価・在庫・`show_in_detail`。二階(`parts_inventory_variants`)=社内品番(`part_number`)・定価(`list_price`)・掛率(`markup_rate`)・業販(計算値)・車種(`vehicle_tags`)。汎用=車種空(専用フラグなし・パターン②)。**新カラム不要**(既存スキーマで吸収＝新テーブル/カラム/GRANTなし)。社内品番を本体→バリアントへ、売価`sale_price`→定価`list_price`へ移送し売価欄を新規登録から廃止。旧`internal_code`/`sale_price`列は物理DROPせず残置(ロールバック保険・新経路では未使用)。実装=①新規登録で本体INSERT＋汎用バリアント1件を同時生成する経路を新設 ②編集を標準(上)・車種別(下)の二段表示＋`PriceMarkupGroup`をexport流用 ③受注ピッカー(`items-form.tsx`)を「車種一致を全走査優先→無ければ汎用フォールバック」の二段(汎用を先に拾う事故を別Mapで防止／法人=業販・個人=定価) ④`show_in_detail`チェックを新規UIから視覚的に非表示(要素は残し`checked=true`維持・ロジック不変) ⑤複製も売り方バリアントを複製。移行=マイグレ`20260624000000`(冪等`NOT EXISTS`)。**DB先・コード後**でprod反映＝prodをSQL Editor手動適用(`BEGIN…COMMIT`＋台帳登録)→**汎用5件生成・価格保全・消失ゼロ**を事後SELECT確認(prodは`internal_code`全null=社内品番未運用のため汎用`part_number`は全null・正常)→その後コードpush。本番で部品一覧/新規登録/編集/受注ピッカーを動作確認OK。残課題=社内品番が明細・PDFに流れない(`OrderItem`に品番フィールド無し・PDF未描画／出すなら別タスク)。 ｜ commit `e542de3`(part-form/actions/variants-section/page/parts-inventory-table/items-form/migration)・Vercel自動デプロイ＋prod DB手動移行(汎用5件)＋DECISIONS.md
- **2026-06-25** ｜ 部品編集 バリアントカードの品番ラベル統一（本番反映） ｜ 部品編集画面のバリアントカード（VariantCard／NewVariantCard）の品番ラベルを「品番」→「社内品番（お客様に見せる品番）」に変更（2箇所）。新規登録フォームの「社内品番」と表記を統一し、本体側の「仕入れ品番（社外品番）」と並べて社内/社外を一目で区別できるようにする狙い。中身は元々 `parts_inventory_variants.part_number`（社内品番・二階）で正しく、`name`・保存先・defaultValue・ロジックは未変更＝**表示文言のみ**。DB変更なし。dev で標準/車種別カードのラベル表示を目視確認。build通過・Vercel自動デプロイ ｜ コード（variants-section.tsx）＋DECISIONS.md
- **2026-06-25** ｜ 部品在庫UIの作り直し（本番反映） ｜ 二階建て構造の見せ方を作り直し（データ構造は不変・UIのみ）。①編集の価格UIを「標準/車種別の2セクション→価格カード1リスト」に統合（車種空=全車種共通・案Aで1枚制限・「標準/汎用」の語は非表示）②編集の更新ボタンを画面で1つに統合＝本体フォームと価格エディタ（フォームを持たない `VariantEditorFields`）を同じ `<form>` に同居させ、新アクション `updatePartAndVariants` が本体＋価格をまとめてバリデーション→保存（案A違反や本体不正なら何も保存しない・成功時は一覧へredirect）。旧 `saveVariants`/個別更新ボタンは廃止（`variants-actions.ts` 削除）③一覧改善＝明細(show_in_detail)・定価・発注点の各列を本体行から削除（データ/ロジックは残し状態バッジに集約）、各部品にぶら下がり価格（全車種共通＋車種別の 社内品番・定価・掛率・業販）を表示、並べ替えを↑↓→ドラッグ&ドロップ（**@dnd-kit** 導入／`reorderParts` で `display_order` 保存）。受注ピッカー・PDF・計算は不変。新規登録（本体＋汎用同時生成）も不変。dev実機で編集1リスト・1ボタン保存・案A停止・一覧列/ぶら下がり/D&D・受注出し分けを確認。build通過・Vercel自動デプロイ。残課題=社内品番の明細/PDF流入（別タスク）。カテゴリ分けは保留 ｜ commit（part-form/variants-section/actions/page/parts-inventory-table/edit-page/variants-actions削除/package）＋DECISIONS.md
- **2026-06-25** ｜ 受注詳細 明細カテゴリ内D&D並べ替え＋受注番号の表示切れ修正（本番反映） ｜ **A: 受注明細のカテゴリ内ドラッグ&ドロップ並べ替え**。部品一覧で導入済の **@dnd-kit** を流用。各カテゴリの `ItemTableEditor` が独立した `DndContext`+`SortableContext` を持つため**カテゴリまたぎは不可**（同カテゴリ内のみ）。ドラッグハンドルは行頭の「#バッジ」のみ（`cursor-grab`）＝行内の各 input には listeners を付けず編集と非干渉。行の安定IDに UI専用 `_uid`（モジュールカウンタ採番・`Date.now`/`Math.random` 不使用・`toItem` で詰めない＝**保存非対象**）を導入し、配列 index ではなく `_uid` を sortable id / React key に使用（factory `emptyRow`/`toRow`/`rowFromMenu`/`rowFromPart` で採番）。並び替えは `arrayMove` で `rows` 配列順を更新→ `onChange`→親 `rowsByCat`→既存 `items_json` の組み立て順に乗り、**既存の「内容を保存」ボタン**でそのまま保存（保存フロー新設なし）。リロードは `order.items` 配列順→`splitByCategory` で復元。**B: 受注番号の表示切れ修正**。原因は **UUID前提の名残 `order.id.slice(0, 8)`** で、管理番号が「YY+`MB-`+4桁＝9文字」（例 `26MB-0006`）のため末尾1桁が欠け `26MB-000` になっていた（CSS/overflow は無関係）。slice を撤去し `No. {order.id}` 全桁表示に（**受注詳細ヘッダ**＋**編集ページのパンくず**の2箇所）。念のため `whitespace-nowrap` 付与。顧客/車両ID（`CU0001` 等6文字）は8文字に収まるため `slice(0,8)` のまま放置（影響なし）。**データ構造変更なし**（jsonb に `_uid` は入らない）・計算（`calculateTotals`/`calculateProfit`）と受注ピッカーに影響なし・**PDF は並べ替えた順を反映**（items 配列順で描画＝意図どおり）。build/typecheck/lint 通過。 ｜ commit `c32a775`（orders/[id]/page.tsx・orders/[id]/edit/page.tsx・items-form.tsx）・Vercel自動デプロイ＋DECISIONS.md
- **2026-06-26** ｜ 帳票刷新（本番反映） ｜ 帳票出力を3段で刷新。①4種化＋まとめPDF（納品書/領収書追加・`PdfDocumentType`を4値化・`DOC_LABELS`化・領収書専用`ReceiptDocument`・各type個別`renderToBuffer`→**pdf-lib**でバイナリ結合・API`?types=`複数化＋`?receiptNote=`・受注詳細をチェックボックスのポップアップ`document-output.tsx`化・HTMLプレビューはestimate/invoice据置＝納品/領収はPDFのみ）`d582a6d`②ポップアップに振込期限(`dueDate`)・領収日(`receiptDate`・既定今日)入力追加＋既定チェック全解除`2310707`③振込期限・件名を`PaymentDueModal`からポップアップへ移行（新アクション`updateInvoiceMeta`でPDF出力時に`payment_due_date`/`invoice_subject`を保存・ステータス不変・一覧/入金管理/マイページ/PDFに反映・期限初期値は受注値→無ければ翌月末）＋`PaymentDueModal`廃止（請求済化はモーダルなし即時・`updateInvoiceStatus`は期限/件名引数なしで後方互換）＋請求済化時のアーカイブ確認廃止（アーカイブは受注詳細の既存ボタンで継続）＋件名はモーダル廃止での機能喪失回避でポップアップへ移設＋`payment-due-modal.tsx`は`calculateDefaultDueDate`流用で残置（本体デッドコード）`38f796f`。DBスキーマ変更なし・計算/受注ピッカー不変。各段でtypecheck/build通過・dev実機（PDF実物・結合4ページ・日付反映・ルート配信）確認・Vercel自動デプロイ ｜ commit `d582a6d`/`2310707`/`38f796f`＋DECISIONS.md
- **2026-06-26** ｜ 納品書PDFに請求備考を表示（本番反映） ｜ 備考は既に3カラム（`notes`=社内メモ／`estimate_notes`=見積備考／`invoice_notes`=請求備考）に分離済みだが、納品書(delivery)だけ備考が `null` で出ていなかった。`InvoiceDocument.tsx` の備考表示の三項演算1か所を変更し、`delivery` も `invoice_notes` を参照＝**請求書と同じ備考を納品書にも出す**。`estimate`→`estimate_notes`・`invoice`→`invoice_notes` は不変、`receipt` は別レイアウト `ReceiptDocument`（備考ブロック無し）で従来どおり備考なし。**DBカラム追加・入力欄追加なし**（既存`invoice_notes`を流用）。HTMLプレビュー`printable-document.tsx`は納品書非対応のため変更なし。検証＝コンポーネントの要素ツリーを直接走査し delivery/invoice/estimate が各々正しい備考のみ描画・estimateはinvoice_notesを無視・receiptは備考ブロック構造的に無し、をPASSで確認＋typecheck/build通過 ｜ commit `2a43b57`（lib/pdf-react/InvoiceDocument.tsx）＋DECISIONS.md
- **2026-07-08** ｜ マイページ 見積セクション折りたたみ（本番反映） ｜ 見積と請求で同一 `items` を二重描画していた重複を、`(invoice_status∈{請求済,入金済}) && (work_status=完了)` のときだけ見積セクションをネイティブ `<details>` で折りたたむことで解消（「（参考）お見積り内容 ▼」・デフォルト閉じ・accent枠なし）。**AND条件**の狙いは「請求済だが作業未完了（前払い運用）」で明細が展開画面から消えるのを防ぐこと＝作業完了カードが明細を担う状態のときだけ畳む。折りたたみ時も導入文は保持。`"use client"` を足さずサーバーコンポーネントのまま（`list-none`＋webkitマーカー非表示＋`group-open:rotate-180`）。`load.ts`/`phase.ts`/RPC不変・DB変更なし・`mypage-view.tsx` の `EstimateSection` 1ヶ所のみ。dev検証＝`26MB-0002` を一時的に4状態へ切替し同一URLで目視確認→元（発行済/完了/入金済）へ復元。typecheck/build通過 ｜ commit `26ea874`（mypage-view.tsx）・Vercel自動デプロイ＋DECISIONS.md
- **2026-07-10** ｜ 明細作り直し ｜ 受注明細の作り直しを段階1〜3で本番反映。事前調査で「新設計の約9割は既存実装（種別判定・部品在庫の二階建て価格解決・作業セット）で実現済み・本番データもクリーン（同居行は実質1行）」と判明し、全面作り直しを回避＝手入力整理＋新機能2つで完結・既存データ移行不要。**段階1**=業販/定価バッジ（受注の顧客区分で判定・表示のみ）｜commit `00d942d`。**段階2**=手入力の簡易入力（種別/名前/数量/金額）＋「詳細」展開（原価/定価/業販/行マスター登録・税区分は出さない）・種別はUI専用で保存は従来フィールド｜commit `ebf73c2`。**段階3**=1行まとめ＝【表示結合】（作業行・部品行は別々のまま保持し `parent_uid` でグループ化・表示/PDFのみ1行結合・作業名と部品名を両方表示・作業1+部品1）。計算/在庫/原価利益は無改修（別行のため）・既存明細は parent_uid 無しで無損失・DB変更なし（jsonb内完結）・見積PDF `26MB-0002` で結合行「オーバーホール＋オイルシール 工賃¥10,000/部品代¥1,000=¥11,000」の1行表示と合計反映を確認｜commit `102cd93`。全段階DB変更なし・typecheck/eslint/build通過 ｜ commit `00d942d`/`ebf73c2`/`102cd93`
- （以降追記）

---

## 7. 将来の改善テーマ（アイデア帳・小野寺氏メモ）

> まだ着手しない「いつかやりたい」を流さず残す場所。優先度・実装方針は着手時に改めて決める。

- **【将来】UIの見直し（情報の優先順位）**：ダッシュボード全体をもっとシンプルにしたい。
  特に明細まわりで「品番の主張が強すぎる」ので、**顧客名・車両名を強調**する方向に情報の優先順位を組み替えたい。
  品番は社内管理用（発注・廃番管理）であって、画面で一番目立つべきはお客様・車両という整理。
- **【検討済み・対応不要・2026-06-23】管理番号／品番のテナント間重複対策**：
  - 当初の懸念：管理番号（受注ID・例 `26MB-0002`）がテナント（`user_id`）ごとの採番のため、別テナント間で
    同番が存在しうる（2026-06-22夜 info@ と circuit.dqn に同番）。品番も同根の懸念。
  - **結論＝変更不要**：freee の採番方式を調査した結果、テナント間の番号重複は業界標準でも問題視されていない
    （freee は事業所ごとに独立採番・他事業所との重複は気にしない／防ぐのは同一事業所内の重複のみ）。
    HIIRAGI は既にこの正しい構造（テナントごと独立番号空間・同一テナント内は連番・複合PK `(id, user_id)` で一意）。
    実害は無く、開発時の横断特定は `user_id` で絞れば解決。**番号体系は変更しない**（詳細は §4 2026-06-23）。
  - **将来の発展アイデア（重複対策ではなく利便性向上・今やる話ではない）**：
    ① 書類種別の接頭辞（例 見積=`M-` / 請求=`S-`）で関連書類の突き合わせを容易にする運用。
    ② テナントごとにカスタム採番ルールを設定可能にする（freee のような自由採番）。
    必要になったときに検討する。
- **【一部対応済・2026-06-23／2026-07-08】マイページ表示の検討（何を見せる/見せないか）**：マイページの「作業状況」が明細の
  `work_name` を全件再掲して冗長だった件は、**フェーズAで解決**＝進捗フェーズバーに置換し作業中の明細再掲を廃止
  （§4 2026-06-23参照）。さらに**見積と請求（作業完了カード）の明細が二重に見える件を 2026-07-08 に解消**＝
  請求済/入金済かつ作業完了のとき見積セクションを `<details>` で「（参考）お見積り内容」に折りたたむ（§4 2026-07-08参照）。
  残テーマ：明細をマイページに出すか受注ごと/設定で選べるようにするか／差分表示（見積↔請求の変更点強調）は引き続き将来検討。
- **【将来・要設計】マイページの認証方式と、その上に乗る機能群**：
  - **認証方式の判断**：マイページを「トークンURL方式（ログイン不要）」のまま続けるか、「ログイン方式」に切り替えるか。
    トークン方式＝URLタップだけの手軽さ。ログイン方式＝認証下でPDF出力・了承ボタン等を自然＆セキュアに作れるが
    お客様にログインの手間。**この認証方式の判断とセットで以下を検討する**。
  - **見積書・請求書PDFのダウンロード**：未認証ページからのPDF生成は新しいセキュリティ境界で最難（既存の
    `/api/invoice-pdf/[id]` はセッション認証前提）。ログイン方式なら自然。トークン方式のまま出すなら
    `app/api/mypage-pdf/[token]` 専用ルート（admin client でトークン検証→該当1件のみ取得→既存 `InvoiceDocument`
    再利用→サーバ側でステータス強制）方式で計画済み。
  - **お客様起点の「見積了承」ボタン**：現状の `estimate_status=了承済` は店舗が手で切り替える値で、お客様の了承を
    記録する仕組みは無い。お客様起点で記録するなら `orders.customer_approved_at` 等の列追加が前提＝未認証ページからの
    書き込みになる。ログイン方式なら本人の了承として自然に記録できる。
- **【見送り・実装方法確立済・2026-06-23】発送情報（運送会社・伝票番号）の表示**：今回フェーズBとして実装→dev検証まで
  完了したが、本番には出さない判断で見送り・巻き戻した（§4 2026-06-23・§6参照）。実現方法は確立済み＝orders に
  `shipping_carrier` / `tracking_number` の2列追加（自由テキスト）＋RPC `mypage_get_by_token` 更新＋受注編集UI
  （items-form.tsx）＋マイページ `ShippingSection`（入力があるときだけ表示）。発送する業態の店舗向け。必要になれば再実装できる。
- **【将来】未実装オプションフラグ（line_notify / hp_integration）の扱い**：`subscriptions.options` の3キーのうち、
  実機能があるのは `mypage` のみ。`line_notify`（LINE通知）/ `hp_integration`（HP連携）は型定義・管理画面トグル・ラベルだけ存在し、
  フラグを読んで機能を有効化する処理（entitlement判定）が無い「中身の無いフラグ」と判明（2026-06-22調査）。
  special_freeでも現状は `false` のまま運用。**将来 ①実機能を実装してフラグを活かす／②不要なら型・管理UIから削除して整理する のどちらかを判断**する。
  trueにしても今は何も起きない＝有効化の意味が無く、むしろ紛らわしいので「実機能があるものだけ立てる」運用とした。

---

## 売上集計 /dashboard/sales 再設計（方向1：縦1カラム段階表示）（2026-06-30）

**変更の趣旨**：情報設計とUIのみ刷新。**DBスキーマ・数値の計算ロジックは一切変更なし**（見せ方だけ）。
従来の「サマリー4枚＋2ペイン（業務カテゴリ別／税区分別を常設）」を、上から下へ読む縦1カラムに再構成した。

**事前調査で確認した事実（数値の意味）**
- **値引きは税抜段階**：課税対象から値引きを引いてから消費税を計算（`taxableAfterDiscount = taxableBucket − discountTotal` → ×10%）。各受注も `total = subtotal − discount`（税抜純額）。→ 方向1の前提どおりで、税込段階値引きの例外対応は不要。
- **3つの合計に税の混在なし**：サマリーの「売上＋前受金」／業務カテゴリ別合計／税区分別合計は**すべて同一の税抜純額**（`categorySumTotal − discountTotal`）。**請求合計だけが税込**（＋消費税）。
- **前受金は請求合計の「内側」**：`請求合計(税込) = 売上 + 前受金 + 消費税`。前受金＝「請求済だが作業未完了（work_status≠完了）」の受注の税抜純額。入金済/未入金は別軸（invoice_status による全受注の分割）で、チップ2つの和＝請求合計(税込)。ヒーロー主役の売上(税抜・完了分)とは集合が異なる点に注意。
- **預かり**＝消費税＋車検法定費用（取り分でない pass-through）。なお売上(税抜)・前受金は**車検法定費用を含む**税抜純額である。

**新レイアウト（上→下）**
1. 月ヘッダー（前月／翌月ナビ。既存流用）
2. ヒーロー：主役「今月の売上（税抜）」を最大表示。直下に 入金済（緑）／未入金（赤・支払い管理へリンク）／前受金 のチップ。最下段に小さく「預かり：消費税・車検法定費用（取り分ではない）｜請求合計（税込）」。**サマリーカード4枚は廃止**。
3. 売上の内訳（業務別）：業務カテゴリ別の割合バー＋「小計（税抜）→ 値引き ▲ → 売上（税抜）」の段階表示で、値引きが税抜段階にあることを視覚化。
4. 税区分別：常設パネルをやめ、**デフォルト閉じのアコーディオン**に格下げ（client component `sales-interactive.tsx` の `Collapsible`）。
5. 受注明細：直近8件＋「今月の全件を見る →」で同カード内に全件展開（月スコープの全件専用ページは存在しないため、既存テーブルをカード内に残す方針）。

**個別判断**
- **前受金**：意味は明確（請求済・作業未完了の税抜純額／請求合計の内側）なので、ヒーローの入金状況チップ群に「前受金（作業未完了・税抜）」として控えめに配置した。
- **利益（原価後）**：`items` jsonb に原価フィールド（labor_cost_price / parts_cost_price 等）があり `calculateProfit` で**構造上は算出可能**。経営者向けのデフォルト閉じトグルとして追加したが、**原価合計 > 0 のときのみ表示**する。理由：dev は全期間で原価入力が0件で、無条件表示だと粗利率100%というミスリードになるため。原価が入力され次第トグルが出現する。原価・粗利は社内ダッシュボード限定で、PDF／マイページへは配線しない（従来どおり）。

**制約の遵守**：DBスキーマ・数値ロジック無変更／マルチテナント（user_id スコープ）維持／原価・利益は社内のみ・PDF非流出／レスポンシブ（max-w-3xl 縦1カラム、チップは flex-wrap で縦折り返し）。

**残課題（TODO）**
- 税区分別アコーディオン内に将来CSVエクスポートを置く想定だが、現状エクスポート機能自体が未実装のため今回は見送り（新機能追加はスコープ外）。実装時はこのアコーディオン内に配置する。

---

## 売上集計 /dashboard/sales：課税／非課税の分離表示（2026-06-30）

**変更の趣旨**：表示・情報設計のみ。**DBスキーマ・数値ロジックは無変更**（見せ方だけ）。
「売上に車検法定費用が混ざって見える」問題を、表示段階での課税／非課税分離で解消した。

**ケース判定 → ケースA**
- `salesTotal`/`advanceTotal`（従来の売上・前受金）は各受注 `total = calculateTotals().subtotal − discount` を合算。
  `totals.subtotal = normalSub + shakenTaxableSub + shakenTaxFreeSub` のため**車検法定費用（非課税）を含む**＝ケースA。
- ただし集計ループは行ごとの税区分フラグ（`tax_category === 'shaken_non_tax'`／旧 `tax_free`）で
  `taxableBucket`（課税対象＝整備＋車検整備）と `shakenNonTaxBucket`（車検法定費用）を**既に独立算出**済み。
  → 数値ロジックを一切変えず、**表示の参照先を切り替えるだけ**で分離可能。

**表示側でどう分離したか**
- 集計ループに「カテゴリ小計を課税／非課税で分けて持つ」2マップ（`taxableSubByCat`/`nonTaxSubByCat`）を追加。
  既存の税区分フラグでバケット分けするだけで、合計値（taxableBucket / shakenNonTaxBucket / discountTotal /
  consumptionTax / totalWithTax）はすべて従来と同一。`buildCategoryRows()` ヘルパで両者を表示行に整形。
- **ヒーロー主役**：`salesTotal`（法定費用込み・完了分）→ **`taxableAfterDiscount`（課税対象・税抜・値引き後）** に変更。
  ラベルも「今月の売上（税抜・課税対象）」に。これで主役数字が課税対象のみを指すことを保証。
- **内訳カードを課税／非課税の3ブロック構成に再編**（従来の「業務別1段＋税区分別アコーディオン」を統合）：
  1. 〔課税 ― あなたの売上〕割合バー（整備／車検整備）→ 小計（税抜）→ 値引き ▲ → 課税対象（税抜）＝売上 → 消費税（10%）
  2. 〔非課税 ― 預かり・立替〕車検法定費用＋「消費税はかからず通過／売上に含めない」注記
  3. 〔請求合計（税込）〕＝ 課税分（税込）＋ 非課税　を最下段に強調
- **税区分別アコーディオンは廃止**（課税／非課税分離が内訳カード本体に昇格し内容が重複するため）。
- **ヒーロー小書き**：「預かり（取り分ではない）：消費税＋車検法定費用」は維持。請求合計は内訳カード下段が主担当になったため小書きからは外した。

**金額0の月（現状＝法定費用0）への配慮**：非課税ブロックは `shakenNonTaxBucket > 0` のときのみ詳細表示し、
0なら「非課税（車検法定費用）：今月はなし」の控えめ1行に切替（レイアウト不変）。dev実データ（2026-05は課税のみ1件）で破綻しないことを確認。

**不変条件の確認**：`totalWithTax`（請求合計税込）は従来式 `salesTotal + advanceTotal + consumptionTax` のまま。
表示の `課税分（税込）+ 非課税 = (taxableAfterDiscount + consumptionTax) + shakenNonTaxBucket` は代数的に同値（再グルーピングのみ）。

---

## 売上集計 /dashboard/sales：前受金を「足し算の項」から外す（2026-06-30）

**変更の趣旨**：表示・情報設計のみ。**DBスキーマ・数値ロジック無変更**（再グルーピングと表記のみ）。
前受金を「売上に足す独立項」に見せるのをやめ、画面の足し算を `課税対象 + 消費税 + 非課税 = 請求合計` の一本に統一。

**世界X/Y判定 → 世界X（前受金＝内数）**
- `salesTotal + advanceTotal = 全受注の税抜純額 = taxableAfterDiscount + shakenNonTaxBucket`（完了/未完了で分割しただけ）。
- よって従来式 `請求合計 = salesTotal + advanceTotal + 消費税` は `(課税対象 + 非課税) + 消費税 = 課税分(税込) + 非課税 = 請求合計` と同値で、**前受金を別途足さずに成立**。
- → `advanceTotal` は「売上(課税対象)＋非課税」の税抜純額の**内数**（未完了分のスライス）。外側の独立項ではない＝**世界X**。
- 注意：advanceTotal は法定費用も含む税抜純額なので、課税対象headline“単独”の内数ではなく「売上＋非課税（税抜計）」の内数。注記文言はその範囲に合わせた。

**前受金の最終的な置き方**
- ヒーローの**前受金チップを廃止**（入金済/未入金と同じ足し算の仲間に見えないように）。
- 代わりにヒーロー下部へ**内数のタイミング注記**を1行追加：
  「うち作業未完了分（前受金）¥Y（税抜・N件）— 売上＋非課税の内数。作業完了時に売上へ振替され、請求合計に含みます。」
  チップ背景なしの控えめテキストにして“項”に見えないようにした。
- なお前受金は work_status（完了/未完了）による会計上の分類であり**入金の有無とは無関係**なので、「前受済／回収済」等の入金を示唆する語は使っていない。
- **入金済/未入金チップは維持**（請求合計(税込)を回収状況で分割する2項。コメントも「回収状況チップ」に変更）。
- 内訳カード最下段は従来どおり `課税分(税込) + 非課税 = 請求合計(税込)` の一本。
- **前受金0の月は注記を非表示**（`advanceCount > 0` ガード）。レイアウト不変。

**不変条件**：`請求合計(税込)=totalWithTax` は従来式のまま1円も変更なし。


---

## 【2026-07-06 夜】作業メニュー／作業セット強化 一連（①〜④）

この夜に作業メニュー・作業セット周りを4本立てで実装（各詳細は直下の節）。それぞれ別ブランチ→main へ ff マージ＆push。
- **① 作業メニュー一覧 D&D 並べ替え**（DB変更なし）— 直下の節。
- **② 作業セットに「部品」を含める＝`work_menu_set_parts` 新設**（DB変更あり・**prod 適用済**）— 下記の節。
- **③ 受注明細から部品もまとめてセット化**（DB変更なし。②のテーブルを受け皿に流用）— 下記の節。
- **④ 作業セット一覧に部品を汎用定価で「参考価格」表示**（DB変更なし・表示のみ）— 下記の節。
DB変更は②のみ。②を prod 適用してから③④のコードを push（DB先・コード後を厳守）。

---

## 作業メニュー一覧：↑↓ボタン → ドラッグ&ドロップ並べ替え（2026-07-06）

**変更の趣旨**：UIのみ。**DBスキーマ無変更**（既存の `work_menu_items.display_order` をそのまま使用）。
部品一覧(`parts-inventory-table.tsx`)で実績のある @dnd-kit 実装を作業メニュー一覧へ流用し、並べ替えUXを統一。

**実装内容**
- `work-menus-table.tsx` を @dnd-kit 化：`DndContext` + `SortableContext` + `useSortable`、`arrayMove` → 楽観的更新(`setItems`) → `reorderWorkMenus` → `router.refresh()`。部品一覧と同じパターン。
- 各メニュー行を 1 `<tbody>`（本体1行）にして `<tbody>` 単位でソート。ドラッグハンドルは ⠿。
- サーバーアクション `moveWorkMenu`（隣接スワップ）を**廃止し** `reorderWorkMenus(orderedIds)` に一本化。渡されたID配列順に `display_order` を 0..n-1 で振り直す（`reorderParts` と同一方式）。
- **フィルタ/検索/非表示表示中はD&D無効**（`dndEnabled = !isFiltering && !includeDeleted`、保存中`pending`も無効）。フィルタ時は従来の `filtered` を表示、通常時のみローカル `items` を表示。

**既存挙動への影響なし**
- 検索・カテゴリフィルタ・編集・複製・削除（使用回数確認モーダル/soft・hard）・非表示/復元は不変。
- **新規登録が最上部に来る挙動を維持**：`insertWorkMenuCore` は `display_order` 最小-1 採番。reorder後は 0..n-1 になるため、新規は -1 で先頭に入り整合。
- `router.refresh()` でリロード後も並び順保持（`display_order` 昇順取得）。


---

## 作業セットに「部品」を含められるように（案2：別テーブル新設）（2026-07-06）

**趣旨**：作業セットは従来「作業メニューのみ」だったが、部品も含められるようにする。セットを受注で展開すると、メニューと部品の両方が明細に追加される。部品の価格は展開時にその受注の車種で解決（既存の二階建て価格解決を流用）。

**設計判断：案2（別テーブル新設）**
- 新テーブル `work_menu_set_parts`（id, set_id→work_menu_sets CASCADE, part_id→parts_inventory RESTRICT, quantity, position, created_at）。
- 既存のメニュー中間テーブル `work_menu_set_items` は一切変更せず、メニュー経路・メニューのみセットを壊さない。
- 部品は **part_id ＋ quantity ＋ position のみ** 保持。価格・variant は持たない（受注展開時に解決）。
- RLS は `work_menu_set_items` に倣い、親 `work_menu_sets` の所有者のみ（EXISTS 判定）。DML GRANT を authenticated/service_role に明示付与（既存は default privileges 依存だが prod 設定に依存せず 42501 を確実回避）。

**価格解決の考え方（二階建て流用）**
- セットは part_id と quantity だけ持ち、受注展開時にその受注の車両で価格を解決する（メニューが展開時に価格算出されるのと同じ思想）。
- 受注の PartPickerModal と同じ二段構え（車種一致タグ→無ければ標準/汎用）を items-form のフォームスコープに `effectiveVariantByPart` として再実装し、`rowFromPart` に渡す。法人=業販(markup_rate)、個人=定価。quantity をセットの値で上書き。

**保存（work-menu-sets/actions.ts）**
- SetPayload に parts を追加。create/update/duplicate を拡張し、`work_menu_set_parts` へ並行保存（update は menu と同じく全削除→再挿入。部品は独立テーブルなので menu と干渉しない）。
- バリデーション緩和：従来「メニュー1件以上必須」→「メニューまたは部品が合計1件以上」。メニューのみ/部品のみ/両方すべて可。

**UI**
- セット登録/編集フォームに「含まれる部品」セクション追加（PartPicker で選択・数量入力・並べ替え・削除）。new/edit ページで allParts(show_in_detail=true のアクティブ部品)・initialParts を読み込み。
- 受注 SetPickerModal のプレビューに部品を表示。確認ボタンはメニュー0でも部品があれば有効。

**DB反映順（厳守）**：dev 適用→prod は SQL Editor で手動適用→**その後** コード push（コード先行 push はしない。本番コードが未作成テーブルを参照して壊れるのを防ぐ）。マイグレーション: `supabase/migrations/20260706000000_create_work_menu_set_parts.sql`（prod 手動適用用 SQL: `supabase/prod-apply/20260706000000_create_work_menu_set_parts.PROD.sql`）。
- **prod 適用済み（2026-07-06 確認）**：事後確認で col_count=6 / policy_count=4 / rls_enabled=true / GRANT(authenticated・service_role の SELECT/INSERT/UPDATE/DELETE) を確認。既存データは不変（新テーブル追加のみ）。適用完了後にコードを main へ push した。

**既存への無影響**：メニューのみセット（parts 空配列）は従来どおり展開。部品行は手動「部品在庫から追加」と同じ ItemRow 形状（linked_part_id 付き）なので calculateTotals / PDF / 受注ピッカーに影響なし。`work_menu_set_items` は不変。


---

## 受注明細からの作業セット登録で部品もまとめてセット化（2026-07-06）

**趣旨**：受注詳細の「📦 作業セットとして保存」（saveOrderAsSet）は従来メニュー行のみをセット化していた。明細に在庫リンク済みの部品行があれば、それも `work_menu_set_parts` に登録し、メニュー＋部品の両方をセット化する。

**調査で判明した現状（重要）**
- `saveOrderAsSet`（orders/actions.ts）は `order.items` を **work_name 非空でフィルタ**してから処理しており、部品行（work_name 空）は**完全に捨てられていた**。よって部品はセットに一切入らなかった。
- 明細行の種別判別: メニュー行=work_name 非空／在庫リンク済み部品行=work_name 空 かつ linked_part_id あり（rowFromPart 由来）。

**DB変更**：**不要**。今夜作成済みの `work_menu_set_parts`（part_id＋quantity＋position）をそのまま受け皿に使用。新規カラム等なし。

**実装**
- 明細を menu 行（従来どおりメニューマスター作成/再利用→work_menu_set_items）と part 行に分離。
- part 行から part_id＋quantity を取り出し `work_menu_set_parts` に position 順で保存。**価格・variant は保存しない**（今夜の設計＝展開時に受注の車種で解決）。
- 所有 parts_inventory のみ受理（FK保護＋RLS補助）。存在しない部品行は静かにスキップ。
- バリデーション緩和：「メニューまたは部品が1件以上」。メニューのみ/部品のみ/混在すべて可。部品のみのときは work_menu_set_items 挿入をスキップ。
- エラー時ロールバック：set 削除（set_items/set_parts は CASCADE 連鎖）＋この実行で作成した menu を削除。
- 結果型に partCount 追加。SaveAsSetButton の成功メッセージに「部品 N 件を登録」を表示。page.tsx の itemsCount も部品行を含めてカウント。

**既存への無影響**
- メニューのみ明細のセット化は従来どおり（part 行が無ければ partCount=0 で従来と同一挙動）。
- 受注の計算・PDFは `order.items` を読むだけで saveOrderAsSet は書き換えない → 影響なし。
- work_menu_set_items 経路・型は不変。

**判断した点**：在庫リンクの無い手入力部品名（linked_part_id 無し）は part_id が無く受け皿に載らないためセット化対象外（スキップ）。同一 part_id が複数行あってもメニュー行と同じく 1:1 でそのまま保存（重複マージしない）。


---

## 作業セット一覧で部品を汎用価格で参考表示（表示のみ・金額固定なし）（2026-07-06）

**趣旨**：作業セット一覧（work-menu-sets）はメニューしか表示・集計しておらず、`work_menu_set_parts` に入っている部品が出なかった。部品を「汎用価格（車種指定なしの標準価格）での参考金額」として表示する。金額は固定保存せず、表示時に算出。受注展開の車種別解決は一切変更しない。

**DB変更**：なし。`work_menu_set_parts` は part_id＋quantity のまま。表示側だけの対応。

**参考価格の基準（判断）**：**汎用バリアント（vehicle_tags 空）の定価 `list_price`** を採用。無ければ部品の `sale_price`、それも無ければ「—」。
- 理由：セット一覧は特定受注（顧客）に紐づかず、業販掛け率は顧客別なので一貫適用できない。定価は普遍的なカタログ価格で、`rowFromPart` の個人向け（掛け率なし）＝「汎用の定価」と同基準。
- 汎用 variant の選び方は受注展開 `effectiveByPart` の汎用側（generalByPart）と同一（vehicle_tags 空・display_order 先頭の1件）。

**「参考」の明示**：部品セクションに「参考価格」バッジ＋注記「※ 部品は汎用価格（車種指定なし）の目安です。受注では車両に合わせた車種別価格で計算されます。」。ヘッダ合計も「部品(参考) N件 ¥○○」と表記し、確定金額と誤解させない。

**合計表示の形**：ヘッダを「メニュー N件 ¥42,100 ／ 部品(参考) M件 ¥○○」に変更（部品ゼロなら部品部分は非表示＝従来と同じ）。メニュー合計と部品参考合計は分離表示（合算しない）。

**実装**：page.tsx で work_menu_set_parts・parts_inventory(id,name,sale_price)・parts_inventory_variants を読み、part ごとに汎用 variant→参考単価を解決して rows.parts に載せる。work-menu-sets-list.tsx に部品セクション＋注記を追加。汎用価格が無い部品は行に「—」。

**受注展開への無影響**：items-form / saveOrderAsSet / effectiveByPart は不変。今回は一覧表示コンポーネントとその data 取得のみ変更。メニューのみセットは従来どおり（parts 空なら部品セクション非表示）。

**判断した点**：削除済み部品名も出せるよう parts_inventory は deleted_at で絞らず取得（見つからなければ「（削除された部品）」）。参考単価が不明な部品行は合計から除外（0扱い）し行は「—」表示。


---

## Phase 1：ダッシュボードのスマホ骨格対応（サイドバーのドロワー化）（2026-07-19）

**背景**：スマホ表示の棚卸しで判明した根本原因は「サイドバー232px固定・ハンバーガー無し・globals.css にレスポンシブ @media が印刷用しか無い」こと。375px端末でダークなサイドバーが画面の約62%を占有し、全ダッシュボード本文が潰れていた。個別ページのテーブル・明細フォームは Phase 2以降とし、今回は**骨格のみ**を対応。

**採用した境界**：**md（768px）**。`@media (max-width: 767px)` を「アプリ初のレスポンシブ指定」として追加。既存の印刷用 @media（globals.css）は無改修。

**絶対条件＝PCの見た目を1pxも変えない**：新規CSSはすべて `@media (max-width: 767px)` 配下、または mobile専用要素の `display:none` 基底ルールに限定。`.wos-navbtn` / `.wos-overlay` は既定 `display:none` で md以上は不可視。`px-8` は `px-4 sm:px-8` 化（sm=640px で px-8 に戻るため md以上は不変）。**新規 @media ルールは @layer components の外（非レイヤー）に置き**、レイヤー内の `.wos-*` 基底より優先させて md未満のみ上書きが効くようにした。

**実装内容**：
- **サイドバーのドロワー化**（`app/dashboard/sidebar.tsx` / `globals.css`）：md未満で `.wos-sidebar` を `position:fixed` + `translateX(-100%)`（画面外）にし、`.open` で左からスライド表示（本文を押し出さず上に重ねる）。`sidebar.tsx` は既に client component のため `useState` で開閉を保持。ハンバーガーボタン（`.wos-navbtn`・44px四方・`aria-label`/`aria-expanded`/`aria-controls`）とオーバーレイ（`.wos-overlay`・タップで閉じる）を追加。**ナビリンク・ブランドリンクのタップで自動的に閉じる**（`onClick={close}`）。開閉アイコンはハンバーガー↔×で切替。
- **固定ボタンのクリアランス**：`app/dashboard/layout.tsx` の `<main>` に `wos-dash-main` を付与し、md未満で `padding-top:56px`（固定ボタンに本文が潜り込まないように）。
- **本文パディングの狭幅対応**：ダッシュボード配下の**独立 `px-8` を一括で `px-4 sm:px-8` に置換（38ファイル・48箇所）**。`sm:px-8` 等の既存プレフィックス付きは非対象。
- **ページヘッダーの狭幅対応**：`.wos-pagehead`（`flex justify-between` 固定）を md未満で `flex-direction:column` + `align-items:flex-start` + `padding:16px 16px` にし、タイトル群と操作ボタン群を縦積み化（`.wos-actions` は `flex-wrap:wrap`）。

**今回確定した方針**：**現場スマホは「見る＋軽い更新」までと割り切る。明細の入力・並べ替えはPC作業とする。**
- **parts-inventory / work-menus の並べ替えD&D（@dnd-kit）はスマホ非対応（PC作業）を既知事項として確定**。両者とも `PointerSensor + KeyboardSensor` のみで `TouchSensor` 無し・`touch-action` 指定無し。閲覧・検索・編集はスマホ可、並べ替えのみPC。

**検証**：`tsc --noEmit` / `eslint`（sidebar・layout）/ `next build` いずれもクリーン（exit 0）。実機/レスポンシブの目視（375 / 768 / PC）は未自動化（ブラウザ自動化ツール未導入＋ダッシュボードは認証セッション必須のため）。PC不変はCSS構造上（全上書きが max-width:767px か display:none 配下）で担保。

**Phase 2以降の残件**：明細フォームのスマホ縦積み・タップ標的44px化・D&Dのスマホ↑↓代替、archive の `overflow-hidden` 解除、parts-inventory カテゴリツリー折りたたみ。**PDFプレビューの狭幅溢れは対応不要と判断**（実出力はサーバー生成PDF/印刷で、画面プレビューは参考用途・事務所PC前提）。


---

## Phase 2：受注詳細をスマホで読める状態にする（2026-07-19）

**背景**：Phase 1 でサイドバーは解消済み。受注詳細 `/dashboard/orders/[id]`（`page.tsx`→`OrderItemsSection`→`ItemsForm` のインライン編集）の**明細が狭幅で固定px6列に詰められ読めない**問題を解消。**閲覧できること**が目的で、スマホ入力最適化・D&Dの↑↓代替は対象外（現場スマホは「見る＋軽い更新」まで＝確定方針を踏襲）。境界は Phase 1 と同じ **md(768px)**。

**確定方針の踏襲**：DBスキーマ・数値ロジック・`show_in_detail` は無改修（表示のみ）。原価（`labor_cost_price`/`parts_cost_price`）・定価・間接材料は編集UIの「詳細」パネル内に留まり、顧客向け出力（printable-document / mypage / invoice-pdf）には一切出さない。作業後に grep で顧客向け出力に cost/margin が無いこと・`show_in_detail` 参照数が不変（17）であることを確認済み。

**実装内容**：
- **明細行の縦積み（本丸）**：結合行(1581行)・単独行(1855行)の grid コンテナに `wos-item-row` を付与し、`globals.css` の既存 `@media (max-width: 767px)`（Phase 1 で追加した非レイヤーのブロック）に `.wos-item-row { grid-template-columns: 1fr; }` を追加。md未満は1列縦積み（ラベル付き input が全幅で読める）、md以上は Tailwind の `grid-cols-[...]` / `sm:grid-cols-[...]` がそのまま効き**PC不変**。非レイヤーゆえ 640–767px の `sm:grid-cols` も上書きでき、狙いどおり md 境界で切り替わる。cellInputClass は元々 `w-full` なので追加変更不要。
- **タップ標的44px化**（md未満のみ・md以上は現状維持）：明細の行削除「×」を `h-9 w-9` → `h-11 w-11 md:h-9 md:w-9`（結合・単独の2箇所）。「まとめる」チェックボックスは見た目14pxのままラベルに `min-h-11 md:min-h-0` を付与しタップ領域を44px確保。`StatusDropdown`（共有コンポーネント）のトリガー・メニュー項目に `min-h-11 md:min-h-0`（ステータス更新は現場の軽い更新に該当するため確実に押せるように）。**ドラッグハンドルは対象外**（スマホでは使わない前提）。
- **受注番号の折り返し**（`page.tsx:112`）：`text-2xl whitespace-nowrap` → `text-xl md:text-2xl md:whitespace-nowrap`（md未満は縮小＋折返し可、md以上は不変）。
- **archive の情報欠け解消**（`archive-table.tsx`）：7列テーブルの `overflow-hidden rounded-lg` 外枠はそのままに、内側へ `overflow-x-auto` のラッパを追加し table を `w-full min-w-[720px] md:min-w-0` に。md未満のみ横スクロール可、md以上は `min-w-0` で従来どおり `w-full` に収まり**見た目不変**（角丸・境界も保持）。

**検証**：`tsc --noEmit` / `eslint`（items-form・page・archive-table・status-dropdown）/ `next build` いずれもクリーン（exit 0）。顧客向け出力への原価・間接材料の混入なし（grep 確認済み）。実機/レスポンシブの目視（375 / PC）は未自動化（ブラウザ自動化ツール未導入＋認証セッション必須のため）。PC不変はCSS構造上（全上書きが `max-width:767px` か `md:` プレフィックス配下）で担保。

**残件**：
- **payments の `min-w-[760px]`**：横スクロールで読めるため後回し（対応せず）。
- **parts-inventory カテゴリツリー折りたたみ**：サイドバー解消（Phase 1）で致命→中に格下がり。未対応。
- **明細D&Dの↑↓代替**：PC作業と割り切り済み・**実施しない**。
