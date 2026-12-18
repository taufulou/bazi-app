-- Catalog change decided by the owner on 2026-12-17, before the App Store
-- products are created. A reading costs 3 credits, so 5 bought one reading and
-- stranded 2.
--   * smallest pack: 5 credits $4.99 -> 3 credits $2.99
--   * 基礎會員: 5 -> 6 credits a month, same price
--
-- The pack is a NEW row and the old one is switched off, never edited in place:
-- a Stripe checkout opened before this runs completes against the old row's id,
-- and the webhook grants `credit_amount` from an ACTIVE row (the amount paid for,
-- from the session metadata, when it is inactive). Editing in place would grant 3
-- credits to someone who paid $4.99 for 5.
--
-- ON CONFLICT covers both unique keys (slug, apple_product_id): a failed
-- migration blocks this and every later deploy. The old pack is switched off only
-- once the new one is really on sale, so the shop never loses its smallest pack.
--
-- On a fresh database there is no 'starter-5' row, so the pack statements match
-- nothing and `prisma/seed.ts` creates the catalog.

INSERT INTO "credit_packages"
  ("id", "slug", "name_zh_tw", "name_zh_cn", "credit_amount", "price_usd",
   "apple_product_id", "is_active", "sort_order", "created_at", "updated_at")
SELECT gen_random_uuid()::text, 'starter-3', '入門包 3 點', '入门包 3 点', 3, 2.99,
       'com.tianming.app.credits.3', true, "sort_order", NOW(), NOW()
  FROM "credit_packages" WHERE "slug" = 'starter-5'
ON CONFLICT DO NOTHING;

UPDATE "credit_packages" SET "is_active" = false, "updated_at" = NOW()
 WHERE "slug" = 'starter-5'
   AND EXISTS (SELECT 1 FROM "credit_packages" WHERE "slug" = 'starter-3' AND "is_active");

-- `features` is served by the public plans endpoint; the old value promised
-- "5 detailed readings/month", which counted credits as readings.
UPDATE "plans"
   SET "monthly_credits" = 6, "readings_per_month" = 6,
       "features" = '["6 credits/month"]'::jsonb, "updated_at" = NOW()
 WHERE "slug" = 'basic';
