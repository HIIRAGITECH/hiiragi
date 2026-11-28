-- ===========================================================================
-- PROD 手動適用用: 部品マスター見直し 段階1+2（列追加＋社内品番の自動採番）
-- Supabase SQL Editor で「事前SELECT → 本体(BEGIN/COMMIT) → 事後SELECT」の順に実行。
-- ※ Claude Code は prod に書き込まない。適用は小野寺が手動で行う（DB先・コード後）。
-- ※ 本体トランザクション内の検証 DO$$ が不一致を見つけると RAISE → 自動 ROLLBACK。
-- 内容は supabase/migrations/20261129000000_parts_master_v2_stage12.sql と同一。
-- ===========================================================================


-- ---------------------------------------------------------------------------
-- 【1】事前確認 SELECT（本体を流す前に）
-- ---------------------------------------------------------------------------
SELECT
  to_regclass('public.part_categories')  IS NOT NULL AS part_categories_ok,          -- true 期待
  to_regclass('public.parts_inventory')  IS NOT NULL AS parts_inventory_ok,          -- true 期待
  to_regclass('public.parts_code_counters') IS NOT NULL AS counters_exists,          -- false 期待（初回）
  EXISTS (SELECT 1 FROM information_schema.columns
          WHERE table_schema='public' AND table_name='parts_inventory' AND column_name='display_name') AS display_name_exists; -- false 期待（初回）


-- ---------------------------------------------------------------------------
-- 【2】本体（トランザクション）。IF NOT EXISTS / CREATE OR REPLACE のため再実行可。
-- ---------------------------------------------------------------------------
BEGIN;

-- 1) part_categories.code
ALTER TABLE public.part_categories ADD COLUMN IF NOT EXISTS code text;
ALTER TABLE public.part_categories DROP CONSTRAINT IF EXISTS part_categories_code_format;
ALTER TABLE public.part_categories ADD CONSTRAINT part_categories_code_format
  CHECK (code IS NULL OR (level <= 2 AND code ~ '^[A-Z0-9]{2,4}$'));
CREATE UNIQUE INDEX IF NOT EXISTS part_categories_code_sibling_uniq
  ON public.part_categories (user_id, coalesce(parent_id, user_id), code) WHERE code IS NOT NULL;

-- 2) parts_inventory 列
ALTER TABLE public.parts_inventory ADD COLUMN IF NOT EXISTS display_name text;
ALTER TABLE public.parts_inventory ADD COLUMN IF NOT EXISTS dimension text;
UPDATE public.parts_inventory SET display_name = name WHERE display_name IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS parts_inventory_user_internal_code_uniq
  ON public.parts_inventory (user_id, internal_code) WHERE internal_code IS NOT NULL;

-- 3) parts_inventory_variants.cost_price
ALTER TABLE public.parts_inventory_variants ADD COLUMN IF NOT EXISTS cost_price numeric;

-- 4) カウンタ
CREATE TABLE IF NOT EXISTS public.parts_code_counters (
  user_id   uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  prefix    text NOT NULL,
  next_seq  integer NOT NULL DEFAULT 1,
  PRIMARY KEY (user_id, prefix)
);
ALTER TABLE public.parts_code_counters ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS parts_code_counters_owner_select ON public.parts_code_counters;
DROP POLICY IF EXISTS parts_code_counters_owner_insert ON public.parts_code_counters;
DROP POLICY IF EXISTS parts_code_counters_owner_update ON public.parts_code_counters;
DROP POLICY IF EXISTS parts_code_counters_owner_delete ON public.parts_code_counters;
CREATE POLICY parts_code_counters_owner_select ON public.parts_code_counters
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY parts_code_counters_owner_insert ON public.parts_code_counters
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY parts_code_counters_owner_update ON public.parts_code_counters
  FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY parts_code_counters_owner_delete ON public.parts_code_counters
  FOR DELETE TO authenticated USING (user_id = auth.uid());
