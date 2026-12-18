/**
 * Every in-app link and redirect must lead to a page that exists.
 *
 * Until 2026-12-18 the 「聯絡我們」 links on /pricing and /store pointed at
 * /contact, which has never existed, so they opened "page not found" — on the
 * two pages an App Store reviewer checks for a way to contact us. The type
 * checker cannot see this: a route is a folder, not a symbol.
 *
 * Scans `href="/…"`, `href: '/…'`, `href={\`/…\`}`, `router.push/replace(…)`
 * and `redirect(…)` in apps/web/app and resolves each path against the app
 * router's folders. A `${…}` part must land on a dynamic `[segment]` folder.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const APP = join(__dirname, '../app');
const DYNAMIC = '\u0000dynamic';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === 'node_modules' ? [] : sourceFiles(p);
    return /\.(tsx?|jsx?)$/.test(name) ? [p] : [];
  });
}

/** The literal path of each link, with `${…}` parts replaced by DYNAMIC. */
function linkTargets(src: string): string[] {
  const re = /(?:href\s*=\s*\{?|href\s*:\s*|router\.(?:push|replace)\(\s*|redirect\(\s*)(["'`])(\/[^"'`]*)\1/g;
  return [...src.matchAll(re)].map((m) =>
    (m[2] ?? '').replace(/\$\{[^}]*\}/g, DYNAMIC).split(/[?#]/)[0] ?? '',
  );
}

const isPage = (dir: string) =>
  ['page.tsx', 'page.ts', 'route.ts', 'route.tsx'].some((f) => existsSync(join(dir, f)));

function resolves(path: string): boolean {
  let dir = APP;
  const segs = path.split('/').filter(Boolean);
  for (let i = 0; i < segs.length; i++) {
    const children = readdirSync(dir).filter((n) => statSync(join(dir, n)).isDirectory());
    const optionalCatchAll = children.find((n) => n.startsWith('[[...'));
    if (optionalCatchAll) return isPage(join(dir, optionalCatchAll));
    const catchAll = children.find((n) => n.startsWith('[...'));
    if (catchAll) return isPage(join(dir, catchAll));
    const seg = segs[i] ?? '';
    const exact = !seg.includes(DYNAMIC) && children.includes(seg) ? seg : undefined;
    const dynamic = children.find((n) => /^\[[^.[\]]+\]$/.test(n));
    const next = exact ?? dynamic;
    if (!next) return false;
    dir = join(dir, next);
  }
  if (isPage(dir)) return true;
  const optional = readdirSync(dir).find((n) => n.startsWith('[[...'));
  return !!optional && isPage(join(dir, optional));
}

describe('in-app links lead to pages that exist', () => {
  const links = sourceFiles(APP).flatMap((file) =>
    linkTargets(readFileSync(file, 'utf8')).map((path) => ({ file: relative(APP, file), path })),
  );

  it('finds the links it is meant to check', () => {
    // Guards the scanner itself: a regex that matches nothing passes vacuously.
    const paths = links.map((l) => l.path);
    expect(paths).toEqual(expect.arrayContaining(['/support', '/pricing', '/store', '/sign-in']));
    expect(paths.some((p) => p.startsWith('/reading/') && p.includes(DYNAMIC))).toBe(true);
    expect(links.length).toBeGreaterThan(50);
  });

  it('resolves known good and bad paths correctly', () => {
    expect(resolves('/support')).toBe(true);
    expect(resolves(`/reading/${DYNAMIC}`)).toBe(true);
    expect(resolves('/sign-in')).toBe(true);
    expect(resolves('/')).toBe(true);
    expect(resolves('/contact')).toBe(false);
    expect(resolves('/dashboard/nope')).toBe(false);
  });

  it('every link resolves', () => {
    const broken = links.filter((l) => !resolves(l.path)).map((l) => `${l.file} → ${l.path}`);
    expect(broken).toEqual([]);
  });
});
