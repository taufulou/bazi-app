import { render, screen } from '@testing-library/react-native';
import { ExtendDialog } from '../ChatDialogs';

const props = { visible: true, onConfirm: jest.fn(), onCancel: jest.fn(), isPurchasing: false };

it('before the first message it offers to start, not that anything was used up', async () => {
  await render(<ExtendDialog {...props} allowanceInfo={{ hasMessages: false, messagesUntilHardCap: 30 }} />);
  expect(screen.getByText('開始與 AI 命理師對話')).toBeTruthy();
  expect(screen.getByText('支付 1 點，可對話 10 則')).toBeTruthy();
  expect(screen.getByText('取消')).toBeTruthy();
  expect(screen.queryByText(/用完|繼續|結束/)).toBeNull();
});

it('mid-conversation it offers to continue', async () => {
  await render(<ExtendDialog {...props} allowanceInfo={{ hasMessages: true, messagesUntilHardCap: 10 }} />);
  expect(screen.getByText('此對話的訊息已用完')).toBeTruthy();
  expect(screen.getByText('支付 1 點，可繼續對話 10 則')).toBeTruthy();
});
