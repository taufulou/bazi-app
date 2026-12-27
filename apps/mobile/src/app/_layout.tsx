import * as Sentry from '@sentry/react-native';
import {
  ClerkProvider,
  ClerkLoaded,
  ClerkLoading,
  useAuth,
} from '@clerk/clerk-expo';
import { Stack, router, usePathname } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import * as SplashScreen from 'expo-splash-screen';
import { PostHogProvider } from 'posthog-react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { BottomSheetModalProvider } from '@gorhom/bottom-sheet';
import { View, Text, StyleSheet } from 'react-native';
import { useEffect, useRef, type ReactNode } from 'react';
import { tokenCache } from '../lib/clerk-token-cache';
import { LanguageProvider } from '../lib/language';
import { useAppFonts } from '../theme/fonts';
import { colors, fonts, fontSize, spacing } from '../theme';
import { env } from '../lib/env';
import { setUnauthorizedHandler } from '../lib/api';
import { sentryInitOptions } from '../lib/sentry-options';
import { AiConsentProvider } from '../lib/ai-consent';
import { PurchasesIdentityBridge } from '../lib/purchases-identity-bridge';
import { signOutAndClear } from '../lib/session';
import { reportCurrentScreen } from '../dev/type-audit';
import { useSidePadding } from '../lib/side-insets';

// Keep the native splash up until fonts AND (below) Clerk are ready.
SplashScreen.preventAutoHideAsync().catch(() => {});

// Crash reporting — no-op when no DSN is configured. Every PII setting lives in
// `sentryInitOptions` (1C item 7): scrubbers on events, transactions and
// breadcrumbs; no default PII; no screenshots or view hierarchy.
if (env.sentryDsn) {
  Sentry.init(sentryInitOptions(env.sentryDsn));
}

const publishableKey = env.clerkPublishableKey;

/** Stable splash-hide (module scope so passing it as a prop doesn't re-fire effects). */
const hideSplash = () => {
  SplashScreen.hideAsync().catch(() => {});
};

const OWN_INSETS = { backgroundColor: colors.bgPrimary };

/** Warm-themed navigation stack. */
function AppStack() {
  const side = useSidePadding();
  return (
    <Stack
      screenOptions={{
        headerStyle: { backgroundColor: colors.bgCard },
        headerTintColor: colors.textAccent,
        headerTitleStyle: { fontWeight: 'bold', color: colors.textPrimary },
        // Every pushed screen clears iPhone Duo's side bar here; the screens that
        // handle their own insets opt out below.
        contentStyle: { backgroundColor: colors.bgPrimary, ...side },
        // Arrow only: the default label is the previous route's name, which for
        // the tab shell is literally «(authenticated)».
        headerBackButtonDisplayMode: 'minimal',
      }}
    >
      <Stack.Screen name="index" options={{ headerShown: false, contentStyle: OWN_INSETS }} />
      <Stack.Screen name="sign-in" options={{ title: '登入', presentation: 'modal' }} />
      <Stack.Screen name="sign-up" options={{ title: '註冊', presentation: 'modal' }} />
      <Stack.Screen name="reset-password" options={{ title: '重設密碼', presentation: 'modal' }} />
      <Stack.Screen name="(authenticated)" options={{ headerShown: false, contentStyle: OWN_INSETS }} />
      <Stack.Screen name="profiles" options={{ title: '我的命盤' }} />
      <Stack.Screen name="history" options={{ title: '歷史分析記錄' }} />
      <Stack.Screen name="reading/paipan" options={{ title: '八字排盤' }} />
      <Stack.Screen name="reading/[type]" options={{ title: '命理解讀', contentStyle: OWN_INSETS }} />
      <Stack.Screen name="store" options={{ title: '購買點數與方案' }} />
    </Stack>
  );
}

/**
 * LanguageProvider + AI-consent (needs `zh`, so inside it) + optional PostHog.
 * PostHog stays off for v1 (O5): the key is unset.
 */
function Providers({ children }: { children: ReactNode }) {
  const content = (
    <LanguageProvider>
      <AiConsentProvider>
        <PurchasesIdentityBridge />
        {children}
      </AiConsentProvider>
    </LanguageProvider>
  );
  return env.posthogKey ? (
    <PostHogProvider apiKey={env.posthogKey}>{content}</PostHogProvider>
  ) : (
    content
  );
}

