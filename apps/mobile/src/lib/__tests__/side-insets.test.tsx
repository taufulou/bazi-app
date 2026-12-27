/**
 * iPhone Duo's outer screen has its camera and clock in a bar down one side. These
 * keep content clear of it, one edge at a time, and catch a new pop-up that forgets.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import { render, screen } from '@testing-library/react-native';
import { StyleSheet, Text } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { useSidePadding } from '../side-insets';

const Probe = ({ base }: { base?: number }) => <Text testID="probe" style={useSidePadding(base)} />;
const padding = () => StyleSheet.flatten(screen.getByTestId('probe').props.style);

it('pads only the edge that holds the bar', async () => {
  await render(
    <SafeAreaInsetsContext.Provider value={{ top: 0, bottom: 20, left: 0, right: 62 }}>
      <Probe base={16} />
    </SafeAreaInsetsContext.Provider>,
  );
  expect(padding()).toEqual({ paddingLeft: 16, paddingRight: 78 });
});

it('is just the base padding with no provider', async () => {
  await render(<Probe base={16} />);
  expect(padding()).toEqual({ paddingLeft: 16, paddingRight: 16 });
});

const SRC = join(__dirname, '../..');
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : files(path);
    return path.endsWith('.tsx') ? [path] : [];
  });

it('every file that renders a <Modal> clears the side bar', () => {
  // A Modal covers the whole window, so the navigation layouts cannot pad it.
  const modals = files(SRC).filter((f) => /<Modal\b/.test(readFileSync(f, 'utf8')));
  expect(modals.length).toBeGreaterThanOrEqual(9);
  const missing = modals.filter((f) => !/useSidePadding\(/.test(readFileSync(f, 'utf8')));
  expect(missing.map((f) => relative(SRC, f))).toEqual([]);
});

it('both navigation layouts clear the side bar', () => {
  const read = (f: string) => readFileSync(join(SRC, 'app', f), 'utf8');
  expect(read('_layout.tsx')).toMatch(/contentStyle: \{[^}]*\.\.\.side/);
  expect(read('(authenticated)/_layout.tsx')).toMatch(/screenLayout=[\s\S]*?\[styles\.screen, side\]/);
});

it('the reading page pads itself and never draws outside its frame', () => {
  const read = (f: string) => readFileSync(join(SRC, 'app', f), 'utf8');
  // It fills the window so its art runs under the side bar…
  expect(read('_layout.tsx')).toMatch(/name="reading\/\[type\]"[^/]*contentStyle: OWN_INSETS/);
  // …so its text and floating buttons must be padded here, and `visible` overflow
  // would let scrolled text show above the title bar.
  const page = read('reading/[type].tsx');
  expect(page).toContain('contentContainerStyle={[styles.content, sidePad]}');
  expect(page).toContain('style={[styles.overlays, side]}');
  expect(page.replace(/^\s*\/\/.*$/gm, '')).not.toContain("overflow: 'visible'");
});
