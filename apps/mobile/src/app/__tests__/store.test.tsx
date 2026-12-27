/**
 * RTL tests for the store screen — the could-not-load state (never placeholder
 * copy — guideline 2.1), and the plans and packs tabs with prices, membership
 * states and compliance copy. RC + API + Clerk are mocked.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import StoreScreen from '../store';
import * as purchases from '../../lib/purchases';
import * as api from '../../lib/api';

jest.mock('@clerk/clerk-expo', () => ({
  useAuth: () => ({ getToken: jest.fn().mockResolvedValue('token'), userId: 'clerk_1', isSignedIn: true }),
}));
const mockParams: { tab?: string } = {};
const mockWindow = { width: 402, height: 874, scale: 3, fontScale: 1 };
jest.mock('react-native/Libraries/Utilities/useWindowDimensions', () => ({ __esModule: true, default: () => mockWindow }));
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useRouter: () => ({ push: jest.fn() }),
  useFocusEffect: jest.fn(),
}));
jest.mock('../../lib/language', () => ({ useZh: () => (s: string) => s }));
// Explicit factory (NOT automock) so the real purchases.ts — and the native
// react-native-purchases module it imports — is never loaded/transformed.
jest.mock('../../lib/purchases', () => ({
  isPurchasesSupported: jest.fn(),
  configurePurchases: jest.fn(),
  getCurrentOffering: jest.fn(),
  purchasePackage: jest.fn(),
  restorePurchases: jest.fn(),
  openManageSubscriptions: jest.fn(),
}));
jest.mock('../../lib/api');

const mockPurchases = purchases as jest.Mocked<typeof purchases>;
const mockApi = api as jest.Mocked<typeof api>;

function pkg(id: string, title: string, price: string, category: 'SUBSCRIPTION' | 'NON_SUBSCRIPTION') {
  return {
    identifier: id,
    product: {
      identifier: id,
      title,
      priceString: price,
      price: Number(price.replace(/[^\d.]/g, '')),
      description: '',
      productCategory: category,
      subscriptionPeriod: category === 'SUBSCRIPTION' ? 'P1M' : null,
    },
  } as never;
}

describe('StoreScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete mockParams.tab;
    mockWindow.width = 402;
    mockApi.getUserProfile.mockResolvedValue({ credits: 42, subscriptionTier: 'FREE', languagePref: 'zh-TW', languageChosen: true });
  });

  it('shows the could-not-load state (with 重試) when IAP is unsupported', async () => {
    mockPurchases.isPurchasesSupported.mockReturnValue(false);
    await render(<StoreScreen />);
    await waitFor(() => expect(screen.getByText('目前無法載入商店項目')).toBeTruthy());
    expect(screen.getByText('重試')).toBeTruthy();
    expect(screen.queryByText(/即將推出|敬請期待/)).toBeNull();
    // Balance still renders from the profile fetch.
    expect(screen.getByText(/^42/)).toBeTruthy();
    expect(mockPurchases.getCurrentOffering).not.toHaveBeenCalled();
  });

  const ready = (packages: never[]) => {
    mockPurchases.isPurchasesSupported.mockReturnValue(true);
    mockPurchases.configurePurchases.mockResolvedValue(true);
    mockPurchases.getCurrentOffering.mockResolvedValue({ identifier: 'default', availablePackages: packages } as never);
  };
  const PLANS = [
    pkg('com.tianming.app.basic.monthly', '基礎會員', '$4.99', 'SUBSCRIPTION'),
    pkg('com.tianming.app.pro.monthly', '專業會員', '$9.99', 'SUBSCRIPTION'),
    pkg('com.tianming.app.master.monthly', '大師會員', '$19.99', 'SUBSCRIPTION'),
  ];
  const PACKS = [
    pkg('com.tianming.app.credits.3', '入門包 3 點', '$2.99', 'NON_SUBSCRIPTION'),
    pkg('com.tianming.app.credits.60', '豪華包 60 點', '$34.99', 'NON_SUBSCRIPTION'),
  ];

  it('shows the plans first, then the packs on their own tab', async () => {
    ready([...PLANS, ...PACKS]);
    await render(<StoreScreen />);

    await waitFor(() => expect(screen.getByText('選擇您的方案')).toBeTruthy());
    // Recommended plan first, with the website's benefits and the store's price.
    expect(screen.getAllByText(/^(基礎|專業|大師)會員$/).map((n) => n.props.children)).toEqual(['專業會員', '基礎會員', '大師會員']);
    expect(screen.getByText('推薦')).toBeTruthy();
    expect(screen.getByLabelText('$9.99／月')).toBeTruthy();
    expect(screen.getByText('每月 30 則 AI 命理師對話')).toBeTruthy();
    expect(screen.getAllByText('立即訂閱')).toHaveLength(3);
    // Auto-renew compliance copy sits with the plans.
    expect(screen.getByText(/訂閱為自動續訂/)).toBeTruthy();
    expect(screen.getByText('恢復購買')).toBeTruthy();
    expect(screen.queryByText('入門包')).toBeNull();

    await act(async () => fireEvent.press(screen.getByRole('tab', { name: '購買點數' })));
    expect(screen.getByText('入門包')).toBeTruthy();
    expect(screen.getByText('豪華包')).toBeTruthy();
    expect(screen.getAllByText('最超值')).toHaveLength(1);
    expect(screen.getByText('$0.58')).toBeTruthy();
    expect(screen.queryByText('選擇您的方案')).toBeNull();
  });

  it('side by side on a wide screen, the plans keep the order they are sold in', async () => {
    mockWindow.width = 950;
    ready(PLANS);
    await render(<StoreScreen />);
    await waitFor(() => expect(screen.getByText('推薦')).toBeTruthy());
    expect(screen.getAllByText(/^(基礎|專業|大師)會員$/).map((n) => n.props.children)).toEqual(['基礎會員', '專業會員', '大師會員']);
  });

  it('opens on the packs when asked to (?tab=credits)', async () => {
    mockParams.tab = 'credits';
    ready([...PLANS, ...PACKS]);
    await render(<StoreScreen />);
    await waitFor(() => expect(screen.getByText('入門包')).toBeTruthy());
  });

  it('an unknown product shows only what the store says about it', async () => {
    ready([pkg('pro', '專業會員 月費', 'NT$300', 'SUBSCRIPTION')]);
    await render(<StoreScreen />);
    await waitFor(() => expect(screen.getByText('專業會員 月費')).toBeTruthy());
    expect(screen.getByLabelText('NT$300／月')).toBeTruthy();
    expect(screen.queryByText(/則 AI 命理師對話$/)).toBeNull();
  });

  it('a member manages the current plan, upgrades by buying and downgrades in the App Store', async () => {
    mockApi.getUserProfile.mockResolvedValue({ credits: 1, subscriptionTier: 'PRO', languagePref: 'zh-TW', languageChosen: true });
    ready(PLANS);
    await render(<StoreScreen />);
    await waitFor(() => expect(screen.getByText('目前方案')).toBeTruthy());
    expect(screen.queryByText('推薦')).toBeNull();
    await act(async () => fireEvent.press(screen.getByText('管理訂閱')));
    await act(async () => fireEvent.press(screen.getByText('降級方案')));
    expect(mockPurchases.openManageSubscriptions).toHaveBeenCalledTimes(2);
    expect(mockPurchases.purchasePackage).not.toHaveBeenCalled();

    mockPurchases.purchasePackage.mockResolvedValue({ success: false, userCancelled: true });
    await act(async () => fireEvent.press(screen.getByText('升級方案')));
    expect(mockPurchases.purchasePackage).toHaveBeenCalledWith(PLANS[2]);
  });

  it('shows the empty state when the offering has no packages', async () => {
    mockPurchases.isPurchasesSupported.mockReturnValue(true);
    mockPurchases.configurePurchases.mockResolvedValue(true);
    mockPurchases.getCurrentOffering.mockResolvedValue({ identifier: 'default', availablePackages: [] } as never);

    await render(<StoreScreen />);
    await waitFor(() => expect(screen.getByText('目前無法載入商店項目')).toBeTruthy());
    expect(screen.getByText('重試')).toBeTruthy();
  });
});
