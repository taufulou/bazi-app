import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { clerkMessage, userMessage } from '../user-message';

const clerk = (code: string, longMessage = 'English text.') => ({ errors: [{ code, longMessage }] });

describe('userMessage', () => {
  it('keeps Chinese from our API and replaces everything else', () => {
    expect(userMessage(new Error('您已達到今日上限'), 'F')).toBe('您已達到今日上限');
    expect(userMessage(new Error('Network request failed'), 'F')).toBe('F');
    // The one that reached a phone: provider JSON, here with Chinese around it.
    expect(userMessage('錯誤 404 {"type":"error"}', 'F')).toBe('F');
    expect(userMessage(undefined, 'F')).toBe('F');
  });

  it('translates our own codes', () => {
    expect(userMessage({ code: 'INSUFFICIENT_CREDITS', message: 'Insufficient credits' }, 'F')).toContain('點數不足');
  });
});

describe('clerkMessage', () => {
  it('reads the minimum length from Clerk, so a dashboard change needs no release', () => {
    const e = clerk('form_password_length_too_short', 'Passwords must be 6 characters or more.');
    expect(clerkMessage(e, 'F')).toBe('密碼至少需要 6 個字元。');
  });

  it('translates known codes and never leaks an unknown one', () => {
    expect(clerkMessage(clerk('form_password_pwned'), 'F')).toContain('外洩');
    expect(clerkMessage(clerk('brand_new_code'), 'F')).toBe('F');
    expect(clerkMessage(new Error('offline'), 'F')).toBe('F');
  });
});

it('no screen shows a raw error message', () => {
  const src = join(__dirname, '../..');
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.name === '__tests__' ? [] : e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
    );
  const offenders = [...files(join(src, 'app')), ...files(join(src, 'components'))]
    .filter((f) => /\.tsx$/.test(f))
    .filter((f) => /longMessage|(setError|setSubmitError|Alert\.alert)\([^;]*\b(e|err|error|result)\.message|zh\([\w.]+\.message\)/.test(readFileSync(f, 'utf8')));
  expect(offenders).toEqual([]);
});
