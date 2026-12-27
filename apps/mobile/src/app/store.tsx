/**
 * 購買點數與方案 — the in-app store. The website's two pages (/pricing and /store)
 * as two tabs: 訂閱方案 and 購買點數, in the same card design. `?tab=credits` opens
 * the packs (used wherever the app says 購買點數).
 *
 * Products + prices come from RevenueCat offerings (the store is the source of
 * truth for price/period). A purchase is kicked off client-side; the RC webhook
 * grants credits/tier server-side, so after a successful purchase we POLL
 * `/api/users/me` until the balance/tier reflects (optimistic 處理中 → success).
 *
 * When RC isn't configured (no platform key), returns no offering, or fails,
 * the screen says it could not load and offers 重試 — never placeholder copy,
 * which App Review rejects (2.1).
 *
 * NOTE: react-native-purchases is a native module — the dev client must be
 * rebuilt after install before this screen runs on-device.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  Pressable,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  ActivityIndicator,
  Linking,
  Alert,
  Platform,
  useWindowDimensions,
} from 'react-native';
import { useAuth } from '@clerk/clerk-expo';
import { useLocalSearchParams } from 'expo-router';
import { Check, Gem } from 'lucide-react-native';
import type { PurchasesOffering, PurchasesPackage } from 'react-native-purchases';
import { colors, spacing, fontSize, radius, shadows, text as T } from '../theme';
import { useZh } from '../lib/language';
import { getUserProfile, getWebMembership, type SubscriptionTier, type WebMembership } from '../lib/api';
import { PRIVACY_URL, TERMS_URL } from '../lib/links';
import { userMessage } from '../lib/user-message';
import { TIER_LABELS } from '../components/home/CreditBadge';
import { bestValueProductId, sortPlans } from '../lib/store-products';
import PlanCard from '../components/store/PlanCard';
import PackCard from '../components/store/PackCard';
import {
  isPurchasesSupported,
  configurePurchases,
  getCurrentOffering,
  purchasePackage,
  restorePurchases,
  openManageSubscriptions,
} from '../lib/purchases';

/** Named exactly per platform (guideline 2.3.10 — no "Google Play" on iOS). */
const STORE_ACCOUNT_SETTINGS = Platform.OS === 'ios' ? 'Apple ID 帳戶設定' : 'Google Play 帳戶設定';
const POLL_INTERVAL_MS = 2000;
const POLL_TIMEOUT_MS = 30000;

/** What a free account can already do (the website's 免費體驗 section). */
const FREE_FEATURES = [
  '四柱排盤',
  '日運、月運、年運（當期）',
  'AI 命理師對話（以點數使用）',
  '深入解讀與感情合盤（以點數解鎖）',
];

/** From this width (iPhone Duo opened) cards sit side by side, as on the website. */
const WIDE = 700;

type StoreTab = 'plans' | 'credits';
type LoadState = 'loading' | 'unsupported' | 'empty' | 'ready' | 'error';

