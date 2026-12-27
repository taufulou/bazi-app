import { useFocusEffect } from 'expo-router';
import { useCallback, useRef } from 'react';

/**
 * Runs `fn` when the user comes BACK to this screen — not on first show.
 * Tabs stay mounted, so without this a screen keeps whatever it loaded before
 * the user went off to add a birth profile.
 */
export function useOnReturn(fn: () => void): void {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const wasAway = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (wasAway.current) {
        wasAway.current = false;
        fnRef.current();
      }
      return () => {
        wasAway.current = true;
      };
    }, []),
  );
}
