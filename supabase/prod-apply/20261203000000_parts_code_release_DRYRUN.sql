-- ============================================================
-- 社内品番の空き番号化（20261203000000）本番前テスト（DRY RUN）。Supabase SQL Editor で実行。
--   全体を BEGIN; … で囲み、最後に RAISE EXCEPTION で結果を出す＝COMMIT は書かないので何も永続しない。
--   先頭で 20261203000000 の本体（インデックス差し替え＋ app_category_renumber）をトランザクション内に適用する。
--   SET LOCAL ROLE authenticated ＋ request.jwt.claims（sub=テナント）でアプリと同じ権限・RLS で動かす。
--   テストデータは名前が「ZZテスト」で始まるものだけ。既存の本物データには一切触れない。
--   最後に項目ごとの PASS/FAIL 表を出す。
--
--   ※ COMMIT は書かない。必ず取り消しで終わる（結果表示用の RAISE EXCEPTION が最後の文）。
--   ※ 実行後、念のため 20261203000000_parts_code_release_DRYRUN_check.sql で残存0を確認する。
-- ============================================================

BEGIN;

-- ============================================================
-- (A) 本体の適用（migration 20261203000000 と同一・取り消しで消える）
-- ============================================================
DROP INDEX IF EXISTS public.parts_inventory_user_internal_code_uniq;

CREATE UNIQUE INDEX IF NOT EXISTS parts_inventory_user_internal_code_active_uniq
  ON public.parts_inventory (user_id, internal_code)
  WHERE internal_code IS NOT NULL AND deleted_at IS NULL;

CREATE OR REPLACE FUNCTION public.app_category_renumber()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $fn$
DECLARE
  r record;
  v_code text;
BEGIN
  FOR r IN
    WITH RECURSIVE sub AS (
      SELECT id FROM public.part_categories WHERE id = NEW.id AND user_id = NEW.user_id
      UNION ALL
      SELECT c.id FROM public.part_categories c
        JOIN sub s ON c.parent_id = s.id AND c.user_id = NEW.user_id
    )
    SELECT p.id, p.category_id, p.internal_code
      FROM public.parts_inventory p
      WHERE p.user_id = NEW.user_id
        AND p.category_id IN (SELECT id FROM sub)
        AND p.deleted_at IS NULL
  LOOP
    v_code := public.app_compute_internal_code(NEW.user_id, r.category_id, r.internal_code);
    IF v_code IS DISTINCT FROM r.internal_code THEN
      UPDATE public.parts_inventory SET internal_code = v_code
        WHERE id = r.id AND user_id = NEW.user_id;
    END IF;
  END LOOP;
  RETURN NULL;
END;
$fn$;

-- ============================================================
-- (B) 結果テーブル（postgres ロールで作り、authenticated に権限付与）
-- ============================================================
CREATE TEMP TABLE _r (ord int, item text, pass boolean, detail text) ON COMMIT DROP;
GRANT ALL ON _r TO authenticated;

-- ============================================================
-- (C) アプリと同じ権限・RLS に切り替え（テナント ef2412c7…）
-- ============================================================
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'ef2412c7-7f41-4892-9cf1-f9549b057528', true);
SELECT set_config('request.jwt.claims', '{"sub":"ef2412c7-7f41-4892-9cf1-f9549b057528","role":"authenticated"}', true);

