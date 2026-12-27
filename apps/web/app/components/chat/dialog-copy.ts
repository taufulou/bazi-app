/**
 * Single source of truth for all chat dialog/banner copy strings (zh-TW).
 *
 * Per plan section "Chat Dialog Copy". Each dialog has a unique key for
 * analytics tracking. Layout convention: secondary action on left
 * (outlined), primary action on right (filled, recommended).
 */

import { CHAT_CONSECUTIVE_REFUSE_REFUND_LIMIT } from '@repo/shared';
import type { ChatDialogKey } from '../../lib/chat-types';

export type { ChatDialogKey };

// ============================================================
// Dialog 1 — Credit-extension prompt
// ============================================================

/** `started` is false before the first message, when nothing has been «used up» yet. */
export const EXTEND_STANDARD = {
  key: 'extend_standard' as const,
  title: ({ started }: { started: boolean }) =>
    started ? '此對話的訊息已用完' : '開始與 AI 命理師對話',
  body: ({ started }: { started: boolean }) =>
    started
      ? ['支付 1 點，可繼續對話 10 則', '此對話最多可進行至第 30 則']
      : ['支付 1 點，可對話 10 則'],
  secondary: ({ started }: { started: boolean }) => ({
    label: started ? '結束此對話' : '取消',
    action: 'cancel' as const,
  }),
  primary: { label: '支付 1 點', action: 'extend' as const },
};

// ============================================================
// Dialog 2 — Soft warning at turn 20, no paid balance
// ============================================================

export const TURN20_WARNING_ZERO_BALANCE = {
  key: 'turn20_warning_zero_balance' as const,
  title: '已對話 20 則',
  warning: '對話越長，AI 準確度可能下降',
  body: [
    '此對話最多可進行至第 30 則 (再 10 則)',
    '請選擇繼續方式：',
  ],
  // The "繼續此對話" cost is dynamic. If the user's monthly free quota
  // already covers the remaining session capacity (e.g. PRO tier user with
  // 10 free chats left at msg 20 + 10 messages until cap = no extension
  // needed), the click is free — show 「免費」 not 「1 點數」 to avoid
  // misleading the user. The backend handler in ChatDrawer.tsx mirrors
  // this logic and skips purchaseExtension() in the same condition.
  secondary: ({ freeCovers }: { freeCovers: boolean }) => ({
    label: '繼續此對話',
    sublabel: freeCovers
      ? '免費\n再 10 則後結束'
      : '1 點數\n再 10 則後結束',
    action: 'continue_paid' as const,
  }),
  primary: {
    label: '開啟新對話',
    sublabel: '1 點數\n全新 10 則\nAI 重新讀取完整命盤',
    action: 'new_session' as const,
  },
};

// ============================================================
// Dialog 3 — Soft warning at turn 20, paid balance remaining
// ============================================================

export const TURN20_WARNING_WITH_BALANCE = {
  key: 'turn20_warning_with_balance' as const,
  title: '已對話 20 則',
  warning: '對話越長，AI 準確度可能下降',
  body: ({ remainingPaid }: { remainingPaid: number }) => [
    `您還有 ${remainingPaid} 則已付費對話可繼續使用 (免再付費)`,
  ],
  secondary: ({ remainingPaid }: { remainingPaid: number }) => ({
    label: '開啟新對話',
    sublabel: `1 點數\n⚠️ 將失去剩餘\n${remainingPaid} 則已付費`,
    action: 'new_session' as const,
  }),
  primary: ({ remainingPaid }: { remainingPaid: number }) => ({
    label: '繼續此對話',
    sublabel: `免費 (用剩餘 ${remainingPaid} 則)`,
    action: 'continue_free' as const,
  }),
};

// ============================================================
// Dialog 4 — Edge case at msg 25 / partial-credit warning
// ============================================================

export const NEAR_CAP_WARNING = {
  key: 'near_cap_warning' as const,
  title: ({ remaining }: { remaining: number }) =>
    `此對話即將達上限 (剩餘 ${remaining} 則)`,
  body: ['選擇繼續方式：'],
  secondary: ({ remaining }: { remaining: number }) => ({
    label: '繼續此對話',
    sublabel: `1 點數\n⚠️ 僅可再使用 ${remaining}\n則就結束`,
    action: 'continue_paid' as const,
  }),
  primary: {
    label: '開啟新對話',
    sublabel: '1 點數\n全新 10 則\nAI 重新讀取完整命盤',
    action: 'new_session' as const,
  },
};