GRANT SELECT, INSERT, UPDATE, DELETE ON public.parts_code_counters TO authenticated, service_role;

-- 5) 採番補助関数
CREATE OR REPLACE FUNCTION public.app_part_prefix(p_user uuid, p_cat uuid)
RETURNS text LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public AS $$
DECLARE v_l1 text; v_l2 text;
BEGIN
  IF p_cat IS NULL THEN RETURN NULL; END IF;
  WITH RECURSIVE chain AS (
    SELECT id, parent_id, level, code FROM public.part_categories WHERE id = p_cat AND user_id = p_user
    UNION ALL
    SELECT c.id, c.parent_id, c.level, c.code FROM public.part_categories c
      JOIN chain ch ON c.id = ch.parent_id AND c.user_id = p_user
  )
  SELECT max(code) FILTER (WHERE level = 1), max(code) FILTER (WHERE level = 2) INTO v_l1, v_l2 FROM chain;
  IF v_l1 IS NULL OR v_l2 IS NULL THEN RETURN NULL; END IF;
  RETURN v_l1 || '-' || v_l2;
END; $$;

CREATE OR REPLACE FUNCTION public.app_next_part_seq(p_user uuid, p_prefix text)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public AS $$
DECLARE v_seq integer;
BEGIN
  INSERT INTO public.parts_code_counters(user_id, prefix, next_seq) VALUES (p_user, p_prefix, 1)
  ON CONFLICT (user_id, prefix) DO UPDATE SET next_seq = public.parts_code_counters.next_seq + 1
  RETURNING next_seq INTO v_seq;
  RETURN v_seq;
END; $$;

CREATE OR REPLACE FUNCTION public.app_compute_internal_code(p_user uuid, p_cat uuid, p_current text)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public AS $$
DECLARE v_prefix text; v_seq integer;
BEGIN
  v_prefix := public.app_part_prefix(p_user, p_cat);
  IF v_prefix IS NULL THEN RETURN NULL; END IF;
  IF p_current IS NOT NULL AND p_current LIKE v_prefix || '-%' THEN RETURN p_current; END IF;
  v_seq := public.app_next_part_seq(p_user, v_prefix);
  RETURN v_prefix || '-' || lpad(v_seq::text, 3, '0');
END; $$;

