import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
  InternalServerErrorException,
  ServiceUnavailableException,
  HttpException,
  type MessageEvent,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Observable, Subscriber } from 'rxjs';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { AIService } from '../ai/ai.service';
import { CreditsService } from '../credits/credits.service';
import { CreateReadingDto, CreateComparisonDto, STREAMABLE_READING_TYPES } from './dto/create-reading.dto';
import { Prisma, ReadingType } from '@prisma/client';
import { deepCamelCase } from '../common/deep-camel-case';
import { QuotaService } from '../ai/quota.service';
import { AiSpendService } from '../ai/ai-spend.service';
import { isSelfRefusal, selfRefusalCode } from '../ai/typed-refusals';
import { engineFetch } from '../common/engine-client';
import { ShutdownService } from '../common/shutdown.service';

/**
 * Used only when the COMPATIBILITY service row is missing or has been
 * deactivated between a comparison being created and revealed. Blocking the
 * reveal outright would strand a user mid-funnel on a comparison they already
 * hold, so charge the known price instead.
 */
const COMPATIBILITY_FALLBACK_CREDIT_COST = 3;

/**
 * Safety margin added to every DERIVED lock bound in this file, in seconds.
 *
 * ⚠️ It sizes TWO families at once, so tuning it for one moves the other:
 *
 * - the generation locks (`stream:reading`, `ai:generate:comparison`) and the
 *   first-generation in-flight window — whose `AIService` bounds cover the AI
 *   calls only, while the lock is also held across the engine call, DB reads
 *   and writes, and SSE setup;
 * - the two create locks (`reading:create`, `comparison:create`) — whose bound
 *   is the engine timeout, while the lock is also held across the work around
 *   it. Each Prisma query outside a transaction may wait `pool_timeout` (20s)
 *   for a connection under pool exhaustion:
 *   - `reading:create`: reuse `findFirst` (≤20s wait) → cache lookup, a Redis
 *     GET then `readingCache.findFirst` (≤20s wait; plus a Redis SET on a
 *     DB-cache hit) → engine (≤45s) → the streaming pre-flight (Redis only) →
 *     the charging interactive `$transaction`, which has no options, so
 *     Prisma's defaults bound it (`maxWait` 2s + `timeout` 5s). Worst case for
 *     pool WAITS ≈ 45 + 20 + 20 + 7 = 92s < 105s: pool exhaustion ALONE does not
 *     outlive this lock. What can: a Redis command that hangs (this client has
 *     `maxRetriesPerRequest` — a bound for a Redis that is DOWN — but no
 *     `commandTimeout`), a slow-EXECUTING Postgres query (`pool_timeout` bounds
 *     only the wait for a connection; there is no `statement_timeout`), or an
 *     event-loop stall.
 *   - `comparison:create`: engine (≤30s) → one insert (≤20s wait) = 50s; the
 *     duplicate-pair (P2002) path adds a `findFirst` and possibly an `update`
 *     (≤40s) = 90s, exactly the TTL. No Redis inside the lock body; a
 *     slow-executing query or an event-loop stall can also outlive it.
 *   A lock that does outlive its TTL is reported at release as
 *   `redis.lock.lost_before_release` with `cause=overran_ttl`.
 */
const LOCK_MARGIN_SECONDS = 60;

/**
 * Engine timeouts, named so the create locks below can be derived from them —
 * the lock and the timeout must not drift apart (todo #23 / C1).
 */
export const ENGINE_CALCULATE_TIMEOUT_MS = 30_000;
/** CAREER and LOVE run heavier pre-analysis on the engine. */
export const ENGINE_CALCULATE_HEAVY_TIMEOUT_MS = 45_000;
export const ENGINE_COMPAT_TIMEOUT_MS = 30_000;

/**
 * `reading:create:{userId}` — held across `_executeCreateReading`: the reuse
 * lookup, the cache lookup, the engine call, the streaming pre-flight and the
 * charging `$transaction` (bounds per step: `LOCK_MARGIN_SECONDS` above).
 *
 * ⚠️ It was a hardcoded 30s while the engine call alone may take 45s (and the
 * file records ~30s as normal production engine time). The reuse check runs
 * BEFORE the engine call and the row is inserted AFTER it, with no unique
 * constraint on `BaziReading` — so when the lock expired mid-engine, a
 * double-submit got in, found no row, and BOTH requests inserted and charged.
 *
 * ⚠️ This bound assumes NO inline AI call under the lock. True today: every
 * creatable type is streamable, a cache hit returns before any AI work, and a
 * streamable type without `stream: true` is refused with `STREAM_REQUIRED`.
 * If an inline type ever returns, re-derive this from the AI bound.
 */
export const READING_CREATE_LOCK_TTL_SECONDS =
  Math.ceil(ENGINE_CALCULATE_HEAVY_TIMEOUT_MS / 1000) + LOCK_MARGIN_SECONDS;

/**
 * `comparison:create:{userId}` — held across the compatibility engine call and
 * the row insert. Was a hardcoded 30s, equal to the engine timeout alone.
 */
export const COMPARISON_CREATE_LOCK_TTL_SECONDS =
  Math.ceil(ENGINE_COMPAT_TIMEOUT_MS / 1000) + LOCK_MARGIN_SECONDS;


/**
 * Removes the subscriber-only content from an `/explain-element` response.
 *
 * The paid boundary is defined by the CLIENTS — `ElementExplanation.tsx` on web
 * (`:294-405`) and `apps/mobile/src/components/ElementExplanation.tsx`
 * (`:207-...`) both render these inside an `isSubscriber ?` branch:
 *
 *   • `personalized`  — Layer B `pillarMeaning`, C `godRoleMeaning`/`godRole`,
 *                       D `genderMeaning`
 *   • `pillarContext.paid`   (`.free` is the teaser and stays)
 *   • `interactions`         — cross-pillar 六合/六沖 detail, subscriber-only
 *                              on BOTH clients
 *   • `dayPillarCombo`       — `grade` + `teaser` are the free tier behind a
 *                              「解鎖日柱組合完整解讀」 CTA; `summary`,
 *                              `gradeReason`, `specialLabels` and
 *                              `lifeStageSeat` are paid. The engine ships all
 *                              60 combos, so leaving `summary` in lets an
 *                              anonymous caller enumerate the entire paid set.
 *
 * ⚠️ `personalized` is EMPTIED, not deleted. Mobile dereferences
 * `data.personalized.pillarMeaning` with no guard (`:206`, `:240`), and its own
 * error stub always supplies `personalized: {}` — so "always present" is an
 * invariant of this payload. Deleting the key crashed every non-subscriber
 * mobile caller with a TypeError. Emptying keeps the invariant and leaks
 * nothing.
 *
 * ⚠️ The engine answers `{ status, data: { generic, personalized, … } }`. This
 * once looked only at the top level, so nothing was ever stripped in production
 * while tests on an un-enveloped fixture passed. `unlocked` tells the client
 * which version it got, so no screen has to guess from its own tier state.
 *
 * Pure + total: a non-object response passes through untouched.
 */
export function gateExplanation(result: unknown, unlocked: boolean): unknown {
  if (!isPlainObject(result)) return result;
  if (isPlainObject(result.data)) {
    return { ...result, data: gateExplanation(result.data, unlocked) };
  }
  return { ...(unlocked ? result : stripPaidLayers(result)), unlocked };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function stripPaidLayers(src: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...src };

  // Layers B/C/D. Emptied rather than removed — see the note above.
  if ('personalized' in out) out.personalized = {};

  // Split field: `.free` is the teaser, `.paid` is the full text.
  const ctx = src.pillarContext;
  if (ctx && typeof ctx === 'object' && !Array.isArray(ctx)) {
    const rest = { ...(ctx as Record<string, unknown>) };
    delete rest.paid;
    out.pillarContext = rest;
  }

  // Cross-pillar interactions — wholly subscriber-only.
  delete out.interactions;

  // Day-pillar combo — keep the free teaser, drop the paid analysis.
  const combo = src.dayPillarCombo;
  if (combo && typeof combo === 'object' && !Array.isArray(combo)) {
    const c = combo as Record<string, unknown>;
    out.dayPillarCombo = {
      ...(c.grade !== undefined && { grade: c.grade }),
      ...(c.teaser !== undefined && { teaser: c.teaser }),
    };
  }

  return out;
}