-- ============================================================
-- (D) テストデータ作成＋各シナリオ実行（1つの DO ブロック・authenticated 権限）
--   前提のカテゴリ: 大「ZZテスト大」(記号 ZZT1) → 中「ZZテスト中」(記号 ZZT2) ＝ 記号組 ZZT1-ZZT2
--   部品: A(001) / B(002→削除) / C(003→手入力で002に) / D(004→削除) / E(シート反映で004) / F(自動)
-- ============================================================
DO $test$
DECLARE
  v_uid    uuid := auth.uid();
  v_c1     uuid;
  v_c2     uuid;
  v_pA     uuid; v_pB uuid; v_pC uuid; v_pD uuid; v_pE uuid; v_pF uuid;
  v_codeA  text; v_codeB text; v_codeC text; v_codeD text; v_codeE text; v_codeF text;
  v_prefix text := 'ZZT1-ZZT2';
  v_seq_before integer;
  v_tmp    text;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;

  -- ---- 前提データ ----
  INSERT INTO public.part_categories (user_id, parent_id, name, level, sort_order, code)
    VALUES (v_uid, NULL, 'ZZテスト大', 1, 9000, 'ZZT1') RETURNING id INTO v_c1;
  INSERT INTO public.part_categories (user_id, parent_id, name, level, sort_order, code)
    VALUES (v_uid, v_c1, 'ZZテスト中', 2, 9000, 'ZZT2') RETURNING id INTO v_c2;

  INSERT INTO public.parts_inventory (user_id, name, display_name, category_id)
    VALUES (v_uid, 'ZZテストA', 'ZZテストA', v_c2) RETURNING id, internal_code INTO v_pA, v_codeA;
  INSERT INTO public.parts_inventory (user_id, name, display_name, category_id)
    VALUES (v_uid, 'ZZテストB', 'ZZテストB', v_c2) RETURNING id, internal_code INTO v_pB, v_codeB;

  INSERT INTO _r VALUES (1, '前提 自動採番が記号組の連番で振られる',
    v_codeA = v_prefix || '-001' AND v_codeB = v_prefix || '-002',
    format('A=%s / B=%s（期待 %s-001 / %s-002）', v_codeA, v_codeB, v_prefix, v_prefix));

  -- B をソフトデリート（＝番号 002 が空き番号になるはず）
  UPDATE public.parts_inventory SET deleted_at = now() WHERE id = v_pB AND user_id = v_uid;

  INSERT INTO public.parts_inventory (user_id, name, display_name, category_id)
    VALUES (v_uid, 'ZZテストC', 'ZZテストC', v_c2) RETURNING id, internal_code INTO v_pC, v_codeC;

  -- ---- a. 削除済み部品の番号を手入力で別の部品に付けられる（アプリ部品フォームと同じ手順） ----
  BEGIN
    UPDATE public.parts_inventory SET internal_code = v_codeB WHERE id = v_pC AND user_id = v_uid;
    PERFORM public.app_advance_part_counter(v_uid, v_codeB);
    SELECT internal_code INTO v_codeC FROM public.parts_inventory WHERE id = v_pC AND user_id = v_uid;
    INSERT INTO _r VALUES (2, 'a 削除済み部品の番号を手入力で再利用できる',
      v_codeC = v_codeB, format('C の社内品番=%s（期待 %s）', v_codeC, v_codeB));
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO _r VALUES (2, 'a 削除済み部品の番号を手入力で再利用できる', false, '予期しないエラー: ' || SQLERRM);
  END;

  -- ---- b. 有効部品同士の重複は今までどおりエラー（テナント内一意は維持） ----
  BEGIN
    UPDATE public.parts_inventory SET internal_code = v_codeA WHERE id = v_pC AND user_id = v_uid;
    INSERT INTO _r VALUES (3, 'b 有効部品同士の重複はエラー', false, '例外が出ませんでした（期待：一意制約エラー）');
  EXCEPTION WHEN unique_violation THEN
    INSERT INTO _r VALUES (3, 'b 有効部品同士の重複はエラー', true, '期待どおりエラー: ' || SQLERRM);
  WHEN OTHERS THEN
    INSERT INTO _r VALUES (3, 'b 有効部品同士の重複はエラー', false, '別種のエラー: ' || SQLERRM);
  END;

  -- D を作って削除（シート反映テスト用の空き番号 004 を作る）
  INSERT INTO public.parts_inventory (user_id, name, display_name, category_id)
    VALUES (v_uid, 'ZZテストD', 'ZZテストD', v_c2) RETURNING id, internal_code INTO v_pD, v_codeD;
  INSERT INTO _r VALUES (4, '前提 D は 004（a のカウンタ巻き戻しが無い＝続き番号）',
    v_codeD = v_prefix || '-004', format('D=%s（期待 %s-004）', v_codeD, v_prefix));
  UPDATE public.parts_inventory SET deleted_at = now() WHERE id = v_pD AND user_id = v_uid;

  -- ---- c. シートから反映（commit_sheet_import の new_parts）で削除済み番号を使える ----
  BEGIN
    PERFORM public.commit_sheet_import(jsonb_build_object(
      'new_parts', jsonb_build_array(jsonb_build_object(
        'part', jsonb_build_object('name', 'ZZテストE', 'display_name', 'ZZテストE', 'category_id', v_c2::text),
        'internal_code', v_codeD,
        'variants', jsonb_build_array(jsonb_build_object('part_number', 'ZZ-E-GEN', 'vehicle_tags', jsonb_build_array()))
      ))));
    SELECT id, internal_code INTO v_pE, v_codeE
      FROM public.parts_inventory WHERE user_id = v_uid AND name = 'ZZテストE' AND deleted_at IS NULL;
    INSERT INTO _r VALUES (5, 'c シートから反映(commit_sheet_import)で削除済み番号を使える',
      v_codeE = v_codeD, format('E の社内品番=%s（期待 %s）', v_codeE, v_codeD));
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO _r VALUES (5, 'c シートから反映(commit_sheet_import)で削除済み番号を使える', false, '予期しないエラー: ' || SQLERRM);
  END;

  -- ---- d. 自動採番は空き番号を穴埋めせず、カウンタの続きから振る（巻き戻さない） ----
  SELECT next_seq INTO v_seq_before FROM public.parts_code_counters WHERE user_id = v_uid AND prefix = v_prefix;
  INSERT INTO public.parts_inventory (user_id, name, display_name, category_id)
    VALUES (v_uid, 'ZZテストF', 'ZZテストF', v_c2) RETURNING id, internal_code INTO v_pF, v_codeF;
  INSERT INTO _r VALUES (6, 'd 自動採番はカウンタ続き（空き番号を穴埋めしない）',
    v_codeF = v_prefix || '-' || lpad((v_seq_before + 1)::text, 3, '0'),
    format('カウンタ %s → F=%s（期待 %s-%s / 空き番号 %s-002・%s-004 は使わない）',
           v_seq_before, v_codeF, v_prefix, lpad((v_seq_before + 1)::text, 3, '0'), v_prefix, v_prefix));

  -- ---- e. 復元で番号が使用中の部品とかぶると DB は一意制約エラー（アプリ側で空にして復元する前提） ----
  BEGIN
    UPDATE public.parts_inventory SET deleted_at = NULL WHERE id = v_pB AND user_id = v_uid;
    INSERT INTO _r VALUES (7, 'e 復元で番号が衝突→一意制約エラー（アプリで空にして復元する前提）',
      false, '例外が出ませんでした（期待：一意制約エラー）');
  EXCEPTION WHEN unique_violation THEN
    INSERT INTO _r VALUES (7, 'e 復元で番号が衝突→一意制約エラー（アプリで空にして復元する前提）',
      true, '期待どおりエラー: ' || SQLERRM);
  WHEN OTHERS THEN
    INSERT INTO _r VALUES (7, 'e 復元で番号が衝突→一意制約エラー（アプリで空にして復元する前提）',
      false, '別種のエラー: ' || SQLERRM);
  END;

  -- ---- e2. 社内品番を空にすれば復元できる（アプリがやる予定の動き） ----
  BEGIN
    UPDATE public.parts_inventory SET internal_code = NULL, deleted_at = NULL
      WHERE id = v_pB AND user_id = v_uid;
    INSERT INTO _r VALUES (8, 'e2 社内品番を空にすれば復元できる',
      (SELECT deleted_at IS NULL AND internal_code IS NULL FROM public.parts_inventory WHERE id = v_pB),
      '社内品番を空にして deleted_at=NULL で復元');
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO _r VALUES (8, 'e2 社内品番を空にすれば復元できる', false, '予期しないエラー: ' || SQLERRM);
  END;

  -- ---- f. カテゴリ記号を変えても削除済み部品の番号は振り直されない（過去の記録として据え置き） ----
  UPDATE public.part_categories SET code = 'ZZT9' WHERE id = v_c2 AND user_id = v_uid;

  SELECT internal_code INTO v_tmp FROM public.parts_inventory WHERE id = v_pD AND user_id = v_uid;
  INSERT INTO _r VALUES (9, 'f カテゴリ記号変更で削除済み部品は振り直されない',
    v_tmp = v_prefix || '-004', format('D=%s（期待 %s-004 のまま）', coalesce(v_tmp, '(null)'), v_prefix));

  SELECT internal_code INTO v_tmp FROM public.parts_inventory WHERE id = v_pA AND user_id = v_uid;
  INSERT INTO _r VALUES (10, 'f2 有効部品は新しい記号組で振り直される',
    v_tmp LIKE 'ZZT1-ZZT9-%', format('A=%s（期待 ZZT1-ZZT9-xxx）', coalesce(v_tmp, '(null)')));

  -- ---- g. インデックスのキーに user_id が含まれる（他テナントに影響しない） ----
  SELECT pg_get_indexdef(i.oid) INTO v_tmp
    FROM pg_class i WHERE i.relname = 'parts_inventory_user_internal_code_active_uniq';
  INSERT INTO _r VALUES (11, 'g インデックスのキーに user_id が含まれる（テナント分離）',
    v_tmp IS NOT NULL AND position('user_id' in v_tmp) > 0 AND position('deleted_at IS NULL' in v_tmp) > 0,
    coalesce(v_tmp, '(インデックスが無い)'));

  -- ---- h. 不変式: 有効部品の中で社内品番は一意のまま ----
  INSERT INTO _r VALUES (12, 'h 不変式 有効部品の社内品番はテナント内で一意',
    NOT EXISTS (SELECT 1 FROM public.parts_inventory
                 WHERE deleted_at IS NULL AND internal_code IS NOT NULL
                 GROUP BY user_id, internal_code HAVING count(*) > 1),
    '有効行の重複0件を確認');
