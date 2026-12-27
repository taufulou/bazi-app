/**
 * HomeDailyFortuneCard — 首頁 今日運勢 strip: energy score (tier-colored circle),
 * auspiciousness label, a 1-line mood keyword, today's date, and a 查看 CTA.
 * Tap → the 運勢 tab (day scope). RN port of apps/web HomeDailyFortuneCard.
 *
 * Uses `fetchDailyFortune({ engineOnly: true })` — skips the ~3-5s AI call so the
 * homepage widget paints fast (~500ms cold). No AI narrative / dim bars here;
 * those live on the full 日運 page.
 *
 * States: loading (skeleton) · no_profile (setup prompt → /profiles) · error
 * (render nothing — graceful degradation) · ready.
 */
import { useEffect, useState } from 'react';
import { useAuth } from '@clerk/clerk-expo';
import { useRouter } from 'expo-router';
import { View, Text, Pressable, StyleSheet } from 'react-native';
import { colors, fonts, fontSize, spacing, radius, shadows, text as T } from '../theme';
import { useZh } from '../lib/language';
import { useOnReturn } from '../lib/use-on-return';
import {
  fetchDailyFortune,
  resolveBaziToday,
  civilTodayTaipei,
  moodKeywordFromLabel,
  tierOf,
  FortuneApiError,
  type DailyFortuneResponse,
} from '../lib/fortune-api';

type State =
  | { kind: 'loading' }
  | { kind: 'ready'; data: DailyFortuneResponse }
  | { kind: 'no_profile' }
  | { kind: 'error' };

/** Ring stroke — a FILL, so the vivid cuts are correct here. */
function tierColor(t: 'positive' | 'neutral' | 'negative'): string {
  if (t === 'positive') return colors.success;
  if (t === 'neutral') return colors.gold;
  return colors.red;
}

/**
 * The same tones as TEXT. Splitting these mirrors `VerdictCard` in
 * reading/primitives.tsx, for the same reason: on the white card the fills
 * measure success 2.78:1 and gold 2.38:1, so two of the three tiers failed even
 * the 3:1 large-text floor — on the score and the 大吉/吉 label, i.e. the two
 * things this widget exists to be read at a glance. The ring keeps `tierColor`.
 */
function tierTextColor(t: 'positive' | 'neutral' | 'negative'): string {
  if (t === 'positive') return colors.successText;
  if (t === 'neutral') return colors.metalText;
  return colors.errorText;
}

function formatDateZH(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  return `${Number(m[2])}月${Number(m[3])}日`;
}

