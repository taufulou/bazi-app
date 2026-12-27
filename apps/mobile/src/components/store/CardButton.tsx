import { ActivityIndicator, Pressable, StyleSheet, Text } from 'react-native';
import { colors, fontSize, radius, spacing } from '../../theme';

export type CardButtonTone = 'primary' | 'secondary' | 'current' | 'quiet';

/** The full-width action at the foot of a plan or pack card (web `.ctaButton`). */
export default function CardButton({
  label,
  tone,
  onPress,
  busy = false,
  disabled = false,
  compact = false,
  accessibilityLabel,
}: {
  label: string;
  tone: CardButtonTone;
  onPress: () => void;
  busy?: boolean;
  disabled?: boolean;
  compact?: boolean;
  accessibilityLabel?: string;
}) {
  return (
    <Pressable
      style={({ pressed }) => [
        styles.btn,
        compact && styles.compact,
        styles[tone],
        pressed && styles.pressed,
        disabled && !busy && styles.disabled,
      ]}
      onPress={onPress}
      disabled={disabled || busy}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: disabled || busy, busy }}
    >
      {busy ? (
        <ActivityIndicator size="small" color={tone === 'primary' ? colors.textOnRed : colors.red} />
      ) : (
        <Text style={[styles.label, LABEL_COLOR[tone]]} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>
          {label}
        </Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  btn: {
    minHeight: 50,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: 'transparent',
    paddingHorizontal: spacing.lg,
  },
  compact: { minHeight: 44, paddingHorizontal: spacing.sm },
  primary: { backgroundColor: colors.red },
  secondary: { backgroundColor: 'rgba(212,160,23,0.08)', borderColor: colors.borderMedium },
  current: { backgroundColor: 'rgba(76,175,80,0.08)', borderColor: 'rgba(76,175,80,0.3)' },
  quiet: { borderColor: colors.borderMedium },
  pressed: { opacity: 0.8 },
  disabled: { opacity: 0.5 },
  label: { fontSize: fontSize.base, fontWeight: '700' },
});

const LABEL_COLOR = StyleSheet.create({
  primary: { color: colors.textOnRed },
  secondary: { color: colors.textPrimary },
  current: { color: colors.successText },
  quiet: { color: colors.textSecondary },
});