GRANT EXECUTE ON FUNCTION public.app_part_prefix(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.app_next_part_seq(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.app_compute_internal_code(uuid, uuid, text) TO authenticated;

-- 6) トリガ
CREATE OR REPLACE FUNCTION public.app_parts_assign_code()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
BEGIN
  NEW.internal_code := public.app_compute_internal_code(NEW.user_id, NEW.category_id, NEW.internal_code);
  RETURN NEW;
END; $$;

DROP TRIGGER IF EXISTS parts_inventory_assign_code_ins ON public.parts_inventory;
CREATE TRIGGER parts_inventory_assign_code_ins
  BEFORE INSERT ON public.parts_inventory
  FOR EACH ROW EXECUTE FUNCTION public.app_parts_assign_code();

DROP TRIGGER IF EXISTS parts_inventory_assign_code_upd ON public.parts_inventory;
CREATE TRIGGER parts_inventory_assign_code_upd
  BEFORE UPDATE OF category_id ON public.parts_inventory
  FOR EACH ROW WHEN (OLD.category_id IS DISTINCT FROM NEW.category_id)
  EXECUTE FUNCTION public.app_parts_assign_code();

CREATE OR REPLACE FUNCTION public.app_category_renumber()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE r record; v_code text;
BEGIN
  FOR r IN
    WITH RECURSIVE sub AS (
      SELECT id FROM public.part_categories WHERE id = NEW.id AND user_id = NEW.user_id
      UNION ALL
      SELECT c.id FROM public.part_categories c JOIN sub s ON c.parent_id = s.id AND c.user_id = NEW.user_id
    )
    SELECT p.id, p.category_id, p.internal_code FROM public.parts_inventory p
      WHERE p.user_id = NEW.user_id AND p.category_id IN (SELECT id FROM sub)
  LOOP
    v_code := public.app_compute_internal_code(NEW.user_id, r.category_id, r.internal_code);
    IF v_code IS DISTINCT FROM r.internal_code THEN
      UPDATE public.parts_inventory SET internal_code = v_code WHERE id = r.id AND user_id = NEW.user_id;
    END IF;
  END LOOP;
  RETURN NULL;
END; $$;

DROP TRIGGER IF EXISTS part_categories_renumber ON public.part_categories;
CREATE TRIGGER part_categories_renumber
  AFTER UPDATE OF code ON public.part_categories
  FOR EACH ROW WHEN (OLD.code IS DISTINCT FROM NEW.code)
  EXECUTE FUNCTION public.app_category_renumber();

-- 7) commit_sheet_import に display_name / dimension を許可リスト追加
--    （内容はマイグレーション本体と同一。ここでは差分列のみコメントで示す）
CREATE OR REPLACE FUNCTION public.commit_sheet_import(p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid(); v_rec jsonb; v_table text; v_id uuid; v_set jsonb; v_exp jsonb;
  v_part public.parts_inventory%ROWTYPE; v_var public.parts_inventory_variants%ROWTYPE; v_menu public.work_menu_items%ROWTYPE;
  v_new_id uuid; v_part_id uuid; v_order integer; v_updated integer := 0; v_created integer := 0; v_tags text[]; v_gcount integer;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN RAISE EXCEPTION 'invalid payload'; END IF;

  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'updates', '[]'::jsonb)) LOOP
    v_table := v_rec->>'table'; v_id := NULLIF(v_rec->>'id','')::uuid;
    v_set := coalesce(v_rec->'set','{}'::jsonb); v_exp := coalesce(v_rec->'expected','{}'::jsonb);
    IF v_id IS NULL THEN RAISE EXCEPTION 'id required for update'; END IF;

    IF v_table = 'parts_inventory' THEN
      SELECT * INTO v_part FROM public.parts_inventory WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'STALE: parts_inventory % (見つからない/削除済み)', v_id; END IF;
      IF v_exp ? 'name'          AND v_part.name          IS DISTINCT FROM (v_exp->>'name')                       THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'display_name'  AND v_part.display_name  IS DISTINCT FROM (v_exp->>'display_name')               THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'dimension'     AND v_part.dimension     IS DISTINCT FROM (v_exp->>'dimension')                  THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'external_code' AND v_part.external_code IS DISTINCT FROM (v_exp->>'external_code')              THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'cost_price'    AND v_part.cost_price     IS DISTINCT FROM (v_exp->>'cost_price')::numeric       THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'category_id'   AND v_part.category_id    IS DISTINCT FROM NULLIF(v_exp->>'category_id','')::uuid THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'track_stock'   AND v_part.track_stock    IS DISTINCT FROM (v_exp->>'track_stock')::boolean      THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'reorder_point' AND v_part.reorder_point  IS DISTINCT FROM (v_exp->>'reorder_point')::numeric    THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'supplier'      AND v_part.supplier       IS DISTINCT FROM (v_exp->>'supplier')                  THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'unit'          AND v_part.unit           IS DISTINCT FROM (v_exp->>'unit')                      THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'show_in_detail' AND v_part.show_in_detail IS DISTINCT FROM (v_exp->>'show_in_detail')::boolean  THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'memo'          AND v_part.memo           IS DISTINCT FROM (v_exp->>'memo')                      THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      UPDATE public.parts_inventory SET
        name           = CASE WHEN v_set ? 'name'           THEN v_set->>'name'                          ELSE name END,
        display_name   = CASE WHEN v_set ? 'display_name'   THEN v_set->>'display_name'                  ELSE display_name END,
        dimension      = CASE WHEN v_set ? 'dimension'      THEN v_set->>'dimension'                     ELSE dimension END,
        external_code  = CASE WHEN v_set ? 'external_code'  THEN v_set->>'external_code'                 ELSE external_code END,
        cost_price     = CASE WHEN v_set ? 'cost_price'     THEN (v_set->>'cost_price')::numeric         ELSE cost_price END,
        category_id    = CASE WHEN v_set ? 'category_id'    THEN NULLIF(v_set->>'category_id','')::uuid  ELSE category_id END,
        track_stock    = CASE WHEN v_set ? 'track_stock'    THEN (v_set->>'track_stock')::boolean        ELSE track_stock END,
        reorder_point  = CASE WHEN v_set ? 'reorder_point'  THEN (v_set->>'reorder_point')::numeric      ELSE reorder_point END,
        supplier       = CASE WHEN v_set ? 'supplier'       THEN v_set->>'supplier'                      ELSE supplier END,
        unit           = CASE WHEN v_set ? 'unit'           THEN v_set->>'unit'                          ELSE unit END,
        show_in_detail = CASE WHEN v_set ? 'show_in_detail' THEN (v_set->>'show_in_detail')::boolean     ELSE show_in_detail END,
        memo           = CASE WHEN v_set ? 'memo'           THEN v_set->>'memo'                          ELSE memo END
      WHERE id = v_id AND user_id = v_uid;
      v_updated := v_updated + 1;

    ELSIF v_table = 'parts_inventory_variants' THEN
      SELECT * INTO v_var FROM public.parts_inventory_variants WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'STALE: variant % (見つからない/削除済み)', v_id; END IF;
      IF v_exp ? 'part_number' AND v_var.part_number IS DISTINCT FROM (v_exp->>'part_number')              THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'list_price'  AND v_var.list_price  IS DISTINCT FROM (v_exp->>'list_price')::numeric       THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'markup_rate' AND v_var.markup_rate IS DISTINCT FROM (v_exp->>'markup_rate')::numeric      THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'maker'       AND v_var.maker       IS DISTINCT FROM (v_exp->>'maker')                     THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'note'        AND v_var.note        IS DISTINCT FROM (v_exp->>'note')                      THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'vehicle_tags' AND jsonb_typeof(v_exp->'vehicle_tags')='array'
         AND v_var.vehicle_tags IS DISTINCT FROM ARRAY(SELECT jsonb_array_elements_text(v_exp->'vehicle_tags')) THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      UPDATE public.parts_inventory_variants SET
        part_number = CASE WHEN v_set ? 'part_number' THEN v_set->>'part_number'            ELSE part_number END,
        list_price  = CASE WHEN v_set ? 'list_price'  THEN (v_set->>'list_price')::numeric  ELSE list_price END,
        markup_rate = CASE WHEN v_set ? 'markup_rate' THEN (v_set->>'markup_rate')::numeric ELSE markup_rate END,
        maker       = CASE WHEN v_set ? 'maker'       THEN v_set->>'maker'                  ELSE maker END,
        note        = CASE WHEN v_set ? 'note'        THEN v_set->>'note'                   ELSE note END,
        vehicle_tags = CASE WHEN jsonb_typeof(v_set->'vehicle_tags')='array'
                            THEN ARRAY(SELECT jsonb_array_elements_text(v_set->'vehicle_tags')) ELSE vehicle_tags END
      WHERE id = v_id AND user_id = v_uid;
      SELECT count(*) INTO v_gcount FROM public.parts_inventory_variants
        WHERE part_id=v_var.part_id AND user_id=v_uid AND deleted_at IS NULL AND cardinality(vehicle_tags)=0;
      IF v_gcount > 1 THEN RAISE EXCEPTION '汎用売り方（車種空）は1部品に1つまでです: part %', v_var.part_id; END IF;
      v_updated := v_updated + 1;

    ELSIF v_table = 'work_menu_items' THEN
      SELECT * INTO v_menu FROM public.work_menu_items WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'STALE: work_menu_items % (見つからない/削除済み)', v_id; END IF;
      IF v_exp ? 'work_name'          AND v_menu.work_name          IS DISTINCT FROM (v_exp->>'work_name')                      THEN RAISE EXCEPTION 'STALE: work_menu_items %', v_id; END IF;
      IF v_exp ? 'item_category_id'   AND v_menu.item_category_id   IS DISTINCT FROM NULLIF(v_exp->>'item_category_id','')::uuid THEN RAISE EXCEPTION 'STALE: work_menu_items %', v_id; END IF;
      IF v_exp ? 'default_unit_price' AND v_menu.default_unit_price IS DISTINCT FROM (v_exp->>'default_unit_price')::numeric    THEN RAISE EXCEPTION 'STALE: work_menu_items %', v_id; END IF;
      IF v_exp ? 'labor_cost_price'   AND v_menu.labor_cost_price   IS DISTINCT FROM (v_exp->>'labor_cost_price')::numeric      THEN RAISE EXCEPTION 'STALE: work_menu_items %', v_id; END IF;
      IF v_exp ? 'markup_rate'        AND v_menu.markup_rate        IS DISTINCT FROM (v_exp->>'markup_rate')::numeric           THEN RAISE EXCEPTION 'STALE: work_menu_items %', v_id; END IF;
      IF v_exp ? 'tax_category'       AND v_menu.tax_category       IS DISTINCT FROM (v_exp->>'tax_category')                   THEN RAISE EXCEPTION 'STALE: work_menu_items %', v_id; END IF;
      UPDATE public.work_menu_items SET
        work_name          = CASE WHEN v_set ? 'work_name'          THEN v_set->>'work_name'                           ELSE work_name END,
        item_category_id   = CASE WHEN v_set ? 'item_category_id'   THEN NULLIF(v_set->>'item_category_id','')::uuid   ELSE item_category_id END,
        default_unit_price = CASE WHEN v_set ? 'default_unit_price' THEN (v_set->>'default_unit_price')::numeric       ELSE default_unit_price END,
        labor_cost_price   = CASE WHEN v_set ? 'labor_cost_price'   THEN (v_set->>'labor_cost_price')::numeric         ELSE labor_cost_price END,
        markup_rate        = CASE WHEN v_set ? 'markup_rate'        THEN (v_set->>'markup_rate')::numeric              ELSE markup_rate END,
        tax_category       = CASE WHEN v_set ? 'tax_category'       THEN v_set->>'tax_category'                        ELSE tax_category END,
        default_labor_cost = CASE WHEN v_set ? 'default_labor_cost' THEN (v_set->>'default_labor_cost')::numeric       ELSE default_labor_cost END,
        default_parts_cost = CASE WHEN v_set ? 'default_parts_cost' THEN (v_set->>'default_parts_cost')::numeric       ELSE default_parts_cost END,
        parts_cost_price   = CASE WHEN v_set ? 'parts_cost_price'   THEN (v_set->>'parts_cost_price')::numeric         ELSE parts_cost_price END,
        category           = CASE WHEN v_set ? 'category'           THEN v_set->>'category'                            ELSE category END,
        tax_free           = CASE WHEN v_set ? 'tax_free'           THEN (v_set->>'tax_free')::boolean                 ELSE tax_free END
      WHERE id = v_id AND user_id = v_uid;
      v_updated := v_updated + 1;
    ELSE
      RAISE EXCEPTION 'unknown table in update: %', v_table;
    END IF;
  END LOOP;

  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'new_parts', '[]'::jsonb)) LOOP
    v_set := coalesce(v_rec->'part','{}'::jsonb);
    SELECT coalesce(max(display_order)+1,0) INTO v_order FROM public.parts_inventory WHERE user_id=v_uid;
    INSERT INTO public.parts_inventory
      (user_id, name, display_name, dimension, external_code, cost_price, category_id, track_stock, reorder_point, supplier, unit, show_in_detail, memo, display_order)
    VALUES (v_uid, v_set->>'name', v_set->>'display_name', v_set->>'dimension', v_set->>'external_code',
      coalesce((v_set->>'cost_price')::numeric,0), NULLIF(v_set->>'category_id','')::uuid,
      coalesce((v_set->>'track_stock')::boolean,false), coalesce((v_set->>'reorder_point')::numeric,0),
      v_set->>'supplier', v_set->>'unit', coalesce((v_set->>'show_in_detail')::boolean,true), v_set->>'memo', v_order)
    RETURNING id INTO v_new_id;
    v_set := coalesce(v_rec->'variant','{}'::jsonb);
    IF jsonb_typeof(v_set->'vehicle_tags')='array' THEN v_tags := ARRAY(SELECT jsonb_array_elements_text(v_set->'vehicle_tags')); ELSE v_tags := '{}'::text[]; END IF;
    INSERT INTO public.parts_inventory_variants (user_id, part_id, part_number, list_price, markup_rate, vehicle_tags, maker, note, display_order)
    VALUES (v_uid, v_new_id, v_set->>'part_number', (v_set->>'list_price')::numeric, (v_set->>'markup_rate')::numeric, v_tags, v_set->>'maker', v_set->>'note', 0);
    v_created := v_created + 1;
  END LOOP;

  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'new_variants', '[]'::jsonb)) LOOP
    v_part_id := NULLIF(v_rec->>'part_id','')::uuid;
    IF v_part_id IS NULL THEN RAISE EXCEPTION 'part_id required for new variant'; END IF;
    PERFORM 1 FROM public.parts_inventory WHERE id=v_part_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'STALE: parts_inventory % (親部品が見つからない/削除済み)', v_part_id; END IF;
    SELECT coalesce(max(display_order)+1,0) INTO v_order FROM public.parts_inventory_variants WHERE part_id=v_part_id AND user_id=v_uid;
    v_set := coalesce(v_rec->'variant','{}'::jsonb);
    IF jsonb_typeof(v_set->'vehicle_tags')='array' THEN v_tags := ARRAY(SELECT jsonb_array_elements_text(v_set->'vehicle_tags')); ELSE v_tags := '{}'::text[]; END IF;
    INSERT INTO public.parts_inventory_variants (user_id, part_id, part_number, list_price, markup_rate, vehicle_tags, maker, note, display_order)
    VALUES (v_uid, v_part_id, v_set->>'part_number', (v_set->>'list_price')::numeric, (v_set->>'markup_rate')::numeric, v_tags, v_set->>'maker', v_set->>'note', v_order);
    SELECT count(*) INTO v_gcount FROM public.parts_inventory_variants WHERE part_id=v_part_id AND user_id=v_uid AND deleted_at IS NULL AND cardinality(vehicle_tags)=0;
    IF v_gcount > 1 THEN RAISE EXCEPTION '汎用売り方（車種空）は1部品に1つまでです: part %', v_part_id; END IF;
    v_created := v_created + 1;
  END LOOP;

  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'new_menus', '[]'::jsonb)) LOOP
    v_set := coalesce(v_rec->'menu','{}'::jsonb);
    SELECT coalesce(max(display_order)+1,0) INTO v_order FROM public.work_menu_items WHERE user_id=v_uid;
    INSERT INTO public.work_menu_items
      (user_id, work_name, item_category_id, default_quantity, default_unit_price, labor_cost_price, markup_rate, tax_category,
       default_labor_cost, default_parts_cost, parts_cost_price, category, tax_free, part_name, linked_part_id, memo, display_order)
    VALUES (v_uid, v_set->>'work_name', NULLIF(v_set->>'item_category_id','')::uuid, 1,
      coalesce((v_set->>'default_unit_price')::numeric,0), coalesce((v_set->>'labor_cost_price')::numeric,0),
      (v_set->>'markup_rate')::numeric, coalesce(v_set->>'tax_category','taxable'),
      coalesce((v_set->>'default_labor_cost')::numeric,0), coalesce((v_set->>'default_parts_cost')::numeric,0),
      coalesce((v_set->>'parts_cost_price')::numeric,0), coalesce(v_set->>'category','normal'),
      coalesce((v_set->>'tax_free')::boolean,false), NULL, NULL, NULL, v_order);
    v_created := v_created + 1;
  END LOOP;

  RETURN jsonb_build_object('updated', v_updated, 'created', v_created);
