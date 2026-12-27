import { initialRow } from '../SelectField';

const years = Array.from({ length: 100 }, (_, i) => ({ label: `${2026 - i}`, value: `${2026 - i}` }));

it('opens near a likely birth year, or near the chosen one', () => {
  expect(years[initialRow(years, '', '1990')]!.value).toBe('1992');
  expect(years[initialRow(years, '1975', '1990')]!.value).toBe('1977');
});

it('never opens past either end, and short lists start at the top', () => {
  expect(initialRow(years, '2026')).toBe(0);
  expect(initialRow(years, '1927')).toBe(92);
  expect(initialRow(years.slice(0, 5), '2022')).toBe(0);
  expect(initialRow(years, '')).toBe(0);
});
