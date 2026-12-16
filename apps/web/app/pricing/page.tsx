"use client";

import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { useSearchParams, useRouter } from "next/navigation";
import { useAuth } from "@clerk/nextjs";
import { CHAT_FREE_QUOTA_BY_TIER, DEFAULT_PLANS } from "@repo/shared";
import {
  createSubscriptionCheckout,
  upgradeSubscription,
  getSubscriptionStatus,
  stripeSubscriptionOf,
  STORE_MANAGED_NOTE,
  type StripeSubscriptionSummary,
} from "../lib/api";
import styles from "./page.module.css";
import { PAID_TIER_NAMES } from "../lib/tier-names";

// ============================================================
// Plan metadata (features, descriptions, CTA text)
// ============================================================

interface PlanInfo {
  key: keyof typeof DEFAULT_PLANS;
  name: string;
  description: string;
  features: string[];
  readingsLabel: string;
  isRecommended: boolean;
}

/** What every paid tier adds besides its credits — verified against the API. */
const MEMBER_FEATURES = [
  "日運、月運、年運可查看更多日期",
  "點開命盤術語，看依您命盤的個人化解說",
];

// ⚠️ Sell only what the API does. Until 2026-11-25 this page counted CREDITS as
// readings (「每月 5 次解讀」 — a reading costs 3), gated reading types by tier
// (any account can unlock any type with credits) and listed PDF export, priority
// AI and VIP support, none of which exist. test/pricing-page.spec.tsx pins it.
const PLANS: PlanInfo[] = [
  {
    key: "basic",
    name: PAID_TIER_NAMES.BASIC,
    description: "適合初次體驗八字命理的用戶",
    features: [...MEMBER_FEATURES, `每月 ${CHAT_FREE_QUOTA_BY_TIER.BASIC} 則 AI 命理師對話`],
    readingsLabel: "每月 5 點",
    isRecommended: false,
  },
  {
    key: "pro",
    name: PAID_TIER_NAMES.PRO,
    description: "全方位命理分析，適合深度探索命運",
    features: [...MEMBER_FEATURES, `每月 ${CHAT_FREE_QUOTA_BY_TIER.PRO} 則 AI 命理師對話`],
    readingsLabel: "每月 15 點",
    isRecommended: true,
  },
  {
    key: "master",
    name: PAID_TIER_NAMES.MASTER,
    description: "點數最多，專為命理愛好者打造",
    features: [...MEMBER_FEATURES, `每月 ${CHAT_FREE_QUOTA_BY_TIER.MASTER} 則 AI 命理師對話`],
    readingsLabel: "每月 50 點",
    isRecommended: false,
  },
];

// Comparison table rows: [featureLabel, free, basic, pro, master]
type ComparisonValue = string | boolean;
const COMPARISON_ROWS: [string, ComparisonValue, ComparisonValue, ComparisonValue, ComparisonValue][] = [
  ["每月點數", false, "5 點", "15 點", "50 點"],
  ["四柱排盤", true, true, true, true],
  ["日運、月運、年運", "當期", "更多日期", "更多日期", "更多日期"],
  ["命盤術語個人化解說", false, true, true, true],
  [
    "AI 命理師對話（每月）",
    "以點數使用",
    ...(["BASIC", "PRO", "MASTER"].map((t) => `${CHAT_FREE_QUOTA_BY_TIER[t]} 則`) as [string, string, string]),
  ],
  ["深入解讀（終身運、流年、事業、愛情、感情合盤）", "以點數解鎖", "以點數解鎖", "以點數解鎖", "以點數解鎖"],
];

// ============================================================
// Helper: calculate savings percentage
// ============================================================

const TIER_META: Record<string, { name: string }> = {
  FREE: { name: "免費方案" },
  BASIC: { name: PAID_TIER_NAMES.BASIC },
  PRO: { name: PAID_TIER_NAMES.PRO },
  MASTER: { name: PAID_TIER_NAMES.MASTER },
};

function calcSavingsPercent(monthly: number, annual: number): number {
  const fullYearPrice = monthly * 12;
  return Math.round(((fullYearPrice - annual) / fullYearPrice) * 100);
}

// ============================================================
// Component
// ============================================================