END $test$;

-- ============================================================
-- (E) 結果表示：Supabase SQL Editor は「最後の文の結果」しか出さないので、
--     _r を1つの文字列にまとめて RAISE EXCEPTION で出す。
--     → トランザクションごと必ず取り消され（COMMIT は書かない）、
--       画面にはこの集計文字列がエラーとして表示される（テストデータは一切残らない）。
--     ※ 途中の DO $test$ 内でエラーが出た場合は、この集計には来ず、そのエラー文が
--       そのまま画面に表示され、やはりトランザクションごと全部取り消される。
-- この DO ブロックがファイルの最後の文（後ろに文は書かない・COMMIT も書かない）。
-- ============================================================
DO $summary$
DECLARE
  v_pass int;
  v_fail int;
  v_lines text;
BEGIN
  SELECT count(*) FILTER (WHERE pass), count(*) FILTER (WHERE NOT pass)
    INTO v_pass, v_fail FROM _r;
  SELECT string_agg(
           format('[%s] %s — %s', CASE WHEN pass THEN 'PASS' ELSE 'FAIL' END, item, detail),
           E'\n' ORDER BY ord)
    INTO v_lines FROM _r;
  RAISE EXCEPTION E'PASS % 件 / FAIL % 件（このエラーは結果表示用です。すべて取り消されています）\n%',
    v_pass, v_fail, v_lines;
END $summary$;
