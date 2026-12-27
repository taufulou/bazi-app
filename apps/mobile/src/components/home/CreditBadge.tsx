/**
 * CreditBadge — tier pill + credit-balance pill, with an optional 訂閱/升級方案 CTA.
 * RN port of apps/web/app/components/CreditBadge.tsx.
 *
 * Silent-degrade contract (kept from web): renders null when signed out AND when
 * the profile fetch fails — a header badge must never break the screen because
 * the API is down. `ref.refresh()` re-pulls the balance after a purchase.
 *
 * Routing: web links to 3 routes (/dashboard/subscription, /store, /pricing);
 * mobile has one /store screen with two tabs, so the points pill opens its packs
 * and the other two open its plans.
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { View, Text, Pressable, StyleSheet } from 'react-native';
import { useAuth } from '@clerk/clerk-expo';
import { useRouter } from 'expo-router';
import { colors, fontSize, spacing, radius, text as T } from '../../theme';
import { useZh } from '../../lib/language';
import { getUserProfile, type SubscriptionTier } from '../../lib/api';
import { STORE_CREDITS } from '../../lib/links';
import { useOnReturn } from '../../lib/use-on-return';

/**
 * Exported so 我的 and the store screen render the same tier wording as the header
 * badge. Paid names fixed by the owner 2026-11-21 (App Store plan step 0.10) and
 * kept identical to web / the `plans` table by `apps/api/test/tier-names-parity.spec.ts`.
 */
export const TIER_LABELS: Record<SubscriptionTier, string> = {
  FREE: '免費',
  BASIC: '基礎會員',
  PRO: '專業會員',
  MASTER: '大師會員',
};

/**
 * Per-tier pill palette. Text is a theme token; the border rgba mirrors the web
 * CSS 1:1 (no theme token exists for those) — same local-rgba pattern as InlineAskCard.
 *
 * No per-tier background: the pill sits on the home hero PICTURE, and web's 10–12%
 * tints let it show through (blue text on orange, seen on a real phone 2026-12-27).
 * `styles.tierBadge` gives every tier a solid white backing instead.
 */
const TIER_STYLE: Record<
  SubscriptionTier,
  { color: string; borderColor: string }
> = {
  FREE: {
    color: colors.tierFreeText,
    borderColor: 'rgba(117, 117, 117, 0.3)',
  },
  BASIC: {
    color: colors.tierBasicText,
    borderColor: 'rgba(25, 118, 210, 0.3)',
  },
  PRO: {
    color: colors.tierProText,
    borderColor: 'rgba(123, 31, 162, 0.3)',
  },
  MASTER: {
    // tierMasterText is 3.25:1 on white, below what small type needs.
    color: colors.metalText,
    borderColor: colors.tierMasterBorder,
  },
};

/** Imperative handle so a parent can refresh the balance after a credit change. */
export interface CreditBadgeHandle {
  refresh: () => Promise<void>;
}

export interface CreditBadgeProps {
  /** Show the 訂閱方案 / 升級方案 CTA beside the pills. Hidden for MASTER. */
  showPricingLink?: boolean;
}

