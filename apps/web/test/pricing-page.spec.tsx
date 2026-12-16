/**
 * Tests for PricingPage component.
 * Validates plan display, monthly-only billing, CTA checkout flow,
 * toast notifications, and sign-in redirect.
 */
import { render, screen, fireEvent, waitFor, within} from '@testing-library/react';
import PricingPage from '../app/pricing/page';

// ============================================================
// Mocks
// ============================================================

const mockGetToken = jest.fn();
let mockIsSignedIn = false;

jest.mock('@clerk/nextjs', () => ({
  useAuth: () => ({
    getToken: mockGetToken,
    isSignedIn: mockIsSignedIn,
  }),
  useUser: () => ({
    user: mockIsSignedIn ? { id: 'user-1' } : null,
  }),
}));

// Mock Next.js hooks
const mockSearchParams = new URLSearchParams();
const mockRouterBack = jest.fn();

jest.mock('next/navigation', () => ({
  useSearchParams: () => mockSearchParams,
  // `page.tsx` gained `useRouter()` for its back button in 303fc15. This mock
  // was never extended, so every test in this file died on
  // `useRouter is not a function` — invisibly, because web jest is not in CI.
  useRouter: () => ({
    back: mockRouterBack,
    push: jest.fn(),
    replace: jest.fn(),
    refresh: jest.fn(),
    prefetch: jest.fn(),
    forward: jest.fn(),
  }),
}));

jest.mock('next/link', () => {
  return ({ children, href, ...props }: { children: React.ReactNode; href: string; className?: string }) => (
    <a href={href} {...props}>{children}</a>
  );
});

// Mock API functions
const mockCreateSubscriptionCheckout = jest.fn();
const mockGetSubscriptionStatus = jest.fn();
const mockUpgradeSubscription = jest.fn();
jest.mock('../app/lib/api', () => ({
  createSubscriptionCheckout: (...args: unknown[]) => mockCreateSubscriptionCheckout(...args),
  getSubscriptionStatus: (...args: unknown[]) => mockGetSubscriptionStatus(...args),
  upgradeSubscription: (...args: unknown[]) => mockUpgradeSubscription(...args),
  // Real implementations — the store/Stripe decision lives in these.
  stripeSubscriptionOf: jest.requireActual('../app/lib/api').stripeSubscriptionOf,
  STORE_MANAGED_NOTE: jest.requireActual('../app/lib/api').STORE_MANAGED_NOTE,
}));

const FREE_STATUS = {
  subscriptionTier: 'FREE',
  credits: 0,
  activeSubscription: null,
  stripeSubscription: null,
};

const row = (over: Record<string, unknown> = {}) => ({
  planTier: 'PRO',
  platform: 'STRIPE',
  currentPeriodStart: '2026-11-01T00:00:00Z',
  currentPeriodEnd: '2026-12-01T00:00:00Z',
  status: 'ACTIVE',
  cancelledAt: null,
  ...over,
});

/** Signed-in CTAs are disabled until the status is known (1B item 5). */
async function waitForStatus() {
  await waitFor(() => expect(ctaFor('專業會員')).not.toBeDisabled());
}

// Mock @repo/shared
jest.mock('@repo/shared', () => ({
  CHAT_FREE_QUOTA_BY_TIER: { FREE: 0, BASIC: 15, PRO: 30, MASTER: 60 },
  DEFAULT_PLANS: {
    basic: { priceMonthly: 4.99, priceAnnual: 39.99, readingsPerMonth: 5 },
    pro: { priceMonthly: 9.99, priceAnnual: 79.99, readingsPerMonth: 15 },
    master: { priceMonthly: 19.99, priceAnnual: 159.99, readingsPerMonth: 50 },
  },
}));

// ============================================================
// Tests
// ============================================================

/**
 * The subscribe CTA, scoped to one plan card.
 *
 * ⚠️ These tests used to do `screen.getByText('立即訂閱')`, which worked only
 * while exactly one plan rendered that label. There are three, so it threw
 * "found multiple elements" — and separately the label itself changed from
 * 選擇方案. Both went unnoticed because web jest is not in CI.
 *
 * Scoping by card rather than by index so a reordering of the plans cannot
 * silently point these assertions at the wrong plan.
 */
function ctaFor(planName: string): HTMLElement {
  const heading = screen
    .getAllByText(planName)
    .find((el) => el.tagName === 'H2' && /planName/.test(el.className));
  if (!heading) throw new Error(`No plan card heading found for "${planName}"`);
  const card = heading.closest('[class*="planCard"]');
  if (!card) throw new Error(`Plan heading for "${planName}" is not inside a plan card`);
  return within(card as HTMLElement).getByRole('button');
}

