import { useSignIn } from '@clerk/clerk-expo';
import { useRouter } from 'expo-router';
import { useState, useCallback } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  Alert,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
} from 'react-native';
import { useZh } from '../lib/language';
import { colors, radius, spacing, fontSize, fonts, text as T } from '../theme';
import { GoogleSignInButton } from '../components/GoogleSignInButton';
import { AppleSignInButton } from '../components/AppleSignInButton';
import { AuthLegalLinks } from '../components/AuthLegalLinks';
import { SUPPORT_EMAIL } from '../lib/links';
import { enterApp } from '../lib/enter-app';
import { clerkMessage } from '../lib/user-message';

export default function SignInScreen() {
  const { signIn, setActive, isLoaded } = useSignIn();
  const router = useRouter();
  const zh = useZh();
  const [emailAddress, setEmailAddress] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  // Set once Clerk asks for an emailed code; holds where that code goes.
  const [codeEmailId, setCodeEmailId] = useState<string | null>(null);
  const [code, setCode] = useState('');

  const onSignIn = useCallback(async () => {
    if (!isLoaded) return;

    setLoading(true);
    try {
      const result = await signIn.create({
        identifier: emailAddress,
        password,
      });

      if (result.status === 'complete') {
        await setActive({ session: result.createdSessionId });
        enterApp(router);
        return;
      }
      // Clerk's Device Trust is ON for the live instance: a correct password on a
      // phone it has not seen before still needs a code from the user's email.
      // Newer Clerk settings call the status `needs_client_trust`, which this
      // SDK's types do not know.
      const status: string | null = result.status;
      const emailFactor = result.supportedSecondFactors?.find((f) => f.strategy === 'email_code');
      if ((status === 'needs_second_factor' || status === 'needs_client_trust') && emailFactor) {
        const { emailAddressId } = emailFactor as { emailAddressId: string };
        await signIn.prepareSecondFactor({ strategy: 'email_code', emailAddressId });
        setCode('');
        setCodeEmailId(emailAddressId);
      } else {
        // Anything else we have no screen for — don't dead-end silently.
        // Points at 客服, not the website: the website sells memberships (3.1.1).
        Alert.alert(
          zh('需要額外驗證'),
          `${zh('此帳號需要額外的登入步驟，請聯絡客服：')}${SUPPORT_EMAIL}`,
        );
      }
    } catch (err: unknown) {
      const error = err as { errors?: Array<{ code?: string }> };
      const clerkErr = error.errors?.[0];
      // The live instance refuses breached passwords at sign-in (HIBP). Without a
      // way out this locked the user out of the app (F11).
      if (clerkErr?.code === 'form_password_pwned') {
        Alert.alert(
          zh('請重設密碼'),
          zh('此密碼曾出現在外洩資料中，為了安全請重設密碼。'),
          [
            { text: zh('取消'), style: 'cancel' },
            {
              text: zh('重設密碼'),
              onPress: () => router.push({ pathname: '/reset-password', params: { email: emailAddress } }),
            },
          ],
        );
        return;
      }
      Alert.alert(zh('登入失敗'), zh(clerkMessage(err, '請檢查您的帳號和密碼')));
    } finally {
      setLoading(false);
    }
  }, [isLoaded, signIn, emailAddress, password, setActive, router, zh]);

  const onVerifyCode = useCallback(async () => {
    if (!isLoaded || !code.trim()) return;
    setLoading(true);
    try {
      const result = await signIn.attemptSecondFactor({ strategy: 'email_code', code: code.trim() });
      if (result.status === 'complete') {
        await setActive({ session: result.createdSessionId });
        enterApp(router);
        return;
      }
      Alert.alert(
        zh('需要額外驗證'),
        `${zh('此帳號需要額外的登入步驟，請聯絡客服：')}${SUPPORT_EMAIL}`,
      );
    } catch (err) {
      Alert.alert(zh('驗證失敗'), zh(clerkMessage(err, '驗證碼不正確，請重試')));
    } finally {
      setLoading(false);
    }
  }, [isLoaded, signIn, code, setActive, router, zh]);

  const onResendCode = useCallback(async () => {
    if (!isLoaded || !codeEmailId) return;
    setLoading(true);
    try {
      await signIn.prepareSecondFactor({ strategy: 'email_code', emailAddressId: codeEmailId });
      Alert.alert(zh('驗證碼已重新寄出'), zh('請查看您的電子郵件。'));
    } catch (err) {
      Alert.alert(zh('寄送失敗'), zh(clerkMessage(err, '請稍後再試')));
    } finally {
      setLoading(false);
    }
  }, [isLoaded, signIn, codeEmailId, zh]);

  if (codeEmailId) {
    return (
      <KeyboardAvoidingView
        style={styles.container}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          <View style={styles.header}>
            <Text style={styles.title}>{zh('確認是您本人')}</Text>
            <Text style={styles.subtitle}>
              {zh('這是您第一次在這台裝置登入，驗證碼已寄送到')} {emailAddress}
            </Text>
          </View>
          <View style={styles.form}>
            <View style={styles.inputGroup}>
              <Text style={styles.label}>{zh('驗證碼')}</Text>
              <TextInput
                testID="sign-in-code"
                style={styles.input}
                value={code}
                onChangeText={setCode}
                placeholder={zh('輸入驗證碼')}
                placeholderTextColor={colors.textMuted}
                keyboardType="number-pad"
                textContentType="oneTimeCode"
                autoComplete="one-time-code"
              />
            </View>
            <TouchableOpacity
              style={[styles.button, loading && styles.buttonDisabled]}
              accessibilityRole="button"
              onPress={onVerifyCode}
              disabled={loading}
            >
              {loading ? (
                <ActivityIndicator color={colors.textOnRed} />
              ) : (
                <Text style={styles.buttonText}>{zh('驗證')}</Text>
              )}
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.linkButton}
              accessibilityRole="button"
              onPress={onResendCode}
              disabled={loading}
            >
              <Text style={styles.linkHighlight}>{zh('重新寄送驗證碼')}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.linkButton}
              accessibilityRole="button"
              onPress={() => setCodeEmailId(null)}
              disabled={loading}
            >
              <Text style={styles.linkText}>{zh('返回登入')}</Text>
            </TouchableOpacity>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    );
  }

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.header}>
          <Text style={styles.title}>{zh('歡迎回來')}</Text>
          <Text style={styles.subtitle}>{zh('登入您的帳號')}</Text>
        </View>

        <View style={styles.form}>
          <View style={styles.inputGroup}>
            <Text style={styles.label}>{zh('電子郵件')}</Text>
            <TextInput
              style={styles.input}
              value={emailAddress}
              onChangeText={setEmailAddress}
              placeholder={zh('輸入您的電子郵件')}
              placeholderTextColor={colors.textMuted}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>

          <View style={styles.inputGroup}>
            <Text style={styles.label}>{zh('密碼')}</Text>
            <TextInput
              style={styles.input}
              value={password}
              onChangeText={setPassword}
              placeholder={zh('輸入您的密碼')}
              placeholderTextColor={colors.textMuted}
              secureTextEntry
            />
            <TouchableOpacity
              testID="forgot-password"
              style={styles.forgotButton}
              accessibilityRole="button"
              onPress={() => router.push({ pathname: '/reset-password', params: { email: emailAddress } })}
            >
              <Text style={styles.forgotText}>{zh('忘記密碼？')}</Text>
            </TouchableOpacity>
          </View>

          <TouchableOpacity
            style={[styles.button, loading && styles.buttonDisabled]}
            accessibilityRole="button"
            onPress={onSignIn}
            disabled={loading}
          >
            {loading ? (
              <ActivityIndicator color={colors.textOnRed} />
            ) : (
              <Text style={styles.buttonText}>{zh('登入')}</Text>
            )}
          </TouchableOpacity>

          <View style={styles.dividerRow}>
            <View style={styles.dividerLine} />
            <Text style={styles.dividerText}>{zh('或')}</Text>
            <View style={styles.dividerLine} />
          </View>

          {/* Apple first: guideline 4.8 asks for equivalent prominence. */}
          <View style={styles.socialStack}>
            <AppleSignInButton mode="sign-in" />
            <GoogleSignInButton />
          </View>

          <TouchableOpacity
            style={styles.linkButton}
            accessibilityRole="button"
            onPress={() => router.push('/sign-up')}
          >
            <Text style={styles.linkText}>
              {zh('還沒有帳號？')} <Text style={styles.linkHighlight}>{zh('註冊')}</Text>
            </Text>
          </TouchableOpacity>

          <AuthLegalLinks variant="links" />
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: spacing.xl,
  },
  header: {
    alignItems: 'center',
    marginBottom: 40,
  },
  title: {
    fontFamily: fonts.serifBold,
    fontSize: fontSize.title,
    fontWeight: '700',
    color: colors.textAccent,
    marginBottom: spacing.sm,
  },
  // The one line that wraps on a narrow screen — it was the only unleaded piece
  // of running prose on the first screen a new user sees.
  subtitle: { ...T.body, color: colors.textSecondary },
  form: {
    width: '100%',
  },
  inputGroup: {
    marginBottom: spacing.xl,
  },
  label: { ...T.bodyTight, color: colors.textSecondary, marginBottom: spacing.sm, fontWeight: '500' },
  input: {
    backgroundColor: colors.bgCard,
    borderRadius: radius.md,
    padding: spacing.lg,
    color: colors.textPrimary,
    fontSize: fontSize.base,
    borderWidth: 1,
    borderColor: colors.borderMedium,
  },
  button: {
    backgroundColor: colors.red,
    borderRadius: radius.md,
    padding: spacing.lg,
    alignItems: 'center',
    marginTop: spacing.sm,
  },
  buttonDisabled: {
    opacity: 0.7,
  },
  buttonText: {
    color: colors.textOnRed,
    fontSize: fontSize.base,
    fontWeight: '700',
  },
  dividerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    marginVertical: spacing.xl,
  },
  dividerLine: { flex: 1, height: 1, backgroundColor: colors.borderLight },
  socialStack: { gap: spacing.md },
  forgotButton: { alignSelf: 'flex-end', marginTop: spacing.sm, paddingVertical: spacing.xs },
  forgotText: { ...T.bodyTight, color: colors.textSecondary, textDecorationLine: 'underline' },
  dividerText: { ...T.bodyTight, color: colors.textMuted },
  linkButton: {
    alignItems: 'center',
    marginTop: spacing.xl,
  },
  linkText: { ...T.bodyTight, color: colors.textSecondary },
  linkHighlight: {
    color: colors.red,
    fontWeight: '600',
  },
});