/**
 * Wires the API client's 401 handler to sign out THEN redirect to sign-in
 * (single-flight so concurrent 401s don't stack). Must live inside ClerkProvider
 * so it can access signOut — otherwise a server-side-revoked token would drop the
 * user on the sign-in form while Clerk still thinks the session is live, and
 * signIn.create() would fail with `session_exists`.
 */
function AuthBridge() {
  const { signOut } = useAuth();
  const firing = useRef(false);
  useEffect(() => {
    setUnauthorizedHandler(async () => {
      if (firing.current) return;
      firing.current = true;
      try {
        await signOutAndClear(signOut);
      } catch {
        // best-effort; still route to sign-in
      }
      router.replace('/sign-in');
      firing.current = false;
    });
    return () => setUnauthorizedHandler(null);
  }, [signOut]);
  return null;
}

/** Dev-only screen shown when the Clerk key is absent (fail fast, don't fake-boot). */
function MissingKeyScreen() {
  return (
    <View style={styles.centered}>
      <Text style={styles.missingTitle}>缺少設定</Text>
      <Text style={styles.missingBody}>
        EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY 未設定。{'\n'}
        請在 apps/mobile/.env 中加入後重新啟動。
      </Text>
    </View>
  );
}

/**
 * DEV-ONLY. Measures the typography of each screen as it is walked and ships the
 * result to scripts/type-collector.js. Renders nothing.
 *
 * Fires TWICE per screen — once at 1.5s and again at 6s — because most screens here
 * stream their content in. A single early sample would measure the skeleton and
 * report a clean screen that the user never actually sees. The collector keeps the
 * latest report per screen, so the settled state is the one that counts.
 *
 * `__DEV__` gates it, and `reportCurrentScreen` is itself a no-op outside dev, so a
 * production bundle neither walks the tree nor opens a socket.
 */
function TypeAuditProbe() {
  const pathname = usePathname();
  useEffect(() => {
    if (!__DEV__) return;
    const a = setTimeout(() => void reportCurrentScreen(pathname), 1500);
    const b = setTimeout(() => void reportCurrentScreen(pathname), 6000);
    // A pathname-only probe never sees content that arrives by STATE change on the
    // same route — and on the reading screens that is the whole chart, because
    // form -> result does not navigate. Re-sampling catches the settled screen.
    const c = setInterval(() => void reportCurrentScreen(pathname), 15000);
    return () => {
      clearTimeout(a);
      clearTimeout(b);
      clearInterval(c);
    };
  }, [pathname]);
  return null;
}

export default function RootLayout() {
  const [fontsLoaded, fontError] = useAppFonts();
  const fontsReady = fontsLoaded || !!fontError;

  // Hide the splash as soon as fonts are ready (fast — fonts are bundled). The
  // brief Clerk network-init gap after that is covered by the <ClerkLoading>
  // cream fill below, so there's no white flash AND the splash doesn't linger.
  useEffect(() => {
    if (fontsReady) {
      hideSplash();
    }
  }, [fontsReady]);

  if (!fontsReady) {
    return null; // native splash stays visible
  }

  // No Clerk key → fail fast with a config screen. Do NOT try to render the app
  // "without auth": useAuth() throws without a ClerkProvider, which would crash
  // at boot (LanguageProvider + every authed screen call it).
  if (!publishableKey) {
    return (
      <GestureHandlerRootView style={{ flex: 1 }}>
        <SafeAreaProvider>
          <StatusBar style="dark" />
          <MissingKeyScreen />
        </SafeAreaProvider>
      </GestureHandlerRootView>
    );
  }

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <BottomSheetModalProvider>
          <StatusBar style="dark" />
          <ClerkProvider publishableKey={publishableKey} tokenCache={tokenCache}>
            {/* Cream fill covers the gap between splash-hide and app paint. */}
            <ClerkLoading>
              <View style={styles.creamFill} />
            </ClerkLoading>
            <ClerkLoaded>
              <AuthBridge />
              <Providers>
                {__DEV__ ? <TypeAuditProbe /> : null}
                <AppStack />
              </Providers>
            </ClerkLoaded>
          </ClerkProvider>
        </BottomSheetModalProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  creamFill: { flex: 1, backgroundColor: colors.bgPrimary },
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.bgPrimary,
    padding: spacing.xl,
    gap: spacing.md,
  },
  missingTitle: {
    fontFamily: fonts.serifBold,
    fontSize: fontSize.xl,
    color: colors.textAccent,
    fontWeight: '700',
  },
  missingBody: {
    fontSize: fontSize.base,
    color: colors.textSecondary,
    textAlign: 'center',
    lineHeight: 26,
  },
});