describe('PricingPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsSignedIn = false;
    mockGetToken.mockResolvedValue('test-token');
    mockGetSubscriptionStatus.mockResolvedValue(FREE_STATUS);
    // Reset search params
    mockSearchParams.delete('subscription');
    mockSearchParams.delete('cancelled');
  });

  it('renders all three plan cards with names', () => {
    render(<PricingPage />);

    // Plan names appear in card headings + comparison table headers
    expect(screen.getAllByText('基礎會員').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('專業會員').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('大師會員').length).toBeGreaterThanOrEqual(1);
  });

  it('shows monthly prices', () => {
    render(<PricingPage />);

    expect(screen.getByText('4.99')).toBeInTheDocument();
    expect(screen.getByText('9.99')).toBeInTheDocument();
    expect(screen.getByText('19.99')).toBeInTheDocument();
  });

  // An annual payment buys one month of credits, so annual is not sold (todo #28).
  it('offers no annual billing: no toggle, no annual price, no annual wording', () => {
    const { container } = render(<PricingPage />);

    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(container.textContent).toContain('所有方案均按月收費');
    // 年運 / 流年 are readings, so match billing phrases rather than 年 alone.
    expect(container.textContent).not.toMatch(/年繳|年費|年度收費|\/年|省 ?\d+%/);
    for (const annual of ['3.33', '6.67', '13.33', '39.99', '79.99', '159.99']) {
      expect(container.textContent).not.toContain(annual);
    }
  });

  it('shows recommended badge on Pro plan', () => {
    render(<PricingPage />);

    expect(screen.getByText('推薦')).toBeInTheDocument();
  });

  it('shows comparison table', () => {
    render(<PricingPage />);

    expect(screen.getByText('免費體驗')).toBeInTheDocument();
    expect(screen.getByText('每月點數')).toBeInTheDocument();
    expect(screen.getByText('四柱排盤')).toBeInTheDocument();
  });

  it('sells only what the API does: credits, not readings; nothing unbuilt', () => {
    const { container } = render(<PricingPage />);
    const text = container.textContent ?? '';
    for (const credits of ['每月 5 點', '每月 15 點', '每月 50 點']) expect(text).toContain(credits);
    for (const chats of ['15 則', '30 則', '60 則']) expect(text).toContain(`每月 ${chats} AI 命理師對話`);
    expect(text).not.toMatch(/無限|次解讀|次命理解讀|解讀次數|終身）|預覽|PDF|優先|VIP|搶先|免費解讀/);
  });

  it('renders CTA as buttons (not links)', () => {
    render(<PricingPage />);

    const ctaButtons = screen.getAllByRole('button');
    const planButtons = ctaButtons.filter(
      (btn) => btn.textContent === '立即訂閱' || btn.textContent === '選擇方案'
    );
    expect(planButtons).toHaveLength(3);
  });

  it('does not call API for unauthenticated users on CTA click', () => {
    mockIsSignedIn = false;

    render(<PricingPage />);

    fireEvent.click(ctaFor('基礎會員'));

    // API should NOT be called — user is redirected to sign-in instead
    expect(mockCreateSubscriptionCheckout).not.toHaveBeenCalled();
  });

  it('calls createSubscriptionCheckout on CTA click for signed-in user', async () => {
    mockIsSignedIn = true;
    mockCreateSubscriptionCheckout.mockResolvedValue({
      url: 'https://checkout.stripe.com/session_123',
      sessionId: 'cs_123',
    });

    render(<PricingPage />);
    await waitForStatus();

    fireEvent.click(ctaFor('專業會員'));

    await waitFor(() => {
      expect(mockCreateSubscriptionCheckout).toHaveBeenCalledWith(
        'test-token',
        expect.objectContaining({
          planSlug: 'pro',
          billingCycle: 'monthly',
        }),
      );
    });
  });

  it('a member whose current period is a YEAR still sees and requests monthly', async () => {
    const yearly = row({ currentPeriodEnd: '2027-11-01T00:00:00Z' });
    mockIsSignedIn = true;
    mockGetSubscriptionStatus.mockResolvedValue({
      subscriptionTier: 'PRO',
      credits: 5,
      activeSubscription: yearly,
      stripeSubscription: yearly,
    });
    mockUpgradeSubscription.mockResolvedValue({ success: true, newTier: 'MASTER', effectiveTier: 'MASTER' });

    const { container } = render(<PricingPage />);
    await waitFor(() => expect(screen.getByText('升級方案')).not.toBeDisabled());
    fireEvent.click(screen.getByText('升級方案'));
    expect(container.textContent).toContain('$19.99/月');
    expect(container.textContent).not.toMatch(/年繳|159\.99/);

    fireEvent.click(screen.getByText('確認升級'));
    await waitFor(() =>
      expect(mockUpgradeSubscription).toHaveBeenCalledWith('test-token', {
        planSlug: 'master',
        billingCycle: 'monthly',
      }),
    );
  });

  it('shows error when checkout fails', async () => {
    mockIsSignedIn = true;
    mockCreateSubscriptionCheckout.mockRejectedValue(new Error('Stripe error'));

    render(<PricingPage />);
    await waitForStatus();

    fireEvent.click(ctaFor('專業會員'));

    await waitFor(() => {
      expect(screen.getByText('Stripe error')).toBeInTheDocument();
    });
  });

  // ---- 1B item 5 ----

  it('status fetch FAILS: error state, and no plan CTA can start a checkout', async () => {
    mockIsSignedIn = true;
    mockGetSubscriptionStatus.mockRejectedValue(new Error('boom'));
    render(<PricingPage />);
    await waitFor(() => expect(screen.getByText(/無法載入您目前的方案/)).toBeInTheDocument());
    for (const plan of ['基礎會員', '專業會員', '大師會員']) {
      expect(ctaFor(plan)).toBeDisabled();
    }
    fireEvent.click(ctaFor('專業會員'));
    expect(mockCreateSubscriptionCheckout).not.toHaveBeenCalled();
  });

  it('status fetch failure is recoverable via 重新載入', async () => {
    mockIsSignedIn = true;
    mockGetSubscriptionStatus.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(FREE_STATUS);
    render(<PricingPage />);
    await waitFor(() => expect(screen.getByText('重新載入')).toBeInTheDocument());
    fireEvent.click(screen.getByText('重新載入'));
    await waitForStatus();
    expect(screen.queryByText(/無法載入您目前的方案/)).not.toBeInTheDocument();
  });

  it('store member: note shown, no 升級/降級方案 buttons, never calls upgradeSubscription', async () => {
    mockIsSignedIn = true;
    mockGetSubscriptionStatus.mockResolvedValue({
      subscriptionTier: 'PRO',
      credits: 5,
      activeSubscription: row({ platform: 'APPLE_IAP' }),
      stripeSubscription: null,
    });
    render(<PricingPage />);
    await waitFor(() => expect(screen.getByText(/此方案透過 App Store／Google Play 訂閱/)).toBeInTheDocument());
    expect(screen.queryByText('升級方案')).not.toBeInTheDocument();
    expect(screen.queryByText('降級方案')).not.toBeInTheDocument();
    expect(screen.queryByText('立即訂閱')).not.toBeInTheDocument();
    expect(screen.getAllByText('請於手機的訂閱設定變更')).toHaveLength(2);
    expect(mockUpgradeSubscription).not.toHaveBeenCalled();
  });

  it('Stripe PRO member: 升級/降級 buttons, no store note', async () => {
    mockIsSignedIn = true;
    mockGetSubscriptionStatus.mockResolvedValue({
      subscriptionTier: 'PRO',
      credits: 5,
      activeSubscription: row(),
      stripeSubscription: row(),
    });
    render(<PricingPage />);
    await waitFor(() => expect(screen.getByText('升級方案')).toBeInTheDocument());
    expect(screen.getByText('降級方案')).toBeInTheDocument();
    expect(screen.queryByText(/此方案透過 App Store／Google Play 訂閱/)).not.toBeInTheDocument();
  });

  it('PAST_DUE Stripe member (tier FREE): sent to 管理訂閱, never to checkout', async () => {
    mockIsSignedIn = true;
    mockGetSubscriptionStatus.mockResolvedValue({
      subscriptionTier: 'FREE',
      credits: 0,
      activeSubscription: null,
      stripeSubscription: row({ status: 'PAST_DUE' }),
    });
    render(<PricingPage />);
    await waitFor(() => expect(screen.getAllByText('管理訂閱')).toHaveLength(3));
    expect(screen.queryByText('立即訂閱')).not.toBeInTheDocument();
  });

  it('does not show manage link for unauthenticated users', () => {
    mockIsSignedIn = false;
    render(<PricingPage />);

    expect(screen.queryByText('管理我的訂閱')).not.toBeInTheDocument();
  });
});
