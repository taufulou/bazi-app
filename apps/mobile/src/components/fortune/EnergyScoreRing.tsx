/**
 * EnergyScoreRing — daily 能量指數 circular SVG ring + verdict label band.
 * RN port of apps/web/app/components/fortune/EnergyScoreRing.tsx.
 *
 *   - 7-label is the engine's source of truth; 0-100 score is DERIVED display.
 *   - Date band ABOVE ring: «2026年5月17日 週六» + «辛卯日 · 傷官» sub-line.
 *   - Ring tier color 2-tier: green for 大吉/吉, gold for default.
 *   - Always-visible micro-disclaimer: «※ 能量為輔助顯示 · 以「{label}」為主».
 */
import { View, Text, StyleSheet } from 'react-native';
import Svg, { Circle } from 'react-native-svg';
import { colors, fonts, fontSize, spacing, text as T } from '../../theme';
import { useZh } from '../../lib/language';
import { formatFortuneDate, friendlyExplanationFromLabel, ringTierFromLabel, type DayWord } from './labels';

interface Props {
  label: string;
  score: number;
  date: string; // YYYY-MM-DD
  dayGanZhi: string;
  dayTenGod: string;
  /** Hide the big date line (keep the 干支·十神 sub-line) — used on the fortune
   *  page where the PeriodNavigator chip already shows the date. */
  hideDateLine?: boolean;
  /** 「今日」, or 「當日」 when the date shown isn't today (`dayWordFor`). */
  dayWord?: DayWord;
}

const RING_RADIUS = 65;
const RING_CIRC = 2 * Math.PI * RING_RADIUS;
const RING_SIZE = 150;
const RING_CENTER = RING_SIZE / 2;

export default function EnergyScoreRing({ label, score, date, dayGanZhi, dayTenGod, hideDateLine, dayWord = '今日' }: Props) {
  const zh = useZh();
  const clamped = Math.max(0, Math.min(100, score));
  const offset = RING_CIRC * (1 - clamped / 100);
  const tier = ringTierFromLabel(label);
  const tierColor = tier === 'positive' ? colors.success : colors.gold;
  const friendlyExplanation = friendlyExplanationFromLabel(label);
  const { dateLine } = formatFortuneDate(date);

  return (
    <View style={styles.wrap}>
      {/* Date band */}
      <View style={styles.dateBand}>
        {hideDateLine ? null : <Text style={styles.dateLine}>{zh(dateLine)}</Text>}
        <Text style={styles.baziLine}>
          {zh(`${dayGanZhi}日 · ${dayTenGod}`)}
        </Text>
      </View>

      {/* Ring */}
      <View style={styles.ringWrap}>
        <Svg width={RING_SIZE} height={RING_SIZE} viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}>
          <Circle
            cx={RING_CENTER}
            cy={RING_CENTER}
            r={RING_RADIUS}
            fill="none"
            stroke={colors.ringTrack}
            strokeWidth={9}
          />
          <Circle
            cx={RING_CENTER}
            cy={RING_CENTER}
            r={RING_RADIUS}
            fill="none"
            stroke={tierColor}
            strokeWidth={9}
            strokeDasharray={RING_CIRC}
            strokeDashoffset={offset}
            strokeLinecap="round"
            transform={`rotate(-90 ${RING_CENTER} ${RING_CENTER})`}
          />
        </Svg>
        <View style={styles.scoreText} accessibilityLabel={zh(`${dayWord}能量指數 ${clamped} 分`)}>
          <Text style={styles.scoreNumber} numberOfLines={1}>{clamped}</Text>
          <Text style={styles.scoreUnit} numberOfLines={1}>{zh('能量')}</Text>
        </View>
      </View>

      {/* Label band */}
      <View style={[styles.labelBand, { backgroundColor: tierColor }]}>
        <Text style={styles.labelText}>{zh(label)}</Text>
      </View>

      {/* Friendly explanation */}
      <Text style={styles.friendlyExplanation}>{zh(friendlyExplanation)}</Text>

      {/* Micro-disclaimer */}
      <Text style={styles.microDisclaimer}>{zh(`※ 能量為輔助顯示 · 以「${label}」為主`)}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { alignItems: 'center', gap: spacing.sm },
  dateBand: { alignItems: 'center', gap: 2, marginBottom: spacing.xs },
  dateLine: { fontFamily: fonts.serifBold, fontSize: fontSize.lg, fontWeight: '700', color: colors.textPrimary },
  // 甲午日·偏官 — the chart identity the whole screen is about. Same size, but
  // it was a bare `fontSize` with RN's Latin-derived default leading.
  baziLine: { ...T.bodyTight, color: colors.textSecondary },
  ringWrap: { width: RING_SIZE, height: RING_SIZE, alignItems: 'center', justifyContent: 'center' },
  // absoluteFillObject + centring, NOT a bare `position:'absolute'`. Without
  // explicit bounds the overlay's width is Yoga's shrink-wrap of an absolute node,
  // which can collapse — and because the <Text> children set no numberOfLines, a
  // collapse shows up as 「88」 wrapping to a single glyph per line inside the ring
  // rather than as an obvious error. Filling the (fixed 150pt) ring makes the
  // centring deterministic; numberOfLines={1} makes any future squeeze visible.
  scoreText: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' },
  scoreNumber: { fontVariant: ['tabular-nums'] as const, fontFamily: fonts.serifBold, fontSize: 44, fontWeight: '800', color: colors.textPrimary, lineHeight: 48 },
  scoreUnit: { ...T.bodyTight, color: colors.textMuted, marginTop: 2 },
  labelBand: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
    borderRadius: 999,
    marginTop: spacing.xs,
  },
  labelText: { fontFamily: fonts.serifBold, fontSize: fontSize.lg, fontWeight: '700', color: colors.textOnGold },
  // The one sentence that tells the user what their day/month/year is like —
  // it sat at secondary-prose size under a 44pt number. Body (17) gives the
  // plain-language verdict the weight it earns; it wraps, so no width risk.
  friendlyExplanation: { ...T.body, color: colors.textSecondary, textAlign: 'center', paddingHorizontal: spacing.md },
  // `caption` rather than a bare fontSize: this line is 18 CJK characters, centred
  // and narrow, so it WRAPS — and unleaded CJK at the font's default leading is the
  // exact defect the role system exists to prevent. Found by measuring the rendered
  // tree; the web build's equivalent .microDisclaimer already carries leading.
  microDisclaimer: { ...T.caption, color: colors.textMuted, textAlign: 'center', marginTop: 2 },
});
