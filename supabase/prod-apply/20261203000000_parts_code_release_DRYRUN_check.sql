-- ============================================================
-- 社内品番の空き番号化 DRY RUN の後片付け確認。
--   20261203000000_parts_code_release_DRYRUN.sql は RAISE EXCEPTION で必ず全取り消しになるため、
--   「ZZテスト」始まりのデータ・ZZT1-ZZT2/ZZT1-ZZT9 のカウンタは本来1件も残らない。
--   それを念のため確かめる単独SELECT。すべて 0 なら OK。本番データには触れない読み取りのみ。
--
--   あわせて、インデックスが元の状態（旧インデックスだけ）に戻っているかも確認する。
--   DRYRUN の直後（本番適用の前）の期待値:
--     cats_left=0 / parts_left=0 / variants_left=0 / zz_counters_left=0
--     old_index=1 / new_index=0
--   本番適用（PROD.sql）の後の期待値:
--     old_index=0 / new_index=1
-- ============================================================
SELECT
  (SELECT count(*) FROM public.part_categories          WHERE name LIKE 'ZZテスト%')      AS cats_left,
  (SELECT count(*) FROM public.parts_inventory          WHERE name LIKE 'ZZテスト%')      AS parts_left,
  (SELECT count(*) FROM public.parts_inventory_variants WHERE part_number LIKE 'ZZ-%')    AS variants_left,
  (SELECT count(*) FROM public.parts_code_counters      WHERE prefix IN ('ZZT1-ZZT2','ZZT1-ZZT9')) AS zz_counters_left,
  (SELECT count(*) FROM pg_class WHERE relname='parts_inventory_user_internal_code_uniq')        AS old_index,
  (SELECT count(*) FROM pg_class WHERE relname='parts_inventory_user_internal_code_active_uniq') AS new_index;
