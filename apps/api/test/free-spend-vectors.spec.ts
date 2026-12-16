/**
 * A4 + F1 (Phase 1A) — free-spend vectors.
 *
 * A4a: the birth-profile cap was REMOVED (2026-09-29). The S4 daily quota
 * bounds free fortune narrations per user, and the cap blocked paying users.
 * The test below pins its absence so it is not re-added as a cost control.
 *
 * F1: `deleteAccount` anonymizes rather than deletes, renaming `clerkUserId` to
 * `deleted_<id>_<ts>` — which frees the original id. All three insert sites
 * (ensureUser's fallback + both Clerk-webhook create branches) then re-mint the
 * 3-credit signup bonus for a returning identity. Loopable whenever the
 * Clerk-side delete doesn't take effect, and `deleteClerkUser` is best-effort:
 * it swallows API errors and returns early when CLERK_SECRET_KEY is unset.
 */
import { UsersService } from '../src/users/users.service';
import { ClerkWebhookController } from '../src/webhooks/clerk-webhook.controller';
import * as signupBonus from '../src/common/signup-bonus';

const { resolveSignupCredits, SIGNUP_BONUS_CREDITS } = signupBonus;

// The bonus has been 0 since 2026-11-25. The anti-farming rule and the insert
// sites' wiring stay tested at a non-zero amount, so a future bonus cannot come
// back without them: `resolveSignupCredits` runs for real, at `mockBonus`.
let mockBonus: number | undefined;
jest.mock('../src/common/signup-bonus', () => {
  const actual = jest.requireActual('../src/common/signup-bonus');
  return {
    ...actual,
    resolveSignupCredits: jest.fn((prisma: unknown, id: string, bonus?: number) =>
      actual.resolveSignupCredits(prisma, id, bonus ?? mockBonus),
    ),
  };
});
beforeEach(() => {
  mockBonus = undefined;
});
const BONUS = 3;

const CLERK = 'user_clerk_abc';
const USER_ID = 'db-uuid-1';

// ============================================================
// A4a — no birth-profile cap (removed; S4 quota is the bound)
// ============================================================

function makeUsersService(profileCount: number) {
  const prisma = {
    user: {
      findUnique: jest.fn().mockResolvedValue({ id: USER_ID }),
      create: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    birthProfile: {
      count: jest.fn().mockResolvedValue(profileCount),
      create: jest.fn().mockResolvedValue({ id: 'bp-new' }),
      updateMany: jest.fn(),
    },
  };
  const config = { get: jest.fn(() => undefined) };
  const service = new UsersService(prisma as never, config as never, AI_STUB as never);
  return { service, prisma };
}

const DTO = {
  name: 'Test',
  birthDate: '1990-01-01',
  birthTime: '12:00',
  birthCity: '台北',
  birthTimezone: 'Asia/Taipei',
  gender: 'MALE',
} as never;

// C1 — UsersService injects AIService only to reuse its cache-key hash on
// account deletion. Irrelevant to these tests; stubbed so the arity matches.
const USERS_STUB = { erasePersonalData: jest.fn() };
const AI_STUB = { generateBirthDataHash: jest.fn(() => 'hash') };

describe('A4a — birth profiles are uncapped', () => {
  it('creates a profile for an account already holding far more than the old cap of 10', async () => {
    const { service, prisma } = makeUsersService(500);
    await expect(service.createBirthProfile(CLERK, DTO)).resolves.toEqual({ id: 'bp-new' });
    expect(prisma.birthProfile.create).toHaveBeenCalledTimes(1);
    // The count still runs, but only to pick the first profile as primary
    // (test/first-profile-primary.spec.ts) — the 501st must not take primary.
    const data = (prisma.birthProfile.create.mock.calls[0] as [{ data: { isPrimary: boolean } }])[0].data;
    expect(data.isPrimary).toBe(false);
  });
});

// ============================================================
// F1 — signup bonus is granted once per identity
// ============================================================

function makeFinder(priorDeleted: { id: string } | null, throws = false) {
  return {
    user: {
      findFirst: jest.fn(async () => {
        if (throws) throw new Error('db down');
        return priorDeleted;
      }),
    },
  };
}

describe('no signup credits (owner decision 2026-11-25)', () => {
  it('the bonus is 0, and it is decided without touching the database', async () => {
    expect(SIGNUP_BONUS_CREDITS).toBe(0);
    const finder = makeFinder(null);
    await expect(resolveSignupCredits(finder, CLERK)).resolves.toBe(0);
    expect(finder.user.findFirst).not.toHaveBeenCalled();
  });

  it('a database error does not hand out credits either', async () => {
    await expect(resolveSignupCredits(makeFinder(null, true), CLERK)).resolves.toBe(0);
  });

  it('all three insert sites create a new account with 0 credits and write no ledger row', async () => {
    const makePrisma = () => ({
      user: {
        findFirst: jest.fn().mockResolvedValue(null), // genuinely new identity
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: USER_ID, credits: 0 }),
      },
      birthProfile: { count: jest.fn().mockResolvedValue(0), create: jest.fn(), updateMany: jest.fn() },
      creditLedger: { create: jest.fn() },
    });
    const prismas: ReturnType<typeof makePrisma>[] = [];
    for (const handler of ['handleUserCreated', 'handleUserUpdated'] as const) {
      const prisma = makePrisma();
      prismas.push(prisma);
      const controller = new ClerkWebhookController(
        prisma as never,
        { del: jest.fn() } as never,
        { get: jest.fn() } as never,
        USERS_STUB as never,
      );
      await (controller as unknown as Record<string, (d: unknown) => Promise<void>>)[handler]({
        id: CLERK,
        first_name: 'A',
        last_name: 'B',
        image_url: null,
      });
    }
    const prisma = makePrisma();
    prismas.push(prisma);
    const service = new UsersService(prisma as never, { get: jest.fn() } as never, AI_STUB as never);
    await service.createBirthProfile(CLERK, DTO).catch(() => undefined);

    for (const p of prismas) {
      expect(p.user.create).toHaveBeenCalledTimes(1);
      expect(p.user.create.mock.calls[0][0].data.credits).toBe(0);
      expect(p.creditLedger.create).not.toHaveBeenCalled();
    }
  });
});

