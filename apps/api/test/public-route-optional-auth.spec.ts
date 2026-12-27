import { AuthIdentityService } from '../src/auth/auth-identity.service';
/**
 * B1 / O3 (Phase 1B) — optional auth on public routes + server-side paywall.
 *
 * Two defects, one root cause: `ClerkAuthGuard` returned `true` for a
 * `@Public()` route WITHOUT populating `request.auth`, even when the caller
 * sent a perfectly valid token. So a public route could not tell a subscriber
 * from an anonymous visitor, and:
 *
 *   • **O3** — `POST /api/bazi/explain-element` returns the element
 *     encyclopedia. The engine deliberately emits every layer (its docblock
 *     says so) and the paywall lived entirely in `ElementExplanation.tsx`
 *     behind an `isSubscriber` prop. A client-side paywall is not a paywall:
 *     `curl` returned the paid tiers in full.
 *
 * (An earlier version of this docblock also credited it with fixing M1's
 * rate-limit keying. That was wrong — no custom throttler tracker exists yet;
 * M1 is future work, and this is a prerequisite for it, not a delivery of it.)
 *
 * The route stays `@Public()`. Auth is now verify-if-present: a valid token
 * identifies the caller, and anything else proceeds anonymously.
 */
import { UnauthorizedException } from '@nestjs/common';
import { BaziService, gateExplanation } from '../src/bazi/bazi.service';
import { ShutdownService } from '../src/common/shutdown.service';

// The REAL engine shape. The first version of this fixture invented
// `layerA`/`title` and a `{type, detail}` interaction — the engine actually
// emits `generic` (`explanations.py:281`) and richer interactions, and it omits
// `dayPillarCombo` entirely, which is why the audit found that boundary
// untested in both directions.
const ENGINE_RESPONSE = {
  generic: { name: '正財', meaning: '正財代表穩定的財富來源…' }, // Layer A — free
  pillarContext: {
    free: '日柱代表自身與配偶。',
    paid: '日柱正財，配偶多為務實持家之人…',
  },
  personalized: {
    pillarMeaning: '（Layer B）日柱宮位解讀…',
    godRoleMeaning: '（Layer C）正財為您的用神…',
    godRole: '用神',
    genderMeaning: '（Layer D）男命正財為妻…',
  },
  // Subscriber-only on BOTH clients (web `:362` and mobile `:221`, each inside
  // an `isSubscriber ?` branch).
  interactions: [
    {
      type: '六合',
      name: '子丑合土',
      icon: '🤝',
      description: '（PAID）日支與月支相合，主…',
      pillarsInvolved: ['day', 'month'],
      nature: 'positive',
    },
  ],
  // Split: grade+teaser free behind an unlock CTA; the rest paid.
  dayPillarCombo: {
    grade: '上等',
    teaser: '（FREE ~50 chars）此日柱組合主…',
    summary: '（PAID ~200 chars）詳細解讀：此日柱…',
    gradeReason: '（PAID）因為…',
    lifeStageSeat: '帝旺',
    specialLabels: ['六秀日'],
  },
};

