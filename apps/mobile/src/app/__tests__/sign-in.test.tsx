/**
 * Password sign-in on a phone Clerk has not seen (Device Trust, on in production):
 * the password is right but Clerk wants a code from the user's email. The app used
 * to answer that with 「請聯絡客服」, which locked the user out.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Alert } from 'react-native';
import SignInScreen from '../sign-in';
import { enterApp } from '../../lib/enter-app';

const mockSignIn = { create: jest.fn(), prepareSecondFactor: jest.fn(), attemptSecondFactor: jest.fn() };
const mockSetActive = jest.fn();
jest.mock('@clerk/clerk-expo', () => ({
  useSignIn: () => ({ signIn: mockSignIn, setActive: mockSetActive, isLoaded: true }),
}));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('../../lib/language', () => ({ useZh: () => (s: string) => s }));
jest.mock('../../lib/enter-app', () => ({ enterApp: jest.fn() }));
jest.mock('../../components/GoogleSignInButton', () => ({ GoogleSignInButton: () => null }));
jest.mock('../../components/AppleSignInButton', () => ({ AppleSignInButton: () => null }));
jest.mock('../../components/AuthLegalLinks', () => ({ AuthLegalLinks: () => null }));

const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
const press = (label: string) =>
  act(async () => {
    const matches = screen.getAllByText(label);
    fireEvent.press(matches[matches.length - 1]!);
  });

beforeEach(() => {
  jest.clearAllMocks();
  mockSignIn.prepareSecondFactor.mockResolvedValue({});
});

it.each(['needs_second_factor', 'needs_client_trust'])('%s → asks for the emailed code, then signs in', async (status) => {
  mockSignIn.create.mockResolvedValue({
    status,
    supportedSecondFactors: [{ strategy: 'email_code', emailAddressId: 'idn_1' }],
  });
  mockSignIn.attemptSecondFactor.mockResolvedValue({ status: 'complete', createdSessionId: 'sess_1' });
  await render(<SignInScreen />);
  await act(async () => fireEvent.changeText(screen.getByPlaceholderText('輸入您的電子郵件'), 'a@b.c'));
  await press('登入');

  expect(mockSignIn.prepareSecondFactor).toHaveBeenCalledWith({ strategy: 'email_code', emailAddressId: 'idn_1' });
  expect(alert).not.toHaveBeenCalled();
  await act(async () => fireEvent.changeText(screen.getByTestId('sign-in-code'), ' 123456 '));
  await press('驗證');

  expect(mockSignIn.attemptSecondFactor).toHaveBeenCalledWith({ strategy: 'email_code', code: '123456' });
  expect(mockSetActive).toHaveBeenCalledWith({ session: 'sess_1' });
  expect(enterApp).toHaveBeenCalled();
});

it('a wrong code says so in Chinese and stays on the code screen', async () => {
  mockSignIn.create.mockResolvedValue({
    status: 'needs_second_factor',
    supportedSecondFactors: [{ strategy: 'email_code', emailAddressId: 'idn_1' }],
  });
  mockSignIn.attemptSecondFactor.mockRejectedValue({ errors: [{ code: 'form_code_incorrect', longMessage: 'Incorrect code' }] });
  await render(<SignInScreen />);
  await press('登入');
  await act(async () => fireEvent.changeText(screen.getByTestId('sign-in-code'), '000000'));
  await press('驗證');

  expect(alert).toHaveBeenCalledWith('驗證失敗', '驗證碼不正確，請重試。');
  expect(screen.getByTestId('sign-in-code')).toBeTruthy();
});

it('a step we have no screen for still points at support', async () => {
  mockSignIn.create.mockResolvedValue({ status: 'needs_second_factor', supportedSecondFactors: [{ strategy: 'totp' }] });
  await render(<SignInScreen />);
  await press('登入');
  expect(alert).toHaveBeenCalledWith('需要額外驗證', expect.stringContaining('請聯絡客服'));
});