describe('F1 — signup bonus is once per identity, not once per insert', () => {
  beforeEach(() => {
    mockBonus = BONUS;
  });

  it('grants the full bonus to a genuinely new identity', async () => {
    const finder = makeFinder(null);
    await expect(resolveSignupCredits(finder, CLERK)).resolves.toBe(BONUS);
  });

  it('grants ZERO when the identity has a prior deleted account', async () => {
    const finder = makeFinder({ id: 'old-row' });
    await expect(resolveSignupCredits(finder, CLERK)).resolves.toBe(0);
  });

  it('narrows the prefix match with a trailing separator', async () => {
    // deleteAccount writes `deleted_${clerkUserId}_${Date.now()}`. Without the
    // trailing separator, clerkUserId "user_ab" would match a deleted row for
    // "user_abc" and wrongly deny a different user their bonus.
    //
    // Asserts the QUERY SHAPE only. It cannot prove exclusion: Prisma compiles
    // startsWith to LIKE without escaping, and `_` is a LIKE wildcard, so the
    // separator narrows rather than anchors. See the note in signup-bonus.ts.
    const finder = makeFinder(null);
    await resolveSignupCredits(finder, 'user_ab');
    expect(finder.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { clerkUserId: { startsWith: 'deleted_user_ab_' } },
      }),
    );
  });

  it('FAILS OPEN if the lookup throws — a db hiccup must not deny a real signup', async () => {
    const finder = makeFinder(null, true);
    await expect(resolveSignupCredits(finder, CLERK)).resolves.toBe(BONUS);
  });

  it('BOTH Clerk-webhook insert sites use the resolved amount, not a hardcoded 3', async () => {
    // These two were completely uncovered: reverting both to `credits: 3`
    // passed the entire suite. The F1 write-up stresses there are THREE insert
    // sites precisely because the obvious one is not the whole loop — a test
    // that only pins `ensureUser` leaves 2 of 3 re-openable.
    for (const handler of ['handleUserCreated', 'handleUserUpdated'] as const) {
      const prisma = {
        user: {
          findFirst: jest.fn().mockResolvedValue({ id: 'prior-deleted-row' }),
          // null = no existing row, so `handleUserUpdated`'s upsert takes the
          // CREATE branch — which is the branch these vectors are about.
          findUnique: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: 'user-1' }),
          upsert: jest.fn().mockResolvedValue({ id: 'user-1' }),
        },
        creditLedger: { create: jest.fn().mockResolvedValue({}) },
      };
      const controller = new ClerkWebhookController(
        prisma as never,
        { del: jest.fn() } as never,
        { get: jest.fn() } as never,
        // C1 — the user.deleted handler now erases PII via UsersService.
        // Irrelevant to signup-bonus vectors; stubbed for arity.
        USERS_STUB as never,
      );

      await (
        controller as unknown as Record<string, (d: unknown) => Promise<void>>
      )[handler]({ id: CLERK, first_name: 'A', last_name: 'B', image_url: null });

      // handleUserCreated → create({data}); handleUserUpdated → upsert({create}).
      const written = prisma.user.create.mock.calls.length
        ? prisma.user.create.mock.calls[0][0].data
        : prisma.user.upsert.mock.calls[0][0].create;

      expect(written.credits).toBe(0);
      expect(prisma.user.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { clerkUserId: { startsWith: `deleted_${CLERK}_` } },
        }),
      );
    }
  });

  it('both webhook sites still grant the full bonus to a genuinely new identity', async () => {
    // The other direction: the fix must not deny a real signup.
    for (const handler of ['handleUserCreated', 'handleUserUpdated'] as const) {
      const prisma = {
        user: {
          findFirst: jest.fn().mockResolvedValue(null), // no prior deletion
          findUnique: jest.fn().mockResolvedValue(null), // upsert -> CREATE branch
          create: jest.fn().mockResolvedValue({ id: 'user-1' }),
          upsert: jest.fn().mockResolvedValue({ id: 'user-1' }),
        },
        creditLedger: { create: jest.fn().mockResolvedValue({}) },
      };
      const controller = new ClerkWebhookController(
        prisma as never,
        { del: jest.fn() } as never,
        { get: jest.fn() } as never,
        // C1 — the user.deleted handler now erases PII via UsersService.
        // Irrelevant to signup-bonus vectors; stubbed for arity.
        USERS_STUB as never,
      );

      await (
        controller as unknown as Record<string, (d: unknown) => Promise<void>>
      )[handler]({ id: CLERK, first_name: 'A', last_name: 'B', image_url: null });

      const written = prisma.user.create.mock.calls.length
        ? prisma.user.create.mock.calls[0][0].data
        : prisma.user.upsert.mock.calls[0][0].create;

      expect(written.credits).toBe(BONUS);
    }
  });

  it('ensureUser auto-create uses the resolved amount, not a hardcoded 3', async () => {
    // The loop this closes: delete (row renamed, Clerk delete fails) →
    // re-authenticate → ensureUser auto-creates → +3 → repeat.
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue({ id: 'deleted-row' }), // prior deletion
        create: jest.fn().mockResolvedValue({ id: USER_ID, credits: 0 }),
      },
      birthProfile: { count: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
    };
    const service = new UsersService(prisma as never, { get: jest.fn() } as never, AI_STUB as never);

    // createBirthProfile goes through ensureUser; the cap check runs after and
    // is irrelevant here (count is a jest.fn() returning undefined).
    await service.createBirthProfile(CLERK, DTO).catch(() => undefined);

    expect(prisma.user.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ credits: 0 }) }),
    );
  });

  it('ensureUser auto-create LEDGERS the grant, exactly once', async () => {
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: USER_ID, credits: BONUS }),
      },
      birthProfile: { count: jest.fn().mockResolvedValue(0), create: jest.fn(), updateMany: jest.fn() },
      creditLedger: { create: jest.fn().mockResolvedValue({}) },
    };
    const service = new UsersService(prisma as never, { get: jest.fn() } as never, AI_STUB as never);
    await service.createBirthProfile(CLERK, DTO).catch(() => undefined);

    expect(prisma.user.create).toHaveBeenCalledWith({ data: { clerkUserId: CLERK, credits: BONUS } });
    expect(prisma.creditLedger.create.mock.calls).toEqual([
      [{ data: { userId: USER_ID, amount: BONUS, reason: signupBonus.SIGNUP_BONUS_LEDGER_REASON } }],
    ]);
  });

  it('ensureUser survives losing the insert race, and grants nothing twice', async () => {
    // `findUnique` and `create` are two round-trips, so the Clerk webhook (or a
    // second concurrent request) can insert between them. Before this was
    // handled the loser threw P2002 out of an ordinary request; now it re-reads
    // the winner's row. The ledger must NOT be written on the losing path — the
    // winner already wrote it, and a second row breaks
    // sum(CreditLedger.amount) == User.credits.
    const ledgerCreate = jest.fn().mockResolvedValue({});
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(null),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: USER_ID, credits: 3 }),
        findFirst: jest.fn().mockResolvedValue(null), // genuinely new identity
        create: jest.fn().mockRejectedValue(
          Object.assign(new Error('Unique constraint failed'), {
            code: 'P2002',
            meta: { target: ['clerk_user_id'] },
          }),
        ),
      },
      birthProfile: { count: jest.fn().mockResolvedValue(0), create: jest.fn(), updateMany: jest.fn() },
      creditLedger: { create: ledgerCreate },
    };
    const service = new UsersService(prisma as never, { get: jest.fn() } as never, AI_STUB as never);

    await service.createBirthProfile(CLERK, DTO).catch(() => undefined);

    expect(prisma.user.findUniqueOrThrow).toHaveBeenCalledWith({ where: { clerkUserId: CLERK } });
    expect(ledgerCreate).not.toHaveBeenCalled();
  });

  it('ensureUser still surfaces a create failure that is not a unique violation', async () => {
    // The catch must stay narrow: a dead database is not a lost race.
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(null),
        findUniqueOrThrow: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockRejectedValue(new Error('connection refused')),
      },
      birthProfile: { count: jest.fn().mockResolvedValue(0), create: jest.fn(), updateMany: jest.fn() },
      creditLedger: { create: jest.fn() },
    };
    const service = new UsersService(prisma as never, { get: jest.fn() } as never, AI_STUB as never);

    await expect(service.createBirthProfile(CLERK, DTO)).rejects.toThrow('connection refused');
    expect(prisma.user.findUniqueOrThrow).not.toHaveBeenCalled();
  });
});