describe('O3 — gateExplanation (locked)', () => {
  it('removes every paid layer for an anonymous caller', () => {
    const out = gateExplanation(ENGINE_RESPONSE, false) as Record<string, unknown>;

    // ⚠️ EMPTIED, not deleted. Mobile dereferences `data.personalized.x` with
    // no guard, and its error stub always supplies `personalized: {}` — so
    // "always present" is an invariant of this payload. Deleting the key
    // crashed every non-subscriber mobile caller.
    expect(out.personalized).toEqual({});
    expect((out.pillarContext as Record<string, unknown>).paid).toBeUndefined();
    expect(out.interactions).toBeUndefined();

    // Belt and braces — assert the actual paid STRINGS are gone from the
    // serialized payload, not merely that the keys were deleted. A future
    // engine field echoing the same text elsewhere would slip a key check.
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain('Layer B');
    expect(serialized).not.toContain('Layer C');
    expect(serialized).not.toContain('Layer D');
    expect(serialized).not.toContain('配偶多為務實持家');
    expect(serialized).not.toContain('PAID');
  });

  it('keeps the free tier intact — this must not become a blank response', () => {
    const out = gateExplanation(ENGINE_RESPONSE, false) as Record<string, unknown>;

    expect(out.generic).toEqual(ENGINE_RESPONSE.generic);
    expect((out.pillarContext as Record<string, unknown>).free).toBe(
      ENGINE_RESPONSE.pillarContext.free,
    );
    // ⚠️ This used to assert `interactions` was KEPT, under this same
    // "free tier intact" heading. It is subscriber-only on both clients, so the
    // suite would have failed the correct fix and told the next engineer they
    // had broken the free tier. Now asserts the free HALF of the split field.
    expect(out.dayPillarCombo).toEqual({
      grade: ENGINE_RESPONSE.dayPillarCombo.grade,
      teaser: ENGINE_RESPONSE.dayPillarCombo.teaser,
    });
  });

  it('does not mutate the engine response it was given', () => {
    const copy = JSON.parse(JSON.stringify(ENGINE_RESPONSE));
    gateExplanation(ENGINE_RESPONSE, false);
    expect(ENGINE_RESPONSE).toEqual(copy);
  });

  it('is total — passes non-object responses straight through', () => {
    for (const v of [null, undefined, 'a string', 42, [1, 2]]) {
      expect(gateExplanation(v, false)).toEqual(v);
    }
  });

  it('tolerates a response with no pillarContext / dayPillarCombo', () => {
    const out = gateExplanation({ generic: 'x' }, false) as Record<string, unknown>;
    expect(out).toEqual({ generic: 'x', unlocked: false });
  });

  // The engine wraps its answer. Only the un-enveloped shape used to be tested,
  // and the paid text went out to everyone in production.
  it('strips inside the engine envelope and says it is locked', () => {
    const out = gateExplanation({ status: 'success', data: ENGINE_RESPONSE }, false) as {
      status: string;
      data: Record<string, unknown>;
    };
    expect(out.status).toBe('success');
    expect(out.data.unlocked).toBe(false);
    expect(out.data.personalized).toEqual({});
    expect(out.data.generic).toEqual(ENGINE_RESPONSE.generic);
    const serialized = JSON.stringify(out);
    for (const paid of ['Layer B', 'Layer C', 'Layer D', '配偶多為務實持家', 'PAID']) {
      expect(serialized).not.toContain(paid);
    }
  });

  it('returns everything, marked unlocked, when allowed', () => {
    const out = gateExplanation({ status: 'success', data: ENGINE_RESPONSE }, true);
    expect(out).toEqual({ status: 'success', data: { ...ENGINE_RESPONSE, unlocked: true } });
  });
});

// ============================================================
// O3 — the WIRING: does the service actually decide to strip?
// ============================================================

/**
 * ⚠️ This describe exists because a mutation found the gap. Making
 * `isSubscriberByClerkId` return `true` unconditionally — i.e. handing the paid
 * layers to everyone, the exact bug O3 fixes — passed the ENTIRE suite. The
 * strip helper was tested; the decision to call it was not.
 *
 * Same finding class as F6's stream door: mutation testing only covers code you
 * thought to mutate, so the separate question has to be asked — which callers
 * have no test pointing at them?
 */