const CreditBadge = forwardRef<CreditBadgeHandle, CreditBadgeProps>(function CreditBadge(
  { showPricingLink = false },
  ref,
) {
  const { getToken, isSignedIn, isLoaded } = useAuth();
  const router = useRouter();
  const zh = useZh();
  const [credits, setCredits] = useState<number | null>(null);
  const [tier, setTier] = useState<SubscriptionTier>('FREE');
  const [isLoading, setIsLoading] = useState(true);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const fetchProfile = useCallback(async () => {
    try {
      const token = await getToken();
      if (!token) return; // no session token — silent degrade (badge hides)
      const profile = await getUserProfile(token);
      if (!mounted.current) return;
      setCredits(profile.credits);
      setTier(profile.subscriptionTier);
    } catch {
      // Silent degrade — the badge hides rather than surfacing an error.
      // An expired session already fired apiFetch's global 401 handler.
    }
    // getToken is a NEW reference every render (Clerk). Listing it would make this
    // callback unstable → the effect below re-runs after every setState → infinite
    // fetch loop. Clerk's getToken reads the live session, so capturing it once is safe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!isLoaded) return;
    if (!isSignedIn) {
      setIsLoading(false);
      return;
    }
    void (async () => {
      await fetchProfile();
      if (mounted.current) setIsLoading(false);
    })();
    // fetchProfile is stable (useCallback with []), so this cannot loop.
  }, [isLoaded, isSignedIn, fetchProfile]);

  // Points are bought and spent on other screens while the home tab stays mounted.
  useOnReturn(() => void fetchProfile());

  useImperativeHandle(ref, () => ({ refresh: fetchProfile }), [fetchProfile]);

  if (!isSignedIn) return null;

  if (isLoading) {
    return (
      <View style={styles.row}>
        <View style={styles.skeleton} />
      </View>
    );
  }

  // API failed — silent degrade.
  if (credits === null) return null;

  const tierStyle = TIER_STYLE[tier] ?? TIER_STYLE.FREE;
  const tierLabel = TIER_LABELS[tier] ?? TIER_LABELS.FREE;
  const showPricing = showPricingLink && tier !== 'MASTER';
  const pricingLabel = tier === 'FREE' ? '💎 訂閱方案' : '⬆ 升級方案';

  return (
    <View style={styles.row}>
      <Pressable
        onPress={() => router.push('/store')}
        hitSlop={10}
        accessibilityRole="button"
        accessibilityLabel={zh(`管理訂閱方案（目前：${tierLabel}）`)}
      >
        <View
          style={[styles.tierBadge, { borderColor: tierStyle.borderColor }]}
        >
          <Text style={[styles.tierText, { color: tierStyle.color }]}>{zh(tierLabel)}</Text>
        </View>
      </Pressable>

      <Pressable
        onPress={() => router.push(STORE_CREDITS)}
        hitSlop={10}
        accessibilityRole="button"
        accessibilityLabel={zh(`購買點數（目前餘額：${credits} 點）`)}
      >
        <View style={styles.creditBadge}>
          <Text style={styles.creditIcon}>💎</Text>
          <Text style={styles.creditCount}>{credits}</Text>
        </View>
      </Pressable>

      {showPricing ? (
        <Pressable
          onPress={() => router.push('/store')}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={zh(pricingLabel)}
        >
          <View style={styles.pricingLink}>
            <Text style={styles.pricingText}>{zh(pricingLabel)}</Text>
          </View>
        </Pressable>
      ) : null}
    </View>
  );
});

export default CreditBadge;

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  skeleton: {
    width: 80,
    // Matches the loaded badge (3 + 19 leading + 3 + 2 border ≈ 27) so the app-bar
    // row doesn't jump when the balance resolves.
    height: 27,
    borderRadius: 12,
    backgroundColor: colors.borderLight,
  },
  tierBadge: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderRadius: 10,
    borderWidth: 1,
    backgroundColor: colors.bgCard,
  },
  // 免費/基本/專業/大師 — CJK at 11 was below the readable floor. Now `meta` (13),
  // matching its twin on 我的 (`me.tsx::tierPillText`). The 💎 beside it stays at
  // 11: it's an emoji, so stroke density isn't a factor.
  tierText: { ...T.meta, fontWeight: '600' },
  creditBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.borderLight,
    backgroundColor: colors.bgCard,
  },
  creditIcon: { fontSize: 11 },
  // The credit balance is a headline number in the app bar, not a caption.
  creditCount: { ...T.meta, fontWeight: '700', color: colors.textPrimary },
  pricingLink: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: 'rgba(226, 61, 40, 0.35)',
    backgroundColor: colors.bgCard,
  },
  pricingText: { fontSize: fontSize.sm, color: colors.textAccent, fontWeight: '600' },
});