END; $$;
REVOKE ALL ON FUNCTION public.commit_sheet_import(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.commit_sheet_import(jsonb) TO authenticated;

-- 検証: 列・カウンタ・関数(SECURITY INVOKER)・トリガ・権限。不一致なら RAISE → 自動 ROLLBACK。
DO $verify$
DECLARE v_bad text := '';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='parts_inventory' AND column_name='display_name') THEN v_bad := v_bad||'display_name 列なし; '; END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='parts_inventory' AND column_name='dimension') THEN v_bad := v_bad||'dimension 列なし; '; END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='part_categories' AND column_name='code') THEN v_bad := v_bad||'part_categories.code 列なし; '; END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='parts_inventory_variants' AND column_name='cost_price') THEN v_bad := v_bad||'variants.cost_price 列なし; '; END IF;
  IF to_regclass('public.parts_code_counters') IS NULL THEN v_bad := v_bad||'counters テーブルなし; '; END IF;
  IF (SELECT prosecdef FROM pg_proc WHERE oid='public.app_compute_internal_code(uuid,uuid,text)'::regprocedure) IS TRUE THEN v_bad := v_bad||'app_compute_internal_code が SECURITY DEFINER; '; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='parts_inventory_assign_code_upd' AND NOT tgisinternal) THEN v_bad := v_bad||'category_id トリガなし; '; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='part_categories_renumber' AND NOT tgisinternal) THEN v_bad := v_bad||'renumber トリガなし; '; END IF;
  IF (SELECT prosecdef FROM pg_proc WHERE oid='public.commit_sheet_import(jsonb)'::regprocedure) IS TRUE THEN v_bad := v_bad||'commit_sheet_import が SECURITY DEFINER; '; END IF;
  IF NOT has_function_privilege('authenticated','public.commit_sheet_import(jsonb)'::regprocedure,'EXECUTE') THEN v_bad := v_bad||'commit_sheet_import に authenticated EXECUTE なし; '; END IF;
  IF v_bad <> '' THEN RAISE EXCEPTION '検証失敗: %', v_bad; END IF;
  RAISE NOTICE '検証OK: 段階1+2 の列・カウンタ・関数・トリガ・権限を確認';
END $verify$;

-- 台帳登録
INSERT INTO supabase_migrations.schema_migrations (version, name)
VALUES ('20261129000000', 'parts_master_v2_stage12')
ON CONFLICT (version) DO NOTHING;

COMMIT;


-- ---------------------------------------------------------------------------
-- 【3】事後確認 SELECT
--   期待: all_true=true / ledger_logged=true
-- ---------------------------------------------------------------------------
SELECT
  (SELECT count(*) FROM information_schema.columns
     WHERE table_schema='public' AND table_name='parts_inventory' AND column_name IN ('display_name','dimension')) = 2 AS parts_cols_ok,
  (SELECT count(*) = 0 FROM public.parts_inventory WHERE display_name IS NULL) AS display_name_backfilled,
  to_regclass('public.parts_code_counters') IS NOT NULL AS counters_ok,
  EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='parts_inventory_assign_code_upd' AND NOT tgisinternal) AS trig_assign_ok,
  EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='part_categories_renumber' AND NOT tgisinternal) AS trig_renumber_ok,
  EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version='20261129000000') AS ledger_logged;
