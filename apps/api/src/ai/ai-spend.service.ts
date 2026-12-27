import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as Sentry from '@sentry/nestjs';
import { AIProvider } from '@prisma/client';
import { RedisService } from '../redis/redis.service';
import { getRateLimitSnapshot } from './anthropic-rate-limit';
import {
  AI_CALL_LOG_PREFIX,
  classifyAiError,
  formatAiCallLog,
  hashUserId,
  type AiCallOutcome,
} from './ai-call-log';

/**
 * S2 — AI spend ledger + circuit breaker.
 *
 * ⚠️ THIS IS THE ONLY MEANINGFUL CEILING ON AI SPEND IN THE APPLICATION.
 *
 * The account carries a self-imposed $500/month limit, which is a real external
 * backstop — but it is an ACCOUNT-level cliff: when it trips, everything stops
 * at once, mid-month, with no per-day smoothing and no warning we control. This
 * service is the ceiling that fails gracefully: a typed 503 on new generation
 * while cached reads keep working.
 *
 * ## What it counts
 *
 * Spend is accumulated in Redis under **Asia/Taipei** day keys, not UTC. A UTC
 * day boundary lands at 08:00 Taipei, so a UTC-keyed daily cap would reset in
 * the middle of the local morning — the busiest hours would straddle two
 * buckets and neither would read as high.
 *
 * ## Why Redis and not the `AIUsageLog` table
 *
 * The breaker is consulted before *every* generation. A `SUM(cost_usd)` over a
 * growing table on each call is a cost that scales with success. Redis
 * `INCRBYFLOAT` is O(1) and survives an API restart, which is what the
 * acceptance asks for. `AIUsageLog` remains the durable audit record; this is
 * the hot counter. They are allowed to disagree slightly (see `record`).
 *
 * ## The completeness problem this service exists inside
 *
 * ⚠️ Before S2 there were **15 provider call sites and only 6 were metered** —
 * all of chat (including the LLM judge) and all of fortune called Anthropic
 * directly and wrote no usage row at all. Any spend figure taken from
 * `AIUsageLog` was therefore blind to both interactive surfaces. A breaker
 * wired to the same 6 sites would have been worse than none: it would have
 * reported a comfortable number while the unmetered half ran free.
 *
 * `scripts/check-ai-spend-metering.mjs` fails CI if a provider call appears in a
 * file that does not record spend. Completeness here is a property of the
 * source, so it is checked against the source.
 */

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** Cached prompt reads — billed at a discount, and large for chat. */
  cacheReadTokens?: number;
  /**
   * Cache WRITES are billed at a premium, not a discount. This is the TOTAL
   * (`usage.cache_creation_input_tokens`) — both TTLs together.
   */
  cacheWriteTokens?: number;
  /**
   * The part of `cacheWriteTokens` the API ATTRIBUTED to the 5-minute TTL
   * (`usage.cache_creation.ephemeral_5m_input_tokens`). Everything in the total
   * NOT covered here is billed at the 1-hour rate — see `estimateCostUsd`.
   */
  cacheWrite5mTokens?: number;
}

export interface SpendSnapshot {
  dayUsd: number;
  monthUsd: number;
  dayLimitUsd: number;
  monthLimitUsd: number;
  dayKey: string;
  monthKey: string;
  enabled: boolean;
}

/** USD per 1M tokens. */
interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  /** 5-minute cache write — 1.25x base input on Anthropic. */
  cacheWrite5m: number;
  /** 1-hour cache write — 2x base input on Anthropic. */
  cacheWrite1h: number;
}

/**
 * Price table. USD per 1M tokens, matched by longest-prefix on the model id so
 * a dated snapshot (`claude-sonnet-4-5-20250929`) resolves without a new entry.
 *
 * ⚠️ Prices are a SAFETY input, not an accounting one. When a model is unknown
 * we bill it at {@link FALLBACK_PRICE} — deliberately the most expensive row —
 * because the failure we care about is under-counting spend and sailing past a
 * cap. Over-counting an unrecognised model trips the breaker early, which is
 * visible and recoverable; under-counting is neither.
 */
