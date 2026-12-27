import { bestValueProductId, pricePerCredit, sortPlans, splitPrice } from '../store-products';

it.each([
  ['$4.99', { before: '$', amount: '4.99', after: '' }],
  ['RM49.90', { before: 'RM', amount: '49.90', after: '' }],
  ['NT$1,290', { before: 'NT$', amount: '1,290', after: '' }],
  ['4,99 €', { before: '', amount: '4,99', after: '€' }],
  ['免費', null],
])('splits %s into currency and figure', (price, parts) => {
  expect(splitPrice(price)).toEqual(parts);
});

it.each([
  [2.99, 3, '$2.99', '$1.00'],
  [34.99, 60, '$34.99', '$0.58'],
  [100, 3, 'NT$100', 'NT$33.3'],
  [4.99, 3, '4,99 €', '1,66 €'],
  [2.99, null, '$2.99', null],
  [0, 3, '$0.00', null],
])('price per point: %s for %s (%s) → %s', (price, credits, label, each) => {
  expect(pricePerCredit(price, credits, label)).toBe(each);
});

it('best value is the cheapest point, and needs something to compare with', () => {
  const small = { id: 'com.tianming.app.credits.3', price: 2.99 };
  const large = { id: 'com.tianming.app.credits.60', price: 34.99 };
  expect(bestValueProductId([small, large, { id: 'unknown', price: 0.01 }])).toBe(large.id);
  expect(bestValueProductId([small])).toBeNull();
});

it('puts the recommended plan first and keeps the rest in order', () => {
  const ids = ['basic', 'pro', 'master'].map((t) => `com.tianming.app.${t}.monthly`);
  expect(sortPlans(ids, (id) => id)).toEqual([ids[1], ids[0], ids[2]]);
});