export default function StoreScreen() {
  const { getToken, userId, isSignedIn } = useAuth();
  const zh = useZh();

  const params = useLocalSearchParams<{ tab?: string }>();
  const [tab, setTab] = useState<StoreTab>(params.tab === 'credits' ? 'credits' : 'plans');
  const wide = useWindowDimensions().width >= WIDE;
  const scrollRef = useRef<ScrollView>(null);
  const switchTab = (next: StoreTab) => {
    setTab(next);
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  };
  const [state, setState] = useState<LoadState>('loading');
  const [offering, setOffering] = useState<PurchasesOffering | null>(null);
  const [credits, setCredits] = useState<number | null>(null);
  const [tier, setTier] = useState<SubscriptionTier>('FREE');
  const [busyPackageId, setBusyPackageId] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [webMembership, setWebMembership] = useState<WebMembership | null>(null);

  const refreshProfile = useCallback(async () => {
    try {
      const token = await getToken();
      if (!token) return null;
      const p = await getUserProfile(token);
      setCredits(p.credits);
      setTier(p.subscriptionTier);
      return p;
    } catch {
      return null;
    }
    // getToken is an unstable Clerk ref each render — exclude from deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Best-effort: a failure here must not block the store, only skip the warning. */
  const refreshWebMembership = useCallback(async () => {
    try {
      const token = await getToken();
      if (!token) return;
      setWebMembership(await getWebMembership(token));
    } catch {
      setWebMembership(null);
    }
    // getToken is an unstable Clerk ref each render — exclude from deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const load = useCallback(async () => {
    setState('loading');
    void refreshWebMembership();
    if (!isPurchasesSupported()) {
      await refreshProfile();
      setState('unsupported');
      return;
    }
    try {
      if (userId) await configurePurchases(userId);
      const [off] = await Promise.all([getCurrentOffering(), refreshProfile()]);
      setOffering(off);
      setState(off && off.availablePackages.length > 0 ? 'ready' : 'empty');
    } catch {
      setState('error');
    }
    // getToken/userId handled explicitly; refreshProfile is stable.
     
  }, [userId, refreshProfile, refreshWebMembership]);

  useEffect(() => {
    if (isSignedIn) void load();
  }, [isSignedIn, load]);

  /** Poll /api/users/me until credits or tier changes from the pre-purchase snapshot. */
  const pollForEntitlement = useCallback(
    async (before: { credits: number | null; tier: SubscriptionTier }) => {
      const deadline = Date.now() + POLL_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        const p = await refreshProfile();
        if (p && (p.credits !== before.credits || p.subscriptionTier !== before.tier)) return true;
      }
      return false;
    },
    [refreshProfile],
  );

  /**
   * A website (Stripe) member buying a membership here would pay twice (F20).
   * Credit packs never warn. Resolves true to go ahead.
   */
  const confirmNoDoubleMembership = useCallback(
    (pkg: PurchasesPackage): Promise<boolean> => {
      if (pkg.product.productCategory !== 'SUBSCRIPTION' || !webMembership) return Promise.resolve(true);
      const message =
        webMembership.status === 'CANCELLED' && webMembership.currentPeriodEnd
          ? `${zh('您的網站方案將於')} ${new Date(webMembership.currentPeriodEnd).toLocaleDateString('zh-TW')} ${zh('到期，在此之前再次訂閱會有一段期間重複付費。確定要繼續嗎？')}`
          : zh('您已在網站訂閱會員方案，再次於此訂閱將重複扣款。確定要繼續嗎？');
      return new Promise((resolve) => {
        Alert.alert(zh('已有網站會員方案'), message, [
          { text: zh('取消'), style: 'cancel', onPress: () => resolve(false) },
          { text: zh('仍要訂閱'), onPress: () => resolve(true) },
        ]);
      });
    },
    [webMembership, zh],
  );

  const handlePurchase = useCallback(
    async (pkg: PurchasesPackage) => {
      if (!(await confirmNoDoubleMembership(pkg))) return;
      setBusyPackageId(pkg.identifier);
      const before = { credits, tier };
      try {
        const res = await purchasePackage(pkg);
        if (res.userCancelled) return;
        if (!res.success) {
          Alert.alert(zh('購買未完成'), zh(userMessage(res.error, '請稍後再試')));
          return;
        }
        // Purchased — entitlements are granted server-side via the RC webhook.
        setSyncing(true);
        const reflected = await pollForEntitlement(before);
        Alert.alert(
          zh('購買成功'),
          reflected
            ? zh('您的點數／方案已更新。')
            : zh('款項已收到，點數將於數分鐘內更新。'),
        );
      } finally {
        setBusyPackageId(null);
        setSyncing(false);
      }
    },
    [credits, tier, pollForEntitlement, zh, confirmNoDoubleMembership],
  );

  const handleRestore = useCallback(async () => {
    setSyncing(true);
    try {
      const result = await restorePurchases();
      await refreshProfile();
      // Say what actually happened (F26). `other_account` needs RevenueCat's
      // "keep with original App User ID" setting (O4).
      const message =
        result.kind === 'other_account'
          ? zh('此購買屬於另一個帳號，請登入原本購買的帳號以恢復。')
          : result.kind === 'error'
            ? zh('恢復失敗，請稍後再試。')
            : result.hasPurchases
              ? zh('已恢復您的購買記錄。')
              : zh('此帳號沒有可恢復的購買。如果您是以其他帳號購買，請登入該帳號。');
      Alert.alert(zh('恢復購買'), message);
    } finally {
      setSyncing(false);
    }
  }, [refreshProfile, zh]);

  // ---- render states ----
  if (state === 'loading') {
    return (
      <View style={styles.centered}>
        <ActivityIndicator color={colors.red} />
      </View>
    );
  }

  const allSubs = offering?.availablePackages.filter((p) => p.product.productCategory === 'SUBSCRIPTION') ?? [];
  const subs = wide ? allSubs : sortPlans(allSubs, (p) => p.product.identifier);
  const packs = offering?.availablePackages.filter((p) => p.product.productCategory !== 'SUBSCRIPTION') ?? [];
  const bestValue = bestValueProductId(packs.map((p) => ({ id: p.product.identifier, price: p.product.price })));
  const perRow = wide ? 4 : 2;
  const packRows = packs.flatMap((_, i) => (i % perRow === 0 ? [packs.slice(i, i + perRow)] : []));
  const ready = state === 'ready';

  return (
    <View style={styles.container}>
      <ScrollView ref={scrollRef} style={styles.container} contentContainerStyle={styles.content}>
        {/* Balance */}
        <View style={styles.balanceCard}>
          <Text style={styles.balanceLabel}>{zh('目前點數')}</Text>
          <Text style={styles.balanceValue}>
            {credits ?? '—'}
            <Text style={styles.balanceUnit}> {zh('點')}</Text>
          </Text>
          {tier !== 'FREE' ? <Text style={styles.tierBadge}>{tierLabel(zh, tier)}</Text> : null}
        </View>

        {!ready ? (
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>{zh('目前無法載入商店項目')}</Text>
            <Text style={styles.emptyBody}>{zh('請檢查網路連線後重試。')}</Text>
            <TouchableOpacity style={styles.secondaryBtn} onPress={() => void load()} accessibilityRole="button">
              <Text style={styles.secondaryBtnText}>{zh('重試')}</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <>
            <View style={styles.tabs} accessibilityRole="tablist">
              {(['plans', 'credits'] as const).map((key) => (
                <Pressable
                  key={key}
                  style={[styles.tab, tab === key && styles.tabActive]}
                  onPress={() => switchTab(key)}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: tab === key }}
                >
                  <Text style={[styles.tabText, tab === key && styles.tabTextActive]}>
                    {zh(key === 'plans' ? '訂閱方案' : '購買點數')}
                  </Text>
                </Pressable>
              ))}
            </View>

            {tab === 'plans' ? (
              <>
                <View style={styles.header}>
                  <Text style={styles.title}>{zh('選擇您的方案')}</Text>
                  <Text style={styles.subtitle}>{zh('從免費排盤到深入解讀，找到最適合您的方案')}</Text>
                </View>
                {subs.length > 0 ? (
                  <View style={[styles.plans, wide && styles.plansWide]}>
                    {subs.map((pkg) => (
                      <PlanCard
                        key={pkg.identifier}
                        pkg={pkg}
                        currentTier={tier}
                        onWebsite={!!webMembership}
                        sideBySide={wide}
                        busy={busyPackageId === pkg.identifier}
                        disabled={!!busyPackageId}
                        onSubscribe={() => void handlePurchase(pkg)}
                        onManage={() => void openManageSubscriptions()}
                      />
                    ))}
                  </View>
                ) : (
                  <Text style={styles.subtitle}>{zh('目前沒有可用的訂閱方案')}</Text>
                )}

                {/* App Store 3.1.2 / Google Play: beside the plans, not at the page foot. */}
                {subs.length > 0 ? (
                  <Text style={styles.compliance}>
                    {zh('訂閱為自動續訂，除非於當期結束前至少 24 小時取消，否則將自動續期並扣款。您可於 ')}
                    {zh(STORE_ACCOUNT_SETTINGS)}
                    {zh(' 中管理或取消訂閱。')}
                  </Text>
                ) : null}

                <View style={styles.freeCard}>
                  <Text style={styles.freeTitle}>{zh('免費體驗')}</Text>
                  <Text style={styles.freeSubtitle}>{zh('無需付費，即可體驗基礎八字分析功能')}</Text>
                  {FREE_FEATURES.map((f) => (
                    <View key={f} style={styles.freeRow}>
                      <Check size={16} strokeWidth={2.5} color={colors.successText} />
                      <Text style={styles.freeText}>{zh(f)}</Text>
                    </View>
                  ))}
                </View>

                {packs.length > 0 ? (
                  <Pressable style={styles.creditsCta} onPress={() => switchTab('credits')} accessibilityRole="button">
                    <Gem size={24} strokeWidth={1.75} color={colors.red} />
                    <View style={styles.creditsCtaText}>
                      <Text style={styles.creditsCtaTitle}>{zh('只需要點數？')}</Text>
                      <Text style={styles.creditsCtaDesc}>{zh('不想訂閱也能使用，直接購買點數')}</Text>
                    </View>
                    <Text style={styles.creditsCtaLink}>{zh('購買點數')}</Text>
                  </Pressable>
                ) : null}
              </>
            ) : (
              <>
                <View style={styles.header}>
                  <Text style={styles.title}>{zh('購買點數')}</Text>
                  <Text style={styles.subtitle}>{zh('選擇最適合您的點數套餐，大量購買更優惠')}</Text>
                </View>
                {packRows.map((row) => (
                  <View key={row[0].identifier} style={styles.packRow}>
                    {row.map((pkg) => (
                      <PackCard
                        key={pkg.identifier}
                        pkg={pkg}
                        bestValue={pkg.product.identifier === bestValue}
                        busy={busyPackageId === pkg.identifier}
                        disabled={!!busyPackageId}
                        onBuy={() => void handlePurchase(pkg)}
                      />
                    ))}
                    {/* Keeps a short last row in line with the one above. */}
                    {Array.from({ length: perRow - row.length }, (_, i) => (
                      <View key={i} style={styles.packSpacer} />
                    ))}
                  </View>
                ))}
                <Text style={styles.packNote}>{zh('點數購買後立即加入帳戶，永不過期。')}</Text>
              </>
            )}

            <TouchableOpacity
              style={styles.secondaryBtn}
              onPress={() => void handleRestore()}
              accessibilityRole="button"
              disabled={syncing}
            >
              <Text style={styles.secondaryBtnText}>{zh('恢復購買')}</Text>
            </TouchableOpacity>
          </>
        )}

        <View style={styles.legalRow}>
          <TouchableOpacity onPress={() => void Linking.openURL(TERMS_URL)} accessibilityRole="link">
            <Text style={styles.legalLink}>{zh('使用條款')}</Text>
          </TouchableOpacity>
          <Text style={styles.legalDot}>·</Text>
          <TouchableOpacity onPress={() => void Linking.openURL(PRIVACY_URL)} accessibilityRole="link">
            <Text style={styles.legalLink}>{zh('隱私政策')}</Text>
          </TouchableOpacity>
        </View>

        <Text style={styles.disclaimer}>{zh('本服務僅供參考與娛樂用途，不構成任何專業建議')}</Text>
      </ScrollView>

      {/* Over the visible screen, not the scrolled content. */}
      {syncing ? (
        <View style={styles.syncOverlay} pointerEvents="none">
          <View style={styles.syncBox}>
            <ActivityIndicator color={colors.red} />
            <Text style={styles.syncText}>{zh('處理中…')}</Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}

/** The header badge's wording (one source); only paid tiers reach here. */
function tierLabel(zh: (s: string) => string, tier: SubscriptionTier): string {
  return zh(tier === 'FREE' ? '會員' : TIER_LABELS[tier] ?? '會員');
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgPrimary },
  content: { padding: spacing.lg, paddingBottom: spacing.xxl, gap: spacing.lg },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bgPrimary },
  balanceCard: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    columnGap: spacing.md,
    backgroundColor: colors.bgCard,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.borderLight,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.lg,
    ...shadows.warm,
  },
  balanceLabel: { ...T.bodyTight, color: colors.textSecondary },
  balanceValue: { fontSize: 28, lineHeight: 36, fontWeight: '800', color: colors.textAccent, fontVariant: ['tabular-nums'] },
  balanceUnit: { ...T.bodyTight, fontWeight: '600', color: colors.textSecondary },
  // metalText, not gold: colors.gold is 2.38:1 on the white balance card — the
  // theme marks it decorative-only. metalText is the AA-safe cut at 5.11:1.
  tierBadge: { ...T.bodyTight, color: colors.metalText, fontWeight: '700' },
  tabs: {
    flexDirection: 'row',
    padding: 4,
    borderRadius: radius.md,
    backgroundColor: 'rgba(212,160,23,0.14)',
  },
  tab: { flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center', borderRadius: radius.sm + 1 },
  tabActive: { backgroundColor: colors.bgCard, ...shadows.warm },
  tabText: { ...T.bodyTight, fontWeight: '600', color: colors.textSecondary },
  tabTextActive: { color: colors.textAccent, fontWeight: '700' },
  header: { alignItems: 'center', gap: spacing.xs, marginTop: spacing.sm },
  title: { ...T.title, color: colors.textAccent, textAlign: 'center' },
  subtitle: { ...T.bodyTight, color: colors.textSecondary, textAlign: 'center' },
  // The gap leaves room for a badge that sits on the next card's top edge.
  plans: { gap: spacing.xl, marginTop: spacing.md },
  plansWide: { flexDirection: 'row', gap: spacing.lg },
  freeCard: {
    gap: spacing.sm,
    padding: spacing.lg2,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.borderMedium,
    backgroundColor: colors.bgSecondary,
  },
  freeTitle: { ...T.section, color: colors.textAccent },
  freeSubtitle: { ...T.bodyTight, color: colors.textSecondary, marginBottom: spacing.xs },
  freeRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  freeText: { ...T.bodyTight, flex: 1, color: colors.textPrimary },
  creditsCta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    padding: spacing.lg,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.borderLight,
    backgroundColor: colors.bgCard,
    ...shadows.warm,
  },
  creditsCtaText: { flex: 1 },
  creditsCtaTitle: { ...T.subsection, color: colors.textPrimary },
  creditsCtaDesc: { ...T.meta, color: colors.textSecondary },
  creditsCtaLink: { ...T.bodyTight, fontWeight: '700', color: colors.textAccent },
  packRow: { flexDirection: 'row', gap: spacing.md, marginTop: spacing.sm },
  packSpacer: { flex: 1 },
  packNote: { ...T.meta, color: colors.textSecondary, textAlign: 'center' },
  secondaryBtn: {
    alignItems: 'center',
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.xl,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderMedium,
    backgroundColor: colors.bgCard,
  },
  secondaryBtnText: { fontSize: fontSize.base, fontWeight: '600', color: colors.textPrimary },
  emptyCard: { backgroundColor: colors.bgCard, borderRadius: radius.lg, padding: spacing.xl, gap: spacing.sm, alignItems: 'center', ...shadows.warm },
  emptyTitle: { fontSize: fontSize.lg, fontWeight: '700', color: colors.textPrimary },
  emptyBody: { ...T.bodyTight, color: colors.textSecondary, textAlign: 'center' },
  compliance: { ...T.caption, color: colors.textMuted },
  legalRow: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: spacing.sm },
  legalLink: { ...T.caption, color: colors.textAccent },
  legalDot: { color: colors.textMuted },
  disclaimer: { ...T.caption, color: colors.textMuted, textAlign: 'center' },
  syncOverlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.15)' },
  syncBox: { backgroundColor: colors.bgCard, borderRadius: radius.lg, padding: spacing.xl, alignItems: 'center', gap: spacing.sm, ...shadows.warm },
  syncText: { ...T.bodyTight, color: colors.textPrimary },
});