// ⚠️ TWO cache-write rates, because the two TTLs cost different amounts:
// 5-minute = 1.25x base input, 1-hour = 2x. Chat sends its system block with
// `ttl: '1h'` (turns repeat, so the longer TTL pays); readings send the default
// 5-minute TTL (one-shot, so a 2x write would cost MORE than not caching).
//
// There used to be ONE rate and it was the 1-hour one. That was right while
// chat was the only caller — the 5-minute rate had under-reported every chat
// session's first turn by 37.5%. But it would have over-reported every reading
// write by 60%, corrupting exactly the numbers used to verify the saving. The
// TTL split is read from the API's own `usage.cache_creation`, never from a
// caller flag that could drift from what the request actually sent.
const PRICE_TABLE: Record<string, ModelPrice> = {
  // Anthropic — https://docs.anthropic.com/en/docs/about-claude/pricing
  'claude-opus-4': { input: 15, output: 75, cacheRead: 1.5, cacheWrite5m: 18.75, cacheWrite1h: 30 },
  'claude-opus': { input: 15, output: 75, cacheRead: 1.5, cacheWrite5m: 18.75, cacheWrite1h: 30 },
  'claude-sonnet-4-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 },
  // Sonnet 5.x is cheaper, and 5.5 / 5.6 read the cache at 0.05x input, not 0.1x.
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 4 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 },
  'claude-sonnet-5-6': { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 },
  'claude-sonnet': { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 },
  'claude-3-5-haiku': { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite5m: 1, cacheWrite1h: 1.6 },
  // Prompts up to 100k tokens; longer ones cost 5x. Only the chat check uses it.
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.2 },
  'claude-haiku': { input: 1, output: 5, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2 },
  // OpenAI fallback — no TTL concept, so both write rates are the same value.
  'gpt-4o-mini': { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite5m: 0.15, cacheWrite1h: 0.15 },
  'gpt-4o': { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite5m: 2.5, cacheWrite1h: 2.5 },
  // Google fallback — same.
  'gemini-2.0-flash': { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite5m: 0.1, cacheWrite1h: 0.1 },
  'gemini-1.5-pro': { input: 1.25, output: 5, cacheRead: 0.3125, cacheWrite5m: 1.25, cacheWrite1h: 1.25 },
  'gemini': { input: 2, output: 12, cacheRead: 0.5, cacheWrite5m: 2, cacheWrite1h: 2 },
};

/** Unknown model ⇒ charge the most expensive rate we know. See PRICE_TABLE. */
const FALLBACK_PRICE: ModelPrice = {
  input: 15,
  output: 75,
  cacheRead: 1.5,
  cacheWrite5m: 18.75,
  cacheWrite1h: 30,
};

const DEFAULT_DAILY_LIMIT_USD = 50;
const DEFAULT_MONTHLY_LIMIT_USD = 400;
/** Warn once per key per crossing, not per request. */
const WARN_THRESHOLD = 0.8;

const DAY_KEY_TTL_SECONDS = 60 * 60 * 48; // 2 days — outlives any timezone skew
const MONTH_KEY_TTL_SECONDS = 60 * 60 * 24 * 45; // 45 days — outlives the month

export const AI_SPEND_CAP_CODE = 'AI_SPEND_CAP';

@Injectable()
export class AiSpendService {
  private readonly logger = new Logger(AiSpendService.name);
  /** Suppresses repeat Sentry warnings within a process for the same key. */
  private readonly warned = new Set<string>();