@Injectable()
export class BaziService {
  private readonly logger = new Logger(BaziService.name);
  private readonly baziEngineUrl: string;

  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
    private configService: ConfigService,
    private aiService: AIService,
    private creditsService: CreditsService,
    private readonly quota: QuotaService,
    private readonly aiSpend: AiSpendService,
    private readonly shutdown: ShutdownService,
  ) {
    this.baziEngineUrl = this.configService.get<string>('BAZI_ENGINE_URL') || 'http://localhost:5001';
  }

  // ============ Services Catalog ============

  async getServices() {
    return this.redis.getOrSet('services:active', 3600, async () => {
      return this.prisma.service.findMany({
        where: { isActive: true },
        orderBy: { sortOrder: 'asc' },
      });
    });
  }

  async getPlans() {
    return this.redis.getOrSet('plans:active', 3600, async () => {
      return this.prisma.plan.findMany({
        where: { isActive: true },
        orderBy: { sortOrder: 'asc' },
      });
    });
  }

  // ============ Readings ============

  async createReading(clerkUserId: string, dto: CreateReadingDto) {
    const user = await this.prisma.user.findUnique({
      where: { clerkUserId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Validate birth profile belongs to user
    const profile = await this.prisma.birthProfile.findFirst({
      where: { id: dto.birthProfileId, userId: user.id },
    });

    if (!profile) {
      throw new NotFoundException('Birth profile not found');
    }

    // Validate annual reading requires targetYear
    if (dto.readingType === ReadingType.ANNUAL && !dto.targetYear) {
      throw new BadRequestException('Target year is required for annual readings');
    }

    // Check credits / free reading
    const service = await this.prisma.service.findFirst({
      where: { type: dto.readingType, isActive: true },
    });

    if (!service) {
      throw new BadRequestException('This reading type is not currently available');
    }

    const hasEnoughCredits = user.credits >= service.creditCost;

    if (!hasEnoughCredits) {
      throw new BadRequestException(
        `Insufficient credits. This reading requires ${service.creditCost} credits. ` +
        `You have ${user.credits} credits.`,
      );
    }

    // Acquire distributed lock to prevent concurrent reading creation exploit.
    // TTL is DERIVED from the engine timeout — see READING_CREATE_LOCK_TTL_SECONDS
    // for why a 30s literal here let a double-submit be charged twice.
    const lockKey = `reading:create:${user.id}`;
    const lockToken = await this.redis.acquireLock(lockKey, READING_CREATE_LOCK_TTL_SECONDS);
    if (!lockToken) {
      throw new ConflictException('A reading is already being created. Please wait.');
    }

    try {
      return await this._executeCreateReading(user, profile, dto, service);
    } finally {
      await this.redis.releaseLock(lockKey, lockToken);
    }
  }

  /**
   * Internal: executes reading creation within distributed lock.
   * Separated to keep createReading() clean and testable.
   */
  private async _executeCreateReading(
    user: { id: string; credits: number; subscriptionTier: string },
    profile: { id: string; birthDate: Date; birthTime: string | null; hourKnown: boolean; birthCity: string; birthTimezone: string; birthLongitude: number | null; birthLatitude: number | null; gender: string },
    dto: CreateReadingDto,
    service: { creditCost: number; type: string },
  ) {
    // Generate birth data hash for cache lookup
    const birthDataHash = this.aiService.generateBirthDataHash(
      profile.birthDate.toISOString().split('T')[0],
      // Unknown 時辰: distinct, non-colliding cache key (birthTime is null →
      // sentinel). Known-hour keys keep their real time → byte-identical, no regen.
      profile.birthTime ?? 'HOUR_UNKNOWN',
      profile.birthCity,
      profile.gender.toLowerCase(),
      dto.readingType,
      dto.targetYear,
    );

    // ── Bundle B — return the user's EXISTING reading instead of inserting a
    // duplicate row.
    //
    // Re-running a paid reading with identical birth data already charged 0
    // credits (the `fromCache` path below), but still INSERTed a fresh
    // `bazi_readings` row. That is what inflates 歷史分析記錄 — one chart shown
    // as dozens of identical entries, and a meaningless counter.
    //
    // ⚠️ Scoped to (userId, birthProfileId, readingType, targetYear) — NOT to
    // the AI cache. The AI cache is GLOBAL (keyed on birth data + type + year),
    // so keying dedupe on it would hand back a DIFFERENT USER's row.
    const reusable = await this.prisma.baziReading.findFirst({
      where: {
        userId: user.id,
        birthProfileId: profile.id,
        readingType: dto.readingType,
        targetYear: dto.targetYear ?? null,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (reusable) {
      const isComplete =
        reusable.aiInterpretation !== null &&
        !reusable.isDegraded &&
        reusable.refundedAt === null;

      // A row mid-regeneration is IN FLIGHT, not absent: `regenerateReading`
      // deliberately nulls `aiInterpretation` so the SSE endpoint refills it.
      // Without this carve-out a concurrent create during that window would
      // fall through and CHARGE AGAIN.
      // ⚠️ `refundedAt === null` is required here too, not just on `isComplete`.
      // Reachable chain: create+charge → stream degrades → user regenerates
      // (`regenerationCount: 1`, AI nulled, `refundedAt` untouched) → the regen
      // fails → `refundReadingCredit` sets `refundedAt` and returns the credits.
      // The row is then {AI: null, regenerationCount: 1, refundedAt: set}. Without
      // this clause that reads as "in flight", so the create returns
      // `streamReady` free — and `/readings/:id/stream` has NO payment gate, so
      // the user gets their credits back AND the full paid report.
      const isRegenerating =
        reusable.aiInterpretation === null &&
        reusable.regenerationCount > 0 &&
        reusable.refundedAt === null;

      // The FIRST generation needs the same carve-out, and is the common case:
      // `createReading` returns `streamReady` as soon as the row exists, then the
      // SSE fills `aiInterpretation` over the next 45s-5min. Throughout that
      // window the row reads {AI: null, regenerationCount: 0} — matching neither
      // branch above — so a retried POST, a double-submit, or a reload used to
      // fall through, INSERT a second row and CHARGE AGAIN. The per-user
      // `reading:create:` lock does not help: it is released when this method
      // returns, long before the stream finishes.
      //
      // Age is the only thing separating "still generating" from "abandoned",
      // hence the window. `isDegraded` is excluded because a degraded row is
      // finished, not in flight — Regenerate is its path.
      //
      // ⚠️ Pairs with the per-reading lock in `_setupStream`: this stops the
      // duplicate row and the second charge, and that stops the duplicate
      // GENERATION. The second caller gets the same row back for free and, if a
      // generation really is still running, a 409 from the stream rather than a
      // silent second bill.
      const isFirstGenerationInFlight =
        reusable.aiInterpretation === null &&
        reusable.regenerationCount === 0 &&
        reusable.refundedAt === null &&
        !reusable.isDegraded &&
        // `?? 0` rather than a bare deref: if a future narrowing `select` ever
        // drops createdAt, fall back to the pre-fix behaviour (treat as not in
        // flight) instead of throwing inside the create path.
        Date.now() - (reusable.createdAt?.getTime() ?? 0) <
          this.firstGenerationInFlightMs();

      if (isComplete) {
        // ⚠️ `fromCache: true` is a live client contract — web
        // `reading/[type]/page.tsx` (`callNestJS`, its `response.fromCache`
        // branch) and mobile `reading/[type].tsx` (`setCacheToast`) drive the
        // 「已載入…未扣點」 CacheToast off it. Returning a reused row without it
        // would charge nothing and tell the user nothing, which is the exact
        // confusion that toast exists to prevent.
        // ⚠️ `creditsUsed: 0` — the envelope field means "credits charged by
        // THIS call", which is what every consumer assumes. Spreading the row's
        // original non-zero charge made the web client decrement the displayed
        // balance (same function, its `creditsUsed > 0` guard) while the
        // CacheToast said
        // 「未扣點」 — the exact contradiction that toast exists to prevent.
        return { ...reusable, creditsUsed: 0, fromCache: true };
      }

      if (isRegenerating || isFirstGenerationInFlight) {
        // The row has no interpretation YET, so returning it as a cache hit
        // would render an empty reading. Hand back `streamReady` instead so the
        // client opens the SSE stream and receives the in-flight content —
        // and still no charge, because this reading was already paid for.
        return {
          ...reusable,
          creditsUsed: 0, // charged by THIS call — see the note above
          fromCache: false,
          // Mirror the fresh path: only promise a stream when one was asked for.
          streamReady: dto.stream === true,
          deterministic: this._buildDeterministicPayload(
            (reusable.calculationData ?? {}) as Record<string, unknown>,
            dto.readingType,
          ),
        };
      }
      // Otherwise fall through, not something to serve: a degraded row is what
      // `regenerateBaziReading` exists to replace; a long-abandoned one is
      // re-streamed by the web's recovery predicate
      // (`needsInterpretationRecovery` → `/stream`); a refunded row is refused
      // there (READING_REFUNDED) and the user creates a new reading.
      // "Long-abandoned" is the key word — a row younger than
      // `firstGenerationInFlightMs()` is caught by the branch above instead.
    }

    // Check cache for existing interpretation
    const cachedInterpretation = await this.aiService.getCachedInterpretation(
      birthDataHash,
      dto.readingType,
    );

    // Streaming path: V2 reading types + stream=true + no cache → skip AI, return streamReady
    //
    // ONE list, shared with `_setupStream`'s allowlist guard (step 2b): what this
    // method routes to the stream is exactly what that method has a streamer
    // for. They were two separate literals until todo #3.
    const isV2Reading = (STREAMABLE_READING_TYPES as readonly ReadingType[]).includes(dto.readingType);
    const isStreamingRequest = dto.stream === true
      && isV2Reading
      && !cachedInterpretation;

    // A V2 reading cannot be generated inline. Measured on production
    // 2026-08-31: a LIFETIME generation takes ~180s, while the inline path is
    // bounded by AI_CALL_TIMEOUT_MS — 60s at all four inline V2 call sites,
    // none of which fall back to AI_STREAM_TIMEOUT_MS the way the streaming
    // path does. So the attempt aborts EVERY time ("All AI providers failed.
    // Last error: Request was aborted."), and six runs landed within 0.2s of
    // each other because it is a stopwatch, not a flaky upstream.
    //
    // Refuse at admission rather than raising the timeout. A doomed attempt
    // still drives 60s of generation upstream before we hang up — and note our
    // OWN ledger never sees it, because AiSpendService.record() only runs once
    // usage comes back, so an aborted call is invisible to `dayUsd` whether or
    // not Anthropic bills it. (Unverified either way; treat the cost as
    // upstream capacity at minimum.) A synchronous POST that blocks for 3+
    // minutes is also the wrong shape regardless, and rejecting is robust to
    // whatever the six timeout sites are set to.
    //
    // ⚠️ PLACEMENT IS LOAD-BEARING, both edges:
    //   • AFTER the reuse branch above — a caller re-fetching an existing
    //     complete V2 reading POSTs without `stream` and is served there.
    //     Checking earlier would 400 every re-fetch.
    //   • BEFORE callBaziEngine below — otherwise a rejected request still
    //     burns ~30s of engine + pre-analysis, and "fails at admission" stops
    //     being true.
    // ⚠️ A 400 rather than silently upgrading to streaming: the response shape
    // differs (streamReady + deterministic vs a completed reading), so a quiet
    // switch would break a caller reading the result field.
    if (isV2Reading && !isStreamingRequest && !cachedInterpretation) {
      throw new BadRequestException({
        code: 'STREAM_REQUIRED',
        message: '此類型分析需使用串流模式，請以 stream: true 建立後讀取串流。',
      });
    }

    // Call Python Bazi engine for calculation
    let calculationData: Record<string, unknown>;
    try {
      calculationData = await this.callBaziEngine(profile, dto) as Record<string, unknown>;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      this.logger.error(`Bazi engine call failed: ${message}`);
      throw new InternalServerErrorException('Bazi calculation failed. Please try again.');
    }

    // Generate AI interpretation (or use cache)
    let aiInterpretation: Prisma.InputJsonValue | undefined = undefined;
    let aiProvider: string | undefined = undefined;
    let aiModel: string | undefined = undefined;
    let tokenUsage: Prisma.InputJsonValue | undefined = undefined;

    if (cachedInterpretation) {
      this.logger.log(`Cache hit for reading ${birthDataHash}`);
      aiInterpretation = cachedInterpretation as unknown as Prisma.InputJsonValue;
      aiProvider = 'CLAUDE'; // Original provider unknown for cached results
      aiModel = 'cached';
    } else if (!isStreamingRequest) {
      // Non-streaming: generate AI inline (existing behavior)
      //
      // NOT reachable over HTTP at all: every creatable type is streamable
      // (HEALTH was withdrawn from `BAZI_CREATABLE_READING_TYPES`), a cache hit
      // takes the branch above, and a streamable type without `stream` is
      // refused with STREAM_REQUIRED before this point. Reachable at the
      // SERVICE layer only — `test/reading-create-preflight.spec.ts` and
      // `test/ai-failure-refund.spec.ts` call this method directly with HEALTH
      // as the V1 stand-in — and `generateInterpretation` is also the V2
      // total-failure fallback, so do NOT add a service-level type check here.
      try {
        // Add birth info to calculation data for prompt interpolation
        const enrichedData = {
          ...calculationData,
          gender: profile.gender.toLowerCase(),
          birthDate: profile.birthDate.toISOString().split('T')[0],
          birthTime: profile.birthTime,
          hourKnown: profile.hourKnown,
          targetYear: dto.targetYear,
        };

        // S4 — BEFORE generation, not before the deduction.
        //
        // ⚠️ The first placement was inside the `$transaction` next to
        // `deductCredits`, which runs AFTER this AI call. On refusal the
        // transaction rolls back — no reading row, no credit taken — while the
        // tokens were already paid. Past the daily limit that made generation
        // strictly CHEAPER for an abuser than before the quota existed. The
        // streaming path already ordered these correctly; this is the branch a
        // direct caller selects by omitting `stream`.
        // ⚠️ S2 BEFORE S4. A refusal we issue ourselves must not spend the user's
        // daily allowance, because it spends nothing of ours.
        //
        // Quota was consumed first, so a global budget event — which refuses
        // EVERY user at once — let one person burn their whole day's allowance on
        // 503s and stay locked out for the rest of the Taipei day after the
        // budget was raised. One incident became a day-long per-user outage.
        // `QuotaService`'s own docblock promises the opposite: "a request we
        // refuse ourselves before spending anything never reaches `consume`".
        //
        // This check is a second, cheap read (one Redis GET) of the same counter
        // the generation layer consults; that one stays authoritative. Ordering
        // the CHEAP check first is also why this is not a quota refund — the
        // counter must never decrement, or inducing failures becomes a way to
        // reclaim quota.
        await this.aiSpend.assertUnderCap('reading:create');
        await this.quota.consume('reading', user.id);

        // Route V2 reading types to their multi-call generators; all others use V1
        let aiResult;
        if (dto.readingType === ReadingType.LIFETIME) {
          aiResult = await this.aiService.generateLifetimeV2Interpretation(
            enrichedData,
            user.id,
          );
        } else if (dto.readingType === ReadingType.CAREER) {
          aiResult = await this.aiService.generateCareerV2Interpretation(
            enrichedData,
            user.id,
          );
        } else if (dto.readingType === ReadingType.ANNUAL) {
          aiResult = await this.aiService.generateAnnualV2Interpretation(
            enrichedData,
            user.id,
          );
        } else if (dto.readingType === ReadingType.LOVE) {
          aiResult = await this.aiService.generateLoveV2Interpretation(
            enrichedData,
            user.id,
          );
        } else {
          aiResult = await this.aiService.generateInterpretation(
            enrichedData,
            dto.readingType,
            user.id,
          );
        }

        aiInterpretation = aiResult.interpretation as unknown as Prisma.InputJsonValue;
        aiProvider = aiResult.provider;
        aiModel = aiResult.model;
        tokenUsage = aiResult.tokenUsage as unknown as Prisma.InputJsonValue;

        // Cache the result asynchronously
        this.aiService.cacheInterpretation(
          birthDataHash,
          dto.readingType,
          calculationData,
          aiResult.interpretation,
        ).catch((err) => this.logger.error(`Cache write failed: ${err}`));
      } catch (err: unknown) {
        // S1/S2/S4 — a refusal WE issued is not an AI failure. This catch is
        // "return the calculation without AI", after which the caller charges
        // full price — so a refused user paid for an empty reading and got
        // HTTP 200.
        //
        // ⚠️ This guarded only the quota at first, which is the least likely of
        // the three to arrive here: a spend cap or a full pool hits EVERY user
        // at once, so during an incident every non-streaming reading billed
        // full credits for a chart with no interpretation — revenue converted
        // straight into refund tickets, at the moment the system was already
        // degraded.
        if (isSelfRefusal(err)) throw err;
        const message = err instanceof Error ? err.message : 'Unknown error';
        this.logger.error(`AI interpretation failed: ${message}`);

        // ⚠️ THROW. This used to swallow, with the comment "Don't fail the
        // reading — return calculation without AI / The frontend can request
        // AI interpretation later". Execution then reached the $transaction
        // below and charged full price for a row with `aiInterpretation: null`,
        // `aiProvider: null`, and NEITHER `isDegraded` NOR `failedReason` set —
        // so the refund path never saw it and no alert fired. Measured on
        // production: 3 credits taken, nothing delivered, reported as success.
        //
        // The AI call happens BEFORE the $transaction opens, so throwing here
        // means no row and no deduction, with no rollback to reason about. The
        // `reading:create:` lock is released by this method's own finally.
        //
        // This is the house pattern: `_recalculateComparison` throws
        // 「合盤分析更新失敗，未扣除點數，請稍後再試。」 for the same class of
        // failure. `createReading` was the outlier.
        //
        // Cost accepted: the chart is no longer returned on AI failure, and no
        // client currently falls back to the calculate endpoint. That is
        // strictly better than today's empty reading the user paid for.
        throw new ServiceUnavailableException({
          code: 'AI_CALL_FAILED',
          message: '分析產生失敗，未扣除點數，請稍後再試。',
        });
      }
    }
    // else: streaming request — aiInterpretation stays null, will be populated by SSE endpoint

    // Cache hit: no credit deduction (user already paid for this interpretation)
    // Regular: deduct service.creditCost credits
    const fromCache = !!cachedInterpretation;

    // ⚠️ ONE expression drives BOTH the persisted column and the deduction.
    // They live in different places — the column here, the guard inside the
    // transaction — and an earlier draft of this fix changed only the guard,
    // which would have written a row claiming `creditsUsed: 3` while the ledger
    // recorded nothing, breaking `sum(CreditLedger.amount) == User.credits` and
    // mis-rendering the history receipt.
    //
    // Streaming charges up front and refunds on failure (unchanged, and now
    // visibly intentional). A non-streaming request without an interpretation
    // is unreachable after the throw above; this is the structural backstop, so
    // the bug cannot return by a different route.
    //
    // ⚠️ "refunds on failure" was FALSE for the three refusals we issue
    // ourselves until 2026-09-02 — those are raised in `_setupStream`, whose
    // catch only released the stream slot and rethrew. See the pre-flight
    // immediately below and the backstop in `_setupStream`'s catch.
    const chargeable = !fromCache && (isStreamingRequest || !!aiInterpretation);
    const creditsUsed = chargeable ? service.creditCost : 0;

    // ⚠️ PRE-FLIGHT — refuse BEFORE charging, not after.
    //
    // All three self-refusals (S2 spend cap, S4 quota, S1 concurrency) are
    // raised in `_setupStream`, which runs AFTER this transaction has already
    // deducted credits. The create-path `assertUnderCap` a few hundred lines up
    // sits inside the `else if (!isStreamingRequest)` branch, so a STREAMING
    // request — which is what web and mobile send for every V2 type — reached
    // the charge with nothing checked. Measured in production 2026-09-02: the
    // spend-cap drill's own refusal took 3 credits and delivered nothing.
    //
    // The GATE is what matters: a cache hit charges nothing and must not be
    // refused by a budget event, because serving it costs us nothing. Removing
    // the condition is a real defect and is mutation-tested.
    //
    // ⚠️ Gated on `isStreamingRequest`, NOT on `chargeable`. An earlier draft of
    // this fix used `chargeable` and introduced a regression that this comment
    // exists to stop coming back:
    //
    // The inline branch ABOVE already ran `assertUnderCap` + `quota.consume`
    // (the pair at the top of that branch, just before the V2/V1 generator
    // dispatch). `consume` increments and refuses at `used > limit`, so the last
    // allowed reading of the day leaves `used === limit` — at which point a
    // second, post-increment `check` (`used >= limit`) refuses it. The AI had
    // already run by then, so the user would lose their final quota unit AND a
    // real Anthropic call, and get an error instead of the reading they earned.
    //
    // Streaming is the only path with the gap: it skips that branch entirely and
    // its `consume` happens later, in `_setupStream`. A cache hit is excluded for
    // free, because `isStreamingRequest` already requires `!cachedInterpretation`.
    //
    // Only NON-CONSUMING checks belong here:
    //   • `assertUnderCap` is a Redis GET. Idempotent; `_setupStream` runs it
    //     again and that one stays authoritative.
    //   • `quota.check` reads the counter without spending it. `consume` still
    //     happens exactly once, in `_setupStream`; calling it here too would
    //     burn two units per reading.
    // The concurrency slot is deliberately NOT pre-flighted: it would have to be
    // acquired here and released in another method, which is a leak waiting to
    // happen, and a check without a reservation is only a race. S1 is covered by
    // the refund backstop instead.
    if (isStreamingRequest) {
      await this.aiSpend.assertUnderCap('reading:create');
      await this.quota.check('reading', user.id);
    }

    const reading = await this.prisma.$transaction(async (tx) => {
      // Create reading first so we have an id to attach to the credit ledger.
      // If deduction fails below, the transaction rolls back and the reading is not persisted.
      const r = await tx.baziReading.create({
        data: {
          userId: user.id,
          birthProfileId: profile.id,
          readingType: dto.readingType,
          calculationData: calculationData as Prisma.InputJsonValue,
          aiInterpretation,
          aiProvider: aiProvider as any,
          aiModel,
          tokenUsage,
          creditsUsed,
          targetYear: dto.targetYear,
        },
      });
      if (chargeable) {
        await this.creditsService.deductCredits(
          user.id,
          service.creditCost,
          `reading-create:${dto.readingType}`,
          { readingId: r.id, tx },
        );
      }
      return r;
    });

    // For streaming requests, include streamReady flag and deterministic data
    if (isStreamingRequest) {
      // Extract deterministic data from the appropriate enhanced insights key
      const deterministic = this._buildDeterministicPayload(calculationData, dto.readingType);

      return { ...reading, fromCache, streamReady: true, deterministic };
    }

    return { ...reading, fromCache };
  }

  /**
   * Shape the deterministic (non-AI) payload the streaming clients render while
   * the AI is still arriving. Shared by the fresh-stream path and Bundle B's
   * in-flight-regeneration reuse, so both hand the frontend the same structure.
   */
  private _buildDeterministicPayload(
    calculationData: Record<string, unknown>,
    readingType: string,
  ): Record<string, unknown> {
    const INSIGHTS_KEY_MAP: Record<string, string> = {
      CAREER: 'careerEnhancedInsights',
      ANNUAL: 'annualEnhancedInsights',
      LIFETIME: 'lifetimeEnhancedInsights',
      LOVE: 'loveEnhancedInsights',
    };
    const insightsKey = INSIGHTS_KEY_MAP[readingType] || 'lifetimeEnhancedInsights';
    const enhancedInsights = calculationData[insightsKey] as Record<string, unknown> | undefined;

    // For ANNUAL V2: pass the full enhancedInsights (not just the compact 'deterministic' sub-key)
    // so the frontend has access to taiSui, career, finance, health, monthly aspects etc.
    // For other types: keep using the compact 'deterministic' sub-key.
    if (readingType === 'ANNUAL' && enhancedInsights) {
      return deepCamelCase(enhancedInsights) as Record<string, unknown>;
    }
    const rawDeterministic = (enhancedInsights?.['deterministic'] || {}) as Record<string, unknown>;
    // NOTE: Love deterministic data receives shallow camelCase here (top-level keys only).
    // Nested objects (annualForecasts items, goodYears, etc.) retain snake_case.
    // Frontend normalizeLoveDeterministic() applies deepCamelCase to handle this.
    // Do NOT remove the frontend deepCamelCase — it is required for nested fields.
    const deterministic: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawDeterministic)) {
      const camelKey = key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
      deterministic[camelKey] = value;
    }
    return deterministic;
  }

  /**
   * Regenerate AI for a degraded reading. Free (no credit deduction).
   * Limit: REGENERATION_LIMIT (3) per reading. After exhausted, user must
   * delete the reading and create a fresh one.
   *
   * Sets aiInterpretation back to NULL so the SSE stream endpoint will
   * regenerate from scratch on next /stream request.
   */
  async regenerateReading(clerkUserId: string, readingId: string) {
    // Mirrors @repo/shared REGENERATION_LIMIT — NestJS @repo/shared runtime
    // restriction prevents direct import. Keep in sync.
    const REGENERATION_LIMIT = 3;
    const user = await this.prisma.user.findUnique({ where: { clerkUserId } });
    if (!user) throw new NotFoundException('User not found');

    // Atomic conditional update — only succeeds if the row is degraded,
    // not exhausted, below the limit, of a streamable type, and not refunded.
    // Prevents a TOCTOU race where two concurrent regen requests both pass a
    // check-then-update sequence and burn an extra free regen.
    // CRITICAL: Prisma.DbNull sets the column to SQL NULL (vs Prisma.JsonNull
    // which writes JSONB literal 'null'). undefined would be a no-op.
    const result = await this.prisma.baziReading.updateMany({
      where: {
        id: readingId,
        userId: user.id,
        isDegraded: true,
        regenerationExhausted: false,
        regenerationCount: { lt: REGENERATION_LIMIT },
        // todo #3 — same allowlist as `_setupStream` step 2b. Regeneration is
        // "null the content, then re-stream"; a row the stream will REFUSE must
        // therefore be refused HERE, before its content is destroyed. Without
        // this, a pre-fix degraded HEALTH row (narrated by `streamLifetimeV2`
        // before 2b existed, so `isDegraded: true` is possible on it) would be
        // nulled, then refused at the stream with no refund, then answer
        // 「狀態正常」 to a second regenerate: paid-empty, forever.
        readingType: { in: [...STREAMABLE_READING_TYPES] },
        // The comment below says "isDegraded ⇒ never refunded" — true for rows
        // the pipeline produced, false the moment an operator refunds a
        // degraded row by hand (plan § 6). Enforce it rather than assume it: a
        // refunded row must not have its content nulled and then be refused at
        // the stream (`READING_REFUNDED`) with nothing left to show.
        refundedAt: null,
      },
      data: {
        regenerationCount: { increment: 1 },
        isDegraded: false,
        failedReason: null,
        aiInterpretation: Prisma.DbNull,
        aiProvider: null,
        aiModel: null,
        // ⚠️ Deliberately does NOT touch `refundedAt` or `creditsUsed`.
        //
        // `refundedAt: null` in the WHERE above is what guarantees this row was
        // not refunded — enforced, not inferred. (For rows the pipeline produced
        // it is also implied by `isDegraded: true`: `ai.service.ts` sets one
        // exclusive status per attempt and refunds only on 'failed'. That
        // implication does not survive an operator refund, which is why the
        // conjunct is there and why this comment no longer leans on it.) The
        // user was charged, got partial content, and kept the charge.
        //
        // An earlier version of this block cleared `refundedAt` and zeroed
        // `creditsUsed` to close a double-refund it believed regeneration
        // opened. The clear was a no-op (the WHERE already requires the column
        // to be null), and the zeroing was actively harmful: it erased
        // the record of a real charge, so if the regenerated stream also failed,
        // `refundReadingCredit`'s `creditsUsed > 0` guard blocked the refund and
        // the user silently ate the credits they had paid.
      },
    });

    if (result.count === 0) {
      // The atomic update didn't match. Disambiguate the reason for the caller.
      const reading = await this.prisma.baziReading.findFirst({
        where: { id: readingId, userId: user.id },
      });
      if (!reading) throw new NotFoundException('Reading not found');
      // Checked BEFORE the isDegraded/exhausted answers: those would describe a
      // row this endpoint is never going to regenerate. The WHERE above never
      // touched the row. If it holds content (a pre-fix degraded HEALTH row
      // narrated by `streamLifetimeV2`) the user keeps it — no refund. If it is
      // charged-and-EMPTY, nothing can ever be generated for it: refund at the
      // refusal, same rule and same helper as `_setupStream` step 2b. The
      // message carries the receipt — this route is a plain `@Post`, and
      // `AllExceptionsFilter` forwards only `statusCode`/`code`/`message`/
      // `error`/`timestamp`/`path`, never `refunded`, so a `refunded` field
      // here would never reach a client. ⚠️ Checked BEFORE `refundedAt`
      // on purpose (parent plan § 3.7): a refunded non-streamable row answers
      // with the TYPE code and no second refund (the helper returns false on
      // `refundedAt`), pinned by `test/bazi-regenerate.spec.ts`.
      if (!(STREAMABLE_READING_TYPES as readonly ReadingType[]).includes(reading.readingType)) {
        this.logger.warn(
          `[Regenerate] REFUSED reading=${readingId} user=${user.id} type=${reading.readingType} — no streamer for this type`,
        );
        const refunded = await this.refundUnservableRow(reading, `not-streamable:${reading.readingType}`);
        throw new BadRequestException({
          code: 'READING_TYPE_NOT_STREAMABLE',
          message: '此類型分析不支援重新生成' + (refunded ? '，點數已退回。' : '。'),
        });
      }
      if (reading.refundedAt) {
        throw new BadRequestException({
          code: 'READING_REFUNDED',
          message: '此分析已退款，點數已退回。請重新建立一次分析。',
        });
      }
      if (!reading.isDegraded) {
        throw new BadRequestException('此分析狀態正常，無需重新生成');
      }
      if (
        reading.regenerationExhausted ||
        reading.regenerationCount >= REGENERATION_LIMIT
      ) {
        if (!reading.regenerationExhausted) {
          await this.prisma.baziReading.update({
            where: { id: readingId },
            data: { regenerationExhausted: true },
          });
        }
        throw new BadRequestException(
          `已達免費重新生成上限（${REGENERATION_LIMIT} 次）。如需再次分析，請建立新的命理分析。`,
        );
      }
      // Catch-all for the rare race where a concurrent successful regen flipped
      // the row out from under our where clause between updateMany and findFirst.
      throw new BadRequestException('此分析無法重新生成，請稍後再試');
    }

    const updated = await this.prisma.baziReading.findUnique({
      where: { id: readingId },
    });
    if (!updated) throw new NotFoundException('Reading not found');

    return {
      readingId: updated.id,
      regenerationCount: updated.regenerationCount,
      regenerationsRemaining: REGENERATION_LIMIT - updated.regenerationCount,
    };
  }

  async getReading(clerkUserId: string, readingId: string) {
    const user = await this.prisma.user.findUnique({
      where: { clerkUserId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const reading = await this.prisma.baziReading.findFirst({
      where: { id: readingId, userId: user.id },
      include: {
        birthProfile: true,
      },
    });

    if (!reading) {
      throw new NotFoundException('Reading not found');
    }

    // Server-side paywall: non-subscribers only get preview sections.
    //
    // F2 — the previous predicate was `creditsUsed > 0 || reading.userId === user.id`.
    // The WHERE clause above already scopes to `userId: user.id`, so the second
    // disjunct was ALWAYS true: the preview-stripping below was unreachable dead
    // code and every caller got full content. (The identical bug was found and
    // fixed on the comparison path — see the `paidAt` note near :1293 — and never
    // applied here or in zwds.service.)
    //
    // Deleting just the tautology is WRONG: the residue `creditsUsed > 0` would
    // paywall 0-credit cache-hit readings, which are deliberately free (F4 —
    // "same birth data won't charge twice"). Entitlement is therefore the
    // absence of a refund, not the presence of a charge.
    //
    // Refund semantics: `refundedAt` is set only when generation FAILED outright
    // and the credits were returned. The refund also nulls `aiInterpretation`,
    // so a refunded row usually has nothing to strip — but the null-out is a
    // separate `.catch()`-ed update (ai.service.ts ~:1356) that can fail on its
    // own, leaving a refunded row holding content. This gate is what covers that.
    // Truthiness, not `=== null`: Prisma returns `null` for an unset
    // `DateTime?`, but a partial `select` (or a test mock) yields `undefined`,
    // and `undefined === null` is false — which would silently paywall every
    // PAYING customer. A Date is always truthy, so `!refundedAt` is exact for
    // both real shapes and cannot misfire that way.
    const isEntitled = !reading.refundedAt;

    // ⚠️ There is deliberately NO `isSubscriber ||` here (F-4, 1B audit).
    //
    // It used to read `if (isSubscriber || isEntitled)`, which handed a
    // refunded subscriber the full report — removing exactly the coverage the
    // comment above says this gate provides. Two different concepts had been
    // fused into one boolean: the preview PAYWALL (tier-based) and the refund
    // ENTITLEMENT check, and the OR let the weaker one win.
    //
    // Subscribers are not exempt from paying: `createReading` computes
    // `creditsUsed = fromCache ? 0 : service.creditCost` with no tier branch
    // and deducts unconditionally. So a subscriber who was refunded got their
    // credits back and is no more entitled to THIS reading than a free user.
    // Stale logic from an earlier all-access subscription model.
    //
    // The asymmetry was the tell: the chat gate (F6) and the fortune window
    // (F5) both correctly have no subscriber exemption. This was the odd one out.
    if (isEntitled) {
      return reading;
    }

    // Strip full text, keep only preview for non-subscribers
    if (reading.aiInterpretation && typeof reading.aiInterpretation === 'object') {
      const interpretation = reading.aiInterpretation as Record<string, unknown>;
      const sections = interpretation.sections as Record<string, { preview: string; full: string }> | undefined;
      if (sections) {
        const previewOnly: Record<string, { preview: string; full: string }> = {};
        for (const [key, section] of Object.entries(sections)) {
          previewOnly[key] = { preview: section.preview, full: section.preview }; // full = preview only
        }
        return {
          ...reading,
          aiInterpretation: {
            ...interpretation,
            sections: previewOnly,
          },
        };
      }
    }

    return reading;
  }

  // ============ SSE Streaming ============

  /**
   * Stream AI interpretation for a LIFETIME reading via SSE.
   * Returns an Observable<MessageEvent> consumed by the @Sse endpoint.
   */
  /**
   * M6 — these two are `@Sse()` Observables, not raw `Response` writers, so a
   * `text/event-stream` grep does not find them and they were missed on the
   * first pass. They are also the EXPENSIVE streams: a paid LIFETIME reading
   * and a 3-credit compat reveal.
   *
   * Registering buys two things. The drain WAITS on them, so a reading a few
   * seconds from finishing now completes instead of being killed; and if the
   * grace expires we complete the subscriber, closing the SSE cleanly so the
   * client can show a retry rather than hanging on a reset socket.
   *
   * ⚠️ It does NOT abort the underlying generation — that dies with the
   * process. The persisted row plus the existing degraded/refund paths remain
   * the safety net, exactly as for any other mid-generation crash.
   */
  streamReading(clerkUserId: string, readingId: string): Observable<MessageEvent> {
    return new Observable((subscriber: Subscriber<MessageEvent>) => {
      const releaseShutdown = this.shutdown.registerStream(() => {
        subscriber.next({
          data: JSON.stringify({ message: 'Server is restarting — please retry.' }),
          type: 'error',
        } as MessageEvent);
        subscriber.complete();
      });
      this._setupStream(clerkUserId, readingId, subscriber)
        .catch((err) => {
          const message = err instanceof Error ? err.message : 'Stream setup failed';
          // Typed fields a client can act on, picked by NAME. An exception built
          // from an object (`new BadRequestException({code, …})`) has exactly
          // that object as its response; one built from a STRING
          // (`new ConflictException('…')`, step 3) has `{message, error,
          // statusCode}` — never spread, or those leak onto the wire. The web
          // branches on `refunded` (step 2b's receipt); `code` rides along for
          // every typed refusal on this route. `test/reading-paywall.spec.ts`
          // pins the exact payload for both shapes.
          const resp = err instanceof HttpException ? err.getResponse() : null;
          const t =
            resp && typeof resp === 'object'
              ? (resp as { code?: string; refunded?: boolean; refundedAmount?: number })
              : {};
          subscriber.next({
            data: JSON.stringify({
              message,
              ...(t.code !== undefined && { code: t.code }),
              ...(t.refunded !== undefined && {
                refunded: t.refunded,
                refundedAmount: t.refundedAmount ?? 0,
              }),
            }),
            type: 'error',
          } as MessageEvent);
          subscriber.complete();
        })
        .finally(() => releaseShutdown());
      // Unsubscribe teardown (client disconnect). Release is idempotent.
      return () => releaseShutdown();
    });
  }

  /**
   * How long a reading row with no interpretation is presumed to still be
   * GENERATING rather than abandoned.
   *
   * A row on its first generation ({aiInterpretation: null, regenerationCount: 0})
   * is byte-identical to one whose generation died, so age is the only signal
   * that separates them.
   *
   * ⚠️ DERIVED, and it was previously a hardcoded 360_000 justified as
   * "above AI_STREAM_TIMEOUT_MS (300s) plus headroom" — the same wrong constant
   * that under-sized the stream lock. A generation can legitimately run to
   * AI_MAX_TOTAL_TIME_MS plus one more call timeout, so between 360s and that
   * bound a STILL-RUNNING generation was being read as abandoned, the reuse
   * branch was skipped, and the user was charged a SECOND time for a reading
   * already in progress. That is the exact failure the old docblock said it
   * wanted to err against.
   *
   * This pairs with the per-reading lock in `_setupStream` (see the note at the
   * `isFirstGenerationInFlight` site): this one stops the duplicate row and the
   * second charge, that one stops the duplicate generation. They are one
   * mechanism and must be sized from the same bound.
   */
  private firstGenerationInFlightMs(): number {
    return (
      this.aiService.getMaxStreamedGenerationMs() +
      LOCK_MARGIN_SECONDS * 1000
    );
  }

  /**
   * A row we REFUSE to generate for, that holds no content, and was charged:
   * give the credits back at the point of refusal (CLAUDE.md § "A refusal WE
   * issue must not leave the user charged"). Two doors call this — `_setupStream`
   * step 2b and `regenerateReading`'s type refusal — with the same predicate.
   *
   * Returns true only when THIS call moved the money. False when there was
   * nothing to refund (content present / never charged / already refunded), when
   * a concurrent caller won `refundReadingCredit`'s atomic guard, or when the
   * refund THREW — logged at ERROR and swallowed, because the caller's refusal
   * must reach the client (a lost refund is findable in the log; a swallowed
   * refusal is not). ⚠️ Logs the error NAME only, never `.message` — a Prisma
   * error can echo query arguments (domain PII rule).
   *
   * The predicate re-checks conditions that are true BY CONSTRUCTION at 2b
   * (1b/1c/step 2 have already run). Deliberate: at the regenerate door they are
   * NOT by construction — a degraded HEALTH row with partial content reaches it
   * — and a helper that trusts its caller is the "well-covered helper behind
   * untested wiring" shape. The `aiInterpretation` conjunct is load-bearing only
   * there, which is where `test/bazi-regenerate.spec.ts` pins it.
   *
   * ⚠️ `!(creditsUsed > 0)`, not `creditsUsed === 0`: fails CLOSED on a row
   * whose `creditsUsed` is missing (`undefined === 0` is false — the trap
   * `_setupStream`'s DO-NOT-select note describes). A refund must never fire on
   * a row this code cannot see the charge of.
   */
  private async refundUnservableRow(
    reading: {
      id: string;
      userId: string;
      readingType: ReadingType;
      creditsUsed: number;
      refundedAt: Date | null;
      aiInterpretation: unknown;
    },
    reason: string,
  ): Promise<boolean> {
    if (reading.aiInterpretation || !(reading.creditsUsed > 0) || reading.refundedAt) return false;
    try {
      const r = await this.creditsService.refundReadingCredit(reading.id, reason);
      if (r.refunded) {
        this.logger.warn(
          `[Refund] ${r.amount} credits returned for reading=${reading.id} user=${reading.userId} ` +
            `type=${reading.readingType} — ${reason}`,
        );
      }
      return r.refunded;
    } catch (err) {
      this.logger.error(
        `[Refund] FAILED for reading=${reading.id} user=${reading.userId} (${reason}): ` +
          `${err instanceof Error ? err.name : 'unknown'}`,
      );
      return false;
    }
  }

  private async _setupStream(
    clerkUserId: string,
    readingId: string,
    subscriber: Subscriber<MessageEvent>,
  ) {
    this.logger.log(`[Stream] Setup starting for reading=${readingId}, user=${clerkUserId}`);

    // 1. Verify user owns this reading
    const user = await this.prisma.user.findUnique({ where: { clerkUserId } });
    if (!user) throw new NotFoundException('User not found');

    // ⚠️ DO NOT add a narrowing `select` here. The payment gates below read
    // `refundedAt`, `aiInterpretation` and `creditsUsed`; a `select` that omits
    // any of them yields `undefined`, and `undefined === 0` is false — which
    // would silently stop a PAYMENT GATE from firing. (The mirror of the trap
    // documented at `getReading`, where `=== null` on a `DateTime?` would have
    // paywalled every paying customer.)
    const reading = await this.prisma.baziReading.findFirst({
      where: { id: readingId, userId: user.id },
      include: { birthProfile: true },
    });
    if (!reading) throw new NotFoundException('Reading not found');

    this.logger.log(`[Stream] Reading found, hasAI=${!!reading.aiInterpretation}, hasCalc=${!!reading.calculationData}`);

    // 1b. F2 PAYMENT GATE. This route previously had none — the defect the note
    // at ~:198 describes from the create side ("`/readings/:id/stream` has NO
    // payment gate, so the user gets their credits back AND the full paid
    // report"). Two distinct costs, not just content:
    //   • a refunded row has `aiInterpretation` nulled, so falling through does
    //     not replay stored text — it runs a FULL provider generation, i.e. real
    //     Anthropic spend, for a reading the user was already refunded for;
    //   • that generation bypasses the regeneration counter entirely, since the
    //     3-per-reading cap is enforced in `regenerateReading`, not here.
    // The legitimate path forward is a NEW reading, not regeneration.
    // `regenerateReading` refuses a refunded row explicitly (`READING_REFUNDED`,
    // checked ahead of its degraded/exhausted answers, and `refundedAt: null`
    // is in its atomic WHERE) — it does not rely on "a refunded row is never
    // degraded", which is only true of rows the pipeline produced (an operator
    // can refund a degraded row by hand, plan § 6). The web UI does not render
    // the regenerate control for a non-degraded reading anyway. The user has
    // their credits back, so `POST /readings` creates and charges a fresh row: all
    // three reuse branches require `refundedAt === null`, so the refunded row is
    // correctly skipped rather than handed back.
    if (reading.refundedAt) {
      this.logger.warn(
        `[Stream] REFUSED refunded reading=${readingId} user=${user.id} ` +
        `(refundedAt=${reading.refundedAt.toISOString()}) — user should create a new reading`,
      );
      throw new BadRequestException({
        code: 'READING_REFUNDED',
        message: '此分析已退款，點數已退回。請重新建立一次分析。',
      });
    }

    // 1c. NEVER-PAID GATE. `refundedAt` above only catches a reading that WAS
    // charged and then given back. It does not catch one that was never charged
    // at all — and this route has no charge of its own, so it relies entirely on
    // `createReading` having taken payment. A row with no interpretation and no
    // charge therefore falls straight through to the full V2 generation below
    // and is delivered FREE, at real Anthropic cost, with `getReading`'s
    // `isEntitled = !refundedAt` then serving the complete report rather than a
    // preview. One 3-credit balance would yield unlimited readings.
    //
    // ⚠️ Truthiness on the interpretation, matching `!reading.refundedAt` above
    // and the trap documented at `getReading`.
    // ⚠️ The interpretation conjunct is what keeps legitimate CACHE HITS out —
    // those are also `creditsUsed: 0`, but always carry an interpretation, so a
    // bare `creditsUsed === 0` here would refuse readings the user already paid
    // for once. Gate on "never paid AND nothing generated", never on the zero.
    if (!reading.aiInterpretation && reading.creditsUsed === 0) {
      this.logger.warn(
        `[Stream] REFUSED never-charged reading=${readingId} user=${user.id} ` +
        `(creditsUsed=0, no interpretation) — would have generated for free`,
      );
      throw new BadRequestException({
        code: 'READING_NOT_PAID',
        message: '此分析未完成付款，請重新建立一次分析。',
      });
    }

    // 2. If AI already populated (cache hit or re-fetch), emit static sections
    if (reading.aiInterpretation) {
      this.emitStaticSections(
        reading.aiInterpretation as Record<string, unknown>,
        subscriber,
      );
      return;
    }

    // 2b. NO STREAMER → REFUSE. An ALLOWLIST, not a denylist. Mirrors the
    // LOAD-BEARING guard the comparison path carries (`_assertRomanceV2`).
    //
    // The streamer switch at step 5 used to end in `default: streamLifetimeV2`,
    // so any type without a `case` was silently narrated as 八字終身運 and
    // PERSISTED onto its own row by `_executeStreamV2Common`. Two types reached
    // it: ZWDS (deleted in `ad106fc`, two paid `ZWDS_LIFETIME` reports exist —
    // guarded by a `startsWith('ZWDS')` denylist since `3336922`) and HEALTH
    // (V1, inline-only, no V2 streamer — todo #3). A denylist has to name every
    // future mistake; this names the four things that work.
    //
    // Placed AFTER step 2 on purpose: a paid row that already HAS content is
    // served by `emitStaticSections` above and never gets here. Placed BEFORE
    // step 3 so a refusal takes no slot, no lock and no quota.
    //
    // ⚠️ Every row that reaches this line is CHARGED and EMPTY — not "keeps
    // whatever it holds". 1b turned away the refunded rows, 1c the never-paid
    // ones, step 2 the ones with content. A refusal we issue on a charged row
    // must give the money back HERE, at the refusal (CLAUDE.md § "A refusal WE
    // issue must not leave the user charged"). This is the only PERMANENT
    // product refusal on a charged row in this method (3 and 3b below are
    // transient — the row stays recoverable — and also sit outside the `try`;
    // the dispatcher's `default:` is a code-drift error, not a product
    // refusal — see its comment); it sits
    // OUTSIDE the `try` on purpose (nothing to release), so the refund backstop
    // in the catch never sees it, self-refusal or not. Refund BEFORE the throw.
    // Idempotent: `refundReadingCredit` guards atomically, so two tabs opening
    // the same row refund once. The message reports the helper's RESULT, not
    // the intent — a refund that threw or lost the race does not claim money
    // moved. On this `@Sse` route the client sees `event: error` with
    // `{message, code, refunded, refundedAmount}` (see `streamReading`); the
    // web reuses its AI-failure refund banner on `refunded`.
    if (!(STREAMABLE_READING_TYPES as readonly ReadingType[]).includes(reading.readingType)) {
      this.logger.warn(
        `[Stream] REFUSED reading=${readingId} user=${user.id} type=${reading.readingType} — ` +
          `no streamer for this type; would have generated LIFETIME over its data`,
      );
      const refunded = await this.refundUnservableRow(reading, `not-streamable:${reading.readingType}`);
      throw new BadRequestException({
        code: 'READING_TYPE_NOT_STREAMABLE',
        refunded,
        refundedAmount: refunded ? reading.creditsUsed : 0,
        message:
          (reading.readingType.startsWith('ZWDS')
            ? '紫微斗數功能已停用，此報告無法生成'
            : '此類型分析已停止提供，無法生成') + (refunded ? '，點數已退回。' : '。'),
      });
    }

    // 3. Check concurrent stream limit (max 2 per user)
    const activeKey = `stream:active:${user.id}`;
    const active = await this.redis.incrementRateLimit(activeKey, 300); // 5 min TTL safety
    if (active > 2) {
      await this.redis.getClient().decr(activeKey);
      throw new ConflictException('Maximum concurrent streams reached');
    }

    // 3b. PER-READING single-flight. The cap above is per-USER, so it happily
    // allows two streams for the SAME readingId — and `createReading`'s reusable
    // -row branches now hand back `streamReady` for a reading whose generation is
    // still running, so a reload or double-submit lands here twice for one row.
    // Without this lock that runs the full provider-fallback generation twice:
    // double Anthropic spend, and two writers racing the same row where the last
    // one wins, so a good result can be clobbered by a degraded retry.
    //
    // This is the same invariant `regenerateReading` protects with its atomic
    // `updateMany` on `regenerationCount` — that guard covers the /regenerate
    // entry point, and this covers the stream entry point.
    //
    // ⚠️ The TTL is DERIVED, not chosen. It was hardcoded at 330s with the
    // comment "exceeds AI_STREAM_TIMEOUT_MS (300s) so the lock cannot expire
    // under a still-running generation" — wrong twice over: 300s is the timeout
    // of ONE call and a V2 generation makes two, each with retries and a
    // provider-fallback loop, all bounded by AI_MAX_TOTAL_TIME_MS (900s), which
    // gates the START of an attempt rather than aborting one in flight. So any
    // generation past 330s silently lost its lock and a reload could start a
    // second full generation on the same row — the exact double Anthropic spend
    // and last-writer-wins clobber this lock exists to prevent.
    //
    // Sizing long is the safe direction: every non-crash path below releases
    // explicitly (error, complete, and the setup catch), and M6's drain aborts
    // in-flight streams on SIGTERM, so only a SIGKILL leaves it to expire.
    // A too-short TTL costs money silently; a too-long one self-heals.
    const readingLockKey = `stream:reading:${readingId}`;
    const readingLockTtlSeconds = Math.ceil(
      this.aiService.getMaxStreamedGenerationMs() / 1000,
    ) + LOCK_MARGIN_SECONDS;
    const readingLockToken = await this.redis.acquireLock(
      readingLockKey,
      readingLockTtlSeconds,
    );
    if (!readingLockToken) {
      await this.redis.getClient().decr(activeKey);
      throw new ConflictException(
        'This reading is already being generated. Please wait for it to finish.',
      );
    }
    const releaseStreamSlot = () => {
      this.redis.getClient().decr(activeKey).catch(() => {});
      this.redis.releaseLock(readingLockKey, readingLockToken).catch(() => {});
    };

    try {
      // 4. Rebuild enriched data from stored calculationData.
      // targetYear is only meaningful for ANNUAL readings; omit for others so
      // a future prompt template can't accidentally interpolate `undefined`.
      const enrichedData: Record<string, unknown> = {
        ...(reading.calculationData as Record<string, unknown>),
        gender: reading.birthProfile?.gender?.toLowerCase(),
        birthDate: reading.birthProfile?.birthDate?.toISOString().split('T')[0],
        birthTime: reading.birthProfile?.birthTime,
        birthCity: reading.birthProfile?.birthCity || '',
        // 時辰未知: set hourKnown EXPLICITLY (mirrors the first-stream path) rather
        // than relying on it riding in via the calculationData spread — guards the
        // suppression injectors if the engine output schema ever changes.
        hourKnown: reading.birthProfile?.hourKnown
          ?? (reading.calculationData as Record<string, unknown>)?.['hourKnown']
          ?? true,
      };
      if (reading.readingType === 'ANNUAL' && reading.targetYear != null) {
        enrichedData.targetYear = reading.targetYear;
      }

      // S4 — `_setupStream` serves BOTH the first stream and regeneration, and
      // both generate. Regeneration is separately bounded per-reading by
      // REGENERATION_LIMIT and requires `isDegraded`, so this is the smaller
      // of the two holes — but it is still a spend path the daily bound missed.
      // S2 before S4 — see the note at the first site: a refusal we issue must
      // not spend the user's daily allowance. Cheap pre-read; the generation
      // layer's check stays authoritative.
      //
      // ⚠️ This is NOT a duplicate of the pre-flight in `createReading`, and the
      // two must both stay. That one exists so a refusal cannot land AFTER the
      // charge (the charged-then-refused bug); this one is authoritative,
      // because the verdict taken at create time can be stale by the time the
      // client opens the stream. Read the reasoning there before removing
      // either — deleting the pre-flight reintroduces charging for a reading we
      // then refuse. A streamed reading performs 3-4 cap reads in total
      // (`create`, `stream`, and one per `streamProvider` call — Call 1 and
      // Call 2 each); each is a single Redis GET.
      await this.aiSpend.assertUnderCap('reading:stream');
      await this.quota.consume('reading', user.id);

      // 5. Delegate to the V2 streamer for this type. Every member of
      // STREAMABLE_READING_TYPES has a `case`; `default:` THROWS.
      let aiObservable;
      switch (reading.readingType) {
        case 'LIFETIME':
          aiObservable = this.aiService.streamLifetimeV2(enrichedData, readingId, user.id);
          break;
        case 'CAREER':
          aiObservable = this.aiService.streamCareerV2(enrichedData, readingId, user.id);
          break;
        case 'ANNUAL':
          aiObservable = this.aiService.streamAnnualV2(enrichedData, readingId, user.id, reading.targetYear ?? undefined);
          break;
        case 'LOVE':
          aiObservable = this.aiService.streamLoveV2(enrichedData, readingId, user.id);
          break;
        default:
          // Unreachable while step 2b and STREAMABLE_READING_TYPES agree — and
          // kept precisely for the day they do not. This used to be
          // `streamLifetimeV2`, which is how a HEALTH row became a LIFETIME
          // reading (todo #3): a plausible answer where an error belonged.
          //
          // Two things the reader should know: (1) the S4 `quota.consume` above
          // has ALREADY run, so reaching here has spent one daily quota unit
          // (`bazi.service.stream-dispatch-default.spec.ts` pins that); (2) the
          // catch below releases the slot and lock, does not refund (a plain
          // Error is not a self-refusal), and `streamReading` turns the throw
          // into an SSE `event: error` over HTTP 200 — there is no 500 on this
          // route, so the log line is the operator's signal. Deliberately NOT
          // refunded (PR #73 review, finding I): this is code drift on a type
          // that SHOULD stream, and the standard recovery path fixes the row
          // the moment a `case` is added — a refund here would foreclose that.
          // The refund for a type we will never generate for lives at step 2b.
          this.logger.error(
            `[Stream] UNREACHABLE reading=${readingId} user=${user.id} type=${reading.readingType} — ` +
              `passed the streamable allowlist but has no case in the dispatcher`,
          );
          throw new Error(`Unreachable: no streamer for ${reading.readingType}`);
      }
      aiObservable.subscribe({
        next: (event) => subscriber.next(event),
        error: (err) => {
          releaseStreamSlot();
          const message = err instanceof Error ? err.message : 'Stream error';
          subscriber.next({
            data: JSON.stringify({ message }),
            type: 'error',
          } as MessageEvent);
          subscriber.complete();
        },
        complete: () => {
          releaseStreamSlot();
          subscriber.complete();
        },
      });
    } catch (err) {
      // Release both the per-user slot and the per-reading lock on setup error,
      // otherwise a failure here would wedge the reading for the whole lock TTL.
      releaseStreamSlot();

      // ⚠️ REFUND BACKSTOP — "the charge must follow the content".
      //
      // The three refusals above (S2 cap, S4 quota, S1 concurrency) are raised
      // AFTER `createReading` has already charged on the streaming path. The
      // pre-flight there catches the common case, but it cannot be complete:
      // the slot cannot be reserved from another method, and cap/quota can both
      // flip in the window between create and stream. So this is where the
      // guarantee actually lives — one place, at the point the refusal is
      // raised, which is why it cannot drift the way a duplicated check would.
      //
      // ⚠️ `!reading.aiInterpretation` is UNREACHABLE-FALSE today, and kept
      // deliberately. Step 2 above returns early whenever an interpretation
      // exists, so nothing with content ever reaches this catch — including a
      // REGENERATION, which `regenerateReading` nulls the interpretation for
      // before re-streaming (`aiInterpretation: Prisma.DbNull`). An earlier
      // draft of this comment claimed the conjunct distinguished regeneration.
      // It does not, and a guard documented as doing something it cannot is
      // worse than no guard. It stays as a structural backstop: if step 2 ever
      // stops returning early, this must not start refunding delivered content.
      //
      // A cap-refused REGENERATION therefore does refund, and that is correct —
      // the row's partial content has already been destroyed by the nulling
      // above, so the user is left with nothing for their original charge.
      //
      // Safe against the other refund path: `refundReadingCredit` guards
      // atomically on `refundedAt: null` and `creditsUsed > 0`, so a cache-hit
      // row (0 credits) and an already-refunded row are both no-ops.
      //
      // ⚠️ Refunding here deliberately FORECLOSES the recovery branch in the
      // web client's `loadSavedReading` — `refundedAt` makes `_setupStream`
      // refuse the row for good. That is the intended division: a refusal we
      // issued gives the money back now, while a paid-empty row with no refusal
      // behind it (a crash, a deploy mid-stream, a dropped connection) stays
      // recoverable by reopening it.
      if (isSelfRefusal(err) && !reading.aiInterpretation) {
        const reason = selfRefusalCode(err) ?? 'SELF_REFUSAL';
        // Never let the refund's own failure replace the refusal the caller
        // needs to see; a lost refund is recoverable from the log, a swallowed
        // 503 is not.
        await this.creditsService
          .refundReadingCredit(readingId, `self-refusal:${reason}`)
          .then((r) => {
            if (r.refunded) {
              this.logger.warn(
                `[Stream] Refunded ${r.amount} credits for reading=${readingId} ` +
                  `user=${user.id} refused by ${reason} before any content`,
              );
            }
          })
          .catch((refundErr) =>
            this.logger.error(
              `[Stream] REFUND FAILED for reading=${readingId} user=${user.id} ` +
                `after ${reason} — user is charged with no content: ${refundErr}`,
            ),
          );
      }
      throw err;
    }
  }

  /**
   * Emit already-existing AI interpretation as static SSE events.
   * Used when a reading already has AI data (e.g., client reconnects after completion).
   */
  private emitStaticSections(
    aiInterpretation: Record<string, unknown>,
    subscriber: Subscriber<MessageEvent>,
  ) {
    const sections = aiInterpretation['sections'] as Record<string, { preview: string; full: string }> | undefined;
    const summary = aiInterpretation['summary'] as { preview: string; full: string } | undefined;

    if (sections) {
      for (const [key, section] of Object.entries(sections)) {
        subscriber.next({
          data: JSON.stringify({ key, preview: section.preview, full: section.full }),
          type: 'section_complete',
        } as MessageEvent);
      }
    }

    if (summary) {
      subscriber.next({
        data: JSON.stringify({ preview: summary.preview, full: summary.full }),
        type: 'summary',
      } as MessageEvent);
    }

    subscriber.next({
      data: JSON.stringify({ totalSections: sections ? Object.keys(sections).length : 0, latencyMs: 0 }),
      type: 'done',
    } as MessageEvent);

    subscriber.complete();
  }

  // ============ Comparison Streaming ============

  /**
   * Stream AI interpretation for a Romance V2 comparison via SSE.
   * Returns an Observable<MessageEvent> consumed by the @Sse endpoint.
   */
  /**
   * M6 — these two are `@Sse()` Observables, not raw `Response` writers, so a
   * `text/event-stream` grep does not find them and they were missed on the
   * first pass. They are also the EXPENSIVE streams: a paid LIFETIME reading
   * and a 3-credit compat reveal.
   *
   * Registering buys two things. The drain WAITS on them, so a reading a few
   * seconds from finishing now completes instead of being killed; and if the
   * grace expires we complete the subscriber, closing the SSE cleanly so the
   * client can show a retry rather than hanging on a reset socket.
   *
   * ⚠️ It does NOT abort the underlying generation — that dies with the
   * process. The persisted row plus the existing degraded/refund paths remain
   * the safety net, exactly as for any other mid-generation crash.
   */
  streamComparisonAI(clerkUserId: string, comparisonId: string): Observable<MessageEvent> {
    return new Observable((subscriber: Subscriber<MessageEvent>) => {
      const releaseShutdown = this.shutdown.registerStream(() => {
        subscriber.next({
          data: JSON.stringify({ message: 'Server is restarting — please retry.' }),
          type: 'error',
        } as MessageEvent);
        subscriber.complete();
      });
      this._setupComparisonStream(clerkUserId, comparisonId, subscriber)
        .catch((err) => {
          const message = err instanceof Error ? err.message : 'Stream setup failed';
          subscriber.next({
            data: JSON.stringify({ message }),
            type: 'error',
          } as MessageEvent);
          subscriber.complete();
        })
        .finally(() => releaseShutdown());
      // Unsubscribe teardown (client disconnect). Release is idempotent.
      return () => releaseShutdown();
    });
  }

  private async _setupComparisonStream(
    clerkUserId: string,
    comparisonId: string,
    subscriber: Subscriber<MessageEvent>,
  ) {
    this.logger.log(`[Stream] Comparison stream setup starting for comparison=${comparisonId}, user=${clerkUserId}`);

    // 1. Verify user owns this comparison
    const user = await this.prisma.user.findUnique({ where: { clerkUserId } });
    if (!user) throw new NotFoundException('User not found');

    const comparison = await this.prisma.baziComparison.findFirst({
      where: { id: comparisonId, userId: user.id },
    });
    if (!comparison) throw new NotFoundException('Comparison not found');

    // 2. Check it's a Romance V2 comparison
    const calculationData = comparison.calculationData as Record<string, unknown>;
    const isRomanceV2 = comparison.comparisonType === 'ROMANCE'
      && !!calculationData['romancePreAnalysis'];
    if (!isRomanceV2) {
      throw new BadRequestException('Streaming only supported for Romance V2 comparisons');
    }

    this.logger.log(`[Stream] Comparison found, hasAI=${!!comparison.aiInterpretation}, type=${comparison.comparisonType}`);

    // 3. If AI is populated AND the comparison is unlocked, emit static sections.
    //
    // ⚠️ `paidAt` is part of the condition on purpose. Keying on
    // `aiInterpretation` alone means an unpaid row carrying an interpretation
    // (refunded, or a pre-Bundle-A cache-hit row) hands the full report over for
    // free — this endpoint emits every section with no preview stripping.
    // An unpaid row with a stale interpretation falls through to the charge.
    if (comparison.aiInterpretation && comparison.paidAt !== null) {
      this.emitStaticSections(
        comparison.aiInterpretation as Record<string, unknown>,
        subscriber,
      );
      return;
    }

    // 4. Check concurrent stream limit (max 2 per user)
    const activeKey = `stream:active:compat:${user.id}`;
    const active = await this.redis.incrementRateLimit(activeKey, 300); // 5 min TTL safety
    if (active > 2) {
      await this.redis.getClient().decr(activeKey);
      throw new ConflictException('Maximum concurrent streams reached');
    }

    // 5. CHARGE — after the concurrency guard, before any AI work.
    //
    // ⚠️ Placed after the guard deliberately: charging above it would debit a
    // user who is merely rate-limited. Charge-then-generate (not the reverse)
    // because a concurrent spend between generation and charge would let us
    // deliver the report for nothing; the CAS makes a retry free.
    try {
      // S4 — BEFORE the 3-credit charge below. Placed after it, an over-quota
      // user was debited and had `paidAt` set, and the throw had no refund
      // path — `settleRefundIfEmpty` is declared later and never armed.
      // 6. Delegate to ai.service streaming method
      // S4 — comparisons are the most expensive unit in the app (3 credits, three
      // parallel calls, 300s timeout) and had NO per-user bound: the reading quota
      // only ever covered `createReading`. Charged against the same `reading`
      // budget, because from a spend perspective that is what this is.
      // S2 before S4 — see the note at the first site: a refusal we issue must
      // not spend the user's daily allowance. Cheap pre-read; the generation
      // layer's check stays authoritative.
      await this.aiSpend.assertUnderCap('compat:reveal-stream');
      await this.quota.consume('reading', user.id);
      await this._chargeForReveal(user.id, comparison);
    } catch (err) {
      await this.redis.getClient().decr(activeKey);
      // Headers are already sent on an SSE response, so a thrown
      // BadRequestException would reach the client as a message string, not a
      // 4xx. Emit a machine-readable code the frontend can dispatch on.
      // ⚠️ Forward the code for EVERY typed refusal, not just credits.
      //
      // Only `INSUFFICIENT_CREDITS` carried one, so a quota 429 or a spend-cap
      // 503 reached the client as a bare Chinese string and the frontend had
      // nothing to dispatch on — no quota dialog, no retry hint. Every other SSE
      // surface (`fortune-stream`, `chat-stream`) already extracts `code` from
      // the HttpException body; this was the odd one out.
      const body =
        err instanceof HttpException
          ? (err.getResponse() as { code?: string; message?: string } | string)
          : null;
      const code = typeof body === 'object' && body?.code ? body.code : null;
      const isCredits = code === 'INSUFFICIENT_CREDITS';
      subscriber.next({
        data: JSON.stringify(
          isCredits
            ? { code: 'INSUFFICIENT_CREDITS', message: '點數不足，無法解鎖完整報告。' }
            : {
                ...(code ? { code } : {}),
                message: err instanceof Error ? err.message : 'Reveal failed',
              },
        ),
        type: 'error',
      } as MessageEvent);
      subscriber.complete();
      return;
    }

    try {
      const aiObservable = this.aiService.streamCompatibilityRomanceV2(calculationData, comparisonId, user.id);

      // ⚠️ The refund CANNOT hang off the observable's `error` channel.
      // `streamCompatibilityRomanceV2` never calls `subscriber.error()` — there
      // is not one such call in ai.service.ts. Every failure, including
      // "All providers failed", is caught and emitted as a `next()` event of
      // type 'error', followed by `complete()` in a `finally`. A refund wired to
      // `error:` is therefore dead code, and the user is debited with no report.
      //
      // So: watch the EVENT STREAM. A healthy run ends with a 'done' event; if
      // we reach `complete` having seen an error event and produced no sections,
      // the user got nothing and must be refunded.
      let sawErrorEvent = false;
      let sawAnySection = false;
      let sawDone = false;

      const settleRefundIfEmpty = () => {
        // Partial output is deliberately NOT refunded: the client keeps those
        // sections and tells the user 「部分分析已完成」, and a retry is free
        // anyway because the CAS sees `paidAt` already set.
        if (!sawErrorEvent || sawAnySection || sawDone) return;
        this.creditsService
          .refundComparisonCredit(comparisonId, 'reveal-stream-failed')
          .then((r) => {
            if (r.refunded) {
              this.logger.warn(
                `Refunded ${r.amount} credits for failed comparison reveal ${comparisonId}`,
              );
            }
          })
          .catch((refundErr) =>
            this.logger.error(`Reveal refund failed for ${comparisonId}: ${refundErr}`),
          );
      };

      aiObservable.subscribe({
        next: (event) => {
          const type = (event as { type?: string }).type;
          // ⚠️ ALLOWLIST real output — do NOT invert this into a denylist.
          // `streamCompatibilityRomanceV2` emits `{type:'heartbeat'}` every 15s
          // starting BEFORE the first provider attempt (its `heartbeatInterval`
          // in `ai.service.ts`), so
          // "anything that isn't error/done/summary counts as output" marks
          // every real failure as partial — and real failures are always slower
          // than 15s (300s timeout, sequential provider fallback). The refund
          // then never fires, which is the exact defect this block exists to fix.
          if (type === 'error') sawErrorEvent = true;
          else if (type === 'done') sawDone = true;
          // `summary` is real content too. It is followed by `done` today, so
          // `sawDone` would suppress the refund anyway — but relying on that
          // adjacency is fragile, and counting it costs nothing.
          else if (type === 'section_complete' || type === 'summary') sawAnySection = true;
          subscriber.next(event);
        },
        error: (err) => {
          // Defensive only — see the note above; nothing in ai.service.ts
          // currently reaches this channel.
          this.redis.getClient().decr(activeKey).catch(() => {});
          sawErrorEvent = true;
          settleRefundIfEmpty();
          const message = err instanceof Error ? err.message : 'Stream error';
          subscriber.next({
            data: JSON.stringify({ message }),
            type: 'error',
          } as MessageEvent);
          subscriber.complete();
        },
        complete: () => {
          this.redis.getClient().decr(activeKey).catch(() => {});
          // This is the path a real provider failure takes — the stream emits an
          // 'error' EVENT and then completes normally, so the refund decision
          // belongs here, not in `error:`.
          settleRefundIfEmpty();
          subscriber.complete();
        },
      });
    } catch (err) {
      // Decrement on setup error
      await this.redis.getClient().decr(activeKey);
      throw err;
    }
  }

  // ============ Comparison reveal charge (shared by both reveal paths) ============

  /**
   * Charge for unlocking a comparison, AT MOST ONCE, atomically.
   *
   * ⚠️ The claim is a compare-and-set on `paidAt`, not a read-then-write. Two
   * concurrent reveals would otherwise both see `paidAt: null` and both charge.
   *
   * ⚠️ `paidAt` is the predicate, NOT `creditsUsed === 0`. A refunded comparison
   * keeps its `creditsUsed` (`refundComparisonCredit` guards on
   * `creditsUsed > 0`), so a creditsUsed-based gate would treat a fully refunded
   * user as already paid and hand over the report.
   *
   * The CAS also resets `refundedAt`/`failedReason`: `refundComparisonCredit`
   * guards on `refundedAt: null`, so without the reset a second failure after a
   * re-pay could never be refunded. Each paid cycle is refundable exactly once.
   *
   * @returns true if this call performed the charge, false if already unlocked
   */
  private async _chargeForReveal(
    userId: string,
    comparison: { id: string; comparisonType: string; paidAt: Date | null },
  ): Promise<boolean> {
    if (comparison.paidAt !== null) return false;

    // `service` is not in scope on the reveal paths (only createComparison looks
    // it up). Fall back rather than hard-failing a user mid-funnel if the row is
    // missing or deactivated after they created the comparison.
    const service = await this.prisma.service.findFirst({
      where: { type: ReadingType.COMPATIBILITY, isActive: true },
    });
    const cost = service?.creditCost ?? COMPATIBILITY_FALLBACK_CREDIT_COST;

    // Fail fast so the caller gets a clean insufficient-credits error instead of
    // a transaction rollback surfacing as something vaguer.
    const fresh = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { credits: true },
    });
    if ((fresh?.credits ?? 0) < cost) {
      throw new BadRequestException({
        code: 'INSUFFICIENT_CREDITS',
        message: `Insufficient credits. Unlocking this comparison requires ${cost} credits.`,
      });
    }

    return this.prisma.$transaction(async (tx) => {
      const claim = await tx.baziComparison.updateMany({
        where: { id: comparison.id, userId, paidAt: null },
        data: {
          paidAt: new Date(),
          creditsUsed: cost,
          refundedAt: null,
          failedReason: null,
        },
      });
      if (claim.count === 0) return false; // another request won the race

      await this.creditsService.deductCredits(
        userId,
        cost,
        `comparison-reveal:${comparison.comparisonType}`,
        { comparisonId: comparison.id, tx },
      );
      return true;
    });
  }

  /**
   * A Bazi reveal/mutate endpoint must refuse a row it cannot interpret.
   *
   * ⚠️ LOAD-BEARING, not defence in depth. `BaziComparison` is SHARED with ZWDS
   * compatibility (`zwds.service.ts` writes the same table). A ZWDS row created
   * before its endpoints were disabled has `paidAt` set but no
   * `romancePreAnalysis`; without this guard `generateComparisonAI` would charge
   * Bazi credits and regenerate a BAZI romance interpretation over the user's
   * paid ZWDS report. The same applies to legacy Bazi V1 rows (11 on dev), which
   * predate `romancePreAnalysis`.
   */
  private _assertRomanceV2(comparison: {
    comparisonType: string;
    calculationData: unknown;
  }): void {
    const calc = (comparison.calculationData ?? {}) as Record<string, unknown>;
    if (comparison.comparisonType !== 'ROMANCE' || !calc['romancePreAnalysis']) {
      throw new BadRequestException(
        'This comparison is not a Romance V2 analysis and cannot be generated here.',
      );
    }
  }

  // ============ Comparisons ============

  async createComparison(clerkUserId: string, dto: CreateComparisonDto) {
    const user = await this.prisma.user.findUnique({
      where: { clerkUserId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Validate both profiles belong to user
    const [profileA, profileB] = await Promise.all([
      this.prisma.birthProfile.findFirst({
        where: { id: dto.profileAId, userId: user.id },
      }),
      this.prisma.birthProfile.findFirst({
        where: { id: dto.profileBId, userId: user.id },
      }),
    ]);

    if (!profileA || !profileB) {
      throw new NotFoundException('One or both birth profiles not found');
    }

    // Check credits
    const service = await this.prisma.service.findFirst({
      where: { type: ReadingType.COMPATIBILITY, isActive: true },
    });

    if (!service) {
      throw new BadRequestException('Compatibility comparison is not currently available');
    }

    // ⚠️ NO credit gate here any more. Creating a comparison is FREE — it shows
    // the two 排盤 charts and nothing else. The 3-credit charge moved to the
    // reveal (`_setupComparisonStream` / `generateComparisonAI`), which is where
    // the score and the AI report are actually handed over. Gating creation on
    // credits would block a user from browsing charts they are not paying for.

    // Ordered dedupe key — `<A>|<B>|<type>` in SUBMITTED order, deliberately not
    // sorted. A paid report cannot be re-oriented (the AI writes 男方/女方 into
    // stored prose), so a deliberate A/B swap is a genuinely different report,
    // not a duplicate. The reversed pair is surfaced to the caller instead —
    // see `reversedPairExists` below.
    const pairKey = `${dto.profileAId}|${dto.profileBId}|${dto.comparisonType}`;

    // Same-order resubmit → hand back the existing row rather than creating a
    // second one. This is the read-side fast path; the unique index on
    // (userId, pairKey) is the actual arbiter (see the P2002 catch below),
    // because this check runs BEFORE the `comparison:create` lock is taken (and
    // that lock — COMPARISON_CREATE_LOCK_TTL_SECONDS — is advisory anyway).
    const existing = await this.prisma.baziComparison.findFirst({
      where: { userId: user.id, pairKey },
      include: { profileA: true, profileB: true },
      orderBy: { createdAt: 'desc' },
    });
    if (existing) {
      // ⚠️ Refresh a STALE UNPAID row before returning it. Before Bundle A every
      // create re-ran the engine, so the free 排盤 charts were always current.
      // Now the fast path returns an existing row — and since A5 gates
      // `recalculateComparison` on `paidAt`, an unpaid comparison would
      // otherwise be stuck on year-N 大運/流年 with NO route to refresh, and the
      // eventual paid reveal would be generated from stale calculationData.
      //
      // Only while unpaid: never mutate the basis of a report the user bought —
      // that is what `recalculateComparison` is for.
      const currentYear = new Date().getFullYear();
      if (existing.paidAt === null && (existing.lastCalculatedYear ?? 0) < currentYear) {
        try {
          const fresh = (await this.callBaziCompatibility(
            profileA,
            profileB,
            dto,
          )) as Record<string, unknown>;
          // ⚠️ Re-assert `paidAt: null` at WRITE time, not just at read time.
          // The snapshot above predates a multi-second engine call, and a
          // concurrent reveal in another tab can set `paidAt` and generate the
          // AI from the OLD calculationData inside that window. A plain
          // update-by-id would then swap the charts underneath a finished paid
          // report, leaving prose describing data that is no longer stored.
          const claim = await this.prisma.baziComparison.updateMany({
            where: { id: existing.id, paidAt: null },
            data: {
              calculationData: fresh as Prisma.InputJsonValue,
              lastCalculatedYear: currentYear,
            },
          });
          const after = await this.prisma.baziComparison.findFirst({
            where: { id: existing.id, userId: user.id },
            include: { profileA: true, profileB: true },
          });
          if (claim.count === 0) {
            this.logger.log(
              `Skipped stale refresh for ${existing.id} — it was paid for mid-refresh`,
            );
          }
          return this.flattenComparisonResponse(after ?? existing);
        } catch (err: unknown) {
          // A refresh failure must not block access to a comparison the user
          // already has — fall through and serve the stale-but-valid row.
          const message = err instanceof Error ? err.message : 'Unknown error';
          this.logger.warn(
            `Stale-comparison refresh failed for ${existing.id}, serving as-is: ${message}`,
          );
        }
      }
      return this.flattenComparisonResponse(existing);
    }

    // Reversed pair — do NOT auto-dedupe (orientation matters) and do NOT
    // silently create a second row. Signal it so the client can offer
    // 「您已有這對組合的合盤」 and let the user choose.
    const reversedPairKey = `${dto.profileBId}|${dto.profileAId}|${dto.comparisonType}`;
    const reversed = await this.prisma.baziComparison.findFirst({
      where: { userId: user.id, pairKey: reversedPairKey },
      select: { id: true },
      orderBy: { createdAt: 'desc' },
    });

    // (The comparison-hash + AI-cache lookup that used to sit here went with the
    // AI-at-create block below — creation no longer produces an interpretation,
    // so there was nothing to look up. The cache is read at the reveal instead.)

    // Acquire distributed lock to prevent concurrent exploit. TTL derived from
    // the engine timeout — see COMPARISON_CREATE_LOCK_TTL_SECONDS.
    const lockKey = `comparison:create:${user.id}`;
    const lockToken = await this.redis.acquireLock(lockKey, COMPARISON_CREATE_LOCK_TTL_SECONDS);
    if (!lockToken) {
      throw new ConflictException('A comparison is already being created. Please wait.');
    }

    try {
      // Call Bazi engine for compatibility calculation
      let calculationData: Record<string, unknown>;
      try {
        calculationData = await this.callBaziCompatibility(profileA, profileB, dto) as Record<string, unknown>;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Unknown error';
        this.logger.error(`Bazi compatibility engine call failed: ${message}`);
        throw new InternalServerErrorException('Bazi compatibility calculation failed.');
      }

      // ⚠️ NO AI at create — creation is charts-only, unconditionally.
      //
      // The legacy `!dto.skipAI` branch that generated (or attached a cached)
      // interpretation here has been DELETED. Every client already sends
      // `skipAI: true` (web `reading/compatibility/page.tsx` and mobile
      // `compat.tsx`, both at their `createBaziCompatibility` calls), so it had
      // no caller — and once creation became free it
      // became a hole: it would have returned a full paid report for 0 credits,
      // since `createComparison` returns `flattenComparisonResponse` with no
      // preview stripping.
      //
      // A0's `deliveredFromCache` guard retires with it; its whole job was
      // keeping the create honest while the charge lived here. The AI cache is
      // now read at the reveal instead, which is where the report is delivered.
      //
      // `skipAI` remains an accepted no-op on the DTO so installed clients do
      // not 400 on an unknown property under `forbidNonWhitelisted`.
      const aiInterpretation = undefined;
      const aiProvider = undefined;
      const aiModel = undefined;
      const tokenUsage = undefined;

      // ⚠️ Creation is FREE. `creditsUsed: 0` / `paidAt: null` are the unpaid
      // state; the reveal CAS is the ONLY writer of `paidAt`. A0's
      // `deliveredFromCache` retires here along with the create-time charge —
      // its whole job was keeping the create honest while the charge lived here.
      let comparison;
      try {
        comparison = await this.prisma.baziComparison.create({
          data: {
            userId: user.id,
            profileAId: profileA.id,
            profileBId: profileB.id,
            comparisonType: dto.comparisonType,
            pairKey,
            calculationData: calculationData as Prisma.InputJsonValue,
            aiInterpretation,
            aiProvider: aiProvider as any,
            aiModel,
            tokenUsage,
            creditsUsed: 0,
            paidAt: null,
            lastCalculatedYear: new Date().getFullYear(),
          },
          include: { profileA: true, profileB: true },
        });
      } catch (err: unknown) {
        // The unique index on (userId, pairKey) is the real arbiter — the
        // read-side check above runs before the lock is taken, and the lock
        // (COMPARISON_CREATE_LOCK_TTL_SECONDS) is advisory: it can still lapse
        // under a slow engine call or DB contention before the row is written.
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          const raced = await this.prisma.baziComparison.findFirst({
            where: { userId: user.id, pairKey },
            include: { profileA: true, profileB: true },
            orderBy: { createdAt: 'desc' },
          });
          if (raced) {
            // The engine call above already produced fresh charts, and they are
            // thrown away here. Refresh a STALE row so a returning user isn't
            // shown last year's 排盤 — but only while it is unpaid. Never mutate
            // the basis of a report the user has paid for; that is what
            // `recalculateComparison` is for.
            const currentYear = new Date().getFullYear();
            if (raced.paidAt === null && (raced.lastCalculatedYear ?? 0) < currentYear) {
              const refreshed = await this.prisma.baziComparison.update({
                where: { id: raced.id },
                data: {
                  calculationData: calculationData as Prisma.InputJsonValue,
                  lastCalculatedYear: currentYear,
                },
                include: { profileA: true, profileB: true },
              });
              return this.flattenComparisonResponse(refreshed);
            }
            return this.flattenComparisonResponse(raced);
          }
        }
        throw err;
      }

      return {
        ...this.flattenComparisonResponse(comparison),
        // Lets the client offer 「您已有這對組合的合盤」 rather than the user
        // discovering a near-duplicate later. Only set when the REVERSED pair
        // exists — the same-order case returned early above.
        ...(reversed ? { reversedPairExists: true, reversedComparisonId: reversed.id } : {}),
      };
    } finally {
      await this.redis.releaseLock(lockKey, lockToken);
    }
  }

  async getComparison(clerkUserId: string, comparisonId: string) {
    const user = await this.prisma.user.findUnique({
      where: { clerkUserId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const comparison = await this.prisma.baziComparison.findFirst({
      where: { id: comparisonId, userId: user.id },
      include: {
        profileA: true,
        profileB: true,
      },
    });

    if (!comparison) {
      throw new NotFoundException('Comparison not found');
    }

    // Server-side paywall: non-subscribers only get preview sections.
    //
    // ⚠️ This check used to read `creditsUsed > 0 || comparison.userId === user.id`,
    // which could never be false — the `findFirst` above already filters on
    // `userId`, so the preview-stripping branch was unreachable dead code. It
    // was masked because a comparison always had `creditsUsed: 3` by the time it
    // had an interpretation. Now that creation is free, "unpaid" is a real,
    // reachable state and this is a live paywall.
    // ⚠️ No `isSubscriber ||` — same fix as `getReading` (F-4), applied to the
    // sibling the first pass missed. F-4's stated "tell" was that the chat and
    // fortune gates carry no subscriber exemption while `getReading` did; this
    // function, one screen away, still did.
    //
    // The refund case here is already covered more strongly than on the reading
    // path — `refundComparisonCredit` clears `paidAt` AND nulls
    // `aiInterpretation` in one atomic `updateMany`. The live gap is the OTHER
    // state, which `:922-924` names explicitly: "an unpaid row with a stale
    // interpretation falls through to the charge." On the SSE path that costs
    // 3 credits; here a subscriber was handed it free.
    //
    // A subscription is a bounded credit allowance (`Plan.monthlyCredits`
    // 6/15/50), not all-access — comparisons are charged with no tier branch.
    const isPaid = comparison.paidAt !== null;

    if (isPaid) {
      return this.flattenComparisonResponse(comparison);
    }

    // Strip full text, keep only preview for non-subscribers
    if (comparison.aiInterpretation && typeof comparison.aiInterpretation === 'object') {
      const interpretation = comparison.aiInterpretation as Record<string, unknown>;
      const sections = interpretation.sections as Record<string, { preview: string; full: string }> | undefined;
      if (sections) {
        const previewOnly: Record<string, { preview: string; full: string }> = {};
        for (const [key, section] of Object.entries(sections)) {
          previewOnly[key] = { preview: section.preview, full: section.preview };
        }
        return this.flattenComparisonResponse({
          ...comparison,
          aiInterpretation: {
            ...interpretation,
            sections: previewOnly,
          },
        });
      }
    }

    return this.flattenComparisonResponse(comparison);
  }

  async getComparisonHistory(clerkUserId: string, page = 1, limit = 20) {
    const user = await this.prisma.user.findUnique({
      where: { clerkUserId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.prisma.baziComparison.findMany({
        where: { userId: user.id },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          comparisonType: true,
          creditsUsed: true,
          paidAt: true, // A7 — 未解鎖 badge; free creates now have creditsUsed 0
          createdAt: true,
          profileA: {
            select: { name: true, birthDate: true },
          },
          profileB: {
            select: { name: true, birthDate: true },
          },
        },
      }),
      this.prisma.baziComparison.count({
        where: { userId: user.id },
      }),
    ]);

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  // ============ Recalculate Comparison ============

  async recalculateComparison(clerkUserId: string, comparisonId: string) {
    const user = await this.prisma.user.findUnique({
      where: { clerkUserId },
    });
    if (!user) throw new NotFoundException('User not found');

    const comparison = await this.prisma.baziComparison.findFirst({
      where: { id: comparisonId, userId: user.id },
      include: { profileA: true, profileB: true },
    });
    if (!comparison) throw new NotFoundException('Comparison not found');

    // ⚠️ Refuse rows this endpoint cannot interpret. LOAD-BEARING: ZWDS never
    // sets `lastCalculatedYear`, so the year guard below (`=== currentYear`)
    // never fires for a ZWDS row — `null === 2026` is false. Combined with
    // `paidAt` (which ZWDS rows would carry, being paid at create), the
    // gate below would ADMIT exactly the rows that must be blocked, and this
    // method would overwrite a paid ZWDS report with Bazi romance content.
    this._assertRomanceV2(comparison);

    // Only an unlocked comparison can be refreshed. Otherwise a free create
    // could be turned into a full report for the 1-credit recalculate price:
    // recalculate writes `aiInterpretation`, and the reveal paths return early
    // on an already-generated row.
    if (comparison.paidAt === null) {
      throw new BadRequestException('請先解鎖此合盤分析，才能更新年份');
    }

    const currentYear = new Date().getFullYear();

    // Check if already up-to-date
    if (comparison.lastCalculatedYear === currentYear) {
      throw new BadRequestException('此合盤分析已是最新年份');
    }

    // Charge 1 credit
    const recalcCost = 1;

    if (user.credits < recalcCost) {
      throw new BadRequestException(
        `Insufficient credits. Re-calculation requires ${recalcCost} credit.`,
      );
    }

    // Re-call Python engine with new current_year
    const profileA = comparison.profileA;
    const profileB = comparison.profileB;
    const dto = { comparisonType: comparison.comparisonType } as CreateComparisonDto;

    let calculationData: Record<string, unknown>;
    try {
      calculationData = await this.callBaziCompatibility(profileA, profileB, dto) as Record<string, unknown>;
    } catch (err: unknown) {
      // S1/S2/S4 — a refusal we issued is not an AI failure. Without this the
      // catch below converted the typed 429/503 into a 500, losing the status
      // and the code.
      if (isSelfRefusal(err)) throw err;
      const message = err instanceof Error ? err.message : 'Unknown error';
      this.logger.error(`Bazi recalculation engine call failed: ${message}`);
      throw new InternalServerErrorException('Bazi re-calculation failed.');
    }

    // Re-generate AI interpretation
    let aiInterpretation: Prisma.InputJsonValue | undefined = undefined;
    let aiProvider: string | undefined = undefined;
    let aiModel: string | undefined = undefined;
    let tokenUsage: Prisma.InputJsonValue | undefined = undefined;

    try {
      // Note: chartA/chartB already contain 'gender' from the Python engine
      const enrichedData: Record<string, unknown> = {
        ...calculationData,
        comparisonType: comparison.comparisonType.toLowerCase(),
        genderA: profileA.gender.toLowerCase(),
        genderB: profileB.gender.toLowerCase(),
        birthDateA: profileA.birthDate.toISOString().split('T')[0],
        birthDateB: profileB.birthDate.toISOString().split('T')[0],
      };

      // S4 — see the note at the compat stream site: comparisons are the most
      // expensive unit in the app and the reading quota covered only
      // `createReading`. Charged against the same `reading` budget.
      // S2 before S4 — see the note at the first site: a refusal we issue must
      // not spend the user's daily allowance. Cheap pre-read; the generation
      // layer's check stays authoritative.
      await this.aiSpend.assertUnderCap('compat:recalculate');
      await this.quota.consume('reading', user.id);

      // Route: Romance V2 (3-call) vs V1 (single-call)
      const isRomanceV2 = comparison.comparisonType === 'ROMANCE' &&
        !!(calculationData as Record<string, unknown>)['romancePreAnalysis'];

      let aiResult;
      if (isRomanceV2) {
        this.logger.log('Recalculate: Using Compatibility Romance V2 (3-call architecture)');
        aiResult = await this.aiService.generateCompatibilityRomanceV2(
          enrichedData,
          user.id,
        );
      } else {
        aiResult = await this.aiService.generateInterpretation(
          enrichedData,
          ReadingType.COMPATIBILITY,
          user.id,
        );
      }

      aiInterpretation = aiResult.interpretation as unknown as Prisma.InputJsonValue;
      aiProvider = aiResult.provider;
      aiModel = aiResult.model;
      tokenUsage = aiResult.tokenUsage as unknown as Prisma.InputJsonValue;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      this.logger.error(`AI re-interpretation failed: ${message}`);
      // ⚠️ Do NOT charge for a refresh that produced nothing. The AI runs BEFORE
      // the transaction, so the deduction below is simply skipped — no refund
      // needed, and none wanted: `refundComparisonCredit` is not parameterised
      // by amount (it refunds `creditsUsed`, which after a reveal holds 3, not
      // the 1 charged here), and it clears `paidAt` + nulls the interpretation,
      // which would revoke a purchased unlock and destroy the still-valid prior
      // report over a failed cheap refresh.
      throw new InternalServerErrorException(
        '合盤分析更新失敗，未扣除點數，請稍後再試。',
      );
    }

    // Atomic update: deduct credit + update comparison
    const updated = await this.prisma.$transaction(async (tx) => {
      await this.creditsService.deductCredits(
        user.id,
        recalcCost,
        'comparison-recalculate',
        { comparisonId, tx },
      );

      return tx.baziComparison.update({
        where: { id: comparisonId },
        data: {
          calculationData: calculationData as Prisma.InputJsonValue,
          aiInterpretation,
          aiProvider: aiProvider as any,
          aiModel,
          tokenUsage,
          lastCalculatedYear: currentYear,
        },
        include: { profileA: true, profileB: true },
      });
    });

    return this.flattenComparisonResponse(updated);
  }

  // ============ Generate AI for Existing Comparison ============

  /**
   * Generate AI interpretation for a comparison that was created with skipAI=true.
   * Idempotent: returns the existing AI if already generated.
   * Uses distributed lock to prevent concurrent AI generation for the same comparison.
   *
   * ⚠️ THIS IS A REVEAL PATH — it charges. Creating a comparison is free; the
   * 3 credits are taken here (and in `_setupComparisonStream`), once, via
   * `_chargeForReveal`'s compare-and-set on `paidAt`.
   */
  async generateComparisonAI(clerkUserId: string, comparisonId: string) {
    const user = await this.prisma.user.findUnique({
      where: { clerkUserId },
    });
    if (!user) throw new NotFoundException('User not found');

    const comparison = await this.prisma.baziComparison.findFirst({
      where: { id: comparisonId, userId: user.id },
      include: { profileA: true, profileB: true },
    });
    if (!comparison) throw new NotFoundException('Comparison not found');

    // Refuse rows this endpoint cannot interpret BEFORE charging or generating —
    // see `_assertRomanceV2`. Without it a ZWDS or legacy-V1 row would be
    // charged for and then overwritten with Bazi romance content.
    this._assertRomanceV2(comparison);

    // Idempotent return — but only for a row that is BOTH generated and unlocked.
    // `aiInterpretation` alone would hand a refunded or never-paid row over free;
    // this endpoint returns `flattenComparisonResponse` with no preview stripping.
    if (comparison.aiInterpretation && comparison.paidAt !== null) {
      return this.flattenComparisonResponse(comparison);
    }

    // Charge before generating. Already-unlocked rows are a no-op (CAS returns
    // false), so a retry after a failed generation is free.
    await this._chargeForReveal(user.id, comparison);

    // ⚠️ Read the AI cache HERE — after the charge, before generation.
    //
    // A0 made this load-bearing. The cache used to be harvested at create (which
    // was the leak A0 closed); now nothing consults it on the way to a reveal, so
    // without this every unlock regenerates from scratch even on a warm cache.
    // The user still pays — a global cache hit means SOMEONE ELSE paid to
    // generate it, which is not this user's entitlement — we just skip the spend.
    const revealCacheHash = this.aiService.generateComparisonHash(
      {
        birthDate: comparison.profileA.birthDate.toISOString().split('T')[0],
        birthTime: comparison.profileA.birthTime ?? 'HOUR_UNKNOWN',
        birthCity: comparison.profileA.birthCity,
        gender: comparison.profileA.gender.toLowerCase(),
      },
      {
        birthDate: comparison.profileB.birthDate.toISOString().split('T')[0],
        birthTime: comparison.profileB.birthTime ?? 'HOUR_UNKNOWN',
        birthCity: comparison.profileB.birthCity,
        gender: comparison.profileB.gender.toLowerCase(),
      },
      comparison.comparisonType,
    );
    const revealCached = await this.aiService.getCachedInterpretation(
      revealCacheHash,
      ReadingType.COMPATIBILITY,
    );
    if (revealCached) {
      this.logger.log(`Reveal cache hit for comparison ${comparisonId}`);
      await this.prisma.baziComparison.updateMany({
        where: { id: comparisonId, userId: user.id },
        data: {
          aiInterpretation: revealCached as unknown as Prisma.InputJsonValue,
          aiProvider: 'CLAUDE',
          aiModel: 'cached',
        },
      });
      const hydrated = await this.prisma.baziComparison.findFirst({
        where: { id: comparisonId, userId: user.id },
        include: { profileA: true, profileB: true },
      });
      return this.flattenComparisonResponse(hydrated ?? comparison);
    }

    // Acquire distributed lock to prevent concurrent AI generation.
    // ⚠️ Same derived-TTL rule as the reading stream lock above, and this one
    // was the worse offender: 60s guarding `generateCompatibilityRomanceV2`,
    // which runs 3 PARALLEL calls at AI_COMPAT_V2_TIMEOUT_MS (300s) inside a
    // provider-fallback loop with no budget check. The lock was guaranteed to
    // expire on any reveal slower than a minute — on a 3-credit purchase.
    const lockKey = `ai:generate:comparison:${comparisonId}`;
    const compatLockTtlSeconds = Math.ceil(
      this.aiService.getMaxCompatGenerationMs() / 1000,
    ) + LOCK_MARGIN_SECONDS;
    const lockToken = await this.redis.acquireLock(lockKey, compatLockTtlSeconds);
    if (!lockToken) {
      // Another request is already generating AI — poll until done (max 30s)
      for (let i = 0; i < 10; i++) {
        await new Promise(resolve => setTimeout(resolve, 3000));
        const check = await this.prisma.baziComparison.findUnique({
          where: { id: comparisonId },
          select: { aiInterpretation: true },
        });
        if (check?.aiInterpretation) break;
      }
      const fresh = await this.prisma.baziComparison.findFirst({
        where: { id: comparisonId, userId: user.id },
        include: { profileA: true, profileB: true },
      });
      return this.flattenComparisonResponse(fresh || comparison);
    }

    try {
      // Double-check AI after acquiring lock (another request may have completed)
      const freshCheck = await this.prisma.baziComparison.findUnique({
        where: { id: comparisonId },
        select: { aiInterpretation: true },
      });
      if (freshCheck?.aiInterpretation) {
        const full = await this.prisma.baziComparison.findFirst({
          where: { id: comparisonId, userId: user.id },
          include: { profileA: true, profileB: true },
        });
        return this.flattenComparisonResponse(full!);
      }

      // Reconstruct enriched data from stored calculationData
      const calcData = comparison.calculationData as Record<string, unknown>;
      const enrichedData: Record<string, unknown> = {
        ...calcData,
        comparisonType: comparison.comparisonType.toLowerCase(),
        genderA: comparison.profileA.gender.toLowerCase(),
        genderB: comparison.profileB.gender.toLowerCase(),
        birthDateA: comparison.profileA.birthDate.toISOString().split('T')[0],
        birthDateB: comparison.profileB.birthDate.toISOString().split('T')[0],
      };

      // Ensure gender in chart data for interpolateChartFields
      // (backward compat: older records may not have gender in calculationData)
      const eChartA = enrichedData['chartA'] as Record<string, unknown> | undefined;
      const eChartB = enrichedData['chartB'] as Record<string, unknown> | undefined;
      if (eChartA && !eChartA['gender']) eChartA['gender'] = comparison.profileA.gender.toLowerCase();
      if (eChartB && !eChartB['gender']) eChartB['gender'] = comparison.profileB.gender.toLowerCase();

      // Call AI service (same pattern as createComparison)
      let aiInterpretation: Prisma.InputJsonValue | undefined = undefined;
      let aiProvider: string | undefined = undefined;
      let aiModel: string | undefined = undefined;
      let tokenUsage: Prisma.InputJsonValue | undefined = undefined;

      try {
        // S4 — see the note at the compat stream site: comparisons are the most
        // expensive unit in the app and the reading quota covered only
        // `createReading`. Charged against the same `reading` budget.
        // ⚠️ Cap check here, AFTER the shared-AI-cache read above — not hoisted
        // above `_chargeForReveal`.
        //
        // Hoisting it did avoid a charge-then-refund round trip, but it also
        // put the refusal above the cache short-circuit, so a budget event
        // declined reveals that would have been served from cache for $0.
        // `assertUnderCap` promises the opposite in its own docblock: cached
        // reads keep working, only new generation stops. Every other site gates
        // on a cache MISS for exactly this reason. The charge-then-refund path
        // is the cheaper mistake, and it only runs on a genuine miss.
        await this.aiSpend.assertUnderCap('compat:reveal-generate');
        await this.quota.consume('reading', user.id);

        // Route: Romance V2 (3-call) vs V1 (single-call)
        const isRomanceV2 = comparison.comparisonType === 'ROMANCE' &&
          !!calcData['romancePreAnalysis'];

        let aiResult;
        if (isRomanceV2) {
          this.logger.log('GenerateComparisonAI: Using Compatibility Romance V2 (3-call architecture)');
          aiResult = await this.aiService.generateCompatibilityRomanceV2(
            enrichedData,
            user.id,
          );
        } else {
          aiResult = await this.aiService.generateInterpretation(
            enrichedData,
            ReadingType.COMPATIBILITY,
            user.id,
          );
        }

        aiInterpretation = aiResult.interpretation as unknown as Prisma.InputJsonValue;
        aiProvider = aiResult.provider;
        aiModel = aiResult.model;
        tokenUsage = aiResult.tokenUsage as unknown as Prisma.InputJsonValue;

        // Cache the AI result for future identical comparisons
        const comparisonHash = this.aiService.generateComparisonHash(
          {
            birthDate: comparison.profileA.birthDate.toISOString().split('T')[0],
            birthTime: comparison.profileA.birthTime ?? 'HOUR_UNKNOWN',
            birthCity: comparison.profileA.birthCity,
            gender: comparison.profileA.gender.toLowerCase(),
          },
          {
            birthDate: comparison.profileB.birthDate.toISOString().split('T')[0],
            birthTime: comparison.profileB.birthTime ?? 'HOUR_UNKNOWN',
            birthCity: comparison.profileB.birthCity,
            gender: comparison.profileB.gender.toLowerCase(),
          },
          comparison.comparisonType,
        );
        this.aiService.cacheInterpretation(
          comparisonHash,
          ReadingType.COMPATIBILITY,
          calcData,
          aiResult.interpretation,
        ).catch((err) => this.logger.error(`Comparison cache write failed: ${err}`));
      } catch (err: unknown) {
        // ⚠️ REFUND FIRST, decide how to report second.
        //
        // The user was charged 3 credits at `_chargeForReveal` above and is
        // getting nothing, so this refund belongs to EVERY failure — including
        // the ones we re-throw. Guarding the re-throw above the refund is
        // precisely the bug an audit found here: an over-quota user lost 3
        // credits, got a 429, and the row kept its `paidAt`, so the retry the
        // 429 invites was a free no-op that returned nothing. The guard was
        // added to stop this catch reporting success; it silently took the
        // refund with it.
        //
        // `refundComparisonCredit` is idempotent and also clears `paidAt`, so a
        // later retry re-charges cleanly.
        const refund = await this.creditsService
          .refundComparisonCredit(comparisonId, 'reveal-generate-failed')
          .catch((refundErr) => {
            this.logger.error(`Reveal refund failed for ${comparisonId}: ${refundErr}`);
            return { refunded: false, amount: 0 };
          });
        if (refund.refunded) {
          this.logger.warn(
            `Refunded ${refund.amount} credits for failed comparison reveal ${comparisonId}`,
          );
        }

        // S1/S2/S4 — a refusal we issued is not an AI failure. Without this the
        // catch returned HTTP 200 with an un-generated comparison and no signal.
        if (isSelfRefusal(err)) throw err;

        const message = err instanceof Error ? err.message : 'Unknown error';
        this.logger.error(
          `AI compatibility generation failed for comparison ${comparisonId}: ${message}`,
        );
        // Return comparison as-is (no AI)
        return this.flattenComparisonResponse(comparison);
      }

      // Update comparison with AI data — ownership-safe via updateMany
      await this.prisma.baziComparison.updateMany({
        where: { id: comparisonId, userId: user.id },
        data: {
          aiInterpretation: aiInterpretation as any,
          aiProvider: aiProvider as any,
          aiModel,
          tokenUsage,
        },
      });

      // Fetch updated record for response
      const updated = await this.prisma.baziComparison.findFirst({
        where: { id: comparisonId, userId: user.id },
        include: { profileA: true, profileB: true },
      });
      return this.flattenComparisonResponse(updated!);
    } finally {
      await this.redis.releaseLock(lockKey, lockToken);
    }
  }

  // ============ Response Transformation ============

  /**
   * Flatten compatibility fields into `calculationData` top level
   * so the frontend receives the expected shape:
   *   { adjustedScore, knockoutConditions, timingSync, dimensionScores, ... }
   *
   * Handles two engine output formats:
   * 1. Enhanced (8-dimension): { chartA, chartB, compatibilityEnhanced: { adjustedScore, dimensionScores, ... } }
   * 2. Legacy (simple):        { chartA, chartB, compatibility: { overallScore, ... } }
   */
  /**
   * ⚠️ Strips the SCORING analysis from an unlocked-but-unpaid comparison.
   *
   * The free create returns the two 排盤 charts — that is the whole point of
   * making creation free. But `flattenComparisonResponse` spreads
   * `compatibilityEnhanced` up to the top level, which carries `adjustedScore`,
   * `label`, `dimensionScores`, knockouts and 配偶宮 findings. That IS the paid
   * analysis: it is the same data the A6 chat gate exists to protect, on the
   * grounds that "a user can create for 0 and have the chat narrate the paid
   * analysis". Gating the chat while handing the raw numbers over directly
   * would be incoherent — before Bundle A the create charge covered this.
   *
   * Charts stay, scores go, until `paidAt` is set.
   */
  private stripUnpaidComparisonAnalysis<
    T extends { calculationData: unknown; paidAt?: Date | null },
  >(comparison: T): T {
    if (comparison.paidAt) return comparison;
    const calcData = comparison.calculationData as Record<string, unknown> | null;
    if (!calcData) return comparison;
    // ⚠️ `romancePreAnalysis` must SURVIVE, reduced. Both clients use its mere
    // PRESENCE to route to the Romance-V2 paywall — mobile
    // mobile `compat.tsx` (`isRomance`) and web
    // `reading/compatibility/page.tsx` (`isV2Romance`, the
    // history/reload path). Dropping it made mobile render the generic gate
    // instead of the 3-point unlock CTA, and stranded web users who reopened an
    // unpaid comparison on an empty view with no way to unlock. It also carries
    // the 時辰未知 flags the CTA shows BEFORE payment.
    //
    // So: allowlist, don't denylist. Only the two hourUnknown flags survive —
    // `blendedScore`, `blendedLabel`, `scoreBreakdown`, `postMarriageQuality`,
    // `peachBlossomCount*` and everything else stay behind the paywall.
    const rpa = calcData['romancePreAnalysis'] as Record<string, unknown> | undefined;
    const strippedRpa = rpa
      ? {
          lovePersonalityA: {
            hourUnknown: (rpa['lovePersonalityA'] as Record<string, unknown> | undefined)?.[
              'hourUnknown'
            ],
          },
          lovePersonalityB: {
            hourUnknown: (rpa['lovePersonalityB'] as Record<string, unknown> | undefined)?.[
              'hourUnknown'
            ],
          },
        }
      : undefined;

    return {
      ...comparison,
      calculationData: {
        chartA: calcData['chartA'],
        chartB: calcData['chartB'],
        comparisonType: calcData['comparisonType'],
        ...(strippedRpa ? { romancePreAnalysis: strippedRpa } : {}),
      },
    };
  }

  private flattenComparisonResponse<T extends { calculationData: unknown; paidAt?: Date | null }>(
    original: T,
  ): T {
    const comparison = this.stripUnpaidComparisonAnalysis(original);
    const calcData = comparison.calculationData as Record<string, unknown> | null;
    if (!calcData) return comparison;

    // Try enhanced first (8-dimension system)
    const enhanced = calcData['compatibilityEnhanced'] as Record<string, unknown> | undefined;
    if (enhanced) {
      return {
        ...comparison,
        calculationData: {
          ...enhanced,
          chartA: calcData['chartA'],
          chartB: calcData['chartB'],
          compatibilityPreAnalysis: calcData['compatibilityPreAnalysis'],
          romancePreAnalysis: calcData['romancePreAnalysis'],
          comparisonType: enhanced['comparisonType'] || calcData['comparisonType'],
        },
      };
    }

    // Fall back to legacy compatibility format
    const legacy = calcData['compatibility'] as Record<string, unknown> | undefined;
    if (legacy) {
      return {
        ...comparison,
        calculationData: {
          ...legacy,
          // Map legacy fields to expected frontend fields
          adjustedScore: legacy['overallScore'],
          overallScore: legacy['overallScore'],
          label: legacy['levelZh'] || legacy['level'] || '',
          labelDescription: '',
          chartA: calcData['chartA'],
          chartB: calcData['chartB'],
          compatibilityPreAnalysis: calcData['compatibilityPreAnalysis'],
          comparisonType: legacy['comparisonType'] || calcData['comparisonType'],
        },
      };
    }

    return comparison; // Already flat or unrecognized
  }

  // ============ Engine Communication ============

  private async callBaziEngine(
    profile: { birthDate: Date; birthTime: string | null; hourKnown: boolean; birthCity: string; birthTimezone: string; birthLongitude: number | null; birthLatitude: number | null; gender: string },
    dto: CreateReadingDto,
  ): Promise<Prisma.InputJsonValue> {
    const response = await engineFetch(`${this.baziEngineUrl}/calculate`, {
      method: 'POST',
      caller: 'bazi.reading',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        birth_date: profile.birthDate.toISOString().split('T')[0],
        birth_time: profile.hourKnown ? profile.birthTime : null,
        hour_known: profile.hourKnown,
        birth_city: profile.birthCity,
        birth_timezone: profile.birthTimezone,
        birth_longitude: profile.birthLongitude,
        birth_latitude: profile.birthLatitude,
        gender: profile.gender.toLowerCase(),
        reading_type: dto.readingType.toLowerCase(),
        target_year: dto.targetYear,
      }),
      signal: AbortSignal.timeout(
        dto.readingType === ReadingType.CAREER || dto.readingType === ReadingType.LOVE
          ? ENGINE_CALCULATE_HEAVY_TIMEOUT_MS
          : ENGINE_CALCULATE_TIMEOUT_MS,
      ),
    });

    if (!response.ok) {
      throw new Error(`Bazi engine returned ${response.status}`);
    }

    const result = await response.json();
    // The engine returns { status, data, calculationTimeMs }
    return result.data || result;
  }

  /**
   * Public passthrough to the Python engine. Mobile (and any non-web client) must
   * NOT reach the engine directly — the engine is unauthenticated and exposes far
   * more than the free-preview surface. These forward the body verbatim to
   * /calculate and /explain-element and return the engine's { status, data } envelope.
   */
  async passthroughCalculate(body: Record<string, unknown>): Promise<unknown> {
    return this.enginePassthrough('/calculate', body);
  }

  /**
   * B1/O3 — element encyclopedia, with the paid tiers gated SERVER-SIDE.
   *
   * The engine deliberately returns every layer (its docblock says so), and the
   * paywall lived entirely in `ElementExplanation.tsx` behind an `isSubscriber`
   * prop. A client-side paywall is not a paywall: `curl` got the paid content.
   *
   * Boundary mirrors the component exactly — FREE keeps Layer A and
   * `pillarContext.free`; PAID is the whole `personalized` block (Layer B
   * `pillarMeaning`, Layer C `godRoleMeaning`/`godRole`, Layer D
   * `genderMeaning`) plus `pillarContext.paid`.
   *
   * Unlocked for members on any chart, and for anyone on the chart of a reading
   * or 合盤 they bought (`reading_id` / `comparison_id` in the body).
   *
   * @param clerkUserId optional — the route is public, so anonymous callers
   *                    are normal and simply get the free tier.
   */
  async passthroughExplainElement(
    body: Record<string, unknown>,
    clerkUserId?: string,
  ): Promise<unknown> {
    const { reading_id: readingId, comparison_id: comparisonId, ...engineBody } = body;
    const [result, unlocked] = await Promise.all([
      this.enginePassthrough('/explain-element', engineBody),
      this.canReadPaidExplanations(clerkUserId, readingId, comparisonId),
    ]);
    return gateExplanation(result, unlocked);
  }

  /** Fails CLOSED, like the tier lookup it extends. */
  private async canReadPaidExplanations(
    clerkUserId: string | undefined,
    readingId: unknown,
    comparisonId: unknown,
  ): Promise<boolean> {
    if (!clerkUserId) return false;
    if (await this.isSubscriberByClerkId(clerkUserId)) return true;
    try {
      if (typeof readingId === 'string') {
        // Not `creditsUsed > 0` alone: a reading served from cache costs 0 and is
        // still the user's. A charged one counts before its text has arrived.
        const owned = await this.prisma.baziReading.findFirst({
          where: {
            id: readingId,
            user: { clerkUserId },
            refundedAt: null,
            OR: [{ creditsUsed: { gt: 0 } }, { aiInterpretation: { not: Prisma.DbNull } }],
          },
          select: { id: true },
        });
        return !!owned;
      }
      if (typeof comparisonId === 'string') {
        const owned = await this.prisma.baziComparison.findFirst({
          where: { id: comparisonId, user: { clerkUserId }, paidAt: { not: null } },
          select: { id: true },
        });
        return !!owned;
      }
    } catch (err) {
      this.logger.warn(`explain-element purchase lookup failed, serving free tier: ${err}`);
    }
    return false;
  }

  /**
   * Fails CLOSED (returns false) for an absent id, an unknown user, or a DB
   * error — the downside is a subscriber briefly seeing the free tier, versus
   * handing paid content to everyone if the lookup hiccups.
   */
  private async isSubscriberByClerkId(clerkUserId?: string): Promise<boolean> {
    if (!clerkUserId) return false;
    try {
      const user = await this.prisma.user.findUnique({
        where: { clerkUserId },
        select: { subscriptionTier: true },
      });
      return !!user && user.subscriptionTier !== 'FREE';
    } catch (err) {
      this.logger.warn(`explain-element tier lookup failed, serving free tier: ${err}`);
      return false;
    }
  }

  private async enginePassthrough(path: string, body: Record<string, unknown>): Promise<unknown> {
    let response: Response;
    try {
      response = await engineFetch(`${this.baziEngineUrl}${path}`, {
        method: 'POST',
        caller: 'bazi.passthrough',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
    } catch {
      throw new HttpException('無法連線到排盤引擎', 502);
    }
    if (!response.ok) {
      let detail: string | undefined;
      try {
        const raw = (await response.json()) as { detail?: unknown };
        // FastAPI/Pydantic 422 returns `detail` as an array of error objects;
        // other errors return a string. Normalize to a single message.
        if (typeof raw?.detail === 'string') {
          detail = raw.detail;
        } else if (Array.isArray(raw?.detail)) {
          const first = raw.detail[0] as { msg?: string } | undefined;
          detail = first?.msg;
        }
      } catch {
        /* non-JSON engine error */
      }
      throw new HttpException(detail || `Bazi engine returned ${response.status}`, response.status);
    }
    return response.json();
  }

  private async callBaziCompatibility(
    profileA: { birthDate: Date; birthTime: string | null; hourKnown: boolean; birthCity: string; birthTimezone: string; birthLongitude: number | null; birthLatitude: number | null; gender: string },
    profileB: { birthDate: Date; birthTime: string | null; hourKnown: boolean; birthCity: string; birthTimezone: string; birthLongitude: number | null; birthLatitude: number | null; gender: string },
    dto: CreateComparisonDto,
  ): Promise<Prisma.InputJsonValue> {
    const response = await engineFetch(`${this.baziEngineUrl}/compatibility`, {
      method: 'POST',
      caller: 'bazi.compatibility',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        profile_a: {
          birth_date: profileA.birthDate.toISOString().split('T')[0],
          birth_time: profileA.birthTime,
          // 時辰未知 (Phase 3b): thread per-party hour_known so the engine
          // returns a 3-pillar partial 合盤 instead of fabricating the hour.
          // Also fixes a live 500: a pre-existing hour-unknown profile
          // (birthTime=null) was 422'd by the engine's N1 validator because
          // hour_known was omitted (defaulted True).
          hour_known: profileA.hourKnown,
          birth_city: profileA.birthCity,
          birth_timezone: profileA.birthTimezone,
          birth_longitude: profileA.birthLongitude,
          birth_latitude: profileA.birthLatitude,
          gender: profileA.gender.toLowerCase(),
        },
        profile_b: {
          birth_date: profileB.birthDate.toISOString().split('T')[0],
          birth_time: profileB.birthTime,
          hour_known: profileB.hourKnown,  // 時辰未知 (Phase 3b)
          birth_city: profileB.birthCity,
          birth_timezone: profileB.birthTimezone,
          birth_longitude: profileB.birthLongitude,
          birth_latitude: profileB.birthLatitude,
          gender: profileB.gender.toLowerCase(),
        },
        comparison_type: dto.comparisonType.toLowerCase(),
        current_year: new Date().getFullYear(),
      }),
      signal: AbortSignal.timeout(ENGINE_COMPAT_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(`Bazi engine returned ${response.status}`);
    }

    const result = await response.json();
    return result.data || result;
  }
}
