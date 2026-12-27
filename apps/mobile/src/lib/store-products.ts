import { CHAT_FREE_QUOTA_BY_TIER } from '@repo/shared';
import type { SubscriptionTier } from './api';

/**
 * What the store shows beyond Apple's own title and price (1C item 8).
 *
 * Credits per month mirror the plans' `monthlyCredits` (Basic 6 / Pro 15 /
 * Master 50 — `apps/api/prisma/seed.ts`), keyed by the App Store product IDs
 * mapped in migration `20261121000100_map_apple_product_ids_v1`. iOS IDs only:
 * Android is not part of this submission, so an Android product shows no credits
 * line rather than a guess.
 */
export const MONTHLY_CREDITS_BY_PRODUCT: Readonly<Record<string, number>> = {
  'com.tianming.app.basic.monthly': 6,
  'com.tianming.app.pro.monthly': 15,
  'com.tianming.app.master.monthly': 50,
};

export function monthlyCreditsFor(productId: string): number | null {
  return MONTHLY_CREDITS_BY_PRODUCT[productId] ?? null;
}

/** ISO-8601 subscription period → the label shown after the price. */
export function periodSuffix(isoPeriod: string | null | undefined): string {
  switch (isoPeriod) {
    case 'P1M':
      return '／月';
    case 'P1Y':
      return '／年';
    case 'P1W':
      return '／週';
    case 'P3M':
      return '／季';
    case 'P6M':
      return '／半年';
    default:
      return '';
  }
}

export function periodLabel(isoPeriod: string | null | undefined): string {
  switch (isoPeriod) {
    case 'P1M':
      return '每月自動續訂';
    case 'P1Y':
      return '每年自動續訂';
    case 'P1W':
      return '每週自動續訂';
    case 'P3M':
      return '每季自動續訂';
    case 'P6M':
      return '每半年自動續訂';
    default:
      return '自動續訂';
  }
}

/** Points in each credit pack, by App Store product id (which states the size). */
export const PACK_CREDITS_BY_PRODUCT: Readonly<Record<string, number>> = {
  'com.tianming.app.credits.3': 3,
  'com.tianming.app.credits.12': 12,
  'com.tianming.app.credits.30': 30,
  'com.tianming.app.credits.60': 60,
};

export type PaidTier = Exclude<SubscriptionTier, 'FREE'>;

const TIER_BY_PRODUCT: Readonly<Record<string, PaidTier>> = {
  'com.tianming.app.basic.monthly': 'BASIC',
  'com.tianming.app.pro.monthly': 'PRO',
  'com.tianming.app.master.monthly': 'MASTER',
};

export const TIER_LEVEL: Readonly<Record<SubscriptionTier, number>> = { FREE: 0, BASIC: 1, PRO: 2, MASTER: 3 };
export const RECOMMENDED_TIER: PaidTier = 'PRO';

export function tierForProduct(productId: string): PaidTier | null {
  return TIER_BY_PRODUCT[productId] ?? null;
}

/**
 * Plan copy, word for word the website's pricing page
 * (`apps/web/app/pricing/page.tsx`) — pinned by `apps/api/test/store-catalog-parity.spec.ts`.
 */
export const PLAN_DESCRIPTIONS: Readonly<Record<PaidTier, string>> = {
  BASIC: '適合初次體驗八字命理的用戶',
  PRO: '全方位命理分析，適合深度探索命運',
  MASTER: '點數最多，專為命理愛好者打造',
};

export const MEMBER_FEATURES: readonly string[] = [
  '日運、月運、年運可查看更多日期',
  '點開命盤術語，看依您命盤的個人化解說',
];

export function planFeatures(tier: PaidTier): string[] {
  return [...MEMBER_FEATURES, `每月 ${CHAT_FREE_QUOTA_BY_TIER[tier]} 則 AI 命理師對話`];
}

/** Recommended plan first, as the website does on a phone; the rest as sold. */
export function sortPlans<T>(plans: readonly T[], productId: (plan: T) => string): T[] {
  const rank = (p: T) => (tierForProduct(productId(p)) === RECOMMENDED_TIER ? 0 : 1);
  return [...plans].sort((a, b) => rank(a) - rank(b));
}

/**
 * The store's localized price split so the figure can be set large and the currency
 * small ("RM49.90" → RM + 49.90, "4,99 €" → 4,99 + €). Null when it has no digits.
 */
export function splitPrice(priceString: string): { before: string; amount: string; after: string } | null {
  const m = /^(\D*)(\d(?:.*\d)?)(\D*)$/.exec(priceString.trim());
  return m ? { before: m[1].trim(), amount: m[2], after: m[3].trim() } : null;
}

/** Price of one point in the pack's own currency, or null when it can't be worked out. */
export function pricePerCredit(price: number, credits: number | null, priceString: string): string | null {
  const parts = splitPrice(priceString);
  if (!parts || !credits || !(price > 0)) return null;
  const each = price / credits;
  // Currencies sold without decimals (NT$99) don't get cents invented for them.
  const cents = /([.,])\d{2}$/.exec(parts.amount);
  const value = cents ? each.toFixed(2).replace('.', cents[1]) : String(Math.round(each * 10) / 10);
  return `${parts.before}${value}${parts.after ? ` ${parts.after}` : ''}`;
}

/** 「最超值」: the pack with the cheapest point, worked out as the website does. */
export function bestValueProductId(packs: readonly { id: string; price: number }[]): string | null {
  let best: { id: string; each: number } | null = null;
  for (const { id, price } of packs) {
    const credits = PACK_CREDITS_BY_PRODUCT[id];
    if (!credits || !(price > 0)) continue;
    const each = price / credits;
    if (!best || each < best.each) best = { id, each };
  }
  return best && packs.length > 1 ? best.id : null;
}
