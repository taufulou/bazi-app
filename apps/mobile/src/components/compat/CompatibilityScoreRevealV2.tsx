/**
 * CompatibilityScoreRevealV2 — the 合盤 romance score reveal. RN port of the web
 * CompatibilityScoreRevealV2: SVG count-up ring + mini breakdown bars +
 * 桃花/姻緣星 badges + <55 reassurance + 老師寄語 card. Count-up via a rAF
 * loop (Hermes supports requestAnimationFrame); the web's staggered phase timers
 * are collapsed to a single post-count-up render for robustness.
 */
import { useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import Svg, { Circle } from 'react-native-svg';
import { colors, fonts, fontSize, spacing, radius, rhythm, text as T } from '../../theme';
import { useZh } from '../../lib/language';
import type { RomancePreAnalysis } from '../../lib/readings-api';

interface Props {
  score: number;
  label: string;
  scoreBreakdown?: RomancePreAnalysis['scoreBreakdown'];
  nameA: string;
  nameB: string;
  peachBlossomCountA: number;
  peachBlossomCountB: number;
  spouseStarCountA: number;
  spouseStarCountB: number;
  romancePA?: RomancePreAnalysis;
}

const SIZE = 180;
const STROKE = 10;
const RADIUS = (SIZE - STROKE) / 2;
const CIRC = 2 * Math.PI * RADIUS;

/** Bar/band FILL — vivid, never used as text. */
function scoreColor(score: number): string {
  if (score >= 85) return colors.success;
  if (score >= 70) return '#4CAF50';
  if (score >= 55) return colors.gold;
  if (score >= 40) return colors.orange;
  return colors.error;
}

/**
 * The same scale as `scoreColor` but for TEXT. The vivid cuts are 2.0–2.8:1 on
 * white — below even the 3:1 large-text floor — and the headline 配對分數 is the
 * single most-read number on this screen. These are darkened to clear AA while
 * staying recognisably the same hue.
 */
function scoreTextColor(score: number): string {
  if (score >= 70) return colors.successText;
  if (score >= 55) return colors.metalText;
  if (score >= 40) return colors.cautionText;
  return colors.errorText;
}

export default function CompatibilityScoreRevealV2({
  score,
  label,
  scoreBreakdown,
  nameA,
  nameB,
  peachBlossomCountA,
  peachBlossomCountB,
  spouseStarCountA,
  spouseStarCountB,
  romancePA,
}: Props) {
  const zh = useZh();
  const [displayScore, setDisplayScore] = useState(0);
  const rafRef = useRef<number>(0);

  // Count-up (2s, ease-out cubic).
  useEffect(() => {
    let mounted = true;
    const duration = 1600;
    const start = Date.now();
    const tick = () => {
      if (!mounted) return;
      const t = Math.min((Date.now() - start) / duration, 1);
      const eased = 1 - Math.pow(1 - t, 3);
      setDisplayScore(Math.round(eased * score));
      if (t < 1) rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      mounted = false;
      cancelAnimationFrame(rafRef.current);
    };
  }, [score]);

  const color = scoreColor(score);          // ring / fills
  const textColor = scoreTextColor(score);  // anything read as text
  const offset = CIRC * (1 - displayScore / 100);

  const sweetness = romancePA?.postMarriageQuality?.sweetness?.score;
  const stability = romancePA?.postMarriageQuality?.stability?.score;
  const crisisLevel =
    romancePA?.combinedCrisis?.destructiveLevel ?? romancePA?.combinedCrisis?.overallLevel ?? '';

  const opening =
    score >= 65
      ? `從${nameA}和${nameB}的八字命盤來看，兩人的感情配對有不少值得期待的地方。`
      : score >= 45
        ? `從${nameA}和${nameB}的八字命盤來看，兩人的配對有優勢也有挑戰，需要用心經營。`
        : `從${nameA}和${nameB}的八字命盤來看，兩人在某些方面存在差異，但這不代表沒有幸福的可能。`;

  // Never a stand-in number: a missing score shows 「—」 and says nothing about it.
  const known = sweetness !== undefined && stability !== undefined;
  const qualityLine = !known
    ? ''
    : sweetness >= 80 && stability >= 80
      ? '婚後相處品質相當高，兩人能感受到幸福和安全感。'
      : sweetness >= 60 || stability >= 60
        ? '婚後有一定的相處基礎，但需要雙方共同用心經營。'
        : '婚後需要較多的包容和磨合，建議提前了解彼此的差異。';

  const crisisLine = !crisisLevel
    ? ''
    : crisisLevel === '輕微' || crisisLevel === '良好'
      ? '合婚危機等級較低，這是長久穩定的好基礎。'
      : crisisLevel === '中等'
        ? '存在一些需要注意的合婚風險，但只要雙方願意溝通，都可以化解。'
        : '合婚方面有些挑戰需要正視，了解風險才能更好地經營關係。';

  // Text, not fill — same AA reasoning as scoreTextColor.
  // Mirrors scoreTextColor's bands (including the ≥55 rung) so a 60 doesn't read
  // as the 40–55 amber. `colors.error` is 3.30:1 and these render at 18pt/800 —
  // below the large-text threshold, so AA needs 4.5:1.
  const metricTone = (v: number | undefined) =>
    v === undefined ? colors.textMuted : v >= 70 ? colors.successText : v >= 55 ? colors.metalText : v >= 40 ? colors.cautionText : colors.errorText;
  const crisisTone = !crisisLevel
    ? colors.textMuted
    : crisisLevel === '輕微' || crisisLevel === '良好'
      ? colors.successText
      : crisisLevel === '中等'
        ? colors.cautionText
        : colors.errorText;

  return (
    <View style={styles.container}>
      {/* Ring */}
      <View style={styles.ringWrap}>
        <Svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`}>
          <Circle cx={SIZE / 2} cy={SIZE / 2} r={RADIUS} fill="none" stroke="rgba(212,160,23,0.25)" strokeWidth={STROKE} />
          <Circle
            cx={SIZE / 2}
            cy={SIZE / 2}
            r={RADIUS}
            fill="none"
            stroke={color}
            strokeWidth={STROKE}
            strokeLinecap="round"
            strokeDasharray={CIRC}
            strokeDashoffset={offset}
            transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
          />
        </Svg>
        <View style={styles.ringCenter}>
          <View style={styles.scoreRow}>
            <Text style={[styles.scoreNumber, { color: textColor }]}>{displayScore}</Text>
            <Text style={styles.scoreUnit}>{zh('分')}</Text>
          </View>
          <Text style={styles.scoreLabel}>{zh(label)}</Text>
        </View>
      </View>

      {/* Breakdown mini-bars */}
      {scoreBreakdown ? (
        <View style={styles.breakdown}>
          <BarRow label={zh('配對契合')} value={scoreBreakdown.baseScore ?? 0} />
          <BarRow label={zh('婚後品質')} value={scoreBreakdown.romanceAvg ?? 0} />
        </View>
      ) : null}

      {/* Badges */}
      <View style={styles.badgesRow}>
        <PersonBadges zh={zh} name={nameA} peach={peachBlossomCountA} spouse={spouseStarCountA} />
        <PersonBadges zh={zh} name={nameB} peach={peachBlossomCountB} spouse={spouseStarCountB} />
      </View>

      {/* Reassurance (<55) */}
      {score < 55 ? (
        <View style={styles.reassurance}>
          <Text style={styles.reassuranceTitle}>{zh('分數不等於命運')}</Text>
          <Text style={styles.reassuranceText}>
            {zh(
              '配對分數反映的是兩人先天命盤的契合度，而非最終結果。許多高分配對因為不經營而失敗，低分配對反而因為彼此珍惜而幸福美滿。了解差異，才能更好地相處。',
            )}
          </Text>
        </View>
      ) : null}

      {/* 老師寄語 */}
      <View style={styles.masterNote}>
        <Text style={styles.masterNoteTitle}>{zh('老師寄語')}</Text>
        <Text style={styles.masterNoteSummary}>{zh(opening)}</Text>
        <View style={styles.metricsRow}>
          <Metric zh={zh} label="甜蜜度" value={`${sweetness ?? '—'}`} suffix={sweetness === undefined ? undefined : '分'} color={metricTone(sweetness)} />
          <Metric zh={zh} label="穩定度" value={`${stability ?? '—'}`} suffix={stability === undefined ? undefined : '分'} color={metricTone(stability)} />
          <Metric zh={zh} label="危機等級" value={crisisLevel || '—'} color={crisisTone} />
        </View>
        {qualityLine || crisisLine ? (
          <Text style={styles.masterNoteEncouragement}>{zh(qualityLine + crisisLine)}</Text>
        ) : null}
        <Text style={styles.masterNoteFooter}>
          {zh('以下為詳細的逐項分析，幫助你們更深入了解彼此的感情特質和相處模式。')}
        </Text>
      </View>
    </View>
  );
}

function BarRow({ label, value }: { label: string; value: number }) {
  const w = Math.max(0, Math.min(100, value));
  return (
    <View style={styles.barRow}>
      <Text style={styles.barLabel}>{label}</Text>
      <View style={styles.barTrack}>
        <View style={[styles.barFill, { width: `${w}%`, backgroundColor: scoreColor(w) }]} />
      </View>
      <Text style={styles.barValue}>{Math.round(value)}</Text>
    </View>
  );
}

function PersonBadges({
  zh,
  name,
  peach,
  spouse,
}: {
  zh: (s: string) => string;
  name: string;
  peach: number;
  spouse: number;
}) {
  return (
    <View style={styles.personBadges}>
      <Text style={styles.personName}>{name}</Text>
      <Text style={styles.badge}>{zh(`桃花 ${peach}朵`)}</Text>
      <Text style={styles.badge}>{zh(`姻緣星 ${spouse}顆`)}</Text>
    </View>
  );
}

function Metric({
  zh,
  label,
  value,
  suffix,
  color,
}: {
  zh: (s: string) => string;
  label: string;
  value: string;
  suffix?: string;
  color: string;
}) {
  return (
    <View style={styles.metricCard}>
      <Text style={styles.metricLabel}>{zh(label)}</Text>
      <Text style={[styles.metricValue, { color }]}>
        {value}
        {suffix ? <Text style={styles.metricSuffix}>{zh(suffix)}</Text> : null}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { alignItems: 'center', gap: rhythm.section - 8 },
  ringWrap: { width: SIZE, height: SIZE, alignItems: 'center', justifyContent: 'center' },
  ringCenter: { position: 'absolute', alignItems: 'center' },
  scoreRow: { flexDirection: 'row', alignItems: 'flex-end' },
  // ⚠️ tabular-nums is load-bearing here: this value COUNTS UP over ~1.6s, and with
  // proportional figures every frame re-measures and the number visibly jitters.
  scoreNumber: {
    fontFamily: fonts.serifBold,
    fontSize: 52,
    fontWeight: '800',
    lineHeight: 58,
    fontVariant: ['tabular-nums'],
  },
  scoreUnit: { fontSize: fontSize.sm, color: colors.textMuted, marginBottom: 8, marginLeft: 2 },
  scoreLabel: { fontFamily: fonts.serifBold, fontSize: fontSize.lg, fontWeight: '700', color: colors.textAccent, marginTop: 2 },
  breakdown: { alignSelf: 'stretch', gap: spacing.sm },
  barRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  barLabel: { width: 68, fontSize: fontSize.sm, color: colors.textSecondary },
  barTrack: { flex: 1, height: 10, borderRadius: 999, backgroundColor: colors.ringTrack, overflow: 'hidden' },
  barFill: { height: 10, borderRadius: 999 },
  barValue: { width: 30, textAlign: 'right', fontSize: fontSize.sm, lineHeight: 21, fontWeight: '700', color: colors.textPrimary, fontVariant: ['tabular-nums'] },
  badgesRow: { alignSelf: 'stretch', gap: spacing.sm },
  personBadges: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.sm },
  personName: { fontSize: fontSize.base, fontWeight: '700', color: colors.textPrimary, minWidth: 56 },
  badge: {
    fontSize: fontSize.xs,
    color: colors.textSecondary,
    backgroundColor: colors.bgSecondary,
    borderRadius: 999,
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    overflow: 'hidden',
  },
  reassurance: {
    alignSelf: 'stretch',
    backgroundColor: colors.bgBannerWarm,
    borderRadius: radius.md,
    padding: spacing.md,
    gap: 4,
  },
  reassuranceTitle: { ...T.subsection, color: colors.textAccent },
  reassuranceText: { fontSize: fontSize.sm, color: colors.textSecondary, lineHeight: 24 },
  masterNote: {
    alignSelf: 'stretch',
    backgroundColor: colors.bgCard,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.ruleHair,
    padding: spacing.lg,
    gap: spacing.sm,
  },
  masterNoteTitle: { ...T.subsection, color: colors.textAccent },
  masterNoteSummary: { fontSize: fontSize.sm, color: colors.textPrimary, lineHeight: 24 },
  metricsRow: { flexDirection: 'row', gap: spacing.sm },
  metricCard: { flex: 1, alignItems: 'center', backgroundColor: colors.bgSecondary, borderRadius: radius.md, paddingVertical: spacing.sm },
  metricLabel: { ...T.label, color: colors.textMuted },
  metricValue: { fontSize: fontSize.lg, lineHeight: 24, fontWeight: '800', fontVariant: ['tabular-nums'] },
  metricSuffix: { fontSize: fontSize.xs, color: colors.textMuted },
  masterNoteEncouragement: { fontSize: fontSize.sm, color: colors.textSecondary, lineHeight: 24 },
  masterNoteFooter: { fontSize: fontSize.xs, color: colors.textMuted, lineHeight: 18 },
});
