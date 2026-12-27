/**
 * Turns an error into something we can show a user.
 *
 * The app is Chinese only, but Clerk, RevenueCat, the network layer and much of
 * our own API answer in English, and an AI provider error once reached the screen
 * as raw JSON. Every error shown to a user goes through here; the original still
 * reaches Sentry and the logs. `__tests__/user-message.test.ts` fails if a screen
 * shows a raw `.message` or `.longMessage`.
 */

/** Our own API codes whose server text is English. */
const API_MESSAGES: Record<string, string> = {
  INSUFFICIENT_CREDITS: '點數不足，請先購買點數。',
  AUTH_FAILED: '登入已過期，請重新登入。',
  NO_PRIMARY_PROFILE: '請先新增您的出生資料。',
  PROFILE_NOT_FOUND: '找不到這個命盤，請重新選擇。',
};

const CLERK_MESSAGES: Record<string, string> = {
  form_password_pwned: '這組密碼曾出現在外洩名單中，請換一組密碼。',
  form_password_length_too_long: '密碼太長，請縮短後重試。',
  form_password_incorrect: '密碼不正確，請重試。',
  form_password_validation_failed: '這組密碼無法使用，請換一組密碼。',
  form_password_not_strong_enough: '這組密碼太簡單，請換一組密碼。',
  form_identifier_not_found: '找不到這個帳號，請確認電子郵件，或先註冊。',
  form_identifier_exists: '這個電子郵件已經註冊，請直接登入。',
  form_param_format_invalid: '格式不正確，請檢查電子郵件後重試。',
  form_param_nil: '請填寫所有欄位。',
  form_conditional_param_missing: '請填寫所有欄位。',
  form_code_incorrect: '驗證碼不正確，請重試。',
  verification_expired: '驗證碼已過期，請重新取得。',
  verification_failed: '驗證失敗次數過多，請重新取得驗證碼。',
  verification_already_verified: '這個電子郵件已經驗證過，請直接登入。',
  too_many_requests: '嘗試次數過多，請稍後再試。',
  user_locked: '嘗試次數過多，帳號已暫時鎖定，請稍後再試。',
  session_exists: '您已經登入了。',
  strategy_for_user_invalid: '此帳號使用 Apple／Google 登入，請直接使用該方式登入。',
};

/** Chinese text with no JSON or markup in it. */
const isShowable = (text: string) => /[\u4e00-\u9fff]/.test(text) && !/[{}<>]/.test(text);

/** `fallback` must be Chinese. Accepts an Error, an `{ code, message }`, or a string. */
export function userMessage(err: unknown, fallback: string): string {
  const { code, message } = (typeof err === 'string' ? { message: err } : (err ?? {})) as {
    code?: unknown;
    message?: unknown;
  };
  if (typeof message === 'string' && isShowable(message)) return message;
  return (typeof code === 'string' && API_MESSAGES[code]) || fallback;
}

/** Same, for the `{ errors: [{ code, longMessage }] }` shape Clerk throws. */
export function clerkMessage(err: unknown, fallback: string): string {
  const first = (err as { errors?: { code?: string; message?: string; longMessage?: string }[] } | null)
    ?.errors?.[0];
  if (!first) return fallback;
  if (first.code === 'form_password_length_too_short') {
    // The minimum is a Clerk dashboard setting, so read it instead of copying it.
    const min = /\d+/.exec(first.longMessage ?? first.message ?? '')?.[0];
    return min ? `密碼至少需要 ${min} 個字元。` : '密碼太短，請使用較長的密碼。';
  }
  return (first.code && CLERK_MESSAGES[first.code]) || fallback;
}