describe('O3 — passthroughExplainElement gates on the caller tier', () => {
  function makeService(tier: string | null) {
    const prisma = {
      baziReading: { findFirst: jest.fn().mockResolvedValue(null) },
      baziComparison: { findFirst: jest.fn().mockResolvedValue(null) },
      user: {
        findUnique: jest
          .fn()
          .mockResolvedValue(tier === null ? null : { subscriptionTier: tier }),
      },
    };
    const service = new BaziService(
      prisma as never,
      {} as never,
      { get: jest.fn().mockReturnValue('http://engine:5001') } as never,
      {} as never,
      {} as never,
      { consume: jest.fn(), peek: jest.fn(), limitFor: () => 100 } as never,
    // S2 — the cap pre-check that now runs before every quota consume.
    { assertUnderCap: jest.fn(), record: jest.fn(), recordFailure: jest.fn(), estimateCostUsd: jest.fn(() => 0.01) } as never,
      new ShutdownService(),
    );
    // Stub the engine hop — this test is about the gate, not the transport.
    (service as unknown as { enginePassthrough: unknown }).enginePassthrough = jest
      .fn()
      .mockResolvedValue(JSON.parse(JSON.stringify({ status: 'success', data: ENGINE_RESPONSE })));
    return { service, prisma };
  }

  async function explain(service: BaziService, body: Record<string, unknown>, clerkUserId?: string) {
    const res = (await service.passthroughExplainElement(body, clerkUserId)) as {
      data: Record<string, unknown>;
    };
    return res.data;
  }

  it('ANONYMOUS caller (no clerkUserId) gets the free tier only', async () => {
    const { service, prisma } = makeService('PRO');
    const out = await explain(service, {}, undefined);

    expect(out.personalized).toEqual({});
    expect(out.generic).toEqual(ENGINE_RESPONSE.generic);
    // Never even looked a user up — there was no id to look up.
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('FREE-tier caller gets the free tier only', async () => {
    const { service } = makeService('FREE');
    const out = await explain(service, {}, 'clerk_free');
    expect(out.personalized).toEqual({});
  });

  it('SUBSCRIBER gets every layer', async () => {
    const { service } = makeService('PRO');
    const out = await explain(service, {}, 'clerk_pro');

    expect(out.personalized).toEqual(ENGINE_RESPONSE.personalized);
    expect((out.pillarContext as Record<string, unknown>).paid).toBeDefined();
  });

  it('fails CLOSED — an unknown user, or a DB error, serves the free tier', async () => {
    const { service: unknownUser } = makeService(null);
    const a = await explain(unknownUser, {}, 'clerk_ghost');
    expect(a.personalized).toEqual({});

    const { service: broken, prisma } = makeService('PRO');
    prisma.user.findUnique.mockRejectedValue(new Error('db down'));
    const b = await explain(broken, {}, 'clerk_pro');
    expect(b.personalized).toEqual({});
  });

  // Owner's rule (2026-12-27): buying a reading unlocks that chart's explanations;
  // members see them on any chart; everyone else gets the free text.
  it('unlocks for a non-member on a reading they own, and asks for exactly that', async () => {
    const { service, prisma } = makeService('FREE');
    prisma.baziReading.findFirst.mockResolvedValue({ id: 'r1' });
    const out = await explain(service, { value: '戊', reading_id: 'r1' }, 'clerk_free');

    expect(out.unlocked).toBe(true);
    expect(out.personalized).toEqual(ENGINE_RESPONSE.personalized);
    expect(prisma.baziReading.findFirst.mock.calls[0][0].where).toMatchObject({
      id: 'r1',
      user: { clerkUserId: 'clerk_free' },
      refundedAt: null,
    });
    // The engine is never told about purchases.
    const engine = (service as unknown as { enginePassthrough: jest.Mock }).enginePassthrough;
    expect(engine).toHaveBeenCalledWith('/explain-element', { value: '戊' });
  });

  it('unlocks for a non-member on a paid 合盤 they own', async () => {
    const { service, prisma } = makeService('FREE');
    prisma.baziComparison.findFirst.mockResolvedValue({ id: 'c1' });
    expect((await explain(service, { comparison_id: 'c1' }, 'clerk_free')).unlocked).toBe(true);
    expect(prisma.baziComparison.findFirst.mock.calls[0][0].where).toEqual({
      id: 'c1',
      user: { clerkUserId: 'clerk_free' },
      paidAt: { not: null },
    });
  });

  it('stays locked for a purchase that is not theirs, a non-string id, or no sign-in', async () => {
    const { service, prisma } = makeService('FREE');
    expect((await explain(service, { reading_id: 'someone-else' }, 'clerk_free')).unlocked).toBe(false);
    prisma.baziReading.findFirst.mockResolvedValue({ id: 'r1' });
    prisma.baziReading.findFirst.mockClear();
    expect((await explain(service, { reading_id: { not: '' } }, 'clerk_free')).unlocked).toBe(false);
    expect((await explain(service, { reading_id: 'r1' }, undefined)).unlocked).toBe(false);
    expect(prisma.baziReading.findFirst).not.toHaveBeenCalled();
  });

  it('stays locked when the purchase lookup fails', async () => {
    const { service, prisma } = makeService('FREE');
    prisma.baziReading.findFirst.mockRejectedValue(new Error('db down'));
    expect((await explain(service, { reading_id: 'r1' }, 'clerk_free')).personalized).toEqual({});
  });
});

// ============================================================
// B1 — optional auth on public routes
// ============================================================

/**
 * `verifyToken` is module-scoped in the guard, so it is mocked at the module
 * boundary rather than injected.
 */
jest.mock('@clerk/backend', () => ({
  verifyToken: jest.fn(),
}));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { verifyToken } = require('@clerk/backend') as { verifyToken: jest.Mock };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ClerkAuthGuard } = require('../src/auth/clerk.guard') as {
  ClerkAuthGuard: new (r: unknown, c: unknown) => {
    canActivate(ctx: unknown): Promise<boolean>;
  };
};

function makeCtx(isPublic: boolean, authHeader?: string) {
  const request: Record<string, unknown> = { headers: { authorization: authHeader } };
  const ctx = {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => undefined,
    getClass: () => undefined,
  };
  const reflector = { getAllAndOverride: jest.fn().mockReturnValue(isPublic) };
  // Key-AWARE. This used to return 'sk_test_fake' for every key, which stopped
  // being harmless the moment the guard read a second one: B5's
  // CLERK_AUTHORIZED_PARTIES would have been handed the secret key as an azp
  // allowlist. A blanket config stub is a fixture that answers questions it was
  // never asked.
  const config = {
    get: jest.fn((key: string) => (key === 'CLERK_SECRET_KEY' ? 'sk_test_fake' : undefined)),
  };
  const guard = new ClerkAuthGuard(reflector as never, new AuthIdentityService(config as never) as never);
  return { guard, ctx, request };
}

describe('B1 — public routes verify a token when one is present', () => {
  beforeEach(() => verifyToken.mockReset());

  it('attaches a VERIFIED identity on a public route', async () => {
    verifyToken.mockResolvedValue({ sub: 'user_abc', sid: 'sess_1' });
    const { guard, ctx, request } = makeCtx(true, 'Bearer good-token');

    await expect(guard.canActivate(ctx)).resolves.toBe(true);

    expect(request.auth).toEqual({ userId: 'user_abc', sessionId: 'sess_1' });
    // Signature-VERIFIED, never a decoded-but-unverified `sub` — otherwise a
    // forged bearer could mint rate-limit buckets and impersonate a subscriber.
    expect(verifyToken).toHaveBeenCalledWith('good-token', { secretKey: 'sk_test_fake' });
  });

  it('proceeds ANONYMOUSLY on a bad token — a public route must not become private', async () => {
    verifyToken.mockRejectedValue(new Error('expired'));
    const { guard, ctx, request } = makeCtx(true, 'Bearer expired-token');

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(request.auth).toBeUndefined();
  });

  it.each([
    ['no header at all', undefined],
    ['a non-Bearer scheme', 'Basic abc123'],
    ['Bearer with no token', 'Bearer '],
  ])('proceeds anonymously with %s', async (_label, header) => {
    const { guard, ctx, request } = makeCtx(true, header);
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(request.auth).toBeUndefined();
  });

  it('still REJECTS a bad token on a PROTECTED route', async () => {
    // The optional path must not have weakened the real gate.
    verifyToken.mockRejectedValue(new Error('expired'));
    const { guard, ctx } = makeCtx(false, 'Bearer expired-token');
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('still REJECTS a missing token on a PROTECTED route', async () => {
    const { guard, ctx } = makeCtx(false, undefined);
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