export default function HomeDailyFortuneCard() {
  const { getToken, isLoaded, isSignedIn } = useAuth();
  const router = useRouter();
  const zh = useZh();
  const [state, setState] = useState<State>({ kind: 'loading' });
  // Back from adding the first birth profile: replace the setup prompt.
  const [attempt, setAttempt] = useState(0);
  useOnReturn(() => {
    if (state.kind === 'no_profile') setAttempt((n) => n + 1);
  });

  useEffect(() => {
    if (!isLoaded || !isSignedIn) return;
    let cancelled = false;
    (async () => {
      try {
        const token = await getToken();
        if (!token) {
          if (!cancelled) setState({ kind: 'error' });
          return;
        }
        const data = await fetchDailyFortune({ token, date: resolveBaziToday(), engineOnly: true });
        if (!cancelled) setState({ kind: 'ready', data });
      } catch (err) {
        if (cancelled) return;
        if (err instanceof FortuneApiError && (err.status === 404 || err.code === 'NO_PRIMARY_PROFILE')) {
          setState({ kind: 'no_profile' });
        } else {
          setState({ kind: 'error' });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // getToken is a fresh ref each render (Clerk) — omit to avoid a fetch loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded, isSignedIn, attempt]);

  if (!isLoaded || !isSignedIn) return null;
  if (state.kind === 'error') return null; // silent failure — render nothing

  const heading = <Text style={styles.heading}>{zh('今日運勢')}</Text>;

  if (state.kind === 'loading') {
    return (
      <View style={styles.section}>
        {heading}
        <View style={[styles.card, styles.skeleton]} />
      </View>
    );
  }

  if (state.kind === 'no_profile') {
    return (
      <View style={styles.section}>
        {heading}
        <Pressable style={styles.setupCard} onPress={() => router.push('/profiles')} accessibilityRole="button">
          <Text style={styles.setupIcon}>🌅</Text>
          <View style={styles.setupBody}>
            <Text style={styles.setupTitle}>{zh('建立出生資料以查看每日運勢')}</Text>
            <Text style={styles.setupSub}>{zh('完成後即可解鎖「今日能量」')}</Text>
          </View>
          <Text style={styles.setupArrow}>→</Text>
        </Pressable>
      </View>
    );
  }

  const { engineOutput } = state.data;
  const tier = tierOf(engineOutput.auspiciousness);
  const tColor = tierColor(tier); // ring stroke (fill)
  const tText = tierTextColor(tier); // score + verdict label (read)
  const moodKeyword = moodKeywordFromLabel(engineOutput.auspiciousness);
  const civilDate = civilTodayTaipei();
  const isZiShiRollover = state.data.date !== civilDate;

  return (
    <View style={styles.section}>
      {heading}
      <Pressable
        testID="home-daily-fortune-card"
        style={styles.card}
        onPress={() =>
          // Deep-link to TODAY's fortune. `n` (nonce) makes the fortune tab reset
          // to today even on a repeat tap + even if it was showing a picked date.
          router.navigate({
            pathname: '/(authenticated)/fortune',
            params: { day: state.data.date, n: String(Date.now()) },
          })
        }
        accessibilityRole="button"
        accessibilityLabel={zh(`今日運勢 ${engineOutput.auspiciousness}，查看`)}
      >
        <View style={[styles.scoreRing, { borderColor: tColor }]}>
          <Text style={[styles.scoreNumber, { color: tText }]}>{engineOutput.energyScore}</Text>
          <Text style={styles.scoreUnit}>{zh('能量')}</Text>
        </View>

        <View style={styles.body}>
          <View style={styles.headerRow}>
            <Text style={[styles.label, { color: tText }]}>{zh(engineOutput.auspiciousness)}</Text>
            <Text style={styles.mood}>{zh(moodKeyword)}</Text>
          </View>
          <Text style={styles.meta}>
            {zh(isZiShiRollover ? '命理日' : '今天')} · {formatDateZH(state.data.date)}
          </Text>
          {isZiShiRollover ? (
            <Text style={styles.ziShiNote}>
              {zh(`八字晚上 11 點換日，現已進入 ${formatDateZH(state.data.date)} 的運勢`)}
            </Text>
          ) : null}
        </View>

        <Text style={styles.cta}>{zh('查看 →')}</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: spacing.sm },
  heading: { fontFamily: fonts.serifBold, fontSize: fontSize.lg, fontWeight: '700', color: colors.textAccent },
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.lg,
    backgroundColor: colors.bgCard,
    borderRadius: radius.lg,
    padding: spacing.lg,
    ...shadows.warm,
  },
  skeleton: { height: 92, opacity: 0.5 },
  scoreRing: {
    width: 64,
    height: 64,
    borderRadius: 32,
    borderWidth: 3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scoreNumber: { fontFamily: fonts.serifBold, fontSize: fontSize.xl, fontWeight: '800' },
  scoreUnit: { ...T.meta, color: colors.textMuted },
  body: { flex: 1, gap: spacing.xs },
  headerRow: { flexDirection: 'row', alignItems: 'baseline', gap: spacing.sm, flexWrap: 'wrap' },
  // Leaded to match `mood` beside it — headerRow is alignItems:'baseline', and
  // leading one child but not the other shifts their baselines apart.
  label: { fontFamily: fonts.serifBold, fontSize: fontSize.lg, lineHeight: 24, fontWeight: '700' },
  mood: { ...T.bodyTight, color: colors.textSecondary },
  meta: { ...T.meta, color: colors.textMuted },
  ziShiNote: { ...T.meta, color: colors.textMuted },
  cta: { ...T.bodyTight, color: colors.red, fontWeight: '600' },
  setupCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    backgroundColor: colors.bgCard,
    borderRadius: radius.lg,
    padding: spacing.lg,
    ...shadows.warm,
  },
  setupIcon: { fontSize: 28 },
  setupBody: { flex: 1, gap: 2 },
  setupTitle: { fontSize: fontSize.base, fontWeight: '700', color: colors.textPrimary },
  // Prose telling a new user what to do next — not a caption.
  setupSub: { ...T.meta, color: colors.textSecondary },
  setupArrow: { fontSize: fontSize.lg, color: colors.red },
});
