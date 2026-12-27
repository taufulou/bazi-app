import { useContext } from 'react';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';

/**
 * Space to leave at the left and right of the screen.
 *
 * iPhone Duo's outer screen keeps its camera and clock in a bar down ONE side, in
 * portrait, for as long as that screen is lit. It arrives as a one-sided safe-area
 * inset, so the edges are read separately and never averaged or mirrored. It is 0
 * on both sides of an ordinary portrait iPhone.
 *
 * Read during render, never stored: opening the phone changes it while the app runs.
 * Falls back to 0 with no provider, which is how component tests render.
 */
export function useSideInsets(): { left: number; right: number } {
  const insets = useContext(SafeAreaInsetsContext);
  return { left: insets?.left ?? 0, right: insets?.right ?? 0 };
}

/** The same, as padding for a view whose content must clear the bar. */
export function useSidePadding(base = 0): { paddingLeft: number; paddingRight: number } {
  const { left, right } = useSideInsets();
  return { paddingLeft: base + left, paddingRight: base + right };
}
