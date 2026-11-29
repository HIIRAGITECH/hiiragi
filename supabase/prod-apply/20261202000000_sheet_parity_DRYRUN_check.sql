-- ============================================================
-- sheet-parity DRY RUN の後片付け確認。
--   20261202000000_sheet_parity_DRYRUN.sql は RAISE EXCEPTION で必ず全取り消しになるため、
--   「ZZテスト」始まりのデータは本来1件も残らない。それを念のため確かめる単独SELECT。
--   すべて 0 なら OK（＝DRYRUN は何も残していない）。本番データには触れない読み取りのみ。
-- ============================================================
SELECT
  (SELECT count(*) FROM public.part_categories        WHERE name LIKE 'ZZテスト%')   AS cats_left,
  (SELECT count(*) FROM public.parts_inventory         WHERE name LIKE 'ZZテスト%')   AS parts_left,
  (SELECT count(*) FROM public.parts_inventory_variants WHERE part_number LIKE 'ZZ-%') AS variants_left,
  (SELECT count(*) FROM public.work_menu_items         WHERE work_name LIKE 'ZZテスト%') AS menus_left,
  (SELECT count(*) FROM public.parts_code_counters     WHERE prefix = 'ZZ-TT')         AS zz_counter_left;
