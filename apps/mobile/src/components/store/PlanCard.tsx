/**
 * One membership on the store's 訂閱方案 tab — the website's plan card
 * (`apps/web/app/pricing`): serif name, description, large price, points a month,
 * ticked features, one full-width button.
 *
 * Price and period come from the App Store; an unknown product id shows only the
 * store's own title, period and price rather than guessed benefits.
 */
import { StyleSheet, Text, View } from 'react-native';
import { Check } from 'lucide-react-native';
import type { PurchasesPackage } from 'react-native-purchases';
import { colors, fontSize, radius, shadows, spacing, text as T } from '../../theme';
import { useZh } from '../../lib/language';
import type { SubscriptionTier } from '../../lib/api';
import { TIER_LABELS } from '../home/CreditBadge';
import {
  monthlyCreditsFor,
  periodLabel,
  periodSuffix,
  planFeatures,
  PLAN_DESCRIPTIONS,
  RECOMMENDED_TIER,
  splitPrice,
  tierForProduct,
  TIER_LEVEL,
} from '../../lib/store-products';
import CardButton from './CardButton';

export default function PlanCard({
  pkg,
  currentTier,
  onWebsite,
  sideBySide,
  busy,
  disabled,
  onSubscribe,
  onManage,
}: {
  pkg: PurchasesPackage;
  currentTier: SubscriptionTier;
  /** The current membership was bought on the website, so Apple can't manage it. */
  onWebsite: boolean;
  /** Laid out in a row with the other plans: share the width equally. */
  sideBySide: boolean;
  busy: boolean;
  disabled: boolean;
  onSubscribe: () => void;
  onManage: () => void;
}) {
  const zh = useZh();
  const { identifier, title, priceString, subscriptionPeriod } = pkg.product;
  const tier = tierForProduct(identifier);
  const credits = monthlyCreditsFor(identifier);
  const name = tier ? zh(TIER_LABELS[tier]) : title;
  const isCurrent = tier !== null && tier === currentTier;
  const isLower = tier !== null && TIER_LEVEL[tier] < TIER_LEVEL[currentTier];
  const isRecommended = tier === RECOMMENDED_TIER && !isLower;
  const price = splitPrice(priceString);
  const suffix = zh(periodSuffix(subscriptionPeriod));

  return (
    <View style={[styles.card, sideBySide && styles.column, isRecommended && styles.cardRecommended, isCurrent && styles.cardCurrent]}>
      {isCurrent || isRecommended ? (
        <View style={styles.badgeRow} pointerEvents="none">
          <Text style={[styles.badge, isCurrent && styles.badgeCurrent]}>
            {zh(isCurrent ? '目前方案' : '推薦')}
          </Text>
        </View>
      ) : null}

      <Text style={styles.name}>{name}</Text>
      {tier ? <Text style={[styles.desc, sideBySide && styles.descTwoLines]}>{zh(PLAN_DESCRIPTIONS[tier])}</Text> : null}

      {/* Read as one phrase: the split is only typographic. */}
      <View style={styles.priceRow} accessible accessibilityLabel={`${priceString}${suffix}`}>
        {price?.before ? <Text style={styles.currency}>{price.before}</Text> : null}
        <Text style={styles.amount} numberOfLines={1} adjustsFontSizeToFit>
          {price ? price.amount : priceString}
        </Text>
        <Text style={styles.period}>
          {price?.after ? `${price.after} ` : ''}
          {suffix}
        </Text>
      </View>

      {credits !== null ? (
        <View style={styles.creditsPill}>
          <Text style={styles.creditsText}>
            {zh('每月')} {credits} {zh('點')}
          </Text>
        </View>
      ) : null}

      {tier ? (
        <View style={styles.features}>
          {planFeatures(tier).map((f) => (
            <View key={f} style={styles.feature}>
              <View style={styles.tick}>
                <Check size={12} strokeWidth={3} color={colors.successText} />
              </View>
              <Text style={styles.featureText}>{zh(f)}</Text>
            </View>
          ))}
        </View>
      ) : null}

      {isCurrent && onWebsite ? (
        <Text style={styles.note}>{zh('此方案於網站訂閱')}</Text>
      ) : isCurrent ? (
        <CardButton tone="current" label={zh('管理訂閱')} onPress={onManage} disabled={disabled} />
      ) : isLower && !onWebsite ? (
        // Apple switches to a smaller plan at the next renewal, from its own page.
        <CardButton
          tone="quiet"
          label={zh('降級方案')}
          onPress={onManage}
          disabled={disabled}
          accessibilityLabel={`${zh('降級方案')} ${name}`}
        />
      ) : (
        <CardButton
          tone={isRecommended ? 'primary' : 'secondary'}
          label={zh(currentTier === 'FREE' || onWebsite || !tier ? '立即訂閱' : '升級方案')}
          onPress={onSubscribe}
          busy={busy}
          disabled={disabled}
          accessibilityLabel={`${zh('立即訂閱')} ${name}`}
        />
      )}
      <Text style={styles.renew}>{zh(periodLabel(subscriptionPeriod))}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.bgCard,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.borderLight,
    padding: spacing.lg2,
    ...shadows.warm,
  },
  column: { flex: 1 },
  cardRecommended: { borderColor: 'rgba(226,61,40,0.35)' },
  cardCurrent: { borderColor: 'rgba(76,175,80,0.5)' },
  badgeRow: { position: 'absolute', top: -13, left: 0, right: 0, alignItems: 'center' },
  badge: {
    ...T.label,
    color: colors.textOnRed,
    backgroundColor: colors.red,
    paddingHorizontal: spacing.lg,
    paddingVertical: 4,
    borderRadius: 13,
    overflow: 'hidden',
  },
  badgeCurrent: { backgroundColor: colors.successText },
  name: { ...T.title, color: colors.textPrimary },
  desc: { ...T.bodyTight, color: colors.textSecondary, marginTop: spacing.xs },
  // Side by side, one wrapped description would push that card's price out of line.
  descTwoLines: { minHeight: T.bodyTight.lineHeight * 2 },
  priceRow: { flexDirection: 'row', alignItems: 'baseline', gap: spacing.xs, marginTop: spacing.md },
  currency: { fontSize: fontSize.base, fontWeight: '700', color: colors.textPrimary },
  amount: {
    flexShrink: 1,
    fontSize: 42,
    lineHeight: 52,
    fontWeight: '800',
    color: colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
  period: { ...T.bodyTight, color: colors.textSecondary },
  creditsPill: {
    marginTop: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.borderMedium,
    backgroundColor: 'rgba(212,160,23,0.08)',
    alignItems: 'center',
  },
  creditsText: { ...T.bodyTight, fontWeight: '600', color: colors.textSecondary },
  // Grows so the buttons line up when the cards sit side by side.
  features: { flexGrow: 1, gap: spacing.sm, marginTop: spacing.lg, marginBottom: spacing.lg2 },
  feature: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
  tick: {
    width: 20,
    height: 20,
    borderRadius: 10,
    marginTop: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(76,175,80,0.14)',
  },
  featureText: { ...T.bodyTight, flex: 1, color: colors.textPrimary },
  note: { ...T.bodyTight, color: colors.textSecondary, textAlign: 'center', paddingVertical: spacing.md },
  renew: { ...T.caption, color: colors.textMuted, textAlign: 'center', marginTop: spacing.sm },
});