  constructor(
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  // ============================================================
  // Configuration
  // ============================================================

  /** Default ON. `AI_SPEND_BREAKER_ENABLED=0` is the documented rollback. */
  get enabled(): boolean {
    return (this.config.get<string>('AI_SPEND_BREAKER_ENABLED') ?? '1') !== '0';
  }

  get dailyLimitUsd(): number {
    return this.numeric('AI_DAILY_SPEND_LIMIT_USD', DEFAULT_DAILY_LIMIT_USD);
  }

  get monthlyLimitUsd(): number {
    return this.numeric('AI_MONTHLY_SPEND_LIMIT_USD', DEFAULT_MONTHLY_LIMIT_USD);
  }

  private numeric(key: string, fallback: number): number {
    const raw = this.config.get<string | number>(key);
    const parsed = typeof raw === 'number' ? raw : Number.parseFloat(String(raw ?? ''));
    // A malformed limit must not silently become Infinity or 0 — the first
    // disables the breaker, the second blocks everything.
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  }

  // ============================================================
  // Keys — Asia/Taipei, per the plan's locked timezone decision
  // ============================================================

  /** `YYYY-MM-DD` in Asia/Taipei. `sv-SE` yields ISO order without manual padding. */
  dayKey(now: Date = new Date()): string {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Taipei',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  }

  monthKey(now: Date = new Date()): string {
    return this.dayKey(now).slice(0, 7);
  }

  private redisDayKey(day: string): string {
    return `ai:spend:day:${day}`;
  }

  private redisMonthKey(month: string): string {
    return `ai:spend:month:${month}`;
  }

  // ============================================================
  // Pricing
  // ============================================================

  /**
   * Longest-prefix match, so `claude-sonnet-4-5-20250929` resolves via
   * `claude-sonnet-4-5` rather than needing a row per dated snapshot.
   */
  /**
   * THE one scan. `null` means the model would fall back.
   *
   * Extracted so `priceFor` and `hasPriceEntry` share it — a `boolean` carries
   * no price, so `priceFor` delegating to `hasPriceEntry` would have to scan a
   * second time to find WHICH entry matched.
   *
   * ⚠️ The "no price entry" warning deliberately does NOT live here. It belongs
   * to `priceFor` alone: a predicate with a logging side effect would emit one
   * line per row when a caller partitions a batch on `hasPriceEntry`, and would
   * collide with that same warning's job as the unknown-model signal.
   */
  private findPrice(model: string): ModelPrice | null {
    const id = (model || '').toLowerCase();
    let best: { key: string; price: ModelPrice } | null = null;
    for (const [key, price] of Object.entries(PRICE_TABLE)) {
      if (id.startsWith(key) && (!best || key.length > best.key.length)) {
        best = { key, price };
      }
    }
    return best ? best.price : null;
  }

  /**
   * Does `model` resolve to a real `PRICE_TABLE` entry, or would it fall back?
   *
   * ⚠️ This cannot be answered from outside the service, which is why it exists.
   * `priceFor` returns only a `ModelPrice`; `FALLBACK_PRICE` is not exported;
   * and comparing VALUES is not merely unavailable but actively WRONG —
   * `FALLBACK_PRICE` is byte-identical to the `claude-opus-4` / `claude-opus`
   * entries, so a value check would report the most expensive real models in the
   * table as unpriced.
   *
   * Used by anything that must refuse to act on a fallback price rather than
   * silently accept it — a cost repair writing an irreversible figure, or an
   * "unknown model in production" alert, which today exists only as the warn in
   * `priceFor`.
   */
  hasPriceEntry(model: string): boolean {
    return this.findPrice(model) !== null;
  }

  priceFor(model: string): ModelPrice {
    const price = this.findPrice(model);
    if (!price) {
      this.logger.warn(
        `No price entry for model "${model}" — billing at the most expensive known ` +
          `rate so the breaker errs toward tripping early. Add it to PRICE_TABLE.`,
      );
      return FALLBACK_PRICE;
    }
    return price;
  }

  /**
   * ## Cache writes — which TTL rate
   *
   * `cacheWrite5mTokens` is what the API ATTRIBUTED to the 5-minute TTL. Every
   * write token NOT proven 5-minute is billed at the 1-hour rate: a payload with
   * no `cache_creation` split (an older API shape, the load-test mock) or a
   * genuine 1-hour write (chat) both land there. That is the conservative
   * direction — over-counting trips the breaker early, under-counting sails
   * past it.
   *
   * Every site that sends `cache_control` passes the API's own split (readings
   * via `streamClaude`, chat via `stream-usage.ts`). Chat is priced exactly as
   * before the split existed because all its cache writes are sent at
   * `ttl: '1h'`, so the API attributes none of them to 5 minutes — NOT because
   * chat omits the split. A block ever sent at the default 5-minute TTL would
   * correctly price at 1.25x. (The LLM judge and fortune send no
   * `cache_control`, so they write nothing to cache.)
   *
   * ⚠️ The total is `max(cacheWriteTokens, cacheWrite5mTokens)`, NOT `min`.
   * A payload carrying the split with a null/0 total (or a call site that
   * forgot to copy the total) would have `min` DISCARD the 5-minute tokens —
   * $0 for a real write, the one direction a spend-cap input must never err.
   * `max` keeps the 1-hour remainder non-negative with the failure pointing
   * toward over-count, and is a no-op on every healthy payload because the API
   * guarantees `5m + 1h == cache_creation_input_tokens`.
   */
  estimateCostUsd(model: string, usage: TokenUsage): number {
    const p = this.priceFor(model);
    const per = (tokens: number | undefined, rate: number) => ((tokens ?? 0) * rate) / 1_000_000;
    const write5m = usage.cacheWrite5mTokens ?? 0;
    const writeTotal = Math.max(usage.cacheWriteTokens ?? 0, write5m);
    const write1hOrUnknown = writeTotal - write5m;
    return (
      per(usage.inputTokens, p.input) +
      per(usage.outputTokens, p.output) +
      per(usage.cacheReadTokens, p.cacheRead) +
      per(write5m, p.cacheWrite5m) +
      per(write1hOrUnknown, p.cacheWrite1h)
    );
  }

  // ============================================================
  // The breaker
  // ============================================================

  /**
   * Throws a typed 503 when either cap is reached.
   *
   * Call BEFORE spending a credit where the flow allows it. Where the deduction
   * already happened, the rejection rides the existing refund path — that is why
   * this throws an `HttpException` subclass rather than returning a boolean:
   * every caller already maps thrown errors onto refund + a client-visible code.
   *
   * ⚠️ Fails OPEN. If Redis is unreachable we cannot know the spend, and the
   * alternative — refusing all AI on a cache blip — converts a monitoring
   * outage into a full outage. The external $500 account limit is the backstop
   * for exactly this window, and the failure is logged loudly.
   */
  async assertUnderCap(context?: string): Promise<void> {
    if (!this.enabled) return;

    let snapshot: SpendSnapshot;
    try {
      snapshot = await this.getSnapshot();
    } catch (err) {
      this.logger.error(
        `Spend breaker could not read Redis — ALLOWING the call. The only remaining ` +
          `ceiling is the account limit. ${context ? `context=${context} ` : ''}${err}`,
      );
      Sentry.captureMessage('ai.spend.breaker_unavailable', { level: 'error' });
      return;
    }

    const over =
      snapshot.dayUsd >= snapshot.dayLimitUsd
        ? { scope: 'daily', spent: snapshot.dayUsd, limit: snapshot.dayLimitUsd }
        : snapshot.monthUsd >= snapshot.monthLimitUsd
          ? { scope: 'monthly', spent: snapshot.monthUsd, limit: snapshot.monthLimitUsd }
          : null;

    if (!over) return;

    this.logger.error(
      `AI SPEND CAP reached (${over.scope}): $${over.spent.toFixed(2)} of ` +
        `$${over.limit.toFixed(2)}. Refusing new generation${context ? ` [${context}]` : ''}. ` +
        `Cached reads are unaffected.`,
    );
    Sentry.captureMessage('ai.spend.cap_tripped', {
      level: 'error',
      extra: { scope: over.scope, spentUsd: over.spent, limitUsd: over.limit, context },
    });

    throw new ServiceUnavailableException({
      code: AI_SPEND_CAP_CODE,
      message: '系統今日的 AI 用量已達上限，請稍後再試。已生成的內容仍可查看。',
    });
  }

  /**
   * Add one call's cost to the day and month counters.
   *
   * Never throws: a metering failure must not fail a request the user has
   * already paid for. It degrades to a log line, and the resulting undercount is
   * bounded by the external account limit.
   */
  async record(args: {
    provider: AIProvider | string;
    model: string;
    usage: TokenUsage;
    /** Surface + operation, e.g. `chat:stream`. Doubles as Ob1's `route`. */
    context?: string;
    /** Ob1 — wall-clock duration of the provider call, when the site can time it. */
    durationMs?: number;
    /** Ob1 — hashed before it reaches the log; never written raw. */
    userId?: string | null;
    /**
     * Ob1 — `'error'` when the call died. Affects the LOG LINE ONLY; whatever
     * usage is supplied is still priced and still counted, because a stream
     * aborted mid-flight is billed for the tokens it produced. Use
     * `recordFailure()` when there is no usage at all.
     */
    /**
     * #20 — the output side is an estimate from streamed characters because the
     * stream aborted before `message_delta`. Affects the LOG LINE ONLY: the
     * tokens are priced and counted either way, since Anthropic bills them.
     */
    outputTokensEstimated?: boolean;
    outcome?: AiCallOutcome;
    errorKind?: string | null;
  }): Promise<number> {
    let costUsd: number;
    try {
      // ⚠️ Inside the try, not above it.
      //
      // `estimateCostUsd` dereferences `args.usage`, so it throws on a caller
      // that passes a spread resolving to undefined — outside the try, that
      // rejection escaped a method whose docblock promises it never throws. All
      // eleven call sites invoke it as a bare `void this.aiSpend.record(...)` on
      // the strength of that promise, with no `.catch()`, so the rejection is
      // unhandled and takes the API process down. No caller does this today;
      // the guarantee is what licenses the bare `void`, so the guarantee has to
      // hold at the first line as well as the rest.
      costUsd = this.estimateCostUsd(args.model, args.usage);
    } catch (err) {
      this.logger.error(
        `Failed to price AI spend (${args.provider}/${args.model}) — not counted: ${err}`,
      );
      return 0;
    }
    this.logCall(args, costUsd);

    if (!(costUsd > 0)) return 0;

    try {
      const now = new Date();
      const day = this.dayKey(now);
      const month = this.monthKey(now);
      const [dayTotal, monthTotal] = await Promise.all([
        this.redis.incrByFloat(this.redisDayKey(day), costUsd, DAY_KEY_TTL_SECONDS),
        this.redis.incrByFloat(this.redisMonthKey(month), costUsd, MONTH_KEY_TTL_SECONDS),
      ]);
      this.maybeWarn('daily', day, dayTotal, this.dailyLimitUsd);
      this.maybeWarn('monthly', month, monthTotal, this.monthlyLimitUsd);
    } catch (err) {
      // Undercount, not a failed request. See the docblock.
      this.logger.error(
        `Failed to record AI spend ($${costUsd.toFixed(6)}, ${args.provider}/${args.model}) — ` +
          `the day/month counters now UNDERSTATE actual spend: ${err}`,
      );
    }
    return costUsd;
  }

  /**
   * Ob1 — emit a line for a provider call that DIED.
   *
   * ## The gap this closes
   *
   * `record()` prices usage, so it only ever ran once a call produced some. A
   * call that failed before its first response therefore left no `AI-CALL` line
   * at all at the non-streaming choke point, and none at the streaming sites
   * that guard on `hasUsage`. The most expensive path in the system could fail
   * completely and emit nothing — which is exactly what happened in the
   * charged-empty-reading incident, where the whole log record was a bare
   * `[Stream] Setup starting` and, four seconds later, a refund line.
   *
   * ## Why it is separate from `record()` rather than a flag on it
   *
   * `record()` moves the spend counters, and a failed call must not. Passing an
   * `outcome` into `record()` would put a "sometimes don't count this" branch
   * inside the one function whose correctness the daily cap depends on. A
   * failure emits a line and touches nothing else.
   *
   * ⚠️ A failed call is NOT always free — Anthropic bills input tokens for a
   * stream aborted mid-flight. Where usage was accumulated it is reported
   * through `record()` as usual (see `_streamProviderInner`'s `finally`); this
   * method is for the case where there is genuinely nothing to price.
   *
   * Never throws, for the same reason `record()` does not: callers invoke it as
   * a bare `void` from `catch` blocks, where an unhandled rejection would turn
   * a provider error into a dead process.
   */
  recordFailure(args: {
    provider: AIProvider | string;
    model: string;
    error: unknown;
    /** Surface + operation, e.g. `provider:CLAUDE`. Doubles as Ob1's `route`. */
    context?: string;
    durationMs?: number;
    userId?: string | null;
  }): void {
    this.logCall(
      {
        provider: args.provider,
        model: args.model,
        usage: { inputTokens: 0, outputTokens: 0 },
        context: args.context,
        durationMs: args.durationMs,
        userId: args.userId,
        outcome: 'error',
        errorKind: classifyAiError(args.error),
      },
      0,
    );
  }

  /**
   * Ob1 — emit the per-call line.
   *
   * ## Why it lives here and not at the eleven call sites
   *
   * `scripts/check-ai-spend-metering.mjs` already fails CI when a provider call
   * appears in a file that does not reach `record()`. That guard was built for
   * S2's completeness problem, and hanging the log off the same choke point
   * inherits it wholesale: a new AI surface cannot be added without a log line,
   * because it cannot be added without metering. A `logger.log` sprinkled at
   * each site would have had no such property and would have drifted the first
   * time someone added a twelfth.
   *
   * ## Coverage boundary, stated honestly
   *
   * This fires for every call that reaches `record()` with well-formed usage.
   *
   * Whether a FAILED call reaches it varies by site, and the difference is
   * deliberate rather than tidy. The chat and fortune streaming sites guard on
   * `hasUsage(...)`, so an abort that produced no tokens logs nothing — there
   * is no usage to report. `ai.service.ts::_streamProviderInner` does NOT
   * guard, so an aborted reading stream emits a `$0` line. Both are defensible
   * and neither is dark: the governor logs its refusals, the breaker logs its
   * trips, and provider errors reach Sentry.
   *
   * (An earlier version of this paragraph claimed every site guards on
   * `hasUsage`. It does not, and a comment that describes call sites has to be
   * checked against them.)
   *
   * Never throws — `record()`'s docblock promises it, and all eleven callers
   * use a bare `void` on the strength of that promise.
   */
  private logCall(
    args: {
      provider: AIProvider | string;
      model: string;
      usage: TokenUsage;
      context?: string;
      durationMs?: number;
      userId?: string | null;
      outputTokensEstimated?: boolean;
      outcome?: AiCallOutcome;
      errorKind?: string | null;
    },
    costUsd: number,
  ): void {
    try {
      const rl = getRateLimitSnapshot();
      this.logger.log(
        formatAiCallLog({
          route: args.context ?? 'unknown',
          provider: String(args.provider),
          model: args.model,
          ms: typeof args.durationMs === 'number' ? Math.round(args.durationMs) : null,
          inTok: args.usage.inputTokens ?? 0,
          outTok: args.usage.outputTokens ?? 0,
          outTokEstimated: args.outputTokensEstimated ?? false,
          cacheReadTok: args.usage.cacheReadTokens ?? 0,
          cacheWriteTok: args.usage.cacheWriteTokens ?? 0,
          cacheW5mTok: args.usage.cacheWrite5mTokens ?? 0,
          costUsd,
          userIdHash: hashUserId(args.userId),
          rlOutRemaining: rl.outputTokensRemaining,
          rlOutReset: rl.outputTokensReset,
          outcome: args.outcome ?? 'ok',
          errorKind: args.errorKind ?? null,
        }),
      );
      // These statuses mean the provider will refuse EVERY call like this one: a
      // retired model, a dead key, or a parameter the model rejects. Retrying
      // cannot fix it, and in 2026-12 exactly that ran for four weeks with nobody
      // told. Here, not in `recordFailure`, because reading streams report their
      // failures through `record()`.
      if (/^client_(400|401|403|404)$/.test(args.errorKind ?? '')) {
        Sentry.captureMessage('ai.call.rejected', {
          level: 'error',
          extra: {
            provider: String(args.provider),
            model: args.model,
            errorKind: args.errorKind,
            context: args.context,
          },
        });
      }
    } catch (err) {
      // ⚠️ The fallback needs its own guard. `record()` promises it never
      // throws, and eleven callers invoke it as a bare `void` with no
      // `.catch()` — so anything escaping here is an unhandled rejection that
      // takes the process down. A catch block whose only statement can itself
      // throw is not a catch block.
      try {
        this.logger.warn(`Failed to emit ${AI_CALL_LOG_PREFIX} line: ${err}`);
      } catch {
        // Nothing left to report WITH. Swallowing is the only option that keeps
        // the promise, and a lost warning about a lost log line is a strictly
        // better outcome than a dead API.
      }
    }
  }

  private maybeWarn(scope: string, key: string, total: number, limit: number): void {
    if (total < limit * WARN_THRESHOLD || total >= limit) return; // 100% is its own alert
    const marker = `${scope}:${key}`;
    if (this.warned.has(marker)) return;
    this.warned.add(marker);
    const pct = Math.round((total / limit) * 100);
    this.logger.warn(`AI spend at ${pct}% of the ${scope} cap ($${total.toFixed(2)}/$${limit})`);
    Sentry.captureMessage('ai.spend.threshold_80', {
      level: 'warning',
      extra: { scope, key, spentUsd: total, limitUsd: limit, pct },
    });
  }

  async getSnapshot(now: Date = new Date()): Promise<SpendSnapshot> {
    const day = this.dayKey(now);
    const month = this.monthKey(now);
    const [dayRaw, monthRaw] = await Promise.all([
      this.redis.get(this.redisDayKey(day)),
      this.redis.get(this.redisMonthKey(month)),
    ]);
    return {
      dayUsd: Number.parseFloat(dayRaw ?? '0') || 0,
      monthUsd: Number.parseFloat(monthRaw ?? '0') || 0,
      dayLimitUsd: this.dailyLimitUsd,
      monthLimitUsd: this.monthlyLimitUsd,
      dayKey: day,
      monthKey: month,
      enabled: this.enabled,
    };
  }
}
