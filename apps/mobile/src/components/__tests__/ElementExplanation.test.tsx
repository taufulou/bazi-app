/* eslint-disable @typescript-eslint/no-require-imports -- jest.mock factories are hoisted; they must use require() */
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { ElementExplanation, type ElementClickInfo } from '../ElementExplanation';
import { apiFetch } from '../../lib/api';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('expo-blur', () => ({ BlurView: () => null }));
const mockGetToken = jest.fn(async (): Promise<string | null> => 'tok');
jest.mock('@clerk/clerk-expo', () => ({ useAuth: () => ({ getToken: () => mockGetToken() }) }));
jest.mock('../../lib/api', () => ({
  ...jest.requireActual('../../lib/api'),
  apiFetch: jest.fn(),
}));

const mockFetch = apiFetch as jest.Mock;
const INFO: ElementClickInfo = { elementType: 'ten_god', value: '正財', pillar: 'day', pillarLabel: '日柱' };
const GOD_ROLES = {
  dayMasterElement: '土', strengthClassification: 'neutral', favorableGod: '土',
  usefulGod: '火', idleGod: '金', tabooGod: '木', enemyGod: '水',
};
const generic = { name: '正財', category: '十神', meaning: '免費說明', keywords: [] };
const LOCKED = { generic, personalized: {}, pillarContext: { free: '免費柱位' }, unlocked: false };
const UNLOCKED = {
  generic,
  personalized: { pillarMeaning: '個人化宮位', godRoleMeaning: '個人化喜忌' },
  pillarContext: { free: '免費柱位', paid: '完整柱位' },
  unlocked: true,
};

const sheet = (isOpen: boolean, purchase?: { readingId?: string; comparisonId?: string }, onUnlock?: () => void) => (
  <ElementExplanation
    isOpen={isOpen}
    onClose={() => {}}
    info={INFO}
    godRoles={GOD_ROLES}
    gender="male"
    purchase={purchase}
    onUnlock={onUnlock}
  />
);

beforeEach(() => {
  mockFetch.mockReset();
  mockGetToken.mockReset().mockResolvedValue('tok');
});

it('locked: free text plus a working unlock button, although no paid text arrived', async () => {
  mockFetch.mockResolvedValue({ status: 'success', data: LOCKED });
  const onUnlock = jest.fn();
  await render(sheet(true, undefined, onUnlock));
  fireEvent.press(await screen.findByText(/訂閱解鎖個人化解讀/));
  expect(onUnlock).toHaveBeenCalled();
  expect(screen.getByText('免費柱位')).toBeTruthy();
});

it('unlocked: shows the full text and sends the sign-in and the purchase', async () => {
  mockFetch.mockResolvedValue({ status: 'success', data: UNLOCKED });
  await render(sheet(true, { readingId: 'r1' }));
  expect(await screen.findByText('個人化宮位')).toBeTruthy();
  expect(screen.getByText('完整柱位')).toBeTruthy();
  expect(screen.queryByText(/訂閱解鎖個人化解讀/)).toBeNull();
  const opts = mockFetch.mock.calls[0][1];
  expect(opts.token).toBe('tok');
  expect(opts.body.reading_id).toBe('r1');
});

it('asks again after a locked answer, so a new member is not stuck on it', async () => {
  mockFetch.mockResolvedValueOnce({ data: LOCKED }).mockResolvedValue({ data: UNLOCKED });
  const view = await render(sheet(true));
  await screen.findByText(/訂閱解鎖個人化解讀/);
  await view.rerender(sheet(false));
  await view.rerender(sheet(true));
  expect(await screen.findByText('個人化宮位')).toBeTruthy();
  // An unlocked answer is kept.
  await view.rerender(sheet(false));
  await view.rerender(sheet(true));
  await screen.findByText('個人化宮位');
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

it('still shows the free text when the sign-in cannot be read', async () => {
  mockGetToken.mockRejectedValue(new Error('offline'));
  mockFetch.mockResolvedValue({ data: LOCKED });
  await render(sheet(true));
  await waitFor(() => expect(mockFetch).toHaveBeenCalled());
  expect(await screen.findByText('免費說明')).toBeTruthy();
});
