/**
 * One credit pack on the store's 購買點數 tab — the website's pack card
 * (`apps/web/app/store`), sized for two across. An unknown product id falls back
 * to the store's own title and description.
 */
import { StyleSheet, Text, View } from 'react-native';
import type { PurchasesPackage } from 'react-native-purchases';
import { colors, fontSize, radius, shadows, spacing, text as T } from '../../theme';
import { useZh } from '../../lib/language';
import { PACK_CREDITS_BY_PRODUCT, pricePerCredit } from '../../lib/store-products';
import CardButton from './CardButton';

export default function PackCard({
  pkg,
  bestValue,
  busy,
  disabled,
  onBuy,
}: {
  pkg: PurchasesPackage;
  bestValue: boolean;
  busy: boolean;
  disabled: boolean;
  onBuy: () => void;
}) {
  const zh = useZh();
  const { identifier, title, description, price, priceString } = pkg.product;
  const credits = PACK_CREDITS_BY_PRODUCT[identifier] ?? null;
  const each = pricePerCredit(price, credits, priceString);
  // The store title ends in the size (「入門包 3 點」), which the number above already says.
  const name = credits !== null ? title.replace(/\s*\d+\s*[點点]\s*$/, '') : title;

  return (
    <View style={[styles.card, bestValue && styles.cardBest]}>
      {bestValue ? (
        <View style={styles.badgeRow} pointerEvents="none">
          <Text style={styles.badge}>{zh('最超值')}</Text>
        </View>
      ) : null}

      {credits !== null ? (
        <Text style={styles.credits}>
          {credits}
          <Text style={styles.unit}> {zh('點')}</Text>
        </Text>
      ) : null}
      <Text style={styles.name}>{name}</Text>
      {credits === null && description ? <Text style={styles.each}>{description}</Text> : null}

      <Text style={styles.price} numberOfLines={1} adjustsFontSizeToFit>
        {priceString}
      </Text>
      <Text style={styles.each}>
        {each ? (
          <>
            {zh('每點')} <Text style={bestValue ? styles.eachBest : undefined}>{each}</Text>
          </>
        ) : null}
      </Text>

      <View style={styles.action}>
        <CardButton
          compact
          tone={bestValue ? 'primary' : 'secondary'}
          label={zh('立即購買')}
          onPress={onBuy}
          busy={busy}
          disabled={disabled}
          accessibilityLabel={`${zh('立即購買')} ${title} ${priceString}`}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    flex: 1,
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.borderLight,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.lg2,
    paddingBottom: spacing.md,
    ...shadows.warm,
  },
  cardBest: { borderColor: 'rgba(226,61,40,0.35)' },
  badgeRow: { position: 'absolute', top: -13, left: 0, right: 0, alignItems: 'center' },
  badge: {
    ...T.label,
    color: colors.textOnRed,
    backgroundColor: colors.red,
    paddingHorizontal: spacing.md,
    paddingVertical: 4,
    borderRadius: 13,
    overflow: 'hidden',
  },
  credits: { fontSize: 38, lineHeight: 46, fontWeight: '800', color: colors.textAccent, fontVariant: ['tabular-nums'] },
  unit: { ...T.bodyTight, fontWeight: '600', color: colors.textSecondary },
  name: { ...T.bodyTight, fontWeight: '600', color: colors.textPrimary, textAlign: 'center' },
  price: { fontSize: fontSize.xl, lineHeight: 28, fontWeight: '700', color: colors.textPrimary, marginTop: spacing.sm },
  each: { ...T.meta, color: colors.textSecondary, textAlign: 'center' },
  eachBest: { color: colors.successText, fontWeight: '700' },
  action: { alignSelf: 'stretch', marginTop: 'auto', paddingTop: spacing.md },
});