export default function PricingPage() {
  const [isAnnual, setIsAnnual] = useState(false);
  const [loadingPlan, setLoadingPlan] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; type: "success" | "info" } | null>(null);
  const [currentTier, setCurrentTier] = useState<string>("FREE");
  const [changeTarget, setChangeTarget] = useState<{ key: string; name: string; direction: "upgrade" | "downgrade" } | null>(null);
  // 1B item 5. A failed status fetch must NOT read as FREE: that offered
  // 立即訂閱 — a second, parallel subscription — to a paying member.
  const [statusState, setStatusState] = useState<"loading" | "ok" | "error">("loading");
  const [stripeSub, setStripeSub] = useState<StripeSubscriptionSummary | null>(null);
  const [statusAttempt, setStatusAttempt] = useState(0);

  const { isSignedIn, getToken } = useAuth();
  const router = useRouter();
  const searchParams = useSearchParams();

  // ---- Fetch current user tier + detect billing cycle ----
  useEffect(() => {
    if (!isSignedIn) {
      setCurrentTier("FREE");
      setStripeSub(null);
      setStatusState("ok");
      return;
    }
    setStatusState("loading");
    (async () => {
      try {
        const token = await getToken();
        if (!token) throw new Error("no token");
        const status = await getSubscriptionStatus(token);
        setCurrentTier(status.subscriptionTier);
        setStripeSub(stripeSubscriptionOf(status));
        setStatusState("ok");

        // Detect billing cycle from subscription period dates
        if (status.activeSubscription) {
          const start = new Date(status.activeSubscription.currentPeriodStart).getTime();
          const end = new Date(status.activeSubscription.currentPeriodEnd).getTime();
          const daysDiff = (end - start) / (1000 * 60 * 60 * 24);
          setIsAnnual(daysDiff > 180);
        }
        // If no active subscription (FREE user), leave isAnnual at default false
      } catch {
        setStatusState("error");
      }
    })();
  }, [isSignedIn, getToken, statusAttempt]);

  // Paid with no Stripe row → the membership is App Store / Google Play. Its
  // plan can only change on the phone; `upgradeSubscription` is Stripe-only and
  // would 404.
  const storeGoverned = statusState === "ok" && currentTier !== "FREE" && !stripeSub;
  // Every plan CTA waits for a known status — never act on a guessed tier.
  const ctaBlocked = statusState !== "ok";

  // ---- Handle success/cancel query params ----
  useEffect(() => {
    const subscription = searchParams.get("subscription");
    const cancelled = searchParams.get("cancelled");

    if (subscription === "success") {
      setToast({ message: "訂閱成功！歡迎加入", type: "success" });
    } else if (cancelled === "true") {
      setToast({ message: "已取消結帳流程，您可隨時再訂閱", type: "info" });
    }
  }, [searchParams]);

  // ---- Auto-dismiss toast ----
  useEffect(() => {
    if (toast) {
      const timer = setTimeout(() => setToast(null), 5000);
      return () => clearTimeout(timer);
    }
  }, [toast]);

  // ---- Handle plan change (upgrade or downgrade via Stripe API) ----
  const handlePlanChange = useCallback(
    async (planKey: string, direction: "upgrade" | "downgrade") => {
      setChangeTarget(null);
      setError(null);
      setLoadingPlan(planKey);

      try {
        const token = await getToken();
        if (!token) throw new Error("無法取得認證令牌，請重新登入");

        const res = await upgradeSubscription(token, {
          planSlug: planKey,
          billingCycle: isAnnual ? "annual" : "monthly",
        });

        // Render the EFFECTIVE tier, not the requested one. They differ when the
        // user also holds a higher-tier subscription from another store (Apple /
        // Google): changing the Stripe plan does not lower what they actually
        // have. Falls back to the request only if the server predates the field.
        setCurrentTier(res.effectiveTier ?? planKey.toUpperCase());
        setToast({
          message: direction === "upgrade" ? "方案升級成功！" : "方案已變更成功！",
          type: "success",
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "變更方案時發生錯誤，請稍後再試";
        setError(message);
      } finally {
        setLoadingPlan(null);
      }
    },
    [isAnnual, getToken],
  );

  // ---- Handle checkout ----
  const handleCheckout = useCallback(
    async (planKey: string) => {
      setError(null);

      // Not signed in → redirect to sign-in with return URL
      if (!isSignedIn) {
        window.location.href = `/sign-in?redirect_url=${encodeURIComponent("/pricing")}`;
        return;
      }

      setLoadingPlan(planKey);

      try {
        const token = await getToken();
        if (!token) {
          throw new Error("無法取得認證令牌，請重新登入");
        }

        const origin = window.location.origin;
        const session = await createSubscriptionCheckout(token, {
          planSlug: planKey,
          billingCycle: isAnnual ? "annual" : "monthly",
          successUrl: `${origin}/?subscription=success`,
          cancelUrl: `${origin}/pricing?cancelled=true`,
        });

        // Redirect to Stripe Checkout
        window.location.href = session.url;
      } catch (err: unknown) {
        const message =
          err instanceof Error ? err.message : "結帳時發生錯誤，請稍後再試";
        setError(message);
        setLoadingPlan(null);
      }
    },
    [isSignedIn, isAnnual, getToken],
  );

  return (
    <div className={styles.pageContainer}>
      {/* ---- Toast Notification ---- */}
      {toast && (
        <div
          className={`${styles.toast} ${toast.type === "success" ? styles.toastSuccess : styles.toastInfo}`}
          role="alert"
        >
          <span>{toast.message}</span>
          <button
            className={styles.toastClose}
            onClick={() => setToast(null)}
            aria-label="關閉通知"
          >
            &times;
          </button>
        </div>
      )}

      {/* ---- Back Button ---- */}
      <button className={styles.backButton} onClick={() => router.back()} aria-label="返回上一頁">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="10 2 4 8 10 14" /></svg>
        返回
      </button>

      {/* ---- Header ---- */}
      <header className={styles.header}>
        <h1 className={styles.pageTitle}>選擇您的方案</h1>
        <p className={styles.pageSubtitle}>
          從免費排盤到深入解讀，找到最適合您的方案
        </p>
      </header>

      {/* ---- Error Banner ---- */}
      {error && (
        <div className={styles.errorBanner} role="alert">
          <span>{error}</span>
          <button
            className={styles.errorClose}
            onClick={() => setError(null)}
            aria-label="關閉錯誤"
          >
            &times;
          </button>
        </div>
      )}

      {/* ---- Billing Toggle ---- */}
      <div className={styles.billingToggle}>
        <span
          className={`${styles.billingLabel} ${!isAnnual ? styles.billingLabelActive : ""}`}
          onClick={() => setIsAnnual(false)}
        >
          月繳
        </span>

        <div
          className={styles.toggleTrack}
          onClick={() => setIsAnnual((prev) => !prev)}
          role="switch"
          aria-checked={isAnnual}
          aria-label="切換月繳或年繳"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setIsAnnual((prev) => !prev);
            }
          }}
        >
          <div
            className={`${styles.toggleThumb} ${isAnnual ? styles.toggleThumbAnnual : ""}`}
          />
        </div>

        <span
          className={`${styles.billingLabel} ${isAnnual ? styles.billingLabelActive : ""}`}
          onClick={() => setIsAnnual(true)}
        >
          年繳
        </span>

        {isAnnual && <span className={styles.savingsBadge}>最高省 33%</span>}
      </div>

      {statusState === "error" && (
        <div className={styles.statusError} role="alert">
          <span>無法載入您目前的方案，暫時無法變更或訂閱。</span>
          <button type="button" onClick={() => setStatusAttempt((n) => n + 1)}>
            重新載入
          </button>
        </div>
      )}

      {storeGoverned && <p className={styles.storeNote}>{STORE_MANAGED_NOTE}</p>}

      {/* ---- Plan Cards ---- */}
      <div className={styles.plansGrid}>
        {PLANS.map((plan) => {
          const defaults = DEFAULT_PLANS[plan.key];
          const monthlyPrice = defaults.priceMonthly;
          const annualPrice = defaults.priceAnnual;
          const displayPrice = isAnnual
            ? (annualPrice / 12).toFixed(2)
            : monthlyPrice.toFixed(2);
          const savings = calcSavingsPercent(monthlyPrice, annualPrice);
          const isLoading = loadingPlan === plan.key;

          // Determine relationship between current tier and this plan
          const TIER_ORDER: Record<string, number> = { FREE: 0, BASIC: 1, PRO: 2, MASTER: 3 };
          const planTier = plan.key.toUpperCase();
          const currentLevel = TIER_ORDER[currentTier] ?? 0;
          const planLevel = TIER_ORDER[planTier] ?? 0;
          const isCurrentPlan = currentTier === planTier;
          const isUpgrade = planLevel > currentLevel;
          const isDowngrade = planLevel < currentLevel;

          return (
            <div
              key={plan.key}
              className={`${styles.planCard} ${plan.isRecommended ? styles.planCardRecommended : ""} ${isCurrentPlan ? styles.planCardCurrent : ""}`}
            >
              {isCurrentPlan && (
                <div className={styles.currentBadge}>目前方案</div>
              )}
              {plan.isRecommended && !isCurrentPlan && (
                <div className={styles.recommendedBadge}>推薦</div>
              )}

              <h2 className={styles.planName}>{plan.name}</h2>
              <p className={styles.planDescription}>{plan.description}</p>

              {/* Price */}
              <div className={styles.priceBlock}>
                <div className={styles.priceRow}>
                  <span className={styles.priceCurrency}>$</span>
                  <span className={styles.priceAmount}>{displayPrice}</span>
                  <span className={styles.pricePeriod}>/月</span>
                </div>
                {isAnnual && (
                  <div className={styles.priceAnnualNote}>
                    年繳 ${annualPrice.toFixed(2)}/年
                    <span className={styles.priceOriginal}>
                      ${(monthlyPrice * 12).toFixed(2)}
                    </span>
                    {" "}省 {savings}%
                  </div>
                )}
              </div>

              {/* Readings count */}
              <div className={styles.readingsCount}>{plan.readingsLabel}</div>

              {/* Feature list */}
              <ul className={styles.featureList}>
                {plan.features.map((feat) => (
                  <li key={feat} className={styles.featureItem}>
                    <span className={styles.featureCheck}>&#10003;</span>
                    <span>{feat}</span>
                  </li>
                ))}
              </ul>

              {/* CTA Button — context-aware */}
              {isCurrentPlan ? (
                <Link href="/dashboard/subscription" className={`${styles.ctaButton} ${styles.ctaCurrent}`}>
                  管理訂閱
                </Link>
              ) : storeGoverned ? (
                <p className={styles.ctaNote}>請於手機的訂閱設定變更</p>
              ) : currentTier === "FREE" && stripeSub ? (
                // A PAST_DUE Stripe member reads as FREE. Fixing the card in the
                // portal recovers the existing subscription; a checkout here
                // would bill a second one (the API refuses it with 409 anyway).
                <Link href="/dashboard/subscription" className={`${styles.ctaButton} ${styles.ctaCurrent}`}>
                  管理訂閱
                </Link>
              ) : isDowngrade ? (
                <button
                  className={`${styles.ctaButton} ${styles.ctaDowngrade} ${isLoading ? styles.ctaLoading : ""}`}
                  onClick={() => setChangeTarget({ key: plan.key, name: plan.name, direction: "downgrade" })}
                  disabled={loadingPlan !== null || ctaBlocked}
                >
                  {isLoading ? (
                    <span className={styles.spinner} aria-label="載入中" />
                  ) : (
                    "降級方案"
                  )}
                </button>
              ) : isUpgrade && currentTier !== "FREE" ? (
                <button
                  className={`${styles.ctaButton} ${plan.isRecommended ? styles.ctaPrimary : styles.ctaSecondary} ${isLoading ? styles.ctaLoading : ""}`}
                  onClick={() => setChangeTarget({ key: plan.key, name: plan.name, direction: "upgrade" })}
                  disabled={loadingPlan !== null || ctaBlocked}
                >
                  {isLoading ? (
                    <span className={styles.spinner} aria-label="載入中" />
                  ) : (
                    "升級方案"
                  )}
                </button>
              ) : (
                <button
                  className={`${styles.ctaButton} ${plan.isRecommended ? styles.ctaPrimary : styles.ctaSecondary} ${isLoading ? styles.ctaLoading : ""}`}
                  onClick={() => handleCheckout(plan.key)}
                  disabled={loadingPlan !== null || ctaBlocked}
                  aria-busy={isLoading}
                >
                  {isLoading ? (
                    <span className={styles.spinner} aria-label="載入中" />
                  ) : (
                    "立即訂閱"
                  )}
                </button>
              )}
            </div>
          );
        })}
      </div>

      {/* ---- Free Tier ---- */}
      <section className={styles.freeSection}>
        <h2 className={styles.freeSectionTitle}>免費體驗</h2>
        <p className={styles.freeSectionSubtitle}>
          無需付費，即可體驗基礎八字分析功能
        </p>

        {/* Comparison Table */}
        <div className={styles.comparisonWrapper}>
          <table className={styles.comparisonTable}>
            <thead>
              <tr>
                <th>功能</th>
                <th>免費</th>
                <th>{PAID_TIER_NAMES.BASIC}</th>
                <th className={styles.comparisonHeaderRecommended}>{PAID_TIER_NAMES.PRO}</th>
                <th>{PAID_TIER_NAMES.MASTER}</th>
              </tr>
            </thead>
            <tbody>
              {COMPARISON_ROWS.map(([label, free, basic, pro, master]) => (
                <tr key={label}>
                  <td>{label}</td>
                  {[free, basic, pro, master].map((val, idx) => (
                    <td
                      key={idx}
                      className={idx === 2 ? styles.comparisonHighlightCol : undefined}
                    >
                      {renderComparisonValue(val)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* ---- Credit Store CTA ---- */}
      <div className={styles.creditStoreCta}>
        <div className={styles.creditStoreInner}>
          <span className={styles.creditStoreIcon}>💎</span>
          <div className={styles.creditStoreText}>
            <h3 className={styles.creditStoreTitle}>只需要點數？</h3>
            <p className={styles.creditStoreDesc}>
              不想訂閱也能使用 — 直接購買點數套餐，大量購買更優惠
            </p>
          </div>
          <Link href="/store" className={styles.creditStoreBtn}>購買點數 →</Link>
        </div>
      </div>

      {/* ---- Subscription Management Link (for logged-in users) ---- */}
      {isSignedIn && (
        <div className={styles.manageLinkWrapper}>
          <Link href="/dashboard/subscription" className={styles.manageLink}>
            管理我的訂閱
          </Link>
        </div>
      )}

      {/* ---- Bottom Note ---- */}
      <p className={styles.bottomNote}>
        所有方案均可隨時取消。年繳方案將按年度收費，取消後服務持續至到期日。
        <br />
        如有任何問題，請
        <Link href="/contact" className={styles.bottomNoteLink}>聯絡我們</Link>
        。
      </p>

      {/* ---- Plan Change Confirmation Modal (Upgrade / Downgrade) ---- */}
      {changeTarget && (() => {
        const targetPlan = PLANS.find((p) => p.key === changeTarget.key);
        const targetDefaults = targetPlan ? DEFAULT_PLANS[targetPlan.key] : null;
        const targetPrice = targetDefaults
          ? isAnnual
            ? `$${(targetDefaults.priceAnnual / 12).toFixed(2)}/月（年繳 $${targetDefaults.priceAnnual.toFixed(2)}/年）`
            : `$${targetDefaults.priceMonthly.toFixed(2)}/月`
          : "";
        const isUpgradeModal = changeTarget.direction === "upgrade";

        return (
          <div className={styles.upgradeOverlay} onClick={() => setChangeTarget(null)}>
            <div className={styles.upgradeDialog} onClick={(e) => e.stopPropagation()}>
              <h3 className={styles.upgradeDialogTitle}>
                {isUpgradeModal ? "確認升級方案" : "確認降級方案"}
              </h3>
              <p className={styles.upgradeDialogText}>
                您即將從{" "}
                <strong>{TIER_META[currentTier]?.name || currentTier}</strong>{" "}
                {isUpgradeModal ? "升級" : "降級"}至{" "}
                <strong>{changeTarget.name}</strong>。
              </p>
              <div className={styles.upgradeDialogPrice}>
                {targetPrice}
              </div>
              <p className={styles.upgradeDialogNote}>
                計費方式：{isAnnual ? "年繳" : "月繳"}
                <br />
                {isUpgradeModal
                  ? "升級後將立即生效，差額將按比例計算並從您的付款方式扣款。"
                  : "降級後將立即生效，多餘的費用將按比例退回或轉為帳戶餘額。降級後每月點數與 AI 對話則數將減少。"}
              </p>
              <div className={styles.upgradeDialogActions}>
                <button
                  className={styles.upgradeDialogCancel}
                  onClick={() => setChangeTarget(null)}
                >
                  取消
                </button>
                <button
                  className={isUpgradeModal ? styles.upgradeDialogConfirm : styles.downgradeDialogConfirm}
                  onClick={() => handlePlanChange(changeTarget.key, changeTarget.direction)}
                  disabled={loadingPlan !== null}
                >
                  {loadingPlan === changeTarget.key ? (
                    <span className={styles.spinner} aria-label="載入中" />
                  ) : isUpgradeModal ? (
                    "確認升級"
                  ) : (
                    "確認降級"
                  )}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}

// ============================================================
// Helpers
// ============================================================

function renderComparisonValue(val: ComparisonValue) {
  if (val === true) {
    return <span className={styles.checkIcon}>&#10003;</span>;
  }
  if (val === false) {
    return <span className={styles.crossIcon}>&mdash;</span>;
  }
  return <span>{val}</span>;
}