// ============================================================
// Dialog 5 — Hard cap reached
// ============================================================

export const HARD_CAP_REACHED = {
  key: 'hard_cap_reached' as const,
  title: '此對話已達 30 則上限',
  body: [
    '請開啟新對話繼續詢問',
    '新對話 AI 會重新讀取完整命盤資料',
  ],
  primary: { label: '開啟新對話 (1 點數)', action: 'new_session' as const },
  closeable: false,
};

// ============================================================
// Dialog 6 — Confirm new session with unused paid chats
// ============================================================

export const NEW_SESSION_LOSE_PAID = {
  key: 'new_session_lose_paid' as const,
  title: ({ unused }: { unused: number }) =>
    `⚠️ 您將失去 ${unused} 則已付費對話`,
  body: ({ unused }: { unused: number }) => [
    `當前對話還有 ${unused} 則已付費對話未使用`,
    `開啟新對話將失去這 ${unused} 則`,
    '建議：先用完當前對話的付費訊息',
  ],
  secondary: { label: '仍要開啟新對話', sublabel: '1 點數', action: 'force_new_session' as const },
  primary: { label: '回到當前對話', sublabel: '(取消)', action: 'cancel' as const },
};

// ============================================================
// Dialog 7 — Topic-boundary refuse cap reached (Phase Fortune+)
// ============================================================

/**
 * Fires when `ChatSession.consecutiveRefuses` >= the warning threshold
 * (CHAT_CONSECUTIVE_REFUSE_WARNING_THRESHOLD in @repo/shared, currently 3).
 *
 * At this point the cost-defense policy kicks in:
 *  - The 1st and 2nd consecutive off-topic Qs were auto-refunded (forgive
 *    occasional mistakes).
 *  - The 3rd onward is NO LONGER refunded — user pays for repeated off-topic
 *    spam (covers our Anthropic API spend on refuse generations).
 *
 * Counter resets whenever the user asks an in-topic question.
 *
 * Closeable, no destructive action — purely informational + single «OK»
 * confirmation. Re-fires only if counter hits the threshold AGAIN after
 * a reset (rare).
 */
export const REFUSE_LIMIT_REACHED = {
  key: 'refuse_limit_reached' as const,
  title: '超出範圍提醒',
  warning: '您最近多個問題都超出本服務範圍',
  // Body lines are templatized from CHAT_CONSECUTIVE_REFUSE_REFUND_LIMIT so
  // the displayed count stays in sync if the policy ever changes (e.g.,
  // bump to LIMIT=3 → body auto-reads «前 3 個…»). No drift between code
  // semantics and user-facing copy.
  body: [
    `前 ${CHAT_CONSECUTIVE_REFUSE_REFUND_LIMIT} 個超出範圍問題已自動退款，但後續超出範圍問題仍會扣除訊息額度`,
    '若想了解命格、感情、事業、流年等深入分析，請查閱對應的解讀服務',
  ],
  primary: { label: '我知道了', action: 'cancel' as const },
  closeable: true,
};

// ============================================================
// Persistent UI strings
// ============================================================

/** Header quota badge text. */
export function quotaBadgeText(args: {
  chatsUsed: number;
  monthlyQuota: number;
  paidRemaining: number;
}): string {
  const { chatsUsed, monthlyQuota, paidRemaining } = args;
  if (chatsUsed < monthlyQuota) {
    const remaining = monthlyQuota - chatsUsed;
    return `本月剩餘免費對話：${remaining} / ${monthlyQuota}`;
  }
  return `本月免費對話已用完  •  此對話剩餘付費：${paidRemaining} 則`;
}

/** Persistent footer disclaimer. Load-bearing per plan. */
export const DISCLAIMER_FOOTER = '本服務僅供參考與娛樂用途，不構成任何專業建議';

// ============================================================
// Dialog action types (discriminator for UI dispatcher)
// ============================================================

export type DialogAction =
  | 'cancel'
  | 'extend'
  | 'continue_paid'
  | 'continue_free'
  | 'new_session'
  | 'force_new_session';
