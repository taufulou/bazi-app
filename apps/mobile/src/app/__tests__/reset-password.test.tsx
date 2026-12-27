/**
 * Clerk may save the new password and still want a code for an unseen device.
 * The reset must not end at 「請聯絡客服」: sign-in has the code step.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Alert } from 'react-native';
import ResetPasswordScreen from '../reset-password';

const mockSignIn = { create: jest.fn(), attemptFirstFactor: jest.fn(), resetPassword: jest.fn() };
const mockRouter = { push: jest.fn(), replace: jest.fn() };
jest.mock('@clerk/clerk-expo', () => ({
  useSignIn: () => ({ signIn: mockSignIn, setActive: jest.fn(), isLoaded: true }),
}));
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => ({ email: 'a@b.c' }),
}));
jest.mock('../../lib/language', () => ({ useZh: () => (s: string) => s }));
jest.mock('../../lib/enter-app', () => ({ enterApp: jest.fn() }));

const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);

it.each(['needs_second_factor', 'needs_client_trust'])('%s → password saved, on to sign-in', async (status) => {
  jest.clearAllMocks();
  mockSignIn.create.mockResolvedValue({});
  mockSignIn.attemptFirstFactor.mockResolvedValue({ status });
  await render(<ResetPasswordScreen />);
  await act(async () => fireEvent.press(screen.getByTestId('reset-submit')));
  await act(async () => fireEvent.changeText(screen.getByTestId('reset-code'), '123456'));
  await act(async () => fireEvent.changeText(screen.getByTestId('reset-password'), 'longenough'));
  await act(async () => fireEvent.press(screen.getByTestId('reset-submit')));

  expect(alert).toHaveBeenCalledWith('密碼已更新', '請使用新密碼登入。');
  expect(mockRouter.replace).toHaveBeenCalledWith('/sign-in');
});
