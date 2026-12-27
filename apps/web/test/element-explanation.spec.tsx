import * as React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import ElementExplanation from '../app/components/ElementExplanation';

const push = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

const generic = { name: '正財', category: '十神', meaning: '免費說明', keywords: [] };
const LOCKED = { generic, personalized: {}, pillarContext: { free: '免費柱位' }, unlocked: false };
const UNLOCKED = {
  generic,
  personalized: { pillarMeaning: '個人化宮位' },
  pillarContext: { free: '免費柱位', paid: '完整柱位' },
  unlocked: true,
};
const GOD_ROLES = {
  dayMasterElement: '土', strengthClassification: 'neutral', favorableGod: '土',
  usefulGod: '火', idleGod: '金', tabooGod: '木', enemyGod: '水',
};

const fetchMock = jest.fn();
const answer = (data: unknown) => ({ ok: true, json: async () => ({ status: 'success', data }) });

function show(purchase?: { readingId?: string | null; comparisonId?: string | null }) {
  return render(
    <ElementExplanation
      isOpen
      onClose={() => {}}
      elementType="ten_god"
      value="正財"
      pillar="day"
      pillarLabel="日柱"
      godRoles={GOD_ROLES}
      purchase={purchase}
      gender="male"
    />,
  );
}

beforeEach(() => {
  push.mockReset();
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});

it('locked: free text and an unlock button to the plans', async () => {
  fetchMock.mockResolvedValue(answer(LOCKED));
  show();
  fireEvent.click(await screen.findByText(/解鎖個人化解讀/));
  expect(push).toHaveBeenCalledWith('/pricing');
  expect(screen.getByText('免費柱位')).toBeInTheDocument();
});

it('unlocked: full text, and the purchase is sent', async () => {
  fetchMock.mockResolvedValue(answer(UNLOCKED));
  show({ comparisonId: 'c1' });
  expect(await screen.findByText('個人化宮位')).toBeInTheDocument();
  expect(screen.getByText('完整柱位')).toBeInTheDocument();
  expect(screen.queryByText(/解鎖個人化解讀/)).toBeNull();
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).comparison_id).toBe('c1');
});
