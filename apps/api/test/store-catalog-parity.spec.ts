/**
 * The credit numbers a customer is shown must be the ones the server grants.
 *
 * The server grants `plans.monthly_credits` / `credit_packages.credit_amount`,
 * but the iOS app and the pricing page carry their own hardcoded copies — and the
 * app's copy ships inside a reviewed binary. An App Store product id can never be
 * changed or reused once created, and its name states the pack size.
 *
 * Lives in apps/api because this suite runs in CI on every PR.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

const MONTHLY = { basic: 6, pro: 15, master: 50 } as const;
const PACKS = [
  { slug: 'starter-3', credits: 3, price: 2.99 },
  { slug: 'value-12', credits: 12, price: 9.99 },
  { slug: 'popular-30', credits: 30, price: 19.99 },
  { slug: 'mega-60', credits: 60, price: 34.99 },
];

describe('store catalog: credits shown = credits granted', () => {
  const seed = read('apps/api/prisma/seed.ts');

  it.each(Object.entries(MONTHLY))('%s: seed, app, pricing page and shared constant agree', (slug, credits) => {
    expect(seed).toMatch(new RegExp(`slug: '${slug}',[^\\n]*readingsPerMonth: ${credits}, monthlyCredits: ${credits},`));
    expect(read('apps/mobile/src/lib/store-products.ts')).toContain(`'com.tianming.app.${slug}.monthly': ${credits},`);
    const plan = read('apps/web/app/pricing/page.tsx').split(`key: "${slug}",`)[1];
    expect(plan?.match(/readingsLabel: "([^"]+)"/)?.[1]).toBe(`每月 ${credits} 點`);
    expect(read('packages/shared/src/constants.ts')).toMatch(new RegExp(`\\b${slug}: \\{[^}]*readingsPerMonth: ${credits},`));
  });

  it("the app's plan cards say what the pricing page says", () => {
    const app = read('apps/mobile/src/lib/store-products.ts');
    const web = read('apps/web/app/pricing/page.tsx');
    for (const slug of Object.keys(MONTHLY)) {
      const plan = web.split(`key: "${slug}",`)[1] ?? '';
      const description = plan.match(/description: "([^"]+)"/)?.[1];
      expect(description).toBeTruthy();
      expect(app).toContain(`${slug.toUpperCase()}: '${description}'`);
    }
    const block = /MEMBER_FEATURES[^=]*= \[([^\]]+)\]/;
    const lines = (src: string) => [...(src.match(block)?.[1] ?? '').matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
    expect(lines(app)).toHaveLength(2);
    expect(lines(web)).toEqual(lines(app));
  });

  it('the app shows the size each App Store pack grants', () => {
    const app = read('apps/mobile/src/lib/store-products.ts');
    const shown = [...app.matchAll(/'com\.tianming\.app\.credits\.(\d+)': (\d+),/g)].map((m) => [Number(m[1]), Number(m[2])]);
    expect(shown).toEqual(PACKS.map((p) => [p.credits, p.credits]));
  });

  it('the pricing comparison table states the same credits', () => {
    const [b, p, m] = Object.values(MONTHLY);
    expect(read('apps/web/app/pricing/page.tsx')).toContain(`["每月點數", false, "${b} 點", "${p} 點", "${m} 點"]`);
  });

  it('seed sells exactly these packs, each with an App Store id naming its size', () => {
    const block = seed.slice(seed.indexOf('const creditPackages = ['), seed.indexOf('for (const pkg of creditPackages)'));
    const rows = [...block.matchAll(/slug: '([^']+)', nameZhTw: '[^']*?(\d+) 點', nameZhCn: '[^']*?(\d+) 点', creditAmount: (\d+), priceUsd: ([\d.]+)/g)];
    expect(rows.map((r) => ({ slug: r[1], credits: Number(r[4]), price: Number(r[5]) }))).toEqual(PACKS);
    for (const [, slug, tw, cn, credits] of rows) {
      expect([tw, cn]).toEqual([credits, credits]);
      expect(block).toContain(`'${slug}': 'com.tianming.app.credits.${credits}'`);
    }
  });

  it('production: the newest migration that sets 基礎會員 credits sets the same number', () => {
    const dir = 'apps/api/prisma/migrations';
    const sets = readdirSync(join(ROOT, dir))
      .filter((d) => !d.endsWith('.toml'))
      .sort()
      .flatMap((d) => [
        ...read(`${dir}/${d}/migration.sql`).matchAll(/UPDATE "plans"[^;]*"monthly_credits" = (\d+)[^;]*"slug" = 'basic'/g),
      ]);
    expect(Number(sets.at(-1)?.[1])).toBe(MONTHLY.basic);
  });
});
