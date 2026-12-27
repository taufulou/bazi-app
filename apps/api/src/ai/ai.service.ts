import { Injectable, Logger, OnModuleInit, type MessageEvent,  } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Observable, Subscriber } from 'rxjs';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { CreditsService } from '../credits/credits.service';
import { AiSpendService, type TokenUsage } from './ai-spend.service';
import { classifyAiError, type AiCallAttribution } from './ai-call-log';
import { CLAUDE_READING_MAX_TOKENS, claudeThinkingParams, resolveClaudeModel } from './claude-model';
import { absorbInputSideUsage, estimateOutputTokensFromChars } from './stream-usage';
import { AiGovernorService } from './ai-governor.service';
import { isSelfRefusal, selfRefusalCode, selfRefusalMessage } from './typed-refusals';
import { AIProvider, ReadingType, Prisma } from '@prisma/client';
import { providersMissingFromPrivacyPolicy } from './ai-provider-disclosure';
import {
  READING_PROMPTS,
  ZWDS_READING_PROMPTS,
  BASE_SYSTEM_PROMPT,
  ZWDS_BASE_SYSTEM_PROMPT,
  OUTPUT_FORMAT_INSTRUCTIONS,
  COMPARISON_TYPE_ZH,
  GENDER_ZH,
  STRENGTH_V2_ZH,
  LIFETIME_V2_PROMPTS,
  buildLifetimeSystemPrompt,
  GUIDE_STYLE_RULES,
  CAREER_V2_PROMPTS,
  buildCareerSystemPrompt,
  CAREER_V2_STYLE_RULES,
  TEN_GOD_CAREER_TRANSLATION,
  ANNUAL_V2_PROMPTS,
  LOVE_V2_PROMPTS,
  buildLoveSystemPrompt,
  LOVE_V2_STYLE_RULES,
  TEN_GOD_LOVE_TRANSLATION,
  COMPAT_ROMANCE_V2_PROMPTS,
  COMPAT_V2_SECTIONS,
  buildCompatRomanceV2SystemPrompt,
  COMPAT_ROMANCE_V2_STYLE_RULES,
} from './prompts';
import { deepCamelCase } from '../common/deep-camel-case';

// ============================================================
// Types
// ============================================================

export interface InterpretationSection {
  preview: string;
  full: string;
  score?: number;
}

export interface AIInterpretationResult {
  sections: Record<string, InterpretationSection>;
  summary: InterpretationSection;
}

export interface AIGenerationResult {
  interpretation: AIInterpretationResult;
  provider: AIProvider;
  model: string;
  tokenUsage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
  };
  latencyMs: number;
  isCacheHit: boolean;
}

/** V2 multi-call result with schema version and deterministic data */
export interface AIGenerationResultV2 extends AIGenerationResult {
  schemaVersion: 'v2';
  interpretation: AIInterpretationResult & {
    deterministic: Record<string, unknown>;
  };
}

interface ProviderConfig {
  provider: AIProvider;
  model: string;
  apiKey: string;
  timeoutMs: number;
}

// ============================================================
// AI retry + degrade configuration (named constants)
// ============================================================

/** Max retries per provider for transient errors (529 overloaded, 429 rate limit, 5xx). */
// Phase: reduced from 3→2. With 300s per-call streaming timeouts and the 900s
// total budget, 3 retries starved provider-fallback room. 2 gives: happy (300s) →
// 1 same-provider retry (602s) → 1 full fallback (902s) ≈ budget. See
// .claude/plans/ai-call2-streaming-and-timeout.md for the arithmetic.
export const AI_MAX_RETRIES_PER_PROVIDER = 2;

/**
 * Total time budget across ALL providers + retries before giving up.
 * Default 900s (15 min) matches the documented retry math at line 91-95:
 * 1 same-provider retry (300s + backoff + 300s ≈ 602s) + 1 fallback to next
 * provider (≈ 900s). Matches operator's `apps/api/.env` runtime default of
 * `MAX_TOTAL_AI_TIME_MS=900000`. Configurable via env.
 *
 * IMPORTANT: if deployment proxy / load-balancer / Cloudflare caps request
 * duration below 900s, set `MAX_TOTAL_AI_TIME_MS` to a smaller value via env
 * to avoid silent budget waste. Common defaults: nginx=60s,
 * Cloudflare=100s (Pro/Free) / unlimited (Enterprise), Vercel=300s (Pro).
 */
/**
 * Fallback wall-clock bound used when a timeout env var is malformed, in ms.
 * Wider than any real generation — see `safeBoundMs` for why wide is the safe
 * direction for a value that sizes a lock.
 */
export const AI_GENERATION_BOUND_FALLBACK_MS = 1_800_000;

export const AI_MAX_TOTAL_TIME_MS = parseInt(
  process.env.MAX_TOTAL_AI_TIME_MS ?? '900000', // 15 min default
  10,
);

/** Cap on Retry-After header value (don't sleep > 30s even if API asks). */
export const AI_RETRY_AFTER_CAP_MS = 30000;

// ============================================================
// #6 — the Call-2 prompt-cache gate
//
// A V2 reading's two calls share a byte-identical system prompt (~15.7k tokens
// for LIFETIME), cached at the 5-minute TTL. A cache entry becomes readable only
// once the writing request has BEGUN STREAMING, so two calls started together
// BOTH write (1.25x each) and neither reads. With both calls in parallel, as they
// were, caching made an isolated LIFETIME reading cost MORE than not caching:
// $0.1559 of input against $0.1323. Starting Call 2 after Call 1's first chunk
// turns Call 2's copy into a read (0.1x): $0.1016 — the saving the whole change
// exists for. The gate costs Call 2 roughly Call 1's time-to-first-token.
//
// It opens on the EARLIEST of: Call 1's first chunk; Call 1 entering a LONG
// retry backoff (see below); Call 1's attempt loop exiting for any reason; or
// the cap. With `AI_READING_PROMPT_CACHE=0` there is no gate at all.
// ============================================================

/**
 * The most Call 2 will wait for Call 1 to begin streaming.
 *
 * ⚠️ NOT only a hang bound. The Anthropic SDK retries 429/529/5xx INSIDE
 * `messages.stream()` (its default `maxRetries: 2`, honouring `retry-after` up
 * to 60s) before any event reaches `streamClaude`, so those retries are
 * invisible to Call 1's loop. During one, this cap is the only thing that frees
 * Call 2.
 *
 * ⚠️ A cap-fire can cost MORE than not caching. If Call 1's retried request
 * starts before Call 2 has begun streaming, BOTH calls write — the naive
 * parallel cost the gate exists to avoid: an isolated LIFETIME reading's input
 * is $0.1559 against $0.1323 uncached, about $0.02 more. Accepted, because it
 * happens only during a provider incident, the alternative is Call 2 waiting
 * with no bound, and every occurrence is marked by the `gate cap=` warning.
 * Time-to-first-token for a ~22k-token prompt is seconds, and S1 queue wait is
 * separately bounded at 15s (AI_BUSY), so on a healthy provider this never
 * fires.
 */
export const PROMPT_CACHE_GATE_MAX_WAIT_MS = 30_000;

/**
 * Call 1 entering a retry backoff at least this long opens the gate early.
 *
 * Two regimes, split on purpose. A `Retry-After` of up to 30s would otherwise
 * let the cap fire mid-sleep, starting Call 2 and Call 1's retry together so
 * both write; opening at backoff entry makes Call 2 the writer and the retry
 * a reader. But the COMMON retry — a 529 with no `Retry-After` — backs off only
 * 0-2s of jitter (`computeBackoff`), and opening there would start Call 2 about
 * two seconds before the retry: both write again. So a short backoff keeps the
 * gate CLOSED and the retry is the writer. No jitter-only backoff reaches 5s.
 */
export const PROMPT_CACHE_GATE_BACKOFF_RESOLVE_MS = 5_000;

/**
 * `'refused'` means WE refused Call 1 (spend cap, AI_BUSY, quota). Those
 * answers cannot change within a request, so Call 2 is skipped rather than
 * queued for its own identical refusal — which would double the time to the
 * user's failure, ~15s to ~30s for AI_BUSY.
 */
export type PromptCacheGateOutcome = 'proceed' | 'refused';

interface PromptCacheGate {
  promise: Promise<PromptCacheGateOutcome>;
  /** Idempotent — the first outcome wins. Clears the cap timer. */
  resolve(outcome: PromptCacheGateOutcome): void;
}

/**
 * Build one gate for one provider iteration.
 *
 * The cap timer is armed HERE, and not at all when `preResolved`, so a gate
 * that opens immediately never leaves a 30s handle alive for the rest of a
 * ~180s generation. It is registered in `pendingTimeouts` so the generation's
 * outer `finally` drains it on every exit, and removed again the moment the
 * gate opens by any other route.
 */
function makePromptCacheGate(opts: {
  preResolved: boolean;
  capMs: number;
  pendingTimeouts: Set<ReturnType<typeof setTimeout>>;
  onCap: () => void;
}): PromptCacheGate {
  let settle!: (outcome: PromptCacheGateOutcome) => void;
  const promise = new Promise<PromptCacheGateOutcome>((r) => {
    settle = r;
  });
  let done = false;
  let capTimer: ReturnType<typeof setTimeout> | undefined;

  const resolve = (outcome: PromptCacheGateOutcome) => {
    if (done) return;
    done = true;
    if (capTimer !== undefined) {
      clearTimeout(capTimer);
      opts.pendingTimeouts.delete(capTimer);
      capTimer = undefined;
    }
    settle(outcome);
  };

  if (opts.preResolved) {
    resolve('proceed');
  } else {
    capTimer = setTimeout(() => {
      try {
        opts.onCap();
      } catch {
        // A logging failure must never keep Call 2 waiting.
      }
      resolve('proceed');
    }, opts.capMs);
    opts.pendingTimeouts.add(capTimer);
  }
  return { promise, resolve };
}

/**
 * Max free regenerations of a degraded reading.
 * Mirrors @repo/shared REGENERATION_LIMIT — NestJS has a known @repo/shared
 * runtime import issue, so the value is duplicated here. Keep in sync.
 */
export const REGENERATION_LIMIT = 3;

/** Per-reading-type degrade-vs-refund thresholds. */
interface DegradeThresholdConfig {
  /** Call 2 completion ratio required to mark as 'degraded' (else 'failed'). */
  call2CompletionMin: number;
  /** Total completion ratio required to mark as 'degraded' (else 'failed'). */
  totalCompletionMin: number;
  /** If true, Call 2 = 0 sections → always 'failed' regardless of Call 1. */
  call2Critical: boolean;
}

export const DEGRADE_THRESHOLDS: Record<string, DegradeThresholdConfig> = {
  // Per ReadingType key (use ReadingType.* enum values as the lookup key)
  CAREER:        { call2CompletionMin: 0.8, totalCompletionMin: 0.5, call2Critical: true },
  LIFETIME:      { call2CompletionMin: 0.7, totalCompletionMin: 0.6, call2Critical: true },
  ANNUAL:        { call2CompletionMin: 0.7, totalCompletionMin: 0.6, call2Critical: true },
  COMPATIBILITY: { call2CompletionMin: 0.5, totalCompletionMin: 0.5, call2Critical: false },
  // Default fallback for any other reading type
  DEFAULT:       { call2CompletionMin: 0.7, totalCompletionMin: 0.6, call2Critical: true },
};

/**
 * Love V2 Call 2 only emits up to this many annual_love_YYYY sections.
 * The cap is structurally enforced by the prompt template
 * (LOVE_V2_PROMPTS.outputFormatCall2 has hardcoded YYYY1..YYYY5 slots),
 * so the streamer's expected-keys count must match.
 *
 * Drift guard: a unit test in ai-service.spec.ts asserts this constant
 * equals the count of distinct YYYY\d slots in the prompt template. If
 * you bump this number, also add YYYY6..YYYYN slots to LOVE_V2_OUTPUT_FORMAT_CALL2.
 */
export const LOVE_V2_ANNUAL_FORECAST_CAP = 5;

/**
 * Career V2 Call 2 only emits up to this many annual_forecast_YYYY sections.
 * The cap is structurally enforced by the prompt template
 * (CAREER_V2_PROMPTS.outputFormatCall2 has hardcoded YYYY1..YYYY5 slots),
 * so the streamer's expected-keys count must match.
 *
 * Drift guard: a unit test in ai-service.spec.ts asserts this constant
 * equals the count of distinct YYYY\d slots in CAREER_V2_PROMPTS.outputFormatCall2.
 * If you bump this number, also add YYYY6..YYYYN slots to that template
 * AND raise career_enhanced.py::compute_annual_forecast_data's forecast_years default.
 */
export const CAREER_V2_ANNUAL_FORECAST_CAP = 5;

// ============================================================
// AI Service
// ============================================================

/**
 * The reading path's usage accumulator.
 *
 * Parallel to `StreamUsage` in `stream-usage.ts` (which chat and fortune use) —
 * they were written separately and both had the #20 abort bug. This one carries
 * `stopReason`, which the degraded-reading `failedReason` needs, and shares the
 * char-estimate mechanism via `finalizeStreamUsage`-equivalent logic in
 * `_streamProviderInner`.
 *
 * `outputTextChars` is the only output signal an aborted stream leaves behind:
 * `message_delta` carries the real `output_tokens` but arrives ONCE, near the
 * end, so an abort before it recorded a confident ZERO while Anthropic billed
 * every token produced.
 */
export type StreamUsageOut = {
  inputTokens: number;
  outputTokens: number;
  /** Optional so existing callers that build the narrow object still compile. */
  outputTextChars?: number;
  outputTokensEstimated?: boolean;
  stopReason?: string;
  /**
   * #6 — the input side's cache counters, from `message_start`. Once the system
   * prompt is cached, `inputTokens` is only the UNCACHED remainder; without
   * these the ledger would silently lose the cached part of every call.
   * Optional for the same reason as `outputTextChars`.
   */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite5mTokens?: number;
};

@Injectable()
export class AIService implements OnModuleInit {
  private readonly logger = new Logger(AIService.name);
  private providers: ProviderConfig[] = [];
  // Cached SDK clients — instantiated once at init, not per-request
  private claudeClient: any;
  private openaiClient: any;
  private geminiAI: any;

  constructor(
    private configService: ConfigService,
    private prisma: PrismaService,
    private redis: RedisService,
    private creditsService: CreditsService,
    private readonly aiSpend: AiSpendService,
    private readonly aiGovernor: AiGovernorService,
  ) {}

  async onModuleInit() {
    this.initializeProviders();
    await this.initializeClients();
  }

  /**
   * Initialize the provider failover chain: Claude → GPT → Gemini
   */
  private initializeProviders() {
    const claudeKey = this.configService.get<string>('ANTHROPIC_API_KEY');
    const openaiKey = this.configService.get<string>('OPENAI_API_KEY');
    const geminiKey = this.configService.get<string>('GEMINI_API_KEY');

    if (claudeKey) {
      this.providers.push({
        provider: AIProvider.CLAUDE,
        model: resolveClaudeModel(this.configService),
        apiKey: claudeKey,
        timeoutMs: 30000,
      });
      this.logger.log('Claude provider initialized');
    }

    if (openaiKey) {
      this.providers.push({
        provider: AIProvider.GPT,
        model: this.configService.get<string>('GPT_MODEL') || 'gpt-4o',
        apiKey: openaiKey,
        timeoutMs: 30000,
      });
      this.logger.log('GPT provider initialized');
    }

    if (geminiKey) {
      this.providers.push({
        provider: AIProvider.GEMINI,
        model: this.configService.get<string>('GEMINI_MODEL') || 'gemini-2.0-flash',
        apiKey: geminiKey,
        timeoutMs: 30000,
      });
      this.logger.log('Gemini provider initialized');
    }

    if (this.providers.length === 0) {
      this.logger.warn('No AI providers configured! Set ANTHROPIC_API_KEY, OPENAI_API_KEY, or GEMINI_API_KEY.');
    }

    // The privacy policy names Anthropic as the ONLY AI provider (1B). A key for
    // any other provider means birth data can reach a company the policy does
    // not disclose — say so loudly at every boot, not in a comment nobody reads.
    const undisclosed = providersMissingFromPrivacyPolicy(this.providers.map((p) => p.provider));
    if (undisclosed.length > 0) {
      this.logger.error(
        `AI providers configured but NOT named in the privacy policy: ${undisclosed.join(', ')}. ` +
          'Update legal.controller.ts (§3) and ai-provider-disclosure.ts first, or unset the key.',
      );
    }
  }

  // ============================================================
  // Generation wall-clock bounds
  //
  // ⚠️ A per-call timeout is NOT how long a generation can run, and mistaking
  // one for the other is the bug these exist to close. Anything that holds a
  // resource for the duration of a generation — a Redis lock, above all — must
  // size itself from the methods below, never from AI_STREAM_TIMEOUT_MS or
  // AI_COMPAT_V2_TIMEOUT_MS directly.
  //
  // `chat-stream.service.ts` has the same shape of problem, solved the same
  // way: its `STREAM_LOCK_TTL_SECONDS` is derived from a TOTAL deadline on the
  // stream (`CHAT_STREAM_DEADLINE_MS`) plus the longer post-deadline tail. An
  // earlier version of this comment called its old 150s "correctly derived
  // from the 90s SDK timeout + the 60s watchdog" — wrong twice over: that SDK
  // timeout is per-attempt time-to-headers, and the chat client keeps the
  // SDK's default retries (todo #26).
  // ============================================================

  /**
   * #6 — is the 5-minute prompt cache on for the streaming reading path?
   *
   * The ONE read of `AI_READING_PROMPT_CACHE`, used in TWO places that must
   * agree: `streamClaude` (whether the system block carries `cache_control`)
   * and `_executeStreamV2Common` (whether Call 2 waits behind Call 1's first
   * chunk). `0` restores today's behaviour exactly — a plain-string system
   * prompt AND a parallel, un-gated Call 2. Leaving the gate on with the cache
   * off would delay every reading for nothing. Default ON.
   */
  private isReadingPromptCacheEnabled(): boolean {
    return (this.configService.get<string>('AI_READING_PROMPT_CACHE') ?? '1') !== '0';
  }

  /** Per-call timeout for the V2 reading stream path. */
  private getStreamTimeoutMs(): number {
    return parseInt(
      this.configService.get<string>('AI_STREAM_TIMEOUT_MS') ||
      this.configService.get<string>('AI_CALL_TIMEOUT_MS') || '180000',
      10,
    );
  }

  /** Per-call timeout for the compatibility reveal path. */
  private getCompatTimeoutMs(): number {
    return parseInt(
      this.configService.get<string>('AI_COMPAT_V2_TIMEOUT_MS') || '300000',
      10,
    );
  }

  /**
   * Worst-case wall clock for ONE streamed V2 reading generation, in ms.
   *
   * AI_MAX_TOTAL_TIME_MS gates the START of each attempt — the Call 1 and
   * Call 2 retry loops `break` at the top when the budget is spent — rather
   * than aborting an attempt in flight. So an attempt admitted a millisecond
   * under the budget still runs a further full per-call timeout on top of it.
   * The bound is budget + one call timeout, never the budget alone and never
   * the per-call timeout alone.
   */
  getMaxStreamedGenerationMs(): number {
    return this.safeBoundMs(
      AI_MAX_TOTAL_TIME_MS + this.getStreamTimeoutMs(),
      'getMaxStreamedGenerationMs',
    );
  }

  /**
   * Worst-case wall clock for ONE compatibility reveal generation, in ms.
   *
   * `generateCompatibilityRomanceV2` fires its 3 calls in PARALLEL, so one
   * per-call timeout covers all three — but it retries the whole set against
   * each configured provider in turn, and that loop carries NO budget check.
   * AI_MAX_TOTAL_TIME_MS therefore does not apply, and the bound is
   * providers x per-call timeout.
   */
  getMaxCompatGenerationMs(): number {
    return this.safeBoundMs(
      Math.max(1, this.providers.length) * this.getCompatTimeoutMs(),
      'getMaxCompatGenerationMs',
    );
  }

  /**
   * Guard the derived bounds against a malformed timeout env var.
   *
   * ⚠️ This exists because DERIVING the TTLs introduced a failure mode the
   * hardcoded literals did not have. `parseInt('abc', 10)` is NaN, NaN
   * propagates through the arithmetic, and the result is handed to
   * `redis.acquireLock` as an expiry — where Redis rejects it. On the compat
   * path that lock sits AFTER `_chargeForReveal`, so a single typo in
   * AI_COMPAT_V2_TIMEOUT_MS would charge 3 credits and then 500: the
   * charged-but-empty shape again, this time from config rather than code.
   *
   * Fail CLOSED, which for a lock means WIDE — a bound that is too large only
   * delays a retry after a crash, while a missing one costs money. Logged at
   * error level because a config typo must stay visible, not be absorbed.
   */
  private safeBoundMs(value: number, label: string): number {
    if (Number.isFinite(value) && value > 0) return value;
    this.logger.error(
      `${label} resolved to ${value} — check MAX_TOTAL_AI_TIME_MS / ` +
      `AI_STREAM_TIMEOUT_MS / AI_CALL_TIMEOUT_MS / AI_COMPAT_V2_TIMEOUT_MS. ` +
      `Falling back to ${AI_GENERATION_BOUND_FALLBACK_MS}ms.`,
    );
    return AI_GENERATION_BOUND_FALLBACK_MS;
  }

  /**
   * Initialize SDK clients once at startup — avoids re-importing and re-instantiating per request.
   */
  private async initializeClients() {
    for (const provider of this.providers) {
      try {
        switch (provider.provider) {
          case AIProvider.CLAUDE: {
            const { createAnthropicClient } = await import('./anthropic-client');
            this.claudeClient = createAnthropicClient({ apiKey: provider.apiKey });
            this.logger.log('Claude SDK client cached');
            break;
          }
          case AIProvider.GPT: {
            const { default: OpenAI } = await import('openai');
            this.openaiClient = new OpenAI({ apiKey: provider.apiKey });
            this.logger.log('OpenAI SDK client cached');
            break;
          }
          case AIProvider.GEMINI: {
            const { GoogleGenerativeAI } = await import('@google/generative-ai');
            this.geminiAI = new GoogleGenerativeAI(provider.apiKey);
            this.logger.log('Gemini SDK client cached');
            break;
          }
        }
      } catch (err) {
        this.logger.warn(`Failed to initialize ${provider.provider} client: ${err}`);
      }
    }
  }

  // ============================================================
  // Main API: Generate Interpretation
  // ============================================================

  /**
   * Generate an AI interpretation for a Bazi reading.
   * Tries providers in order (Claude → GPT → Gemini) with failover.
   */
  async generateInterpretation(
    calculationData: Record<string, unknown>,
    readingType: ReadingType,
    userId?: string,
    readingId?: string,
    promptVariant?: string,
  ): Promise<AIGenerationResult> {
    if (this.providers.length === 0) {
      throw new Error('No AI providers configured');
    }

    // Build the prompt from calculation data
    const { systemPrompt, userPrompt } = await this.buildPrompt(
      calculationData,
      readingType,
      promptVariant,
    );

    // S2 — refuse before spending. Checked ONCE here rather than per provider:
    // the fallback chain is Claude → GPT-4o → Gemini, and a per-adapter check
    // would let the breaker trip mid-chain, converting "over budget" into a
    // partial failure that then retries onto a *different* paid provider.
    // Cached reads never reach this method, so they are unaffected.
    await this.aiSpend.assertUnderCap(`reading:${readingType}`);

    // Try each provider in order, with per-provider retry on transient errors.
    // Total time across all providers + retries bounded by AI_MAX_TOTAL_TIME_MS.
    let lastError: Error | undefined;
    const totalStartMs = Date.now();
    for (const providerConfig of this.providers) {
      try {
        const startTime = Date.now();

        // Use callProviderWithRetry — handles 529/429/5xx with backoff.
        const result = await this.callProviderWithRetry(
          providerConfig,
          systemPrompt,
          userPrompt,
          providerConfig.timeoutMs,
          { totalStartMs },
        );

        const latencyMs = Date.now() - startTime;

        // Calculate cost
        const estimatedCostUsd =
          this.priceOrZero(providerConfig.model, { inputTokens: result.inputTokens, outputTokens: result.outputTokens });

        // Parse the AI response into structured sections
        const interpretation = this.parseAIResponse(result.content, readingType);

        const generationResult: AIGenerationResult = {
          interpretation,
          provider: providerConfig.provider,
          model: providerConfig.model,
          tokenUsage: {
            inputTokens: result.inputTokens,
            outputTokens: result.outputTokens,
            totalTokens: result.inputTokens + result.outputTokens,
            estimatedCostUsd,
          },
          latencyMs,
          isCacheHit: false,
        };

        // Log usage asynchronously (don't block response)
        this.logUsage(
          userId,
          readingId,
          providerConfig,
          generationResult,
          readingType,
        ).catch((err) => this.logger.error(`Failed to log AI usage: ${err}`));

        this.logger.log(
          `AI interpretation generated via ${providerConfig.provider} (${providerConfig.model}) ` +
          `in ${latencyMs}ms, ${result.inputTokens}+${result.outputTokens} tokens, $${estimatedCostUsd.toFixed(4)}`,
        );

        return generationResult;
      } catch (err) {
        // ⚠️ Our OWN refusals must NOT fail over to the next provider.
        //
        // `isRetryableError` already refuses to retry AI_BUSY / AI_SPEND_CAP —
        // but that governs the INNER retry loop only, and this outer loop caught
        // everything and tried the next provider anyway, undoing the same fix one
        // level up. One request then queued once PER provider (3 × the 15s
        // reading-pool timeout = 45s of queue occupancy applied exactly when the
        // pool is full), fired the cap's Sentry alert three times, and finally
        // threw a plain `Error('All AI providers failed…')` — so the typed 503
        // body was gone and no caller downstream could recognise it.
        if (isSelfRefusal(err)) throw err;
        lastError = err instanceof Error ? err : new Error(String(err));
        this.logger.warn(
          `Provider ${providerConfig.provider} failed: ${lastError.message}. Trying next...`,
        );
      }
    }

    throw new Error(`All AI providers failed. Last error: ${lastError?.message}`);
  }

  /**
   * Generate interpretation with streaming support.
   * Returns an async generator that yields text chunks.
   */
  async *generateInterpretationStream(
    calculationData: Record<string, unknown>,
    readingType: ReadingType,
  ): AsyncGenerator<string> {
    if (this.providers.length === 0) {
      throw new Error('No AI providers configured');
    }

    const { systemPrompt, userPrompt } = await this.buildPrompt(
      calculationData,
      readingType,
    );

    // For streaming, only try the primary provider
    const providerConfig = this.providers[0];

    // ⚠️ No caller anywhere in the repo (verified by grep, 2026-09-01), so
    // there is no user id to thread — but it DOES reach a provider, and dead
    // code gets resurrected. A real route at least means a revival shows up as
    // itself rather than as an anonymous `stream:CLAUDE`.
    yield* this.streamProvider(providerConfig, systemPrompt, userPrompt, undefined, undefined, {
      route: `stream:${readingType}:legacy`,
      userId: null,
    });
  }

  // ============================================================
  // Lifetime V2 Multi-Call Generation
  // ============================================================

  /**
   * Generate a V2 Lifetime interpretation using parallel AI calls.
   * Call 1: Core Life Domains (chart_identity through parents_analysis + summary)
   * Call 2: Timing & Fortune (current_period through annual_health)
   *
   * Both calls receive deterministic data — no data dependency between them.
   * Uses Promise.allSettled for partial failure resilience.
   *
   * On total V2 failure, falls back to V1 single-call via generateInterpretation().
   */
  async generateLifetimeV2Interpretation(
    calculationData: Record<string, unknown>,
    userId?: string,
    readingId?: string,
  ): Promise<AIGenerationResult> {
    if (this.providers.length === 0) {
      throw new Error('No AI providers configured');
    }

    const timeoutMs = parseInt(
      this.configService.get<string>('AI_CALL_TIMEOUT_MS') || '60000',
      10,
    );

    // Build both prompts from calculation data
    const { systemPrompt, userPromptCall1, userPromptCall2 } =
      this.buildLifetimeV2Prompts(calculationData);

    // Try each provider in order (fallback chain: Claude → GPT-4o → Gemini)
    let lastError: Error | undefined;

    for (const providerConfig of this.providers) {
      try {
        // Fire both calls in parallel via Promise.allSettled
        const call1Promise = this.callProviderWithTimeout(
          providerConfig, systemPrompt, userPromptCall1, timeoutMs,
        );
        const call2Promise = this.callProviderWithTimeout(
          providerConfig, systemPrompt, userPromptCall2, timeoutMs,
        );

        const startTime = Date.now();
        const [result1, result2] = await Promise.allSettled([call1Promise, call2Promise]);
        const latencyMs = Date.now() - startTime;

        const call1Success = result1.status === 'fulfilled';
        const call2Success = result2.status === 'fulfilled';

        if (!call1Success) {
          this.logger.warn(`Lifetime V2 Call 1 failed (${providerConfig.provider}): ${(result1 as PromiseRejectedResult).reason}`);
        }
        if (!call2Success) {
          this.logger.warn(`Lifetime V2 Call 2 failed (${providerConfig.provider}): ${(result2 as PromiseRejectedResult).reason}`);
        }

        // Both failed for this provider — try next provider
        if (!call1Success && !call2Success) {
          lastError = new Error(`Provider ${providerConfig.provider}: both V2 calls failed`);
          this.logger.warn(`V2 provider ${providerConfig.provider} both calls failed. Trying next...`);
          continue;
        }

        // At least one call succeeded — parse and merge results
        let sections: Record<string, InterpretationSection> = {};
        let summary: InterpretationSection = { preview: '', full: '' };
        let totalInputTokens = 0;
        let totalOutputTokens = 0;

        if (call1Success) {
          const r1 = (result1 as PromiseFulfilledResult<{ content: string; inputTokens: number; outputTokens: number }>).value;
          totalInputTokens += r1.inputTokens;
          totalOutputTokens += r1.outputTokens;

          const parsed1 = this.parseLifetimeV2CallResponse(r1.content, 'call1');
          // Apply auto-fix before merging
          const { result: fixed1 } = this.autoFixAllSections(parsed1, calculationData);
          sections = { ...sections, ...fixed1.sections };
          if (fixed1.summary && (fixed1.summary.preview || fixed1.summary.full)) {
            summary = fixed1.summary;
          }

          // Log Call 1 usage
          this.logUsage(userId, readingId, providerConfig, {
            tokenUsage: {
              inputTokens: r1.inputTokens,
              outputTokens: r1.outputTokens,
            },
            latencyMs,
            isCacheHit: false,
          }, 'LIFETIME' as ReadingType).catch(() => {});
        }

        if (call2Success) {
          const r2 = (result2 as PromiseFulfilledResult<{ content: string; inputTokens: number; outputTokens: number }>).value;
          totalInputTokens += r2.inputTokens;
          totalOutputTokens += r2.outputTokens;

          const parsed2 = this.parseLifetimeV2CallResponse(r2.content, 'call2');
          // Apply auto-fix before merging
          const { result: fixed2 } = this.autoFixAllSections(parsed2, calculationData);
          sections = { ...sections, ...fixed2.sections };

          // Log Call 2 usage
          this.logUsage(userId, readingId, providerConfig, {
            tokenUsage: {
              inputTokens: r2.inputTokens,
              outputTokens: r2.outputTokens,
            },
            latencyMs,
            isCacheHit: false,
          }, 'LIFETIME' as ReadingType).catch(() => {});
        } else if (call1Success) {
          // Call 1 succeeded, Call 2 failed — return Call 1 sections only (still valuable)
          this.logger.warn('Lifetime V2 Call 2 failed — returning Call 1 sections only');
        }

        // Merge with deterministic data from lifetimeEnhancedInsights
        // Python engine returns snake_case keys; convert to camelCase for frontend
        const enhancedInsights = calculationData['lifetimeEnhancedInsights'] as Record<string, unknown> | undefined;
        const rawDeterministic = (enhancedInsights?.['deterministic'] || {}) as Record<string, unknown>;
        const deterministic: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(rawDeterministic)) {
          const camelKey = key.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
          deterministic[camelKey] = value;
        }

        const totalCost =
          this.priceOrZero(providerConfig.model, { inputTokens: totalInputTokens, outputTokens: totalOutputTokens });

        const interpretation: AIInterpretationResult & { deterministic: Record<string, unknown>; schemaVersion: string } = {
          sections,
          summary,
          deterministic,
          schemaVersion: 'v2',
        };

        this.logger.log(
          `Lifetime V2 generated via ${providerConfig.provider} in ${latencyMs}ms, ` +
          `${totalInputTokens}+${totalOutputTokens} tokens (total), $${totalCost.toFixed(4)}, ` +
          `call1=${call1Success ? 'ok' : 'FAIL'}, call2=${call2Success ? 'ok' : 'FAIL'}`,
        );

        return {
          interpretation,
          provider: providerConfig.provider,
          model: providerConfig.model,
          tokenUsage: {
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            totalTokens: totalInputTokens + totalOutputTokens,
            estimatedCostUsd: totalCost,
          },
          latencyMs,
          isCacheHit: false,
        };
      } catch (err) {
        // ⚠️ Our OWN refusals must NOT fail over to the next provider.
        //
        // `isRetryableError` already refuses to retry AI_BUSY / AI_SPEND_CAP —
        // but that governs the INNER retry loop only, and this outer loop caught
        // everything and tried the next provider anyway, undoing the same fix one
        // level up. One request then queued once PER provider (3 × the 15s
        // reading-pool timeout = 45s of queue occupancy applied exactly when the
        // pool is full), fired the cap's Sentry alert three times, and finally
        // threw a plain `Error('All AI providers failed…')` — so the typed 503
        // body was gone and no caller downstream could recognise it.
        if (isSelfRefusal(err)) throw err;
        lastError = err instanceof Error ? err : new Error(String(err));
        this.logger.warn(
          `V2 provider ${providerConfig.provider} failed: ${lastError.message}. Trying next...`,
        );
      }
    }

    // All providers exhausted for V2 → fall back to V1 single-call
    this.logger.warn(`Lifetime V2 all providers failed (last: ${lastError?.message}) — falling back to V1`);
    return this.generateInterpretation(
      calculationData,
      ReadingType.LIFETIME,
      userId,
      readingId,
    );
  }

  // ============================================================
  // Career V2 Multi-Call (Non-Streaming)
  // ============================================================

  /**
   * Generate Career V2 AI interpretation using 2 parallel calls.
   * Call 1: Core career analysis (8 sections + summary)
   * Call 2: Timing forecasts (5 annual + 12 monthly)
   */
  async generateCareerV2Interpretation(
    calculationData: Record<string, unknown>,
    userId?: string,
    readingId?: string,
  ): Promise<AIGenerationResult> {
    if (this.providers.length === 0) {
      throw new Error('No AI providers configured');
    }

    const timeoutMs = parseInt(
      this.configService.get<string>('AI_CALL_TIMEOUT_MS') || '60000',
      10,
    );

    const { systemPrompt, userPromptCall1, userPromptCall2 } =
      this.buildCareerV2Prompts(calculationData);

    let lastError: Error | undefined;

    for (const providerConfig of this.providers) {
      try {
        const call1Promise = this.callProviderWithTimeout(
          providerConfig, systemPrompt, userPromptCall1, timeoutMs,
        );
        const call2Promise = this.callProviderWithTimeout(
          providerConfig, systemPrompt, userPromptCall2, timeoutMs,
        );

        const startTime = Date.now();
        const [result1, result2] = await Promise.allSettled([call1Promise, call2Promise]);
        const latencyMs = Date.now() - startTime;

        const call1Success = result1.status === 'fulfilled';
        const call2Success = result2.status === 'fulfilled';

        if (!call1Success) {
          this.logger.warn(`Career V2 Call 1 failed (${providerConfig.provider}): ${(result1 as PromiseRejectedResult).reason}`);
        }
        if (!call2Success) {
          this.logger.warn(`Career V2 Call 2 failed (${providerConfig.provider}): ${(result2 as PromiseRejectedResult).reason}`);
        }

        if (!call1Success && !call2Success) {
          lastError = new Error(`Provider ${providerConfig.provider}: both career V2 calls failed`);
          continue;
        }

        let sections: Record<string, InterpretationSection> = {};
        let summary: InterpretationSection = { preview: '', full: '' };
        let totalInputTokens = 0;
        let totalOutputTokens = 0;

        if (call1Success) {
          const r1 = (result1 as PromiseFulfilledResult<{ content: string; inputTokens: number; outputTokens: number }>).value;
          totalInputTokens += r1.inputTokens;
          totalOutputTokens += r1.outputTokens;

          const parsed1 = this.parseLifetimeV2CallResponse(r1.content, 'call1');
          const { result: fixed1 } = this.autoFixAllSections(parsed1, calculationData);
          // Apply career-specific fixes to Call 1 sections
          for (const [key, section] of Object.entries(fixed1.sections)) {
            const { section: careerFixed } = this.autoFixCareerSection(key, section, calculationData);
            fixed1.sections[key] = careerFixed;
          }
          sections = { ...sections, ...fixed1.sections };
          if (fixed1.summary && (fixed1.summary.preview || fixed1.summary.full)) {
            summary = fixed1.summary;
          }

          this.logUsage(userId, readingId, providerConfig, {
            tokenUsage: {
              inputTokens: r1.inputTokens,
              outputTokens: r1.outputTokens,
            },
            latencyMs,
            isCacheHit: false,
          }, 'CAREER' as ReadingType).catch(() => {});
        }

        if (call2Success) {
          const r2 = (result2 as PromiseFulfilledResult<{ content: string; inputTokens: number; outputTokens: number }>).value;
          totalInputTokens += r2.inputTokens;
          totalOutputTokens += r2.outputTokens;

          const parsed2 = this.parseLifetimeV2CallResponse(r2.content, 'call2');
          const { result: fixed2 } = this.autoFixAllSections(parsed2, calculationData);
          // Apply career-specific fixes to Call 2 sections
          for (const [key, section] of Object.entries(fixed2.sections)) {
            const { section: careerFixed } = this.autoFixCareerSection(key, section, calculationData);
            fixed2.sections[key] = careerFixed;
          }
          sections = { ...sections, ...fixed2.sections };

          this.logUsage(userId, readingId, providerConfig, {
            tokenUsage: {
              inputTokens: r2.inputTokens,
              outputTokens: r2.outputTokens,
            },
            latencyMs,
            isCacheHit: false,
          }, 'CAREER' as ReadingType).catch(() => {});
        }

        // Merge with deterministic data from careerEnhancedInsights
        const enhancedInsights = calculationData['careerEnhancedInsights'] as Record<string, unknown> | undefined;
        const rawDeterministic = (enhancedInsights?.['deterministic'] || {}) as Record<string, unknown>;
        const deterministic: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(rawDeterministic)) {
          const camelKey = key.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
          deterministic[camelKey] = value;
        }

        const totalCost =
          this.priceOrZero(providerConfig.model, { inputTokens: totalInputTokens, outputTokens: totalOutputTokens });

        const interpretation: AIInterpretationResult & { deterministic: Record<string, unknown>; schemaVersion: string } = {
          sections,
          summary,
          deterministic,
          schemaVersion: 'v2',
        };

        this.logger.log(
          `Career V2 generated via ${providerConfig.provider} in ${latencyMs}ms, ` +
          `${totalInputTokens}+${totalOutputTokens} tokens, $${totalCost.toFixed(4)}, ` +
          `call1=${call1Success ? 'ok' : 'FAIL'}, call2=${call2Success ? 'ok' : 'FAIL'}`,
        );

        return {
          interpretation,
          provider: providerConfig.provider,
          model: providerConfig.model,
          tokenUsage: {
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            totalTokens: totalInputTokens + totalOutputTokens,
            estimatedCostUsd: totalCost,
          },
          latencyMs,
          isCacheHit: false,
        };
      } catch (err) {
        // ⚠️ Our OWN refusals must NOT fail over to the next provider.
        //
        // `isRetryableError` already refuses to retry AI_BUSY / AI_SPEND_CAP —
        // but that governs the INNER retry loop only, and this outer loop caught
        // everything and tried the next provider anyway, undoing the same fix one
        // level up. One request then queued once PER provider (3 × the 15s
        // reading-pool timeout = 45s of queue occupancy applied exactly when the
        // pool is full), fired the cap's Sentry alert three times, and finally
        // threw a plain `Error('All AI providers failed…')` — so the typed 503
        // body was gone and no caller downstream could recognise it.
        if (isSelfRefusal(err)) throw err;
        lastError = err instanceof Error ? err : new Error(String(err));
        this.logger.warn(
          `Career V2 provider ${providerConfig.provider} failed: ${lastError.message}. Trying next...`,
        );
      }
    }

    // All providers exhausted for Career V2 → fall back to V1
    this.logger.warn(`Career V2 all providers failed (last: ${lastError?.message}) — falling back to V1`);
    return this.generateInterpretation(
      calculationData,
      ReadingType.CAREER,
      userId,
      readingId,
    );
  }

  /**
   * Call a provider with a timeout. Passes AbortController signal to SDK.
   */
  private async callProviderWithTimeout(
    config: ProviderConfig,
    systemPrompt: string,
    userPrompt: string,
    timeoutMs: number,
  ): Promise<{ content: string; inputTokens: number; outputTokens: number }> {
    // S2 — the CHOKE POINT for every non-streaming provider call.
    //
    // ⚠️ The check was originally only at the top of `generateInterpretation`,
    // which turned out to guard almost nothing: `bazi.service.ts` dispatches
    // LIFETIME/CAREER/ANNUAL/LOVE to the V2 generators and COMPATIBILITY to its
    // own method, none of which pass through it — they call THIS method
    // directly, twice in parallel. So every paid reading type reached a model
    // uncapped while the audit table said the breaker was wired.
    //
    // Putting it here makes coverage structural rather than a list someone has
    // to keep complete. It costs one Redis read per provider attempt, which is
    // the right trade for a control whose failure mode is silent overspend.
    await this.aiSpend.assertUnderCap(`provider:${config.provider}`);

    // S1 — hold a `reading` slot for the duration of the upstream call. This is
    // what bounds S2's blind window: the spend counter only moves when a call
    // FINISHES, so without a concurrency limit the overshoot between check and
    // record is unbounded. With it, worst case is pool x cost.
    return this.aiGovernor.run('reading', `provider:${config.provider}`, async () => {
      // ⚠️ The timeout is armed AFTER the slot is held, not before. Arming it
      // first charged up to 15s of queueing against the provider's own budget —
      // a silent 25% cut at the 60s default, and with any timeout <= the queue
      // wait the signal was already aborted before the call began. That surfaces
      // as an AbortError, which is NOT retryable, so saturation was reported as
      // a timed-out/degraded reading instead of an honest AI_BUSY.
      //
      // Re-check the cap too: the verdict taken before queueing can be up to 15s
      // stale, and the queue only fills when 25 calls are in flight — i.e. the
      // ones whose `record()` is about to trip it. "Cap trips while you wait" is
      // the expected case at saturation, not a corner.
      await this.aiSpend.assertUnderCap(`provider:${config.provider}`);

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      // Ob1 — a FAILED call must leave a trace. `logUsage` sits on the success
      // path only, so before this a non-streaming call that died before its
      // first response emitted nothing at all: no usage to price meant no
      // `record()`, and no `record()` meant no AI-CALL line. That is the exact
      // shape of the charged-empty-reading incident, whose entire log record
      // was `[Stream] Setup starting` and, 4s later, a refund.
      //
      // Emitting HERE rather than at each caller inherits this method's
      // property of being the documented choke point for every non-streaming
      // provider call — the same reason the cap and the slot live here.
      //
      // ⚠️ One line per ATTEMPT, so a fully-failing generation emits up to
      // retries x providers of them. That is the intent: the retry storm is
      // what an operator needs to see, and collapsing it would hide the
      // difference between one dead provider and three.
      const callStartedAt = Date.now();
      try {
        return await this.callProvider(config, systemPrompt, userPrompt, controller.signal);
      } catch (err) {
        this.aiSpend.recordFailure({
          provider: config.provider,
          model: config.model,
          error: err,
          context: `provider:${config.provider}`,
          durationMs: Date.now() - callStartedAt,
          // ⚠️ No userId — this method never receives one. Same documented gap
          // as `_streamProviderInner` (todo #12); threading it touches five
          // public signatures.
        });
        throw err;
      } finally {
        clearTimeout(timeoutId);
      }
    });
  }

  // ============================================================
  // Retry helpers — added by ai-retry-and-credit-refund plan
  // ============================================================

  /**
   * Determine whether an error is retryable on the SAME provider.
   * Prefers SDK's `error.status` numeric field; falls back to message regex.
   */
  isRetryableError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;

    // ⚠️ OUR OWN refusals are never retryable, and they LOOK retryable.
    // NestJS `HttpException` exposes `status` as an own numeric property, so the
    // S1 `AI_BUSY` and S2 `AI_SPEND_CAP` 503s both fell into the `>= 500` arm
    // below. That inverted both controls:
    //   - AI_BUSY: a caller refused after 15s of queueing was immediately
    //     retried into the same saturated pool, then failed over to GPT and
    //     Gemini and queued again — up to 6 x 15s of queue occupancy for ONE
    //     request, applying retry pressure exactly when the pool is full.
    //   - AI_SPEND_CAP: ~6 retries per request, each logging an error and
    //     firing `ai.spend.cap_tripped`, so a budget incident multiplies paging
    //     volume sixfold while spending nothing.
    // Retrying is for the PROVIDER being unavailable. When we are the one
    // saying no, the answer will not change within a request.
    // ⚠️ `isSelfRefusal`, NOT a hand-written list of codes. This site listed
    // AI_BUSY and AI_SPEND_CAP and MISSED QUOTA_EXCEEDED — which is an
    // HttpException with status 429, and `statusFromError === 429` a few lines
    // below returns `true`. So a user who had spent their daily allowance was
    // retried up to 3 times per provider across 3 providers: nine attempts at a
    // refusal that cannot change within a request.
    //
    // That is precisely what `typed-refusals.ts` exists to prevent, and its
    // docblock names this failure in advance: "Every place that listed them by
    // hand ended up with a different subset, and the missing one was never the
    // one the author was thinking about."
    if (isSelfRefusal(err)) return false;

    // Prefer SDK's typed status
    const statusFromError = (err as any).status as number | undefined;
    if (typeof statusFromError === 'number') {
      if (statusFromError === 429 || statusFromError === 529) return true;
      if (statusFromError >= 500 && statusFromError < 600) return true;
      if (statusFromError >= 400 && statusFromError < 500) return false; // 4xx don't retry
    }

    // Fallback: pattern match on message
    const msg = err.message.toLowerCase();
    if (msg.includes('overloaded_error') || msg.includes('overloaded')) return true;
    if (msg.includes('rate_limit_error') || msg.includes('rate limit')) return true;
    if (msg.includes('"type":"overloaded_error"') || msg.includes('"type":"rate_limit_error"')) return true;
    // Network blips
    if (msg.includes('econnreset') || msg.includes('etimedout') || msg.includes('socket hang up')) return true;
    if (msg.includes('apiconnectionerror') || msg.includes('connection error')) return true;
    // AbortError is intentionally NOT retried (caller asked us to stop)
    return false;
  }

  /**
   * S3 — the `Retry-After` HEADER, not the message text.
   *
   * ⚠️ The previous implementation regexed `err.message` for `retry-after: N`.
   * No provider SDK puts that in the message: the Anthropic and OpenAI SDKs
   * surface it on `err.headers['retry-after']`, and Gemini on
   * `err.errorDetails`. So the branch never fired, every 429 fell through to
   * blind exponential jitter, and we ignored the one number the provider gave us
   * about when capacity actually returns. Under a sustained rate limit that is
   * the difference between backing off correctly and hammering a closed door.
   *
   * The value is a LOWER BOUND, not a replacement: `max(retryAfter, jitter)`.
   * Taking the header alone would sync every retrying worker onto the same
   * instant — the thundering herd the jitter exists to prevent — so the jitter
   * is still added on top.
   */
  computeBackoff(attempt: number, err: Error): number {
    // Full positive jitter: random(0, 2^attempt * 1000). AWS pattern.
    const jitter = Math.floor(Math.random() * Math.pow(2, attempt) * 1000);
    const retryAfterMs = this.retryAfterMsFromError(err);
    if (retryAfterMs === null) return jitter;
    // Cap first, THEN add jitter — an uncapped 600s Retry-After (which
    // Anthropic can send on a daily limit) must not become a 10-minute sleep
    // holding a request open.
    return Math.min(retryAfterMs, AI_RETRY_AFTER_CAP_MS) + jitter;
  }

  /**
   * Extract `Retry-After` from wherever the SDK in play puts it.
   *
   * Returns milliseconds, or null when absent/unparseable. Handles both forms
   * the HTTP spec allows: delta-seconds (`120`) and an HTTP-date
   * (`Wed, 21 Oct 2026 07:28:00 GMT`).
   */
  retryAfterMsFromError(err: unknown): number | null {
    const e = err as {
      headers?: Record<string, unknown> | { get?: (k: string) => string | null };
      responseHeaders?: Record<string, unknown>;
      response?: { headers?: { get?: (k: string) => string | null } };
    };

    const fromHeaders = (h: unknown): string | null => {
      if (!h) return null;
      // A `Headers` instance (fetch) — case-insensitive lookup via .get()
      const getter = (h as { get?: (k: string) => string | null }).get;
      if (typeof getter === 'function') {
        return getter.call(h, 'retry-after') ?? null;
      }
      // A plain object — header names are case-insensitive, so scan.
      for (const [k, v] of Object.entries(h as Record<string, unknown>)) {
        if (k.toLowerCase() === 'retry-after') return v == null ? null : String(v);
      }
      return null;
    };

    const raw =
      fromHeaders(e?.headers) ??
      fromHeaders(e?.responseHeaders) ??
      fromHeaders(e?.response?.headers);
    if (raw === null || raw === '') return null;

    const seconds = Number(raw);
    if (Number.isFinite(seconds)) {
      // Negative or zero means "retry now"; treat as absent so jitter applies.
      return seconds > 0 ? seconds * 1000 : null;
    }
    const asDate = Date.parse(String(raw));
    if (Number.isNaN(asDate)) return null;
    const delta = asDate - Date.now();
    return delta > 0 ? delta : null;
  }

  /**
   * Short user-safe summary of an error for `retry_attempt` SSE events.
   */
  summarizeError(err: Error): string {
    const msg = err.message.toLowerCase();
    if (msg.includes('overloaded')) return 'AI service is busy';
    if (msg.includes('rate_limit') || msg.includes('429')) return 'AI rate limit reached';
    if (msg.includes('timeout') || msg.includes('etimedout')) return 'AI service slow to respond';
    return 'transient AI error';
  }

  /**
   * Wrap a non-streaming provider call with retry logic.
   * Retries up to maxRetries on retryable errors with exponential backoff.
   * Respects total time budget via totalStartMs + maxTotalMs.
   *
   * For STREAMING calls, see the caller-side retry pattern in
   * `_executeStreamCareerV2` etc. (cannot retry mid-stream after first chunk yielded).
   */
  private async callProviderWithRetry(
    config: ProviderConfig,
    systemPrompt: string,
    userPrompt: string,
    timeoutMs: number,
    options?: {
      totalStartMs?: number;
      maxTotalMs?: number;
      maxRetries?: number;
      onRetry?: (attempt: number, max: number, reason: string) => void;
    },
  ): Promise<{ content: string; inputTokens: number; outputTokens: number }> {
    const totalStartMs = options?.totalStartMs ?? Date.now();
    const maxTotalMs = options?.maxTotalMs ?? AI_MAX_TOTAL_TIME_MS;
    const maxRetries = options?.maxRetries ?? AI_MAX_RETRIES_PER_PROVIDER;

    let lastErr: Error | undefined;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (Date.now() - totalStartMs > maxTotalMs) {
        throw lastErr ?? new Error('AI total time budget exceeded');
      }
      try {
        return await this.callProviderWithTimeout(config, systemPrompt, userPrompt, timeoutMs);
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (!this.isRetryableError(lastErr) || attempt === maxRetries) {
          throw lastErr;
        }
        const backoff = this.computeBackoff(attempt, lastErr);
        const reason = this.summarizeError(lastErr);
        options?.onRetry?.(attempt + 1, maxRetries, reason);
        this.logger.warn(
          `Provider ${config.provider} attempt ${attempt}/${maxRetries} failed (${lastErr.message}); retrying in ${backoff}ms`,
        );
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
    throw lastErr!;
  }

  // ============================================================
  // Lifetime V2 SSE Streaming
  // ============================================================

  /**
   * Stream Lifetime V2 AI interpretation via SSE Observable.
   * Call 1 streams with progressive brace-depth section extraction.
   * Call 2 runs non-streaming in parallel; sections flushed after Call 1.
   */
  streamLifetimeV2(
    calculationData: Record<string, unknown>,
    readingId: string,
    /**
     * Ob1 #12 — REQUIRED. A streamed reading used to log `userIdHash: null`,
     * so the most expensive generation in the app could be attributed to no
     * account. An optional parameter would let the next caller reintroduce
     * that silently; a required one makes it a compile error.
     */
    userId: string | null,
  ): Observable<MessageEvent> {
    return new Observable((subscriber: Subscriber<MessageEvent>) => {
      const externalControllers = new Set<AbortController>();
      this._executeStreamLifetimeV2(calculationData, readingId, userId, subscriber, externalControllers)
        .catch((err) => {
          const message = err instanceof Error ? err.message : 'Stream failed';
          subscriber.next({
            data: JSON.stringify({ message }),
            type: 'error',
          } as MessageEvent);
          subscriber.complete();
        });
      return () => {
        // Observable unsubscribe (client disconnected or component unmounted).
        // Safe to abort even if both streams completed — SDK abort() on a settled
        // request is a documented no-op across Claude/OpenAI/Gemini.
        for (const c of externalControllers) {
          try { c.abort(); } catch { /* noop */ }
        }
      };
    });
  }

  private async _executeStreamLifetimeV2(
    calculationData: Record<string, unknown>,
    readingId: string,
    userId: string | null,
    subscriber: Subscriber<MessageEvent>,
    externalControllers?: Set<AbortController>,
  ) {
    await this._executeStreamV2Common({
      calculationData,
      readingId,
      userId,
      subscriber,
      readingType: ReadingType.LIFETIME,
      promptsBuilder: () => this.buildLifetimeV2Prompts(calculationData),
      call1SectionKeys: LIFETIME_V2_PROMPTS.call1Sections as string[],
      call2ExpectedKeysProvider: () => LIFETIME_V2_PROMPTS.call2Sections as string[],
      enhancedInsightsKey: 'lifetimeEnhancedInsights',
      autoFixCallback: undefined, // no Lifetime-specific auto-fix
      externalControllers,
    });
  }

  // ============================================================
  // Shared V2 SSE streaming helper
  // Implements the retry + refund + degrade pattern from
  // ai-retry-and-credit-refund plan §Part 2-4.
  // ============================================================
  private async _executeStreamV2Common(opts: {
    calculationData: Record<string, unknown>;
    readingId: string;
    subscriber: Subscriber<MessageEvent>;
    readingType: ReadingType;
    /**
     * Ob1 #12 — REQUIRED, not optional. The whole defect was that this field
     * was silently absent on the most expensive path; an optional parameter
     * would let the next streaming caller reintroduce it without noticing.
     */
    userId: string | null;
    promptsBuilder: () => { systemPrompt: string; userPromptCall1: string; userPromptCall2: string };
    call1SectionKeys: string[];
    /** Returns expected Call 2 section keys; called once per execution. */
    call2ExpectedKeysProvider: () => string[];
    enhancedInsightsKey: string;
    /** Optional reading-specific auto-fix applied AFTER autoFixSection. */
    autoFixCallback?: (key: string, section: InterpretationSection, calc: Record<string, unknown>) => InterpretationSection;
    /** Optional Call 2 parser (default: parseLifetimeV2CallResponse). Annual V2 needs its own. */
    call2Parser?: (content: string) => { sections: Record<string, InterpretationSection>; summary?: InterpretationSection };
    /** Optional summary extractor for Call 1 buffer (default: parseLifetimeV2CallResponse summary). */
    summaryExtractor?: (buffer: string) => InterpretationSection | null;
    /** Optional builder for deterministic data (default: camelCase of enhancedInsights.deterministic). */
    deterministicBuilder?: (calc: Record<string, unknown>) => Record<string, unknown>;
    /** Optional targetYear for cache key (Annual readings). */
    cacheTargetYear?: number;
    /** Whether to include score field in section_complete emits (default true). */
    includeScore?: boolean;
    /**
     * Optional Set the entry point can iterate on Observable teardown.
     * Every AbortController created here registers into this set, and is
     * removed on normal completion. If the Observable is unsubscribed
     * (client disconnect), the entry point iterates the Set and aborts all
     * still-live controllers — propagating cancellation to in-flight SDK
     * requests instead of leaking them for up to 5 min.
     */
    externalControllers?: Set<AbortController>;
  }): Promise<void> {
    const {
      calculationData, readingId, subscriber, readingType,
      promptsBuilder, call1SectionKeys, call2ExpectedKeysProvider,
      enhancedInsightsKey, autoFixCallback,
      call2Parser, summaryExtractor, deterministicBuilder,
      cacheTargetYear, includeScore = true, externalControllers,
    } = opts;

    const totalStartMs = Date.now();
    const timeoutMs = this.getStreamTimeoutMs();

    if (this.providers.length === 0) {
      throw new Error('No AI providers configured');
    }

    const { systemPrompt, userPromptCall1, userPromptCall2 } = promptsBuilder();
    const call2ExpectedKeys = call2ExpectedKeysProvider();
    const expectedCall1Count = call1SectionKeys.length;
    const expectedCall2Count = call2ExpectedKeys.length;
    const expectedTotal = expectedCall1Count + expectedCall2Count;

    const heartbeatInterval = setInterval(() => {
      try {
        subscriber.next({ data: '', type: 'heartbeat' } as MessageEvent);
      } catch {
        // subscriber already closed
      }
    }, 15000);

    // Timeout bookkeeping (Set — each pending timeout registers; finally drains all)
    const pendingTimeouts = new Set<ReturnType<typeof setTimeout>>();

    // Accumulators OUTSIDE providers loop (preserved across retries + fallbacks)
    const call1Sections: Record<string, InterpretationSection> = {};
    const call2FixedSections: Record<string, InterpretationSection> = {};
    const emittedKeys = new Set<string>();
    let call1Summary: InterpretationSection = { preview: '', full: '' };
    let activeProviderConfig = this.providers[0]!;
    let call2TotalInputTokens = 0;
    let call2TotalOutputTokens = 0;
    // 時辰未知/degraded diagnostics (2026-06-15): record WHY a call ended short so
    // a degraded reading's failedReason distinguishes timeout vs max_tokens vs
    // model-shortfall (previously only the section count was stored).
    let call1TimedOut = false;
    let call2TimedOut = false;
    let call2StopReason: string | undefined;

    const streamCall2Enabled =
      this.configService.get<string>('AI_STREAM_CALL2') !== '0'; // default ON

    const tag = `[V2Stream:${readingType}]`;

    const fixSection = (key: string, raw: InterpretationSection): InterpretationSection => {
      const { section } = this.autoFixSection(key, raw, calculationData);
      return autoFixCallback ? autoFixCallback(key, section, calculationData) : section;
    };

    // ⚠️ A refusal WE issued (S1 spend cap / S2 quota / AI_BUSY), captured rather
    // than thrown. Rethrowing would escape past the `finally { subscriber
    // .complete() }` below, so the Observable wrapper's `.catch()` would call
    // `next()` on a stopped subscriber and the user would be told NOTHING.
    //
    // This changes only the refund REASON and the final MESSAGE. The status
    // machine — including `call2Critical`, which is true for every consumer —
    // is deliberately untouched: it already refunds and nulls the row.
    let selfRefusal: unknown;

    try {
      for (const providerConfig of this.providers) {
        activeProviderConfig = providerConfig;
        const haveCall1 = Object.keys(call1Sections).length === expectedCall1Count;
        const haveCall2 = Object.keys(call2FixedSections).length === expectedCall2Count;
        if (haveCall1 && haveCall2) break;

        // ============ Call 2: streaming (default) or non-streaming (flag off) ============
        // Result shape:
        //   streaming: { streamed: true, inputTokens, outputTokens }  ← already emitted sections
        //   non-streaming: { content, inputTokens, outputTokens }     ← caller parses + emits
        //   null = complete failure for this provider; advance to next
        // ⚠️ `refusal` travels as a VALUE, never a throw. The `.catch()` at the
        // call site below turns any rejection into `null`, so a rethrown
        // self-refusal would be silently swallowed and the guard would be a
        // no-op — guard added, swallow point untouched.
        type Call2Streamed = { streamed: true; inputTokens: number; outputTokens: number; timedOut?: boolean; stopReason?: string; refusal?: unknown };
        type Call2NonStreamed = { content: string; inputTokens: number; outputTokens: number };
        let call2Promise: Promise<Call2Streamed | Call2NonStreamed | null>;
        // #6 — Call 2 waits for Call 1 to begin streaming so it READS the prompt
        // cache instead of writing its own copy. Built only when the cache is on
        // and Call 2 will actually stream: with the flag off there is NO gate
        // object and no await, so `0` restores the parallel start exactly; the
        // legacy non-streaming Call 2 cannot read the cache, so it is not gated.
        // Claude only: `cache_control` is sent by `streamClaude` alone, so on a
        // GPT/Gemini fallback there is no cache to read and waiting buys nothing.
        const cacheGate =
          providerConfig.provider === AIProvider.CLAUDE &&
          streamCall2Enabled && !haveCall2 && this.isReadingPromptCacheEnabled()
            ? makePromptCacheGate({
                preResolved: haveCall1,
                capMs: PROMPT_CACHE_GATE_MAX_WAIT_MS,
                pendingTimeouts,
                onCap: () =>
                  this.logger.warn(
                    `${tag} Call 2 gate cap=${PROMPT_CACHE_GATE_MAX_WAIT_MS}ms — Call 1 produced no chunk ` +
                    `within the cap (possibly inside an SDK-level retry); both calls will write the prompt cache`,
                  ),
              })
            : undefined;
        if (haveCall2) {
          call2Promise = Promise.resolve(null);
        } else if (streamCall2Enabled) {
          // Streams in parallel with Call 1, once the #6 gate opens.
          call2Promise = this._streamV2Call2Loop({
            awaitBeforeFirstAttempt: cacheGate?.promise,
            call1Refusal: () => selfRefusal,
            userId: opts.userId,
            readingId: opts.readingId,
            providerConfig,
            systemPrompt,
            userPromptCall2,
            subscriber,
            readingType,
            call2FixedSections,
            emittedKeys,
            call2ExpectedKeys,
            call2Parser,
            fixSection,
            totalStartMs,
            timeoutMs,
            includeScore,
            expectedCall2Count,
            degradeConfig: DEGRADE_THRESHOLDS[readingType] ?? DEGRADE_THRESHOLDS.DEFAULT,
            pendingTimeouts,
            tag,
            externalControllers,
          }).catch((err) => {
            this.logger.warn(`${tag} Call 2 loop failure provider=${providerConfig.provider} reason=${err instanceof Error ? err.message : err}`);
            return null;
          });
        } else {
          // Legacy non-streaming path (AI_STREAM_CALL2=0)
          call2Promise = this.callProviderWithRetry(
            providerConfig, systemPrompt, userPromptCall2, timeoutMs,
            {
              totalStartMs,
              maxRetries: AI_MAX_RETRIES_PER_PROVIDER,
              onRetry: (attempt, max, reason) => {
                subscriber.next({
                  data: JSON.stringify({ provider: providerConfig.provider, attempt, max, reason, call: 2 }),
                  type: 'retry_attempt',
                } as MessageEvent);
              },
            },
          ).catch((err) => {
            this.logger.warn(`${tag} Call 2 final failure provider=${providerConfig.provider} reason=${err instanceof Error ? err.message : err}`);
            return null;
          });
        }

        // ============ Call 1: streaming, with caller-side retry ============
        // #6 — pessimistic default: if something unexpected escapes Call 1's
        // loop, the generation is over, so Call 2 must NOT start after it.
        let call1GateExit: PromptCacheGateOutcome = 'refused';
        try {
          if (!haveCall1) {
            let call1Err: Error | undefined;

            for (let attempt = 1; attempt <= AI_MAX_RETRIES_PER_PROVIDER; attempt++) {
              if (Date.now() - totalStartMs > AI_MAX_TOTAL_TIME_MS) {
                this.logger.warn(`${tag} Call 1 total_budget_exceeded provider=${providerConfig.provider}`);
                break;
              }

              let call1Buffer = '';
              const call1ExtractedKeys = new Set<string>();
              let yieldedAny = false;
              const call1Controller = new AbortController();
              if (externalControllers) externalControllers.add(call1Controller);
              // #8 — armed when the S1 slot is HELD, not here. Arming before the
              // call charged up to QUEUE_TIMEOUT_MS (15s) of queueing against the
              // provider's own budget. `callProviderWithTimeout` already worked
              // this way; the streaming path did not.
              let call1Timeout: ReturnType<typeof setTimeout> | undefined;
              const armCall1Timeout = () => {
                call1Timeout = setTimeout(() => call1Controller.abort(), timeoutMs);
                pendingTimeouts.add(call1Timeout);
              };

              try {
                const streamGen = this.streamProvider(
                  providerConfig, systemPrompt, userPromptCall1, call1Controller.signal,
                  undefined,
                  {
                    route: `stream:${readingType}:call1`,
                    userId: opts.userId,
                    readingId: opts.readingId,
                    readingType,
                  },
                  armCall1Timeout,
                );

                for await (const chunk of streamGen) {
                  // #6 — Call 1 has begun streaming, so its cache write is now
                  // readable: let Call 2 start.
                  if (!yieldedAny) cacheGate?.resolve('proceed');
                  yieldedAny = true;
                  call1Buffer += chunk;
                  const newSections = this.extractCompletedSections(
                    call1Buffer, call1SectionKeys, call1ExtractedKeys,
                  );
                  for (const [key, rawSection] of Object.entries(newSections)) {
                    if (emittedKeys.has(key)) continue;
                    const section = fixSection(key, rawSection);
                    call1Sections[key] = section;
                    emittedKeys.add(key);
                    subscriber.next({
                      data: JSON.stringify({ key, preview: section.preview, full: section.full, ...(includeScore && section.score != null && { score: section.score }) }),
                      type: 'section_complete',
                    } as MessageEvent);
                  }
                }

                // Final parse — try summaryExtractor first (Annual uses brace-depth), else use parseLifetimeV2CallResponse
                const finalParsed = this.parseLifetimeV2CallResponse(call1Buffer, 'call1');
                for (const [key, rawSection] of Object.entries(finalParsed.sections)) {
                  if (emittedKeys.has(key)) continue;
                  const section = fixSection(key, rawSection);
                  call1Sections[key] = section;
                  emittedKeys.add(key);
                  subscriber.next({
                    data: JSON.stringify({ key, preview: section.preview, full: section.full, ...(includeScore && section.score != null && { score: section.score }) }),
                    type: 'section_complete',
                  } as MessageEvent);
                }
                const extractedSummary = summaryExtractor
                  ? summaryExtractor(call1Buffer)
                  : (finalParsed.summary || null);
                if (extractedSummary && (extractedSummary.preview || extractedSummary.full)) {
                  call1Summary = extractedSummary;
                }

                call1Err = undefined;
                break;
              } catch (err) {
                // ⚠️ Capture and fall through — do NOT break the provider loop from
                // here. `call2Promise` was created before Call 1 ran and is only
                // awaited below; breaking here jumps past that await, so its token
                // accounting and `call_complete` never happen while its sections
                // survive by reference. The loop exit is after the Call 2 await.
                if (isSelfRefusal(err)) selfRefusal ??= err;
                call1Err = err instanceof Error ? err : new Error(String(err));
                if ((call1Err as any).name === 'AbortError') {
                  this.logger.warn(`${tag} Call 1 aborted_timeout provider=${providerConfig.provider}`);
                  call1TimedOut = true;
                  break;
                }
                if (yieldedAny) {
                  this.logger.warn(
                    `${tag} Call 1 mid_stream_failure provider=${providerConfig.provider} yieldedAny=true ` +
                    `keeping=${Object.keys(call1Sections).length} reason=no_retry`,
                  );
                  break;
                }
                if (!this.isRetryableError(call1Err) || attempt === AI_MAX_RETRIES_PER_PROVIDER) {
                  this.logger.warn(
                    `${tag} Call 1 ${attempt === AI_MAX_RETRIES_PER_PROVIDER ? 'exhausted_retries' : 'non_retryable_error'} provider=${providerConfig.provider} reason=${call1Err.message}`,
                  );
                  break;
                }

                subscriber.next({
                  data: JSON.stringify({
                    provider: providerConfig.provider,
                    attempt: attempt + 1,
                    max: AI_MAX_RETRIES_PER_PROVIDER,
                    reason: this.summarizeError(call1Err),
                    call: 1,
                  }),
                  type: 'retry_attempt',
                } as MessageEvent);

                const backoffMs = this.computeBackoff(attempt, call1Err);
                this.logger.warn(
                  `${tag} Call 1 attempt=${attempt}/${AI_MAX_RETRIES_PER_PROVIDER} failed provider=${providerConfig.provider} reason=${call1Err.message} backoff=${backoffMs}ms`,
                );
                // #6 — a LONG backoff: let Call 2 write the cache now so the retry
                // reads it. A short (jitter-only) one keeps the gate closed — see
                // PROMPT_CACHE_GATE_BACKOFF_RESOLVE_MS.
                if (backoffMs >= PROMPT_CACHE_GATE_BACKOFF_RESOLVE_MS) {
                  cacheGate?.resolve('proceed');
                }
                await new Promise((r) => setTimeout(r, backoffMs));
              } finally {
                // May be unarmed: a refusal at the S1 gate (AI_BUSY) or a
                // budget break means the slot was never held.
                if (call1Timeout !== undefined) {
                  clearTimeout(call1Timeout);
                  pendingTimeouts.delete(call1Timeout);
                }
                if (externalControllers) externalControllers.delete(call1Controller);
              }
            }
          }
          // Reached on every NORMAL exit of Call 1. `selfRefusal` here can only
          // be Call 1's: Call 2 has not run yet, and an earlier provider's
          // refusal would already have ended the provider loop.
          call1GateExit = selfRefusal !== undefined ? 'refused' : 'proceed';
        } finally {
          cacheGate?.resolve(call1GateExit);
        }

        subscriber.next({
          data: JSON.stringify({ call: 1 }),
          type: 'call_complete',
        } as MessageEvent);

        // ============ Wait for Call 2 ============
        const call2Result = await call2Promise;
        if (call2Result && 'refusal' in call2Result && call2Result.refusal !== undefined) {
          selfRefusal ??= call2Result.refusal;
        }
        if (call2Result) {
          call2TotalInputTokens += call2Result.inputTokens;
          call2TotalOutputTokens += call2Result.outputTokens;
          if ('streamed' in call2Result) {
            if (call2Result.timedOut) call2TimedOut = true;
            if (call2Result.stopReason) call2StopReason = call2Result.stopReason;
          }
          // Streaming path already emitted sections inside the loop;
          // non-streaming path returns {content, ...} to parse+emit here.
          if ('content' in call2Result) {
            const parsed2 = call2Parser
              ? call2Parser(call2Result.content)
              : this.parseLifetimeV2CallResponse(call2Result.content, 'call2');
            for (const [key, rawSection] of Object.entries(parsed2.sections)) {
              if (emittedKeys.has(key)) continue; // guard BEFORE write
              const section = fixSection(key, rawSection);
              call2FixedSections[key] = section;
              emittedKeys.add(key);
              subscriber.next({
                data: JSON.stringify({ key, preview: section.preview, full: section.full, ...(includeScore && section.score != null && { score: section.score }) }),
                type: 'section_complete',
              } as MessageEvent);
            }
          }
        }

        subscriber.next({
          data: JSON.stringify({ call: 2 }),
          type: 'call_complete',
        } as MessageEvent);

        // ⚠️ A refusal is GLOBAL (spend cap, quota, pool) — providers 2 and 3
        // would hit the identical refusal, so trying them only burns latency
        // before the same outcome. Placed here, after the Call 2 await and its
        // `call_complete`, so the accounting cannot desync from the content.
        //
        // The `totalSoFar > 0` break below already covers the delivered case;
        // this only changes what happens when nothing was delivered.
        if (selfRefusal !== undefined) break;

        const totalSoFar = Object.keys(call1Sections).length + Object.keys(call2FixedSections).length;
        if (totalSoFar > 0) break;
      }

      // ============ Decide final status ============
      const call1Got = Object.keys(call1Sections).length;
      const call2Got = Object.keys(call2FixedSections).length;
      const totalGot = call1Got + call2Got;
      const latencyMs = Date.now() - totalStartMs;
      const cfg = DEGRADE_THRESHOLDS[readingType] ?? DEGRADE_THRESHOLDS.DEFAULT;

      let status: 'success' | 'degraded' | 'failed';
      if (totalGot === 0) {
        status = 'failed';
      } else if (cfg.call2Critical && call2Got === 0) {
        status = 'failed';
      } else if (totalGot >= expectedTotal) {
        status = 'success';
      } else if (
        call2Got >= Math.floor(expectedCall2Count * cfg.call2CompletionMin) &&
        totalGot >= Math.floor(expectedTotal * cfg.totalCompletionMin)
      ) {
        status = 'degraded';
      } else {
        status = 'failed';
      }

      if (call1Summary.preview || call1Summary.full) {
        subscriber.next({
          data: JSON.stringify({ preview: call1Summary.preview, full: call1Summary.full }),
          type: 'summary',
        } as MessageEvent);
      }

      // Build deterministic data — allow caller-supplied builder (Annual uses deepCamelCase of full insights),
      // default behavior is camelCase of `enhancedInsights.deterministic` sub-key only.
      let deterministic: Record<string, unknown>;
      if (deterministicBuilder) {
        deterministic = deterministicBuilder(calculationData);
      } else {
        const enhancedInsights = calculationData[enhancedInsightsKey] as Record<string, unknown> | undefined;
        const rawDeterministic = (enhancedInsights?.['deterministic'] || {}) as Record<string, unknown>;
        deterministic = {};
        for (const [key, value] of Object.entries(rawDeterministic)) {
          const camelKey = key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
          deterministic[camelKey] = value;
        }
      }
      const allSections: Record<string, InterpretationSection> = { ...call1Sections, ...call2FixedSections };
      const aiInterpretation = {
        schemaVersion: 'v2',
        sections: allSections,
        summary: call1Summary,
        deterministic,
      };

      let refunded = false;

      if (status === 'success' || status === 'degraded') {
        await this.prisma.baziReading.update({
          where: { id: readingId },
          data: {
            aiInterpretation: aiInterpretation as unknown as Prisma.InputJsonValue,
            aiProvider: activeProviderConfig.provider as any,
            aiModel: activeProviderConfig.model,
            ...(status === 'degraded' && {
              isDegraded: true,
              failedReason: `partial: ${totalGot}/${expectedTotal} sections (call1=${call1Got}/${expectedCall1Count}, call2=${call2Got}/${expectedCall2Count})` +
                ` [cause: call1Timeout=${call1TimedOut}, call2Timeout=${call2TimedOut}, call2Stop=${call2StopReason ?? 'n/a'}]`,
            }),
          },
        }).catch((err) => this.logger.error(`Failed to update ${readingType} reading ${readingId}: ${err}`));

        if (status === 'success') {
          // Observability marker for Phase streaming rollout — one line per
          // cached reading so operators can monitor call2Got distributions
          // during the staging/prod soak windows.
          // Grep: `grep "\[V2Stream:ANNUAL\] CACHED" logs | awk ...`
          this.logger.log(
            `${tag} CACHED readingId=${readingId} ` +
            `call1=${call1Got}/${expectedCall1Count} call2=${call2Got}/${expectedCall2Count} ` +
            `provider=${activeProviderConfig.provider}`,
          );

          const birthDataHash = this.generateBirthDataHash(
            calculationData['birthDate'] as string || '',
            // 時辰未知: match the lookup-side sentinel (bazi.service) so the streaming
            // write key equals the read key — else hour-unknown readings never cache-hit.
            (calculationData['birthTime'] as string | null) ?? 'HOUR_UNKNOWN',
            calculationData['birthCity'] as string || '',
            calculationData['gender'] as string || '',
            readingType,
            cacheTargetYear, // optional — Annual readings need targetYear in cache key
          );
          this.cacheInterpretation(
            birthDataHash,
            readingType,
            calculationData,
            aiInterpretation as unknown as AIInterpretationResult,
          ).catch((err) => this.logger.error(`${tag} stream cache write failed: ${err}`));
        }
      }

      let refundedAmount = 0;
      if (status === 'failed') {
        try {
          const refundResult = await this.creditsService.refundReadingCredit(
            readingId,
            // ⚠️ Name the refusal when we issued one. `ai-failed-…` on a spend
            // cap or a full pool pollutes the ledger and every AI-failure-rate
            // metric with refusals that say nothing about the provider.
            selfRefusal !== undefined
              ? `self-refusal:${selfRefusalCode(selfRefusal) ?? 'SELF_REFUSAL'}-${readingType}`
              : `ai-failed-${readingType}-call1=${call1Got}/${expectedCall1Count}-call2=${call2Got}/${expectedCall2Count}`,
          );
          refunded = refundResult.refunded;
          refundedAmount = refundResult.amount;
        } catch (refundErr) {
          this.logger.error(`Refund failed for ${readingType} reading ${readingId}: ${refundErr}`);
        }
        await this.prisma.baziReading.update({
          where: { id: readingId },
          data: { aiInterpretation: Prisma.DbNull }, // SQL NULL (not JSONB 'null') so `WHERE ai_interpretation IS NULL` works
        }).catch((err) => this.logger.error(`Failed to null out failed ${readingType} reading ${readingId}: ${err}`));
      }

      subscriber.next({
        data: JSON.stringify({
          status,
          totalSections: totalGot,
          expectedSections: expectedTotal,
          latencyMs,
          // User-facing copy is in the frontend (zh-TW). Backend just sends a default
          // English message as a safety fallback if frontend doesn't override.
          ...(status === 'failed' && {
            refunded,
            refundedAmount,
            // ⚠️ "temporarily busy" is right for AI_BUSY and WRONG for the other
            // two: a daily allowance and a platform budget are not congestion,
            // and telling a user to "try again shortly" when their quota is
            // spent sends them into a loop.
            message: selfRefusalMessage(selfRefusal),
          }),
          ...(status === 'degraded' && {
            message: 'Partial reading delivered. Click Regenerate to retry the missing sections (free).',
          }),
        }),
        type: 'final',
      } as MessageEvent);

      this.logger.log(
        `${tag} status=${status} provider=${activeProviderConfig.provider} latency=${latencyMs}ms ` +
        `sections=${totalGot}/${expectedTotal} call1=${call1Got} call2=${call2Got} ` +
        `call2Tokens=${call2TotalInputTokens}in/${call2TotalOutputTokens}out refunded=${refunded}`,
      );
    } finally {
      clearInterval(heartbeatInterval);
      for (const t of pendingTimeouts) clearTimeout(t);
      pendingTimeouts.clear();
      subscriber.complete();
    }
  }

  /**
   * Streaming Call 2 loop — new implementation (Phase).
   *
   * Runs the same per-attempt retry loop as Call 1, but streams chunks through
   * `extractCompletedSections` to emit `section_complete` events as each
   * section's JSON closes. Writes into the caller's `call2FixedSections` and
   * `emittedKeys` references so accumulation across providers works identically
   * to the non-streaming path.
   *
   * Error contract (per plan §Part 2):
   *   - error before any chunk yielded (`yieldedAny=false`) + retryable → retry
   *     same provider up to AI_MAX_RETRIES_PER_PROVIDER.
   *   - mid-stream error, extracted < degradeConfig.call2CompletionMin → return
   *     {streamed, tokens}; caller advances to next provider.
   *   - mid-stream error, extracted ≥ threshold → return; no further attempts.
   *   - AbortError → return; caller advances to next provider.
   *
   * Guard invariant: `emittedKeys.has(key) continue` BEFORE writing
   * call2FixedSections[key] — prevents emit-vs-cache skew on retry.
   */
  private async _streamV2Call2Loop(opts: {
    /**
     * #6 — resolved when Call 1 has begun streaming (so this call READS the
     * prompt cache), or `'refused'` when WE refused Call 1. Undefined = start
     * immediately (cache off, or the gate does not apply).
     */
    awaitBeforeFirstAttempt?: Promise<PromptCacheGateOutcome>;
    /** #6 — the caller's refusal value, returned unchanged when Call 1 was refused. */
    call1Refusal?: () => unknown;
    providerConfig: ProviderConfig;
    systemPrompt: string;
    userPromptCall2: string;
    subscriber: Subscriber<MessageEvent>;
    readingType: ReadingType;
    /** Ob1 #12 — attribution for the Call 2 line. See `AiCallAttribution`. */
    userId: string | null;
    /** #19 — so Call 2 writes an `AIUsageLog` row attributable to the reading. */
    readingId: string;
    call2FixedSections: Record<string, InterpretationSection>;
    emittedKeys: Set<string>;
    call2ExpectedKeys: string[];
    call2Parser:
      | ((content: string) => {
          sections: Record<string, InterpretationSection>;
          summary?: InterpretationSection;
        })
      | undefined;
    fixSection: (key: string, raw: InterpretationSection) => InterpretationSection;
    totalStartMs: number;
    timeoutMs: number;
    includeScore: boolean;
    expectedCall2Count: number;
    degradeConfig: DegradeThresholdConfig;
    pendingTimeouts: Set<ReturnType<typeof setTimeout>>;
    tag: string;
    externalControllers?: Set<AbortController>;
  }): Promise<{
    streamed: true;
    inputTokens: number;
    outputTokens: number;
    timedOut?: boolean;
    stopReason?: string;
    /** A refusal WE issued, returned as a VALUE — see the catch below. */
    refusal?: unknown;
  } | null> {
    const {
      providerConfig, systemPrompt, userPromptCall2, subscriber, readingType,
      userId: attribUserId,
      call2FixedSections, emittedKeys, call2ExpectedKeys, call2Parser, fixSection,
      totalStartMs, timeoutMs, includeScore, expectedCall2Count, degradeConfig,
      pendingTimeouts, tag, externalControllers,
    } = opts;

    const threshold = Math.floor(expectedCall2Count * degradeConfig.call2CompletionMin);
    let chunkCount = 0;

    // #6 — once, before the attempt loop, so a retry does not wait again.
    if (opts.awaitBeforeFirstAttempt) {
      const gateOutcome = await opts.awaitBeforeFirstAttempt;
      if (gateOutcome === 'refused') {
        // Same value shape as this loop's own refusal return, so the caller's
        // handling is identical — and nothing was attempted: no provider call,
        // no slot, no AI-CALL line.
        return { streamed: true, inputTokens: 0, outputTokens: 0, refusal: opts.call1Refusal?.() };
      }
      // ⚠️ The consumer may have LEFT while this call waited. On unsubscribe the
      // entry point aborts every controller in `externalControllers` ONCE; this
      // call registers its controller only below, after the wait, so a
      // disconnect before Call 1's first chunk would miss it entirely — and
      // Call 1's abort makes its loop exit normally, opening the gate. Starting
      // now would buy a full Call 2 for nobody. Before the gate, the controller
      // was registered synchronously and the disconnect aborted it.
      if (subscriber.closed) {
        return { streamed: true, inputTokens: 0, outputTokens: 0 };
      }
    }

    for (let attempt = 1; attempt <= AI_MAX_RETRIES_PER_PROVIDER; attempt++) {
      // ⚠️ ONE usage object PER ATTEMPT (F6). `_streamProviderInner`'s `finally`
      // records and persists whatever object it was handed, on every exit.
      // Shared across attempts, it re-booked the previous attempt's input side:
      // attempt 1 gets `message_start` (input + ~15.7k cache tokens) and fails
      // retryably, attempt 2 dies before its own `message_start` — and attempt
      // 2's AI-CALL line, AIUsageLog row and spend increment all repeat attempt
      // 1's numbers. And because `absorbInputSideUsage` only overwrites fields
      // that are numbers, a stale `cacheWrite5mTokens` also leaked into a retry
      // that DID get its own `message_start` whenever that response's
      // `cache_creation` was null. Every return below reads the current
      // attempt's object; the post-loop return reads nothing.
      const usageOut: StreamUsageOut = { inputTokens: 0, outputTokens: 0, outputTextChars: 0 };

      if (Date.now() - totalStartMs > AI_MAX_TOTAL_TIME_MS) {
        this.logger.warn(`${tag} Call 2 total_budget_exceeded provider=${providerConfig.provider}`);
        break;
      }

      let call2Buffer = '';
      const call2ExtractedKeys = new Set<string>(Object.keys(call2FixedSections));
      let yieldedAny = false;
      const call2Controller = new AbortController();
      if (externalControllers) externalControllers.add(call2Controller);
      // #8 — see the Call 1 site: armed on slot acquisition, not before.
      let call2Timeout: ReturnType<typeof setTimeout> | undefined;
      const armCall2Timeout = () => {
        call2Timeout = setTimeout(() => call2Controller.abort(), timeoutMs);
        pendingTimeouts.add(call2Timeout);
      };

      try {
        this.logger.log(`${tag} Call 2 START provider=${providerConfig.provider} attempt=${attempt}/${AI_MAX_RETRIES_PER_PROVIDER}`);

        const streamGen = this.streamProvider(
          providerConfig, systemPrompt, userPromptCall2, call2Controller.signal, usageOut,
          {
            route: `stream:${readingType}:call2`,
            userId: attribUserId,
            readingId: opts.readingId,
            readingType,
          },
          armCall2Timeout,
        );

        for await (const chunk of streamGen) {
          yieldedAny = true;
          chunkCount++;
          call2Buffer += chunk;
          const newSections = this.extractCompletedSections(
            call2Buffer, call2ExpectedKeys, call2ExtractedKeys,
          );
          for (const [key, rawSection] of Object.entries(newSections)) {
            if (emittedKeys.has(key)) continue; // guard BEFORE write
            const section = fixSection(key, rawSection);
            call2FixedSections[key] = section;
            emittedKeys.add(key);
            this.logger.log(`${tag} Call 2 SECTION EMITTED key=${key} chars=${section.full?.length || 0}`);
            subscriber.next({
              data: JSON.stringify({
                key,
                preview: section.preview,
                full: section.full,
                ...(includeScore && section.score != null && { score: section.score }),
              }),
              type: 'section_complete',
            } as MessageEvent);
          }
        }

        this.logger.log(
          `${tag} Call 2 stream COMPLETE provider=${providerConfig.provider} ` +
          `chunks=${chunkCount} buffer=${call2Buffer.length}chars ` +
          `sections=${Object.keys(call2FixedSections).length}/${expectedCall2Count}`,
        );

        // Final-drain parse from complete buffer — catches anything the
        // brace-depth extractor missed (e.g., malformed closing brace).
        const finalParsed = call2Parser
          ? call2Parser(call2Buffer)
          : this.parseLifetimeV2CallResponse(call2Buffer, 'call2');
        for (const [key, rawSection] of Object.entries(finalParsed.sections)) {
          if (emittedKeys.has(key)) continue; // guard BEFORE write
          const section = fixSection(key, rawSection);
          call2FixedSections[key] = section;
          emittedKeys.add(key);
          this.logger.log(`${tag} Call 2 LATE SECTION key=${key}`);
          subscriber.next({
            data: JSON.stringify({
              key,
              preview: section.preview,
              full: section.full,
              ...(includeScore && section.score != null && { score: section.score }),
            }),
            type: 'section_complete',
          } as MessageEvent);
        }

        return { streamed: true, inputTokens: usageOut.inputTokens, outputTokens: usageOut.outputTokens, stopReason: usageOut.stopReason };
      } catch (err) {
        // ⚠️ A refusal WE issued travels back as a VALUE. Throwing would be
        // `.catch()`ed into `null` by the caller, so the caller could never tell
        // a refusal from an ordinary provider failure.
        if (isSelfRefusal(err)) {
          return {
            streamed: true,
            inputTokens: usageOut.inputTokens,
            outputTokens: usageOut.outputTokens,
            stopReason: usageOut.stopReason,
            refusal: err,
          };
        }
        const e = err instanceof Error ? err : new Error(String(err));
        const extracted = Object.keys(call2FixedSections).length;

        if ((e as any).name === 'AbortError') {
          this.logger.warn(
            `${tag} Call 2 aborted_timeout provider=${providerConfig.provider} ` +
            `extracted=${extracted}/${expectedCall2Count}`,
          );
          // No retry on timeout; caller falls through to next provider.
          return { streamed: true, inputTokens: usageOut.inputTokens, outputTokens: usageOut.outputTokens, timedOut: true, stopReason: 'timeout_abort' };
        }

        if (yieldedAny) {
          if (extracted >= threshold && threshold > 0) {
            this.logger.warn(
              `${tag} Call 2 mid_stream_error provider=${providerConfig.provider} ` +
              `extracted=${extracted}/${expectedCall2Count} >= threshold=${threshold} keep_partial=true`,
            );
          } else {
            this.logger.warn(
              `${tag} Call 2 mid_stream_error provider=${providerConfig.provider} ` +
              `extracted=${extracted}/${expectedCall2Count} < threshold=${threshold} advancing_provider=true reason=${e.message}`,
            );
          }
          return { streamed: true, inputTokens: usageOut.inputTokens, outputTokens: usageOut.outputTokens };
        }

        // Before any chunk yielded — retry if retryable.
        if (!this.isRetryableError(e) || attempt === AI_MAX_RETRIES_PER_PROVIDER) {
          this.logger.warn(
            `${tag} Call 2 ${attempt === AI_MAX_RETRIES_PER_PROVIDER ? 'exhausted_retries' : 'non_retryable_error'} ` +
            `provider=${providerConfig.provider} reason=${e.message}`,
          );
          return null;
        }

        subscriber.next({
          data: JSON.stringify({
            provider: providerConfig.provider,
            attempt: attempt + 1,
            max: AI_MAX_RETRIES_PER_PROVIDER,
            reason: this.summarizeError(e),
            call: 2,
          }),
          type: 'retry_attempt',
        } as MessageEvent);

        const backoffMs = this.computeBackoff(attempt, e);
        this.logger.warn(
          `${tag} Call 2 attempt=${attempt}/${AI_MAX_RETRIES_PER_PROVIDER} failed ` +
          `provider=${providerConfig.provider} reason=${e.message} backoff=${backoffMs}ms`,
        );
        await new Promise((r) => setTimeout(r, backoffMs));
      } finally {
        // May be unarmed — see the Call 1 site.
        if (call2Timeout !== undefined) {
          clearTimeout(call2Timeout);
          pendingTimeouts.delete(call2Timeout);
        }
        if (externalControllers) externalControllers.delete(call2Controller);
      }
    }

    return null;
  }

  // ============================================================
  // Career V2 SSE Streaming
  // ============================================================

  /**
   * Stream Career V2 AI interpretation via SSE Observable.
   * Reuses the same streaming infrastructure as Lifetime V2.
   * Call 1 streams core career sections; Call 2 runs annual+monthly in parallel.
   */
  streamCareerV2(
    calculationData: Record<string, unknown>,
    readingId: string,
    /**
     * Ob1 #12 — REQUIRED. A streamed reading used to log `userIdHash: null`,
     * so the most expensive generation in the app could be attributed to no
     * account. An optional parameter would let the next caller reintroduce
     * that silently; a required one makes it a compile error.
     */
    userId: string | null,
  ): Observable<MessageEvent> {
    return new Observable((subscriber: Subscriber<MessageEvent>) => {
      const externalControllers = new Set<AbortController>();
      this._executeStreamCareerV2(calculationData, readingId, userId, subscriber, externalControllers)
        .catch((err) => {
          const message = err instanceof Error ? err.message : 'Stream failed';
          subscriber.next({
            data: JSON.stringify({ message }),
            type: 'error',
          } as MessageEvent);
          subscriber.complete();
        });
      return () => {
        for (const c of externalControllers) {
          try { c.abort(); } catch { /* noop */ }
        }
      };
    });
  }

  private async _executeStreamCareerV2(
    calculationData: Record<string, unknown>,
    readingId: string,
    userId: string | null,
    subscriber: Subscriber<MessageEvent>,
    externalControllers?: Set<AbortController>,
  ) {
    const call2ExpectedKeys = this.buildCareerV2Call2ExpectedKeys(calculationData);

    await this._executeStreamV2Common({
      calculationData,
      readingId,
      userId,
      subscriber,
      readingType: ReadingType.CAREER,
      promptsBuilder: () => this.buildCareerV2Prompts(calculationData),
      call1SectionKeys: CAREER_V2_PROMPTS.call1Sections as string[],
      call2ExpectedKeysProvider: () => call2ExpectedKeys,
      enhancedInsightsKey: 'careerEnhancedInsights',
      // Career applies an additional career-specific auto-fix on top of base
      autoFixCallback: (key, section, calc) => {
        const { section: careerFixed } = this.autoFixCareerSection(key, section, calc);
        return careerFixed;
      },
      externalControllers,
    });
  }

  /**
   * Build Career V2 Call 2 expected keys: capped annual_forecast_YYYY + 12 monthly_forecast_MM.
   * Matches the cap baked into CAREER_V2_PROMPTS.outputFormatCall2 (YYYY1..YYYY5 slots).
   *
   * Reads from enhancedInsights.deterministic.annual_forecasts (with snake_case ↔ camelCase
   * fallback) — the same field buildCareerV2Prompts reads, preserving Career's existing
   * read-path convention.
   */
  private buildCareerV2Call2ExpectedKeys(
    calculationData: Record<string, unknown>,
  ): string[] {
    const enhancedInsights = calculationData['careerEnhancedInsights'] as Record<string, unknown> | undefined;
    const rawDeterministic = (enhancedInsights?.['deterministic'] || {}) as Record<string, unknown>;
    const annualForecasts = (rawDeterministic['annual_forecasts'] || rawDeterministic['annualForecasts'] || []) as Array<{ year: number }>;
    const keys: string[] = [];
    for (const af of annualForecasts.slice(0, CAREER_V2_ANNUAL_FORECAST_CAP)) {
      keys.push(`annual_forecast_${af.year}`);
    }
    for (let m = 1; m <= 12; m++) {
      keys.push(`monthly_forecast_${String(m).padStart(2, '0')}`);
    }
    return keys;
  }

  // ============================================================
  // Annual V2 — Two-call architecture (mirrors Career V2)
  // ============================================================

  async generateAnnualV2Interpretation(
    calculationData: Record<string, unknown>,
    userId?: string,
    readingId?: string,
  ): Promise<AIGenerationResult> {
    if (this.providers.length === 0) {
      throw new Error('No AI providers configured');
    }

    const timeoutMs = parseInt(
      this.configService.get<string>('AI_CALL_TIMEOUT_MS') || '60000',
      10,
    );

    const { systemPrompt, userPromptCall1, userPromptCall2 } =
      this.buildAnnualV2Prompts(calculationData);

    let lastError: Error | undefined;

    for (const providerConfig of this.providers) {
      try {
        const call1Promise = this.callProviderWithTimeout(
          providerConfig, systemPrompt, userPromptCall1, timeoutMs,
        );
        const call2Promise = this.callProviderWithTimeout(
          providerConfig, systemPrompt, userPromptCall2, timeoutMs,
        );

        const startTime = Date.now();
        const [result1, result2] = await Promise.allSettled([call1Promise, call2Promise]);
        const latencyMs = Date.now() - startTime;

        const call1Success = result1.status === 'fulfilled';
        const call2Success = result2.status === 'fulfilled';

        if (!call1Success) {
          this.logger.warn(`Annual V2 Call 1 failed (${providerConfig.provider}): ${(result1 as PromiseRejectedResult).reason}`);
        }
        if (!call2Success) {
          this.logger.warn(`Annual V2 Call 2 failed (${providerConfig.provider}): ${(result2 as PromiseRejectedResult).reason}`);
        }

        if (!call1Success && !call2Success) {
          lastError = new Error(`Provider ${providerConfig.provider}: both annual V2 calls failed`);
          continue;
        }

        let sections: Record<string, InterpretationSection> = {};
        let summary: InterpretationSection = { preview: '', full: '' };
        let totalInputTokens = 0;
        let totalOutputTokens = 0;

        if (call1Success) {
          const r1 = (result1 as PromiseFulfilledResult<{ content: string; inputTokens: number; outputTokens: number }>).value;
          totalInputTokens += r1.inputTokens;
          totalOutputTokens += r1.outputTokens;

          // Use parseAIResponse directly (generic JSON parser) — avoid parseLifetimeV2CallResponse
          // which falls back to LIFETIME_V2_PROMPTS keys (wrong for Annual V2)
          const parsed1 = this.parseAIResponse(r1.content, ReadingType.ANNUAL);
          // If Stage 1 failed, use brace-depth extraction with correct annual keys
          if (Object.keys(parsed1.sections).length === 0) {
            const extracted = this.extractCompletedSections(r1.content, ANNUAL_V2_PROMPTS.call1Sections, new Set<string>());
            Object.assign(parsed1.sections, extracted);
          }
          const { result: fixed1 } = this.autoFixAllSections(parsed1, calculationData);
          sections = { ...sections, ...fixed1.sections };
          if (fixed1.summary && (fixed1.summary.preview || fixed1.summary.full)) {
            summary = fixed1.summary;
          }

          this.logUsage(userId, readingId, providerConfig, {
            tokenUsage: {
              inputTokens: r1.inputTokens,
              outputTokens: r1.outputTokens,
            },
            latencyMs,
            isCacheHit: false,
          }, 'ANNUAL' as ReadingType).catch(() => {});
        }

        if (call2Success) {
          const r2 = (result2 as PromiseFulfilledResult<{ content: string; inputTokens: number; outputTokens: number }>).value;
          totalInputTokens += r2.inputTokens;
          totalOutputTokens += r2.outputTokens;

          const parsed2 = this.parseAnnualV2Call2Response(r2.content);
          const { result: fixed2 } = this.autoFixAllSections(parsed2, calculationData);
          sections = { ...sections, ...fixed2.sections };

          this.logUsage(userId, readingId, providerConfig, {
            tokenUsage: {
              inputTokens: r2.inputTokens,
              outputTokens: r2.outputTokens,
            },
            latencyMs,
            isCacheHit: false,
          }, 'ANNUAL' as ReadingType).catch(() => {});
        }

        // Merge with full annualEnhancedInsights as deterministic data
        // (not just the compact 'deterministic' sub-key — frontend needs full data for sub-header badges)
        const enhancedInsights = calculationData['annualEnhancedInsights'] as Record<string, unknown> | undefined;
        const deterministic = (enhancedInsights ? deepCamelCase(enhancedInsights) : {}) as Record<string, unknown>;

        const totalCost =
          this.priceOrZero(providerConfig.model, { inputTokens: totalInputTokens, outputTokens: totalOutputTokens });

        const interpretation: AIInterpretationResult & { deterministic: Record<string, unknown>; schemaVersion: string } = {
          sections,
          summary,
          deterministic,
          schemaVersion: 'v2',
        };

        this.logger.log(
          `Annual V2 generated via ${providerConfig.provider} in ${latencyMs}ms, ` +
          `${totalInputTokens}+${totalOutputTokens} tokens, $${totalCost.toFixed(4)}, ` +
          `call1=${call1Success ? 'ok' : 'FAIL'}, call2=${call2Success ? 'ok' : 'FAIL'}`,
        );

        return {
          interpretation,
          provider: providerConfig.provider,
          model: providerConfig.model,
          tokenUsage: {
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            totalTokens: totalInputTokens + totalOutputTokens,
            estimatedCostUsd: totalCost,
          },
          latencyMs,
          isCacheHit: false,
        };
      } catch (err) {
        // ⚠️ Our OWN refusals must NOT fail over to the next provider.
        //
        // `isRetryableError` already refuses to retry AI_BUSY / AI_SPEND_CAP —
        // but that governs the INNER retry loop only, and this outer loop caught
        // everything and tried the next provider anyway, undoing the same fix one
        // level up. One request then queued once PER provider (3 × the 15s
        // reading-pool timeout = 45s of queue occupancy applied exactly when the
        // pool is full), fired the cap's Sentry alert three times, and finally
        // threw a plain `Error('All AI providers failed…')` — so the typed 503
        // body was gone and no caller downstream could recognise it.
        if (isSelfRefusal(err)) throw err;
        lastError = err instanceof Error ? err : new Error(String(err));
        this.logger.warn(
          `Annual V2 provider ${providerConfig.provider} failed: ${lastError.message}. Trying next...`,
        );
      }
    }

    // All providers exhausted — fall back to V1
    this.logger.warn(`Annual V2 all providers failed (last: ${lastError?.message}) — falling back to V1`);
    return this.generateInterpretation(
      calculationData,
      ReadingType.ANNUAL,
      userId,
      readingId,
    );
  }

  streamAnnualV2(
    calculationData: Record<string, unknown>,
    readingId: string,
    /**
     * Ob1 #12 — REQUIRED. A streamed reading used to log `userIdHash: null`,
     * so the most expensive generation in the app could be attributed to no
     * account. An optional parameter would let the next caller reintroduce
     * that silently; a required one makes it a compile error.
     */
    userId: string | null,
    targetYear?: number,
  ): Observable<MessageEvent> {
    return new Observable((subscriber: Subscriber<MessageEvent>) => {
      const externalControllers = new Set<AbortController>();
      this._executeStreamAnnualV2(calculationData, readingId, userId, subscriber, targetYear, externalControllers)
        .catch((err) => {
          const message = err instanceof Error ? err.message : 'Stream failed';
          subscriber.next({
            data: JSON.stringify({ message }),
            type: 'error',
          } as MessageEvent);
          subscriber.complete();
        });
      return () => {
        for (const c of externalControllers) {
          try { c.abort(); } catch { /* noop */ }
        }
      };
    });
  }

  private async _executeStreamAnnualV2(
    calculationData: Record<string, unknown>,
    readingId: string,
    userId: string | null,
    subscriber: Subscriber<MessageEvent>,
    targetYear?: number,
    externalControllers?: Set<AbortController>,
  ) {
    // Build expected Call 2 keys (12 monthly forecasts)
    const call2ExpectedKeys: string[] = [];
    for (let m = 1; m <= 12; m++) {
      call2ExpectedKeys.push(`monthly_${String(m).padStart(2, '0')}`);
    }

    await this._executeStreamV2Common({
      calculationData,
      readingId,
      userId,
      subscriber,
      readingType: ReadingType.ANNUAL,
      promptsBuilder: () => this.buildAnnualV2Prompts(calculationData),
      call1SectionKeys: ANNUAL_V2_PROMPTS.call1Sections as string[],
      call2ExpectedKeysProvider: () => call2ExpectedKeys,
      enhancedInsightsKey: 'annualEnhancedInsights',
      // Annual uses its own Call 2 parser
      call2Parser: (content: string) => this.parseAnnualV2Call2Response(content),
      // Annual stores deepCamelCase of FULL enhanced insights as deterministic
      deterministicBuilder: (calc) => {
        const ei = calc['annualEnhancedInsights'] as Record<string, unknown> | undefined;
        return (ei ? deepCamelCase(ei) : {}) as Record<string, unknown>;
      },
      // Annual section emits don't include score
      includeScore: false,
      // Annual cache key includes targetYear
      cacheTargetYear: targetYear,
      externalControllers,
    });
  }

  private buildAnnualV2Prompts(
    calculationData: Record<string, unknown>,
  ): { systemPrompt: string; userPromptCall1: string; userPromptCall2: string } {
    const systemPrompt = BASE_SYSTEM_PROMPT + '\n\n' + ANNUAL_V2_PROMPTS.systemAddition;

    let call1Template = ANNUAL_V2_PROMPTS.userTemplateCall1;
    let call2Template = ANNUAL_V2_PROMPTS.userTemplateCall2;

    // Apply standard interpolation
    call1Template = this.interpolateTemplate(call1Template, calculationData, ReadingType.ANNUAL);
    call2Template = this.interpolateTemplate(call2Template, calculationData, ReadingType.ANNUAL);

    // Interpolate annual-specific placeholders
    call1Template = this.interpolateAnnualV2Fields(call1Template, calculationData);
    call2Template = this.interpolateAnnualV2Fields(call2Template, calculationData);

    const userPromptCall1 = call1Template + '\n\n' + ANNUAL_V2_PROMPTS.outputFormatCall1;
    const userPromptCall2 = call2Template + '\n\n' + ANNUAL_V2_PROMPTS.outputFormatCall2;

    return { systemPrompt, userPromptCall1, userPromptCall2 };
  }

  /**
   * Interpolate Annual V2-specific placeholders into templates.
   * Formats annualEnhancedInsights data as anchor text for AI consumption.
   */
  private interpolateAnnualV2Fields(
    template: string,
    data: Record<string, unknown>,
  ): string {
    let result = template;
    // 時辰未知 (Phase 2c): prepend the suppression directive. The engine already
    // omits the 子女宮 (時柱) pillar-impact row (Phase 2b); this forbids the AI
    // narrating it + flags 用神. Gated on hourKnown===false → hour-known byte-identical.
    if (data['hourKnown'] === false) {
      result = `${this.buildHourUnknownSuppressionBlock(data, {
        readingLabel: '流年運勢解讀',
        extraLines: [
          '子女宮（時柱）流年互動因缺時辰不予論斷；在家庭／六親段落以一句「子女宮分析需要出生時辰」說明即可。',
          '流年與年、月、日三柱及大運的互動不受影響，仍須完整分析。',
        ],
      })}\n${result}`;
    }
    const insights = data['annualEnhancedInsights'] as Record<string, unknown> | undefined;
    if (!insights) {
      // Clear all annual placeholders
      result = result.replace(/\{\{flowYearHarmony\}\}/g, '（預分析數據未提供）');
      result = result.replace(/\{\{annualTaiSui\}\}/g, '（預分析數據未提供）');
      result = result.replace(/\{\{dayunContext\}\}/g, '（預分析數據未提供）');
      result = result.replace(/\{\{annualPillarImpacts\}\}/g, '（預分析數據未提供）');
      result = result.replace(/\{\{annualLuYangRen\}\}/g, '（預分析數據未提供）');
      result = result.replace(/\{\{annualCareerAnchors\}\}/g, '（預分析數據未提供）');
      result = result.replace(/\{\{annualFinanceAnchors\}\}/g, '（預分析數據未提供）');
      result = result.replace(/\{\{annualRelationshipAnchors\}\}/g, '（預分析數據未提供）');
      result = result.replace(/\{\{annualSpousePalace\}\}/g, '（預分析數據未提供）');
      result = result.replace(/\{\{annualMarriageStar\}\}/g, '（預分析數據未提供）');
      result = result.replace(/\{\{annualSealStar\}\}/g, '（預分析數據未提供）');
      result = result.replace(/\{\{annualHealthAnchors\}\}/g, '（預分析數據未提供）');
      result = result.replace(/\{\{annualContextBridge\}\}/g, '（預分析數據未提供）');
      result = result.replace(/\{\{annualMonthlyForecasts\}\}/g, '（預分析數據未提供）');
      return result;
    }

    // Read from full enhanced insights, NOT just the deterministic subset.
    // The deterministic sub-object is for frontend rendering only; AI needs all annual data.
    const det = insights as Record<string, unknown>;

    // {{flowYearHarmony}}
    const fyh = det['flowYearHarmony'] || det['flow_year_harmony'];
    if (fyh && typeof fyh === 'object') {
      const h = fyh as Record<string, unknown>;
      result = result.replace(/\{\{flowYearHarmony\}\}/g,
        `${h['flowYearLabel'] || ''}干支關係：${h['pattern'] || ''}（${h['description'] || ''}）`);
    } else {
      result = result.replace(/\{\{flowYearHarmony\}\}/g, '（無數據）');
    }

    // {{annualTaiSui}}
    const taiSui = det['taiSui'] || det['tai_sui'];
    if (taiSui && typeof taiSui === 'object') {
      const ts = taiSui as Record<string, unknown>;
      const pillarResults = (ts['pillarResults'] || []) as Array<Record<string, unknown>>;
      const lines: string[] = [];
      lines.push(`太歲總結：${ts['summary'] || '（無）'}`);
      for (const pr of pillarResults) {
        const types = (pr['types'] as string[]) || [];
        if (types.length > 0) {
          const roleLabel = pr['isActuallyFavorable'] ? '⚠️ 沖去忌神反而有利' : '不利影響';
          lines.push(`${pr['pillar']}柱(${pr['affectedPalace']}) ${pr['branch']}：${types.join('、')}，此支為${pr['branchRole']}，${roleLabel}`);
        }
      }
      result = result.replace(/\{\{annualTaiSui\}\}/g, lines.join('\n'));
    } else {
      result = result.replace(/\{\{annualTaiSui\}\}/g, '今年未犯太歲');
    }

    // {{dayunContext}}
    const dayun = det['dayunContext'] || det['dayun_context'];
    if (dayun && typeof dayun === 'object') {
      const d = dayun as Record<string, unknown>;
      const lines: string[] = [];
      if (d['available']) {
        lines.push(`目前大運：${d['stem']}${d['branch']}（${d['tenGod']}），${d['startYear']}-${d['endYear']}年`);
        lines.push(`大運角色：${d['role']}，對命主${d['favorability']}`);
        lines.push(`「流年為君，大運為臣 — 流年運勢以當年干支為主，大運提供背景影響。如需深入了解您的大運走勢，請參考八字終身運分析。」`);
      } else {
        lines.push('目前尚無大運（年紀尚輕），流年分析以命盤本身為主。');
      }
      result = result.replace(/\{\{dayunContext\}\}/g, lines.join('\n'));
    } else {
      result = result.replace(/\{\{dayunContext\}\}/g, '（大運數據未提供）');
    }

    // {{annualPillarImpacts}}
    const pillarImpacts = det['pillarImpacts'] || det['pillar_impacts'];
    if (Array.isArray(pillarImpacts)) {
      const lines: string[] = [];
      for (const pi of pillarImpacts) {
        const p = pi as Record<string, unknown>;
        const interactions = (p['interactions'] as Array<Record<string, unknown>>) || [];
        if (interactions.length > 0) {
          const interStr = interactions.map(i => `${i['type']}（${i['detail']}）`).join('、');
          lines.push(`${p['pillar']}柱(${p['palace']})${p['natalStem']}${p['natalBranch']}：${interStr}`);
        } else {
          lines.push(`${p['pillar']}柱(${p['palace']})${p['natalStem']}${p['natalBranch']}：無特殊交互`);
        }
      }
      result = result.replace(/\{\{annualPillarImpacts\}\}/g, lines.join('\n'));
    } else {
      result = result.replace(/\{\{annualPillarImpacts\}\}/g, '（無數據）');
    }

    // {{annualLuYangRen}}
    const luYangRen = det['luYangRen'] || det['lu_yangren'];
    if (luYangRen && typeof luYangRen === 'object') {
      const ly = luYangRen as Record<string, unknown>;
      const luShen = ly['luShen'] as Record<string, unknown> | undefined;
      const yangRen = ly['yangRen'] as Record<string, unknown> | undefined;
      const lines: string[] = [];
      if (luShen?.['active']) {
        lines.push(`祿神：流年見祿，${luShen['favorable'] ? '有利（增加收入/支持）' : '不利（身強忌祿）'}`);
        const warnings = (luShen['warnings'] as string[]) || [];
        if (warnings.length > 0) lines.push(`  注意：${warnings.join('、')}`);
      } else {
        lines.push('祿神：今年未見祿');
      }
      if (yangRen?.['active']) {
        lines.push(`羊刃：流年見羊刃，${yangRen['favorable'] ? '有利（身弱得助）' : `不利（危險等級：${yangRen['dangerLevel']}）`}`);
        const warnings = (yangRen['warnings'] as string[]) || [];
        if (warnings.length > 0) lines.push(`  ⚠️ ${warnings.join('、')}`);
      } else {
        lines.push('羊刃：今年未見羊刃');
      }
      result = result.replace(/\{\{annualLuYangRen\}\}/g, lines.join('\n'));
    } else {
      result = result.replace(/\{\{annualLuYangRen\}\}/g, '（無數據）');
    }

    // {{annualCareerAnchors}}
    const career = det['career'] || det['annual_career'];
    if (career && typeof career === 'object') {
      const c = career as Record<string, unknown>;
      const lines: string[] = [];
      lines.push(`流年十神：${c['flowYearTenGod']}（角色：${c['tenGodRole']}）`);
      const monthInter = (c['monthBranchInteractions'] as string[]) || [];
      if (monthInter.length > 0) lines.push(`事業宮互動：${monthInter.join('、')}`);
      const signals = (c['signals'] as Array<Record<string, unknown>>) || [];
      for (const s of signals) {
        lines.push(`${s['type']}（${s['impact']}）：${s['detail']}`);
      }
      result = result.replace(/\{\{annualCareerAnchors\}\}/g, lines.join('\n'));
    } else {
      result = result.replace(/\{\{annualCareerAnchors\}\}/g, '（無數據）');
    }

    // {{annualFinanceAnchors}}
    const finance = det['finance'] || det['annual_finance'];
    if (finance && typeof finance === 'object') {
      const f = finance as Record<string, unknown>;
      const lines: string[] = [];
      lines.push(`財星出現：${f['wealthPresent'] ? '是' : '否'}（${f['wealthType'] || '無'}）`);
      if (f['caikuFengChong']) {
        const ck = f['caikuFengChong'] as Record<string, unknown>;
        lines.push(`財庫逢沖：${ck['active'] ? `${ck['treasury']}被沖 — ${ck['interpretation']}` : '未觸發'}`);
      }
      const signals = (f['signals'] as Array<Record<string, unknown>>) || [];
      for (const s of signals) {
        lines.push(`${s['type']}（${s['impact']}）：${s['detail']}`);
      }
      result = result.replace(/\{\{annualFinanceAnchors\}\}/g, lines.join('\n'));
    } else {
      result = result.replace(/\{\{annualFinanceAnchors\}\}/g, '（無數據）');
    }

    // {{annualRelationshipAnchors}}
    const relationships = det['relationships'] || det['annual_relationships'];
    if (relationships && typeof relationships === 'object') {
      const r = relationships as Record<string, unknown>;
      const palaceRel = (r['palaceRelationships'] || r['palace_relationships']) as Record<string, Record<string, unknown>> | undefined;
      const lines: string[] = [];
      if (palaceRel && typeof palaceRel === 'object') {
        for (const [, palace] of Object.entries(palaceRel)) {
          const interactions = (palace['interactions'] as Array<Record<string, unknown>>) || [];
          if (interactions.length > 0) {
            const interStr = interactions.map(i => `${i['type']}(${i['detail'] || ''})`).join('、');
            lines.push(`${palace['palace'] || ''}(${palace['status'] || ''})：${interStr}`);
          }
        }
      }
      result = result.replace(/\{\{annualRelationshipAnchors\}\}/g,
        lines.length > 0 ? lines.join('\n') : '各宮位無特殊人際互動');
    } else {
      result = result.replace(/\{\{annualRelationshipAnchors\}\}/g, '（無數據）');
    }

    // {{annualSpousePalace}}
    const spouse = det['spousePalace'] || det['spouse_palace'];
    if (spouse && typeof spouse === 'object') {
      const sp = spouse as Record<string, unknown>;
      const signals = (sp['signals'] as Array<Record<string, unknown>>) || [];
      const lines: string[] = [];
      if (sp['tianDiYuanYang']) {
        lines.push('⚠️ 天地鴛鴦合（流年干合日干 + 流年支合日支）— 極強婚姻信號');
      }
      for (const s of signals) {
        lines.push(`${s['type']}：${s['detail']}`);
      }
      result = result.replace(/\{\{annualSpousePalace\}\}/g,
        lines.length > 0 ? lines.join('\n') : '夫妻宮今年無特殊變化');
    } else {
      result = result.replace(/\{\{annualSpousePalace\}\}/g, '（無數據）');
    }

    // {{annualMarriageStar}}
    const marriage = det['marriageStar'] || det['marriage_star'];
    if (marriage && typeof marriage === 'object') {
      const m = marriage as Record<string, unknown>;
      const tracks = (m['tracks'] as Array<Record<string, unknown>>) || [];
      const lines: string[] = [];
      const ROMANCE_LEVEL_ZH: Record<string, string> = {
        very_strong: '極旺', strong: '偏強', moderate: '中等', quiet: '平靜',
      };
      const romanceLevelRaw = (m['romanceLevel'] as string) || 'quiet';
      lines.push(`姻緣活躍度：${ROMANCE_LEVEL_ZH[romanceLevelRaw] || '中等'}`);
      for (const t of tracks) {
        if (t['active']) {
          const trackLabel = t['trackType'] === 'celebration' ? `${t['track']}（喜慶星）` : t['track'];
          lines.push(`${trackLabel}：${t['detail']}`);
        }
      }
      result = result.replace(/\{\{annualMarriageStar\}\}/g,
        lines.length > 0 ? lines.join('\n') : '今年姻緣平靜');
    } else {
      result = result.replace(/\{\{annualMarriageStar\}\}/g, '（無數據）');
    }

    // {{annualSealStar}}
    const seal = det['sealStar'] || det['seal_star'];
    if (seal && typeof seal === 'object') {
      const s = seal as Record<string, unknown>;
      const lines: string[] = [];
      if (s['isSealYear']) {
        lines.push(`印星出現：${s['flowYearTenGod']}（角色：${s['sealRole']}）`);
        const sealSignals = (s['signals'] as Array<Record<string, unknown>>) || [];
        for (const sig of sealSignals) {
          lines.push(`${sig['type']}：${sig['detail']}`);
        }
      } else {
        lines.push('今年流年未見印星');
      }
      result = result.replace(/\{\{annualSealStar\}\}/g, lines.join('\n'));
    } else {
      result = result.replace(/\{\{annualSealStar\}\}/g, '（無數據）');
    }

    // {{annualHealthAnchors}}
    const healthData = det['health'] || det['annual_health'];
    if (healthData && typeof healthData === 'object') {
      const h = healthData as Record<string, unknown>;
      const lines: string[] = [];
      // Vitality (十二長生)
      const healthVitality = h['healthVitality'] as Record<string, unknown> | undefined;
      const lifeStage = h['lifeStage'] as string | undefined;
      if (lifeStage && healthVitality) {
        lines.push(`十二長生位：${lifeStage}（${healthVitality['label']}）`);
      }
      // Organ risk warnings (riskOrgans — flow year)
      const riskOrgans = (h['riskOrgans'] as Array<Record<string, unknown>>) || [];
      for (const w of riskOrgans) {
        lines.push(`【流年健康風險】${w['reason']}：${w['element']}行（${w['organs']}）— ${w['symptoms']}`);
      }
      // Element excess/deficiency warnings (natal constitution)
      const elementWarnings = (h['elementWarnings'] as Array<Record<string, unknown>>) || [];
      for (const ew of elementWarnings) {
        const sourceLabel = ew['source'] === 'natal' ? '【先天體質】' : '【流年風險】';
        lines.push(`${sourceLabel} ${ew['element']}${ew['condition']}：${ew['detail']}`);
      }
      // Yang Ren danger
      if (h['yangrenDanger']) {
        lines.push('⚠️ 流年見羊刃 — 注意血光之災/手術/意外');
      }
      // Stem body parts
      const stemBodyParts = h['stemBodyParts'] as string | undefined;
      if (stemBodyParts) {
        lines.push(`流年天干對應身體部位：${stemBodyParts}`);
      }
      result = result.replace(/\{\{annualHealthAnchors\}\}/g,
        lines.length > 0 ? lines.join('\n') : '健康方面無特殊警示');
    } else {
      result = result.replace(/\{\{annualHealthAnchors\}\}/g, '（無數據）');
    }

    // {{annualIndirectEffects}} — cross-section indirect effect chains
    const indirect = det['indirectEffects'] || det['indirect_effects'];
    if (indirect && typeof indirect === 'object') {
      const ie = indirect as Record<string, Array<Record<string, unknown>>>;
      const indirectLines: string[] = [];
      const sectionCN: Record<string, string> = {
        health: '健康', career: '事業', finance: '財運', relationships: '人際',
      };
      for (const [section, effects] of Object.entries(ie)) {
        for (const e of (effects || [])) {
          indirectLines.push(`[間接效應→${sectionCN[section] || section}] ${e['type']}（${e['impact']}）：${e['detail']}`);
        }
      }
      result = result.replace(/\{\{annualIndirectEffects\}\}/g,
        indirectLines.length > 0 ? indirectLines.join('\n') : '無間接效應');
    } else {
      result = result.replace(/\{\{annualIndirectEffects\}\}/g, '無間接效應');
    }

    // {{annualContextBridge}} — Call 2 summary of Call 1 findings
    const contextLines: string[] = [];
    if (taiSui && typeof taiSui === 'object') {
      const ts = taiSui as Record<string, unknown>;
      contextLines.push(`太歲：${ts['summary']}`);
    }
    if (fyh && typeof fyh === 'object') {
      const h = fyh as Record<string, unknown>;
      contextLines.push(`流年干支：${h['pattern']}（${h['description']}）`);
    }
    if (career && typeof career === 'object') {
      const c = career as Record<string, unknown>;
      contextLines.push(`流年十神：${c['flowYearTenGod']}（${c['tenGodRole']}）`);
    }
    if (dayun && typeof dayun === 'object') {
      const dCtx = dayun as Record<string, unknown>;
      if (dCtx['available']) {
        const hiddenStems = (dCtx['hiddenStems'] as Array<Record<string, unknown>>) || [];
        const hiddenStr = hiddenStems.map(
          (h: Record<string, unknown>) => `${h['stem']}=${h['tenGod']}(${h['role']})`
        ).join('、');
        contextLines.push(
          `大運背景：${dCtx['stem']}${dCtx['branch']}（${dCtx['tenGod']}），${dCtx['favorability']}` +
          (hiddenStr ? `；藏干：${hiddenStr}` : '')
        );
      }
    }
    result = result.replace(/\{\{annualContextBridge\}\}/g,
      contextLines.length > 0 ? contextLines.join('\n') : '（核心摘要未提供）');

    // {{annualMonthlyForecasts}} — all 12 months' deterministic data
    const pillarCN: Record<string, string> = { year: '年', month: '月', day: '日', hour: '時' };
    const monthly = det['monthlyForecasts'] || det['monthly_forecasts'];
    if (Array.isArray(monthly)) {
      const lines: string[] = [];
      for (const m of monthly) {
        const mo = m as Record<string, unknown>;
        const monthNum = String(mo['monthIndex'] || mo['monthLabel'] || '').padStart(2, '0');
        const aspects = mo['aspects'] as Record<string, unknown> | undefined;
        const branchInter = (mo['branchInteractions'] as Array<Record<string, unknown>>) || [];
        const interStr = branchInter.length > 0
          ? branchInter.map(bi => `${bi['type']}(${pillarCN[bi['pillar'] as string] || bi['pillar']}柱)`).join('、')
          : '無特殊';
        const kongWang = mo['isKongWang'] ? '⚠️空亡' : '';
        const stemBase = mo['stemBase'] || '';
        const branchBase = mo['branchBase'] || '';
        const baseDetail = (stemBase || branchBase) ? `，基礎判定：地支=${branchBase}，天干=${stemBase}` : '';
        lines.push(`${monthNum}月（${mo['monthStem']}${mo['monthBranch']}）：十神=${mo['monthTenGod']}，吉凶=${mo['auspiciousness']}${baseDetail}，地支=${interStr} ${kongWang}`);
        if (aspects) {
          // Career aspect has tenGod + signals + monthPillarInteractions
          const careerAspect = (aspects['career'] as Record<string, unknown>) || {};
          const careerSignals = (careerAspect['signals'] as string[]) || [];
          const careerInteractions = (careerAspect['monthPillarInteractions'] as string[]) || [];
          const careerParts = [`${careerAspect['tenGod'] || ''}`];
          if (careerSignals.length > 0) careerParts.push(careerSignals.join('、'));
          if (careerInteractions.length > 0) careerParts.push(`月柱交互=${careerInteractions.join('、')}`);
          lines.push(`  事業：${careerParts.filter(Boolean).join('，') || '無特殊'}`);
          // Finance/romance/health only have signals array
          const financeAspect = (aspects['finance'] as Record<string, unknown>) || {};
          const financeSignals = (financeAspect['signals'] as string[]) || [];
          lines.push(`  財運：${financeSignals.join('、') || '無特殊'}`);
          const romanceAspect = (aspects['romance'] as Record<string, unknown>) || {};
          const romanceSignals = (romanceAspect['signals'] as string[]) || [];
          lines.push(`  感情：${romanceSignals.join('、') || '無特殊'}`);
          const healthAspect = (aspects['health'] as Record<string, unknown>) || {};
          const healthSignals = (healthAspect['signals'] as string[]) || [];
          lines.push(`  健康：${healthSignals.join('、') || '無特殊'}`);
        }
        // Phase 12c structured fields (六害 + 沖庫釋放). Empty/absent → omit
        // entire line (anti-hallucination: AI must not mention these unless
        // structured data is provided).
        const liuHai = (mo['liuHaiInteractions'] as Array<Record<string, unknown>>) || [];
        if (liuHai.length > 0) {
          const haiLines = liuHai.map(h => {
            const wuEn = h['wuEn'] ? '無恩' : '';
            const applied = h['applied'] ? '⚠️觸發' : '紀錄';
            return `${h['pair']}(${pillarCN[h['pillar'] as string] || h['pillar']}柱·${h['role']}${wuEn}·${applied})`;
          });
          lines.push(`  六害：${haiLines.join('、')}`);
        }
        const chongKu = mo['chongKuRelease'] as Record<string, unknown> | null | undefined;
        if (chongKu) {
          const released = (chongKu['releasedStems'] as Array<Record<string, unknown>>) || [];
          const releasedStr = released.map(s => `${s['stem']}=${s['role']}`).join('+');
          lines.push(`  沖庫釋放：${pillarCN[chongKu['natalPillar'] as string]}柱(${chongKu['natalBranch']})→${releasedStr}，net=${chongKu['netRoleScore']}，${chongKu['action']}`);
        }
      }
      result = result.replace(/\{\{annualMonthlyForecasts\}\}/g, lines.join('\n'));
    } else {
      result = result.replace(/\{\{annualMonthlyForecasts\}\}/g, '（月度預分析數據未提供）');
    }

    return result;
  }

  /**
   * Extract completed JSON sections from a streaming buffer using brace-depth tracking.
   * Handles escaped characters and string contexts properly.
   *
   * For each known section key, scans the buffer for `"KEY":` followed by `{`,
   * then tracks brace depth. When depth returns to 0, the section object is complete.
   */
  private extractCompletedSections(
    buffer: string,
    expectedKeys: readonly string[],
    alreadyExtracted: Set<string>,
  ): Record<string, InterpretationSection> {
    const result: Record<string, InterpretationSection> = {};

    for (const key of expectedKeys) {
      if (alreadyExtracted.has(key)) continue;

      // Find the key's object start: "key": {
      const keyPattern = `"${key}"`;
      const keyIdx = buffer.indexOf(keyPattern);
      if (keyIdx === -1) continue;

      // Find the opening brace after the key
      let i = keyIdx + keyPattern.length;
      // Skip whitespace and colon
      while (i < buffer.length && (buffer[i] === ' ' || buffer[i] === ':' || buffer[i] === '\n' || buffer[i] === '\r' || buffer[i] === '\t')) {
        i++;
      }
      if (i >= buffer.length || buffer[i] !== '{') continue;

      // Track brace depth with string awareness
      const startBrace = i;
      let depth = 0;
      let inString = false;
      let escaped = false;

      for (let j = startBrace; j < buffer.length; j++) {
        const ch = buffer[j];

        if (escaped) {
          escaped = false;
          continue;
        }

        if (ch === '\\') {
          escaped = true;
          continue;
        }

        if (ch === '"') {
          inString = !inString;
          continue;
        }

        if (!inString) {
          if (ch === '{') depth++;
          else if (ch === '}') {
            depth--;
            if (depth === 0) {
              // Complete section object found
              const sectionJson = buffer.substring(startBrace, j + 1);
              try {
                const parsed = JSON.parse(sectionJson);
                // Accept sections with only 'full' (no 'preview'). Annual V2 monthly sections
                // are full-only by design. For Career/Lifetime, if AI omits preview, an empty
                // string fallback is used — free-tier users see nothing (correct paywall behavior).
                // Accepting full-only is better than silently dropping the entire section.
                if (parsed.full !== undefined) {
                  result[key] = {
                    preview: parsed.preview ?? '',
                    full: parsed.full ?? parsed.preview ?? '',
                    score: typeof parsed.score === 'number' ? parsed.score : undefined,
                  };
                  alreadyExtracted.add(key);
                }
              } catch {
                // JSON not valid yet — possibly truncated string content
                // Skip this key for now, will retry next chunk
              }
              break;
            }
          }
        }
      }
    }

    return result;
  }

  /**
   * Build system + user prompts for both V2 calls.
   * Context bridge for Call 2 is assembled from deterministic pre-analysis data.
   */
  private buildLifetimeV2Prompts(
    calculationData: Record<string, unknown>,
  ): { systemPrompt: string; userPromptCall1: string; userPromptCall2: string } {
    const basePrompt = buildLifetimeSystemPrompt();
    const systemPrompt = basePrompt + '\n\n' + LIFETIME_V2_PROMPTS.systemAddition + '\n' + GUIDE_STYLE_RULES;

    // Interpolate shared placeholders for both calls
    let call1Template = LIFETIME_V2_PROMPTS.userTemplateCall1;
    let call2Template = LIFETIME_V2_PROMPTS.userTemplateCall2;

    // Apply standard interpolation (reuses existing logic)
    call1Template = this.interpolateTemplate(call1Template, calculationData, ReadingType.LIFETIME);
    call2Template = this.interpolateTemplate(call2Template, calculationData, ReadingType.LIFETIME);

    // Interpolate V2-specific placeholders
    call1Template = this.interpolateLifetimeV2Fields(call1Template, calculationData);
    call2Template = this.interpolateLifetimeV2Fields(call2Template, calculationData);

    // Build deterministic context bridge for Call 2
    call2Template = this.interpolateContextBridge(call2Template, calculationData);

    // Interpolate enriched luck periods for Call 2
    call2Template = this.interpolateEnrichedLuckPeriods(call2Template, calculationData);

    // Append output format instructions with score field (guide style always active)
    const outputFormatCall1 = LIFETIME_V2_PROMPTS.outputFormatCall1.replace(
      /{ "preview"/g,
      '{ "score": <1-5的數字，支持0.5如3.5>, "preview"',
    );
    const outputFormatCall2 = LIFETIME_V2_PROMPTS.outputFormatCall2.replace(
      /{ "preview"/g,
      '{ "score": <1-5的數字，支持0.5如3.5>, "preview"',
    );
    const userPromptCall1 = call1Template + '\n\n' + outputFormatCall1;
    const userPromptCall2 = call2Template + '\n\n' + outputFormatCall2;

    return { systemPrompt, userPromptCall1, userPromptCall2 };
  }

  /**
   * Build system + user prompts for both Career V2 calls.
   * Interpolates career-specific pre-analysis data into templates.
   */
  private buildCareerV2Prompts(
    calculationData: Record<string, unknown>,
  ): { systemPrompt: string; userPromptCall1: string; userPromptCall2: string } {
    const basePrompt = buildCareerSystemPrompt();
    const systemPrompt = basePrompt + '\n\n' + CAREER_V2_PROMPTS.systemAddition + '\n' + CAREER_V2_STYLE_RULES;

    // Interpolate shared placeholders for both calls
    let call1Template = CAREER_V2_PROMPTS.userTemplateCall1;
    let call2Template = CAREER_V2_PROMPTS.userTemplateCall2;

    // Apply standard interpolation (reuses existing logic)
    call1Template = this.interpolateTemplate(call1Template, calculationData, ReadingType.CAREER);
    call2Template = this.interpolateTemplate(call2Template, calculationData, ReadingType.CAREER);

    // Interpolate career-specific placeholders
    call1Template = this.interpolateCareerV2Fields(call1Template, calculationData);
    call2Template = this.interpolateCareerV2Fields(call2Template, calculationData);

    // Append output format instructions with score field
    const outputFormatCall1 = CAREER_V2_PROMPTS.outputFormatCall1.replace(
      /{ "preview"/g,
      '{ "score": <1-5的數字，支持0.5如3.5>, "preview"',
    );

    // Call 2 output format needs dynamic year substitution
    let outputFormatCall2 = CAREER_V2_PROMPTS.outputFormatCall2;
    const enhancedInsights = calculationData['careerEnhancedInsights'] as Record<string, unknown> | undefined;
    const rawDet = (enhancedInsights?.['deterministic'] || {}) as Record<string, unknown>;
    const annualForecasts = (rawDet['annual_forecasts'] || rawDet['annualForecasts'] || []) as Array<{ year: number }>;
    if (annualForecasts.length > 0) {
      const years = annualForecasts.map(af => af.year);
      for (let i = 0; i < Math.min(CAREER_V2_ANNUAL_FORECAST_CAP, years.length); i++) {
        outputFormatCall2 = outputFormatCall2.replace(
          new RegExp(`YYYY${i + 1}`, 'g'),
          String(years[i]),
        );
      }
    }
    // Strip any unreplaced YYYY tokens (edge case: fewer than CAREER_V2_ANNUAL_FORECAST_CAP annual forecasts)
    outputFormatCall2 = outputFormatCall2.replace(/\n[^\n]*YYYY\d[^\n]*/g, '');
    outputFormatCall2 = outputFormatCall2.replace(
      /{ "preview"/g,
      '{ "score": <1-5的數字，支持0.5如3.5>, "preview"',
    );

    const userPromptCall1 = call1Template + '\n\n' + outputFormatCall1;
    const userPromptCall2 = call2Template + '\n\n' + outputFormatCall2;

    return { systemPrompt, userPromptCall1, userPromptCall2 };
  }

  /**
   * Interpolate Career V2-specific placeholders into templates.
   */
  private interpolateCareerV2Fields(
    template: string,
    data: Record<string, unknown>,
  ): string {
    let result = template;
    // 時辰未知 (Phase 2c): prepend the suppression directive. 五行比重／十神比重 are
    // 3-pillar estimates (Phase 2a drops the blank hour's mass) → flag as 僅供參考;
    // 晚年事業／部屬／時上格局 not judged. Gated → hour-known byte-identical.
    if (data['hourKnown'] === false) {
      result = `${this.buildHourUnknownSuppressionBlock(data, {
        readingLabel: '事業詳批',
        extraLines: [
          '五行比重／十神比重為三柱估算，請於相關段落註明「就現有三柱，僅供參考」。',
          '晚年事業、部屬運、時上格局（時上偏財／時上一位貴／日祿歸時）因缺時辰不予論斷。',
        ],
      })}\n${result}`;
    }
    const enhanced = data['careerEnhancedInsights'] as Record<string, unknown> | undefined;
    // Read from full enhanced insights (camelCase keys), NOT just the deterministic subset.
    // The deterministic sub-object is for frontend rendering only; AI needs all career data.
    const det = (enhanced || {}) as Record<string, unknown>;

    // Career pre-analysis (Call 1)
    if (result.includes('{{careerPreAnalysis}}')) {
      const lines: string[] = [];

      // DM Strength — prominent anchor (prevents AI self-diagnosis)
      const preAnalysis = data['preAnalysis'] as Record<string, unknown> | undefined;
      const strengthV2Data = preAnalysis?.['strengthV2'] as Record<string, unknown> | undefined;
      if (strengthV2Data) {
        const cls = STRENGTH_V2_ZH[(strengthV2Data['classification'] as string) || ''] || '';
        const sc = strengthV2Data['score'] || 0;
        lines.push(`⚠️ 日主強弱分類（以此為準，不可自行判斷）：${cls}（${sc}/100）`);
      }

      // Pattern & scores
      lines.push(`⚠️ 格局（以此為準）：${det['pattern'] || '（未提供）'}`);
      lines.push(`格局類型：${det['pattern_type'] || det['patternType'] || '標準格'}`);

      const rep = det['reputation_score'] || det['reputationScore'];
      if (rep && typeof rep === 'object') {
        const r = rep as Record<string, unknown>;
        lines.push(`名聲地位評分：${r['score']}分（等級：${r['level']}）`);
      }

      const wea = det['wealth_score'] || det['wealthScore'];
      if (wea && typeof wea === 'object') {
        const w = wea as Record<string, unknown>;
        lines.push(`財富格局評分：${w['score']}分（等級：${w['tier']}）`);
      }

      // Suitable positions
      const positions = (det['suitable_positions'] || det['suitablePositions'] || []) as Array<Record<string, unknown>>;
      if (positions.length > 0) {
        lines.push('\n適合職位：');
        for (const p of positions) {
          lines.push(`- ${p['pattern']}（${p['source']}）：${(p['positions'] as string[] || []).join('、')}`);
        }
      }

      // Company type
      const company = (det['company_type_fit'] || det['companyTypeFit']) as Record<string, unknown> | undefined;
      if (company) {
        lines.push(`\n公司類型適配：${company['label']}（${company['description']}）`);
      }

      // Entrepreneurship
      const entre = (det['entrepreneurship_fit'] || det['entrepreneurshipFit']) as Record<string, unknown> | undefined;
      if (entre) {
        lines.push(`\n創業適合度：${entre['score']}分（類型：${entre['type']}）`);
        lines.push(`原因：${(entre['reasons'] as string[] || []).join('；')}`);
      }

      // Partnership
      const partner = (det['partnership_fit'] || det['partnershipFit']) as Record<string, unknown> | undefined;
      if (partner) {
        lines.push(`\n合夥適合度：${partner['score']}分（${partner['suitable'] ? '適合' : '不適合'}）`);
        lines.push(`原因：${(partner['reasons'] as string[] || []).join('；')}`);
      }

      // Career allies
      const allies = (det['career_allies'] || det['careerAllies']) as Record<string, unknown> | undefined;
      if (allies) {
        const nobles = (allies['nobles'] || []) as Array<Record<string, unknown>>;
        if (nobles.length > 0) {
          lines.push('\n貴人：');
          for (const n of nobles) {
            lines.push(`- ${n['name']}（${n['branch']}${n['zodiac'] ? ' ' + n['zodiac'] : ''}）`);
          }
        }
        const antags = (allies['antagonists'] || []) as Array<Record<string, unknown>>;
        if (antags.length > 0) {
          lines.push('小人：');
          for (const a of antags) {
            lines.push(`- ${a['label']}：${a['description']}`);
          }
        }
        const allyList = (allies['allies'] || []) as Array<Record<string, unknown>>;
        if (allyList.length > 0) {
          lines.push(`三合/六合貴人生肖：${allyList.map(al => al['zodiac'] || al['branch']).join('、')}`);
        }
        const enemyList = (allies['enemies'] || []) as Array<Record<string, unknown>>;
        if (enemyList.length > 0) {
          lines.push(`六沖/刑/害 不合生肖：${enemyList.map(e => e['zodiac'] || e['branch']).join('、')}`);
        }
        // Career-specific shensha (將星, 太極貴人, etc.)
        const careerShensha = (allies['career_shensha'] || allies['careerShensha'] || []) as Array<Record<string, unknown>>;
        if (careerShensha.length > 0) {
          lines.push('事業貴星：');
          for (const cs of careerShensha) {
            lines.push(`- ${cs['name']}（${cs['branch']}${cs['zodiac'] ? ' ' + cs['zodiac'] : ''}）`);
          }
        }
        // Mobility bringers (驛馬 sources)
        const mobilityBringers = (allies['mobility_bringers'] || allies['mobilityBringers'] || []) as Array<Record<string, unknown>>;
        if (mobilityBringers.length > 0) {
          const uniqueZodiacs = [...new Set(mobilityBringers.map(mb => (mb['zodiac'] || mb['branch']) as string))];
          lines.push(`驛馬來源生肖：${uniqueZodiacs.join('、')}`);
        }
      }

      // Industries (Python returns Array<{element, anchor, category, industries: string[]}>)
      const favInd = (det['favorable_industries'] || det['favorableIndustries'] || []) as Array<Record<string, unknown>>;
      if (favInd.length > 0) {
        lines.push('\n有利行業：');
        for (const cat of favInd) {
          const indList = (cat['industries'] as string[] || []).join('、');
          lines.push(`- ${cat['element']}（${cat['category']}）：${indList}`);
        }
      }
      const unfavInd = (det['unfavorable_industries'] || det['unfavorableIndustries'] || []) as Array<Record<string, unknown>>;
      if (unfavInd.length > 0) {
        lines.push('不利行業：');
        for (const cat of unfavInd) {
          const indList = (cat['industries'] as string[] || []).join('、');
          lines.push(`- ${cat['element']}（${cat['category']}）：${indList}`);
        }
      }

      // Five Qi States
      const fiveQi = (det['five_qi_states'] || det['fiveQiStates']) as Record<string, string> | undefined;
      if (fiveQi) {
        lines.push(`\n旺相休囚死：${Object.entries(fiveQi).map(([e, s]) => `${e}=${s}`).join('、')}`);
      }

      // Weighted Five Elements (career-specific, with seasonal multipliers)
      const weightedElem = det['weightedElements'] as Record<string, Record<string, unknown>> | undefined;
      if (weightedElem) {
        const elemLines = Object.entries(weightedElem)
          .map(([elem, info]) => `${elem}=${(info as Record<string, unknown>)['percentage']}%（${(info as Record<string, unknown>)['level']}）`)
          .join('、');
        lines.push(`\n加權五行比重（含季節調整）：${elemLines}`);
      }

      result = result.replace(/\{\{careerPreAnalysis\}\}/g, lines.join('\n'));
    }

    // Call 1 Anchors: suitable_positions (numbered fact lines AI must weave into narrative)
    if (result.includes('{{anchors_suitable_positions}}')) {
      const positions = (det['suitablePositions'] || []) as Array<Record<string, unknown>>;
      const anchorLines: string[] = [];
      let idx = 1;
      for (const p of positions) {
        const positionList = (p['positions'] as string[] || []).join('、');
        anchorLines.push(`${idx}. ${p['pattern']}（${p['source']}）適合職位：${positionList}`);
        idx++;
      }
      if (anchorLines.length === 0) anchorLines.push('1. （無適合職位數據）');
      result = result.replace(/\{\{anchors_suitable_positions\}\}/g, anchorLines.join('\n'));
    }

    // Call 1 Anchors: career_directions_favorable
    if (result.includes('{{anchors_career_directions_favorable}}')) {
      const favInd = (det['favorableIndustries'] || []) as Array<Record<string, unknown>>;
      const anchorLines: string[] = [];
      let idx = 1;
      for (const cat of favInd) {
        const industries = (cat['industries'] as string[] || []);
        anchorLines.push(`${idx}. 有利行業（${cat['element']}/${cat['category']}）：${industries.join('、')}`);
        idx++;
      }
      if (anchorLines.length === 0) anchorLines.push('1. （無有利行業數據）');
      result = result.replace(/\{\{anchors_career_directions_favorable\}\}/g, anchorLines.join('\n'));
    }

    // Call 1 Anchors: career_directions_unfavorable
    if (result.includes('{{anchors_career_directions_unfavorable}}')) {
      const unfavInd = (det['unfavorableIndustries'] || []) as Array<Record<string, unknown>>;
      const anchorLines: string[] = [];
      let idx = 1;
      for (const cat of unfavInd) {
        const industries = (cat['industries'] as string[] || []);
        anchorLines.push(`${idx}. 不利行業（${cat['element']}/${cat['category']}）：${industries.join('、')}`);
        idx++;
      }
      if (anchorLines.length === 0) anchorLines.push('1. （無不利行業數據）');
      result = result.replace(/\{\{anchors_career_directions_unfavorable\}\}/g, anchorLines.join('\n'));
    }

    // Career context bridge (Call 2)
    if (result.includes('{{careerContextBridge}}')) {
      const bridgeLines: string[] = [];
      // DM Strength for Call 2 context bridge (self-contained, no shared vars with careerPreAnalysis block)
      const preAnalysis2 = data['preAnalysis'] as Record<string, unknown> | undefined;
      const sv2 = preAnalysis2?.['strengthV2'] as Record<string, unknown> | undefined;
      if (sv2) {
        const cls2 = STRENGTH_V2_ZH[(sv2['classification'] as string) || ''] || '';
        const sc2 = sv2['score'] || 0;
        bridgeLines.push(`⚠️ 日主強弱（以此為準）：${cls2}（${sc2}/100）`);
      }
      bridgeLines.push(`格局：${det['pattern'] || '（未提供）'}`);
      const rep = det['reputation_score'] || det['reputationScore'];
      if (rep && typeof rep === 'object') {
        bridgeLines.push(`名聲地位：${(rep as Record<string, unknown>)['score']}分`);
      }
      const wea = det['wealth_score'] || det['wealthScore'];
      if (wea && typeof wea === 'object') {
        bridgeLines.push(`財富格局：${(wea as Record<string, unknown>)['score']}分`);
      }
      result = result.replace(/\{\{careerContextBridge\}\}/g, bridgeLines.join('\n'));
    }

    // Call 2 Anchors: annual forecasts (numbered fact lines — AI must state auspiciousness labels exactly)
    if (result.includes('{{anchors_annual_forecasts}}')) {
      const annuals = (det['annualForecasts'] || []) as Array<Record<string, unknown>>;
      const anchorLines: string[] = [];
      let idx = 1;
      for (const af of annuals) {
        const yearTG = (af['tenGod'] as string) || '';
        const yearTGTrans = TEN_GOD_CAREER_TRANSLATION[yearTG] || yearTG;
        const lpTG = (af['luckPeriodTenGod'] as string) || '';
        const lpTGTrans = TEN_GOD_CAREER_TRANSLATION[lpTG] || lpTG;
        anchorLines.push(
          `${idx}. ⚠️ ${af['year']}年：流年十神為「${yearTG}」（翻譯：${yearTGTrans}），` +
          `大運十神為「${lpTG}」（翻譯：${lpTGTrans}），` +
          `吉凶判定為「${af['auspiciousness']}」——此吉凶等級不可更改`,
        );
        idx++;
      }
      if (anchorLines.length === 0) anchorLines.push('1. （無年度預測數據）');
      result = result.replace(/\{\{anchors_annual_forecasts\}\}/g, anchorLines.join('\n'));
    }

    // Call 2 Anchors: monthly forecasts (ten god translation + auspiciousness labels)
    if (result.includes('{{anchors_monthly_forecasts}}')) {
      const monthlies = (det['monthlyForecasts'] || []) as Array<Record<string, unknown>>;
      const anchorLines: string[] = [];
      let idx = 1;
      for (const mf of monthlies) {
        const mfTG = (mf['tenGod'] as string) || '';
        const mfTGTrans = TEN_GOD_CAREER_TRANSLATION[mfTG] || mfTG;

        let anchorLine = `${idx}. ${mf['month']}月（${mf['monthName'] || ''}）：` +
          `十神為「${mfTG}」（翻譯：${mfTGTrans}），吉凶為「${mf['auspiciousness']}」`;

        // Branch interactions in anchor
        const monthBranchInt = (mf['branchInteractions'] || mf['branch_interactions'] || []) as Array<Record<string, unknown>>;
        if (monthBranchInt.length > 0) {
          const intText = monthBranchInt.map(bi => `${bi['type']}（${bi['effect']}）`).join('、');
          anchorLine += `，地支互動：${intText}`;
        }

        anchorLines.push(anchorLine);
        idx++;
      }
      if (anchorLines.length === 0) anchorLines.push('1. （無月度預測數據）');
      result = result.replace(/\{\{anchors_monthly_forecasts\}\}/g, anchorLines.join('\n'));
    }

    // Active luck period (Call 2)
    if (result.includes('{{careerActiveLuckPeriod}}')) {
      const lp = (det['active_luck_period'] || det['activeLuckPeriod']) as Record<string, unknown> | undefined;
      if (lp) {
        const lpActiveTG = lp['tenGod'] as string;
        const lpActiveTGTrans = TEN_GOD_CAREER_TRANSLATION[lpActiveTG] || lpActiveTG;
        result = result.replace(/\{\{careerActiveLuckPeriod\}\}/g,
          `${lp['stem']}${lp['branch']}大運（${lp['startYear']}-${lp['endYear']}），十神：${lpActiveTG}（→${lpActiveTGTrans}）`);
      } else {
        result = result.replace(/\{\{careerActiveLuckPeriod\}\}/g, '（未提供）');
      }
    }

    // Annual forecasts (Call 2)
    if (result.includes('{{careerAnnualForecasts}}')) {
      const annuals = (det['annual_forecasts'] || det['annualForecasts'] || []) as Array<Record<string, unknown>>;
      const afLines: string[] = [];
      for (const af of annuals) {
        const yearTenGod = (af['ten_god'] || af['tenGod']) as string;
        const yearTGTrans = TEN_GOD_CAREER_TRANSLATION[yearTenGod] || yearTenGod;
        const lpTenGod = (af['luck_period_ten_god'] || af['luckPeriodTenGod']) as string;
        const lpTGTrans = TEN_GOD_CAREER_TRANSLATION[lpTenGod] || lpTenGod;
        const line = [
          `${af['year']}年（${af['stem']}${af['branch']}年）`,
          `流年十神：${yearTenGod}（→${yearTGTrans}）`,
          `大運：${af['luck_period_stem'] || af['luckPeriodStem']}${af['luck_period_branch'] || af['luckPeriodBranch']}`,
          `大運十神：${lpTenGod}（→${lpTGTrans}）`,
          `吉凶：${af['auspiciousness']}`,
        ];
        const interactions = (af['branch_interactions'] || af['branchInteractions'] || []) as string[];
        if (interactions.length > 0) line.push(`地支互動：${interactions.join('、')}`);
        const kong = af['kong_wang_analysis'] || af['kongWangAnalysis'];
        if (kong && typeof kong === 'object') {
          const k = kong as Record<string, unknown>;
          if (k['hit']) {
            const kongLabel = k['favorable'] === true ? '吉' : k['favorable'] === false ? '凶' : '平';
            line.push(`空亡：${k['effect']}（${kongLabel}）`);
          }
        }
        const yima = af['yima_analysis'] || af['yimaAnalysis'];
        if (yima && typeof yima === 'object') {
          const y = yima as Record<string, unknown>;
          if (y['hit']) {
            const yimaLabel = y['favorable'] === true ? '有利變動' : y['favorable'] === false ? '被迫變動' : '中性變動';
            line.push(`驛馬：${y['type']}（${yimaLabel}）`);
          }
        }
        const indicators = (af['career_indicators'] || af['careerIndicators'] || []) as Array<Record<string, unknown>>;
        if (indicators.length > 0) {
          const indicatorText = indicators.map(ind => `${ind['label']}（${ind['description']}）`).join('、');
          line.push(`事業指標：${indicatorText}`);
        }
        afLines.push(line.join(' / '));
      }
      result = result.replace(/\{\{careerAnnualForecasts\}\}/g, afLines.join('\n'));
    }

    // Monthly forecasts (Call 2)
    if (result.includes('{{careerMonthlyForecasts}}')) {
      const monthlies = (det['monthly_forecasts'] || det['monthlyForecasts'] || []) as Array<Record<string, unknown>>;
      const mfLines: string[] = [];
      for (const mf of monthlies) {
        const mfTenGod = (mf['ten_god'] || mf['tenGod']) as string;
        const mfTGTrans = TEN_GOD_CAREER_TRANSLATION[mfTenGod] || mfTenGod;

        let line = `${mf['month']}月（${mf['month_name'] || mf['monthName']}，${mf['stem']}${mf['branch']}）` +
          ` / 十神：${mfTenGod}（→${mfTGTrans}）` +
          ` / 吉凶：${mf['auspiciousness']}` +
          ` / 季節能量：${mf['season_element'] || mf['seasonElement'] || ''}` +
          ` / 公曆：${mf['solar_term_date'] || mf['solarTermDate'] || ''} 起`;

        // Branch interactions
        const monthBranchInt = (mf['branchInteractions'] || mf['branch_interactions'] || []) as Array<Record<string, unknown>>;
        if (monthBranchInt.length > 0) {
          const intText = monthBranchInt.map(bi => `${bi['type']}（${bi['effect']}）`).join('、');
          line += ` / 地支互動：${intText}`;
        }

        // Annual context
        const annCtx = (mf['annualContext'] || mf['annual_context'] || '') as string;
        if (annCtx) {
          line += ` / 年度背景：${annCtx}`;
        }

        mfLines.push(line);
      }
      result = result.replace(/\{\{careerMonthlyForecasts\}\}/g, mfLines.join('\n'));
    }

    return result;
  }

  /**
   * Interpolate V2-specific placeholders (patternNarrative, childrenInsights, etc.)
   */
  /**
   * 時辰未知 — shared deterministic suppression directive for the V2 reading
   * injectors (LOVE/CAREER/ANNUAL; FORTUNE uses its own builder). Mirrors the
   * Phase-1 block inlined in interpolateLifetimeV2Fields. Only emitted when the
   * hour is unknown, so hour-known prompts stay byte-identical (cache-safe).
   * Forbids fabricating 時柱-derived content (時柱十神/藏干/神煞, 子女宮, 晚年,
   * 命宮, 身宮), requires an in-place 「需要出生時辰」 note (NOT silent omission),
   * guards against 神煞 false-negatives, and flags 用神/比重 as 僅供參考.
   * Per-type specifics go in opts.extraLines.
   *
   * ⚠️ KEEP IN SYNC with the LIFETIME inline copy in interpolateLifetimeV2Fields
   * (~L2965+). That block is deliberately NOT a call to this helper: it carries
   * LIFETIME-specific section-anchored 子女/晚年 in-place examples + 從格 anti-pattern
   * examples that occupy the SAME fixed slots as this helper's generic in-place/
   * geJuStatus lines (so they can't be appended via extraLines without duplicating
   * those directives). Any doctrine/clause edit here MUST be mirrored there.
   */
  private buildHourUnknownSuppressionBlock(
    data: Record<string, unknown>,
    opts: { readingLabel: string; extraLines?: string[] },
  ): string {
    const dm = (data['dayMaster'] as Record<string, unknown> | undefined) ?? {};
    return [
      '【時辰未知 — 嚴格限制（必須遵守）】',
      `本${opts.readingLabel}以年、月、日三柱推算，時辰未知。`,
      '禁止「編造」或「詳細分析」以下時柱相關項目：時柱十神／藏干／神煞、子女相關（子女宮／子女緣分／子女數目／子女性格，並涵蓋「添丁、懷孕、生育、家庭添丁喜事」等任何子女或生育預測——即使在流年、感情、家庭等段落，也一律不可預言生育或添丁）、晚年／晚運、命宮、身宮。',
      '但「不可」整段省略不提 —— 在相應段落以「一句」簡短說明帶過，讓讀者知道該項因缺時辰而從略（例如「子女緣分需要出生時辰方能完整分析」）。',
      '若提及補時辰的好處，措辭一律為「日後得知時辰，可另建新的命盤查看完整分析」之意（強調「另建新命盤」，本次無法補算或即時解鎖）；禁止寫成「我可以為你提供完整分析」「補上即可解鎖」。',
      '禁止虛構任何與時辰相關的具體內容（子女數目／性格、晚年具體事件、時柱神煞等）。',
      '神煞僅就現有年、月、日三柱論述；禁止斷言「命中無某神煞」（時支神煞無法判斷）。',
      '用神／喜忌／五行比重皆以三柱估算，確定性下降：凡論及用神、喜神、忌神、仇神或五行比重時，必須緊接註明「（時辰未知，僅供參考）」，不可當作已確定的結論陳述。',
      '五行比重僅為三柱（缺時柱約四分之一）之估算，禁止當作完整五行分佈論斷，不可寫「五行齊全」「五行均衡／平衡」之類暗示命局完整的語句。',
      dm['geJuStatus'] === 'undetermined_without_hour'
        ? '⚠️ 格局因缺時辰未能確定（時柱可能補根或破格）：禁止斷言本命「屬於從格／從勢／從財／化氣／專旺」等特殊格局；一律改述為「就現有三柱看似有某傾向，惟因缺時辰，格局待確認」。亦禁止據假設之從格重新推導用神／喜忌 —— 用神一律沿用命盤已提供之數值並註明「僅供參考」。'
        : '',
      ...(opts.extraLines ?? []),
      '',
    ].filter(Boolean).join('\n');
  }

  /**
   * 時辰未知 (Phase 3c) — per-party suppression block for COMPATIBILITY (合盤).
   * Unlike the single-chart helper, compat data is two charts; each carries its
   * own `hourKnown`. Returns '' when both hours are known (→ byte-identical,
   * cache-safe). Per the Bazi-master review (D9): the day-branch 配偶宮 core
   * survives, so the partial 合盤 is valid — but the unknown party's 時柱-keyed
   * items + cross-interactions + 子女緣/晚年 compatibility must be withheld, and
   * 用神/五行 framed at lower confidence. Reading-path voice: 男方/女方/雙方.
   */
  private buildCompatHourUnknownSuppressionBlock(
    chartA: Record<string, unknown> | undefined,
    chartB: Record<string, unknown> | undefined,
  ): string {
    const aUnknown = chartA?.['hourKnown'] === false;
    const bUnknown = chartB?.['hourKnown'] === false;
    if (!aUnknown && !bUnknown) return '';
    const label = (c?: Record<string, unknown>) =>
      ((c?.['gender'] as string) === 'female' ? '女方' : '男方');
    const who = aUnknown && bUnknown ? '雙方' : aUnknown ? label(chartA) : label(chartB);
    return [
      '【時辰未知 — 嚴格限制（必須遵守）】',
      `本合盤中，${who}未提供出生時辰，僅以年、月、日三柱推算（時柱為空）。`,
      `禁止「編造」或「詳細分析」${who}的下列時柱項目：時柱十神／藏干／神煞、命宮、身宮、子女緣分（子女宮）、晚年運勢。`,
      `${who}的「子女緣分」與「晚年同偕」屬時柱範疇，本次無法判斷 —— 禁止對其作任何合盤論斷（不可論子女多寡／賢愚，不可論晚年是否偕老）。`,
      `${who}的時柱與對方的合／沖／刑／害交互無法判斷，禁止編造任何涉及其時柱的跨盤互動。`,
      `神煞僅就現有年、月、日三柱論述；禁止斷言${who}「命中無某神煞」（時支神煞無法判斷）。`,
      `${who}的用神／五行互補參考性較低 —— 論及時須註明「（因缺時辰，僅供參考）」，其確定性低於以日支夫妻宮為核心的判斷。`,
      '但「不可」整段省略 —— 在相應段落以一句簡短說明帶過（例如「子女緣分需雙方完整時辰方能論斷」）。',
      '若提及補時辰的好處，措辭一律為「日後得知時辰，可另建新的命盤查看完整分析」之意；禁止「我可以提供完整分析」「補上即可解鎖」。',
      '',
    ].join('\n');
  }

  private interpolateLifetimeV2Fields(
    template: string,
    data: Record<string, unknown>,
  ): string {
    let result = template;

    // 時辰未知 — deterministic suppression directive (Phase 1). Hour-dependent
    // sections (時柱/子女宮/晚年/命宮/身宮) are already structured-null in the engine
    // output; this block forbids the AI from fabricating them. Only injected when
    // the hour is unknown, so hour-known prompts stay byte-identical (cache-safe).
    // ⚠️ KEEP IN SYNC with buildHourUnknownSuppressionBlock (~L2890). This inline
    // copy is intentional (LIFETIME carries section-anchored 子女/晚年 examples +
    // 從格 anti-pattern examples that occupy the same fixed slots as the helper's
    // generic lines). Mirror any doctrine/clause edit there into this block too.
    if (data['hourKnown'] === false) {
      const dm = (data['dayMaster'] as Record<string, unknown> | undefined) ?? {};
      const block = [
        '【時辰未知 — 嚴格限制（必須遵守）】',
        '本命盤時辰未知，僅有年、月、日三柱。',
        '禁止「編造」或「詳細分析」以下時柱相關項目：時柱十神／藏干／神煞、子女相關（子女宮／子女緣分／子女數目／子女性格，並涵蓋「添丁、懷孕、生育、家庭添丁喜事」等任何子女或生育預測——即使在流年、感情、家庭等段落，也一律不可預言生育或添丁）、晚年／晚運、命宮、身宮。',
        '但「不可」整段省略不提 —— 在相應段落請以「一句」簡短說明帶過，讓讀者知道該項因缺時辰而從略。例如：在六親／家庭段落補一句「子女緣分需要出生時辰方能完整分析」；在運勢／人生指引段落補一句「晚年運勢需補上時辰才能細看」。',
        '若提及補時辰的好處，措辭一律為「日後得知時辰，可另建新的命盤查看完整分析」之意（強調「另建新命盤」，本次無法補算或即時解鎖）；禁止寫成「我可以為你提供完整分析」「補上即可解鎖」等暗示本次解讀可補算的語句。',
        '禁止虛構任何與時辰相關的具體內容（例如子女數目、子女性格、晚年具體事件、時柱神煞）。',
        '神煞僅就現有年、月、日三柱論述；禁止斷言「命中無某神煞」（時支神煞無法判斷）。',
        '用神／喜忌／五行比重皆以三柱估算，確定性下降：凡論及用神、喜神、忌神、仇神或五行比重時，必須緊接註明「（時辰未知，僅供參考）」，不可當作已確定的結論陳述。',
      '五行比重僅為三柱（缺時柱約四分之一）之估算，禁止當作完整五行分佈論斷，不可寫「五行齊全」「五行均衡／平衡」之類暗示命局完整的語句。',
        dm['geJuStatus'] === 'undetermined_without_hour'
          ? '⚠️ 格局因缺時辰未能確定（時柱可能補根或破格）：禁止斷言本命「屬於從格／從勢／從財／化氣／專旺」等特殊格局（不可寫「屬於從勢格命局」「你是從勢格順應者」之類語句）；一律改述為「就現有三柱看似有某傾向，惟因缺時辰，格局待確認」。亦禁止據假設之從格重新推導用神／喜忌 —— 用神一律沿用命盤已提供之數值並註明「僅供參考」，不可因「從格」改寫用神方向。'
          : '',
        '',
      ].filter(Boolean).join('\n');
      result = `${block}\n${result}`;
    }

    const enhanced = data['lifetimeEnhancedInsights'] as Record<string, unknown> | undefined;

    // Pattern Narrative
    const patternNarrative = enhanced?.['patternNarrative'] as Record<string, unknown> | undefined;
    if (patternNarrative) {
      const pnText = [
        `格局名稱：${patternNarrative['patternName']}`,
        `推導邏輯：${patternNarrative['patternLogic']}`,
        `日主與格局關係：${patternNarrative['patternStrengthRelation']}`,
        `主導十神：${(patternNarrative['dominantTenGods'] as string[] || []).join('、')}`,
      ].join('\n');
      result = result.replace(/\{\{patternNarrative\}\}/g, pnText);
    } else {
      result = result.replace(/\{\{patternNarrative\}\}/g, '（資料未提供）');
    }

    // Children Insights — now uses narrative anchors (self-narrating sentences)
    const narrativeAnchors = enhanced?.['narrativeAnchors'] as Record<string, string[]> | undefined;
    const childrenAnchors = narrativeAnchors?.['children_analysis'] as string[] | undefined;
    if (childrenAnchors && childrenAnchors.length > 0) {
      const ciText = childrenAnchors.map((a, i) => `${i + 1}. ${a}`).join('\n');
      result = result.replace(/\{\{childrenInsights\}\}/g, ciText);
    } else {
      // Fallback to old format if narrative anchors not available
      const childrenInsights = enhanced?.['childrenInsights'] as Record<string, unknown> | undefined;
      if (childrenInsights) {
        const ciText = [
          `食傷顯現數（天干中）：${childrenInsights['shishanManifestCount']}`,
          `食傷潛藏數（地支本氣）：${childrenInsights['shishanLatentCount']}`,
          `食傷透干：${(childrenInsights['shishanTransparent'] as string[] || []).join('、') || '無'}`,
          `時支本氣十神（非時干）：${childrenInsights['hourPillarTenGod']}`,
          `食傷被印制：${childrenInsights['isShishanSuppressed'] ? '是' : '否'}`,
          `時支十二長生：${childrenInsights['hourBranchLifeStage']}`,
        ].join('\n');
        result = result.replace(/\{\{childrenInsights\}\}/g, ciText);
      } else {
        result = result.replace(/\{\{childrenInsights\}\}/g, '（資料未提供）');
      }
    }

    // Parents Insights — now uses narrative anchors (self-narrating sentences)
    const parentsAnchors = narrativeAnchors?.['parents_analysis'] as string[] | undefined;
    if (parentsAnchors && parentsAnchors.length > 0) {
      const piText = parentsAnchors.map((a, i) => `${i + 1}. ${a}`).join('\n');
      result = result.replace(/\{\{parentsInsights\}\}/g, piText);
    } else {
      // Fallback to old format if narrative anchors not available
      const parentsInsights = enhanced?.['parentsInsights'] as Record<string, unknown> | undefined;
      if (parentsInsights) {
        const piText = [
          `年干${parentsInsights['yearStemTenGod'] || ''}；父星（古典）：${parentsInsights['fatherStar']}`,
          `年支本氣${parentsInsights['yearBranchMainTenGod'] || ''}；母星（古典）：${parentsInsights['motherStar']}`,
          `父親五行（財星）：${parentsInsights['fatherElement']}`,
          `母親五行（印星）：${parentsInsights['motherElement']}`,
          `年柱生剋關係：${parentsInsights['yearPillarRelation']}`,
          `年柱喜忌：${parentsInsights['yearPillarFavorability']}`,
        ].join('\n');
        result = result.replace(/\{\{parentsInsights\}\}/g, piText);
      } else {
        result = result.replace(/\{\{parentsInsights\}\}/g, '（資料未提供）');
      }
    }

    // Boss Compatibility
    const bossCompat = enhanced?.['bossCompatibility'] as Record<string, unknown> | undefined;
    if (bossCompat) {
      const bcText = [
        `主導風格：${bossCompat['dominantStyle']}`,
        `理想上司類型：${bossCompat['idealBossType']}`,
        `職場優勢：${(bossCompat['workplaceStrengths'] as string[] || []).join('、')}`,
        `職場警示：${(bossCompat['workplaceWarnings'] as string[] || []).join('、')}`,
      ].join('\n');
      result = result.replace(/\{\{bossCompatibility\}\}/g, bcText);
    } else {
      result = result.replace(/\{\{bossCompatibility\}\}/g, '（資料未提供）');
    }

    // Per-section narrative anchors — Call 1 (chart_identity, finance_pattern, career_pattern, love_pattern, health, boss_strategy, summary)
    const anchorSections = ['chart_identity', 'finance_pattern', 'career_pattern', 'love_pattern', 'health', 'boss_strategy', 'summary'];
    for (const section of anchorSections) {
      const sectionAnchors = narrativeAnchors?.[section] as string[] | undefined;
      const placeholder = `{{anchors_${section}}}`;
      if (sectionAnchors && sectionAnchors.length > 0) {
        const anchorText = sectionAnchors.map((a, i) => `${i + 1}. ${a}`).join('\n');
        result = result.replace(new RegExp(placeholder.replace(/[{}]/g, '\\$&'), 'g'), anchorText);
      } else {
        result = result.replace(new RegExp(placeholder.replace(/[{}]/g, '\\$&'), 'g'), '（錨點資料未提供）');
      }
    }

    // Per-section narrative anchors — Call 2 (current_period, next_period, best_period, annual_love, annual_career, annual_finance, annual_health)
    const call2Anchors = enhanced?.['call2NarrativeAnchors'] as Record<string, string[]> | undefined;
    const call2Sections = ['current_period', 'next_period', 'best_period', 'annual_love', 'annual_career', 'annual_finance', 'annual_health'];
    for (const section of call2Sections) {
      const sectionAnchors = call2Anchors?.[section] as string[] | undefined;
      const placeholder = `{{anchors_${section}}}`;
      if (sectionAnchors && sectionAnchors.length > 0) {
        const anchorText = sectionAnchors.map((a, i) => `${i + 1}. ${a}`).join('\n');
        result = result.replace(new RegExp(placeholder.replace(/[{}]/g, '\\$&'), 'g'), anchorText);
      } else {
        result = result.replace(new RegExp(placeholder.replace(/[{}]/g, '\\$&'), 'g'), '（錨點資料未提供）');
      }
    }

    // Annual Ten God
    const deterministic = enhanced?.['deterministic'] as Record<string, unknown> | undefined;
    const annualTenGod = deterministic?.['annualTenGod'] as string || '（資料未提供）';
    result = result.replace(/\{\{annualTenGod\}\}/g, annualTenGod);

    return result;
  }

  /**
   * Build deterministic context bridge for Call 2.
   * Assembled from pre-analysis data (NOT from Call 1 AI output) — enables true parallel execution.
   */
  private interpolateContextBridge(
    template: string,
    data: Record<string, unknown>,
  ): string {
    const preAnalysis = data['preAnalysis'] as Record<string, unknown> | undefined;
    const dayMaster = data['dayMaster'] as Record<string, unknown> | undefined;
    const enhanced = data['lifetimeEnhancedInsights'] as Record<string, unknown> | undefined;
    const patternNarrative = enhanced?.['patternNarrative'] as Record<string, unknown> | undefined;

    const bridgeParts: string[] = [];

    // DM element + strength
    const dmStem = data['dayMasterStem'] as string || '';
    const dmElement = dayMaster?.['element'] as string || '';
    const strengthV2 = preAnalysis?.['strengthV2'] as Record<string, unknown> | undefined;
    const classification = STRENGTH_V2_ZH[(strengthV2?.['classification'] as string) || ''] || '';
    bridgeParts.push(`日主${dmStem}（${dmElement}），${classification}`);

    // 用神/忌神
    const effectiveGods = preAnalysis?.['effectiveFavorableGods'] as Record<string, string> | undefined;
    if (effectiveGods) {
      bridgeParts.push(`用神=${effectiveGods['usefulGod']}，喜神=${effectiveGods['favorableGod']}，忌神=${effectiveGods['tabooGod']}，仇神=${effectiveGods['enemyGod']}`);
    }

    // 格局
    const patternName = patternNarrative?.['patternName'] as string || dayMaster?.['pattern'] as string || '';
    bridgeParts.push(`格局：${patternName}`);

    // Pattern strength relation
    const strengthRelation = patternNarrative?.['patternStrengthRelation'] as string || '';
    if (strengthRelation) {
      bridgeParts.push(`格局與日主：${strengthRelation}`);
    }

    const bridge = bridgeParts.join('。');
    return template.replace(/\{\{contextBridge\}\}/g, bridge);
  }

  /**
   * Interpolate enriched luck periods and annual star details for Call 2.
   */
  private interpolateEnrichedLuckPeriods(
    template: string,
    data: Record<string, unknown>,
  ): string {
    let result = template;
    const enhanced = data['lifetimeEnhancedInsights'] as Record<string, unknown> | undefined;
    const deterministic = enhanced?.['deterministic'] as Record<string, unknown> | undefined;
    // Python engine returns snake_case keys; handle both conventions
    const enrichedPeriods = (deterministic?.['luck_periods_enriched'] || deterministic?.['luckPeriodsEnriched']) as Array<Record<string, unknown>> | undefined;
    const bestPeriod = (deterministic?.['best_period'] || deterministic?.['bestPeriod']) as Record<string, unknown> | null | undefined;

    // Enriched luck periods overview
    if (enrichedPeriods?.length) {
      const lpText = enrichedPeriods.map((lp, idx) => {
        const current = lp['isCurrent'] ? ' ← 目前' : '';
        const interactions = (lp['interactions'] as string[] || []).join('、') || '無特殊互動';
        const tenGodLabel = lp['tenGod'] ? `（${lp['tenGod']}）` : '';
        return `[${idx + 1}/${enrichedPeriods.length}] ${lp['startAge']}-${lp['endAge']}歲（${lp['startYear']}-${lp['endYear']}）：` +
          `${lp['stem']}${lp['branch']}${tenGodLabel}，評分${lp['score']}/100${current}\n` +
          `  天干階段：${lp['stemPhase']}\n` +
          `  地支階段：${lp['branchPhase']}\n` +
          `  互動：${interactions}`;
      }).join('\n\n');
      result = result.replace(/\{\{enrichedLuckPeriods\}\}/g, lpText);

      // Current period detail
      const current = enrichedPeriods.find((lp) => lp['isCurrent']);
      const currentIdx = enrichedPeriods.findIndex((lp) => lp['isCurrent']);
      if (current) {
        result = result.replace(/\{\{currentPeriodDetail\}\}/g, this.formatPeriodDetail(current, currentIdx, enrichedPeriods.length));

        // Previous period
        if (currentIdx > 0) {
          result = result.replace(/\{\{previousPeriodDetail\}\}/g,
            this.formatPeriodDetail(enrichedPeriods[currentIdx - 1], currentIdx - 1, enrichedPeriods.length));
        } else {
          result = result.replace(/\{\{previousPeriodDetail\}\}/g, '（無前一大運）');
        }

        // Next period
        if (currentIdx < enrichedPeriods.length - 1) {
          result = result.replace(/\{\{nextPeriodDetail\}\}/g,
            this.formatPeriodDetail(enrichedPeriods[currentIdx + 1], currentIdx + 1, enrichedPeriods.length));
        } else {
          result = result.replace(/\{\{nextPeriodDetail\}\}/g, '（無下一大運）');
        }
      } else {
        result = result.replace(/\{\{currentPeriodDetail\}\}/g, '（未找到當前大運）');
        result = result.replace(/\{\{previousPeriodDetail\}\}/g, '（無資料）');
        result = result.replace(/\{\{nextPeriodDetail\}\}/g, '（無資料）');
      }
    } else {
      result = result.replace(/\{\{enrichedLuckPeriods\}\}/g, '（無大運資料）');
      result = result.replace(/\{\{currentPeriodDetail\}\}/g, '（無資料）');
      result = result.replace(/\{\{previousPeriodDetail\}\}/g, '（無資料）');
      result = result.replace(/\{\{nextPeriodDetail\}\}/g, '（無資料）');
    }

    // Best period
    if (bestPeriod) {
      const bestTenGodLabel = bestPeriod['tenGod'] ? `（${bestPeriod['tenGod']}）` : '';
      result = result.replace(/\{\{bestPeriodDetail\}\}/g,
        `${bestPeriod['stem']}${bestPeriod['branch']}${bestTenGodLabel}大運（${bestPeriod['startAge']}-${bestPeriod['endAge']}歲），` +
        `評分${bestPeriod['score']}/100，天干階段：${bestPeriod['stemPhase']}，地支階段：${bestPeriod['branchPhase']}`);
    } else {
      result = result.replace(/\{\{bestPeriodDetail\}\}/g, '（大運數據不足，無法判定最有利大運）');
    }

    // Annual star detail
    const annualStars = data['annualStars'] as Array<Record<string, unknown>> | undefined;
    const targetYear = data['targetYear'] as number || new Date().getFullYear();
    const annualStar = annualStars?.find((s) => s['year'] === targetYear);
    if (annualStar) {
      const natalInteractions = annualStar['natalInteractions'] as Array<Record<string, unknown>> | undefined;
      const intText = natalInteractions?.length
        ? natalInteractions.map((i) => i['description'] as string).filter(Boolean).join('、')
        : '無特殊互動';
      result = result.replace(/\{\{annualStarDetail\}\}/g,
        `${targetYear}年：${annualStar['stem']}${annualStar['branch']}（${annualStar['tenGod']}）\n互動：${intText}`);
    } else {
      result = result.replace(/\{\{annualStarDetail\}\}/g, `${targetYear}年：（資料未提供）`);
    }

    return result;
  }

  /**
   * Format a single luck period into detail text.
   */
  private formatPeriodDetail(
    period: Record<string, unknown>,
    index: number,
    total: number,
  ): string {
    const interactions = (period['interactions'] as string[] || []).join('、') || '無特殊互動';
    const tenGodLabel = period['tenGod'] ? `（${period['tenGod']}）` : '';
    return `[${index + 1}/${total}] ${period['stem']}${period['branch']}${tenGodLabel}大運（${period['startAge']}-${period['endAge']}歲，${period['startYear']}-${period['endYear']}），` +
      `評分${period['score']}/100\n` +
      `天干階段（前5年）：${period['stemPhase']}\n` +
      `地支階段（後5年）：${period['branchPhase']}\n` +
      `互動：${interactions}`;
  }

  /**
   * Parse a single V2 call response into sections.
   *
   * parseAIResponse() never throws (it always falls back to fallbackParse),
   * so we check for empty sections and fall through to regex extraction.
   */
  private parseLifetimeV2CallResponse(
    rawContent: string,
    callLabel: 'call1' | 'call2' | 'call3',
  ): AIInterpretationResult {
    const expectedKeys = callLabel === 'call1'
      ? LIFETIME_V2_PROMPTS.call1Sections
      : callLabel === 'call2'
        ? LIFETIME_V2_PROMPTS.call2Sections
        : [] as string[]; // call3: no static expected keys (varies by reading type)

    // Stage 1: Standard JSON parse (never throws — always returns via fallbackParse)
    const parsed = this.parseAIResponse(rawContent, ReadingType.LIFETIME);
    if (Object.keys(parsed.sections).length > 0) {
      return parsed;
    }

    // Stage 2: Regex fallback — extract each expected section key individually.
    // NOTE: This regex is a best-effort last resort. It may fail for section values
    // containing literal { or } characters. For more robust extraction, consider
    // using extractCompletedSections() which uses brace-depth tracking.
    const sections: Record<string, InterpretationSection> = {};
    for (const key of expectedKeys) {
      const regex = new RegExp(`"${key}"\\s*:\\s*\\{[^}]*"preview"\\s*:\\s*"([^"]*)"[^}]*"full"\\s*:\\s*"([^"]*)"`, 's');
      const match = rawContent.match(regex);
      if (match) {
        sections[key] = { preview: match[1] || '', full: match[2] || '' };
      }
    }

    return {
      sections,
      summary: parsed.summary || { preview: '', full: '' },
    };
  }

  /**
   * Parse Annual V2 Call 2 response (12 monthly sections).
   * Stage 1: Standard JSON parse. Stage 2: brace-depth tracking fallback.
   */
  private parseAnnualV2Call2Response(rawContent: string): AIInterpretationResult {
    // Stage 1: Standard JSON parse
    const parsed = this.parseAIResponse(rawContent, ReadingType.ANNUAL);
    if (Object.keys(parsed.sections).length > 0) {
      return parsed;
    }

    // Stage 2: Use brace-depth tracking (extractCompletedSections) — handles } inside strings
    const monthlyKeys = Array.from({ length: 12 }, (_, i) =>
      `monthly_${String(i + 1).padStart(2, '0')}`,
    );
    const alreadyExtracted = new Set<string>();
    const sections = this.extractCompletedSections(rawContent, monthlyKeys, alreadyExtracted);

    return {
      sections,
      summary: parsed.summary || { preview: '', full: '' },
    };
  }

  // ============================================================
  // Post-Processing Auto-Fix Validation Layer
  // ============================================================

  /**
   * Auto-fix common AI errors in a single section based on ground truth data.
   *
   * Rule-based detection + string replacement. No AI call needed.
   * Returns { text, fixes } where fixes is an array of applied corrections.
   */
  private autoFixSection(
    sectionKey: string,
    section: InterpretationSection,
    calculationData: Record<string, unknown>,
  ): { section: InterpretationSection; fixes: string[] } {
    const fixes: string[] = [];
    let previewText = section.preview;
    let fullText = section.full;

    const enhanced = calculationData['lifetimeEnhancedInsights'] as Record<string, unknown> | undefined;
    const dayMaster = calculationData['dayMaster'] as Record<string, unknown> | undefined;
    const tabooGod = (dayMaster?.['tabooGod'] as string) || '';
    const enemyGod = (dayMaster?.['enemyGod'] as string) || '';

    if (!tabooGod || !enemyGod || tabooGod === enemyGod) {
      return { section, fixes };
    }

    // ---- Fix 1: 忌神/仇神 mislabeling ----
    // If AI calls the enemyGod element "忌神" instead of "仇神", fix it.
    // Pattern: "忌神{enemyGod}" should be "仇神{enemyGod}" when enemyGod ≠ tabooGod
    const wrongLabel = `忌神${enemyGod}`;
    const correctLabel = `仇神${enemyGod}`;
    if (fullText.includes(wrongLabel)) {
      fullText = fullText.split(wrongLabel).join(correctLabel);
      fixes.push(`Fixed: "${wrongLabel}" → "${correctLabel}" in ${sectionKey}.full`);
    }
    if (previewText.includes(wrongLabel)) {
      previewText = previewText.split(wrongLabel).join(correctLabel);
      fixes.push(`Fixed: "${wrongLabel}" → "${correctLabel}" in ${sectionKey}.preview`);
    }

    // Also check for variant patterns like "忌神（土）" when 土 is enemyGod
    const wrongLabelParen = `忌神（${enemyGod}）`;
    const correctLabelParen = `仇神（${enemyGod}）`;
    if (fullText.includes(wrongLabelParen)) {
      fullText = fullText.split(wrongLabelParen).join(correctLabelParen);
      fixes.push(`Fixed: "${wrongLabelParen}" → "${correctLabelParen}" in ${sectionKey}.full`);
    }
    if (previewText.includes(wrongLabelParen)) {
      previewText = previewText.split(wrongLabelParen).join(correctLabelParen);
      fixes.push(`Fixed: "${wrongLabelParen}" → "${correctLabelParen}" in ${sectionKey}.preview`);
    }

    // Variant: "忌神 土" with space
    const wrongLabelSpace = `忌神 ${enemyGod}`;
    const correctLabelSpace = `仇神 ${enemyGod}`;
    if (fullText.includes(wrongLabelSpace)) {
      fullText = fullText.split(wrongLabelSpace).join(correctLabelSpace);
      fixes.push(`Fixed: "${wrongLabelSpace}" → "${correctLabelSpace}" in ${sectionKey}.full`);
    }

    // ---- Fix 2: Children section — wrong hourPillarTenGod reference ----
    if (sectionKey === 'children_analysis') {
      const childrenInsights = enhanced?.['childrenInsights'] as Record<string, unknown> | undefined;
      if (childrenInsights) {
        const correctHourTenGod = childrenInsights['hourPillarTenGod'] as string;

        // Detect if AI references the STEM's ten god instead of the BRANCH main qi's ten god
        // We can identify this by checking if the AI mentions a different ten god for 時支/時柱
        // when describing children's personality/traits
        const pillars = calculationData['pillars'] as Record<string, Record<string, string>> | undefined;
        if (pillars && correctHourTenGod) {
          const hourStem = pillars['hour']?.['stem'] || '';
          const dayMasterStem = calculationData['dayMasterStem'] as string || '';

          if (hourStem && dayMasterStem) {
            // Calculate what the WRONG ten god would be (from hour stem)
            // We can't call derive_ten_god here (Python), so we check common patterns
            // The key pattern: if AI says "時支本氣為{wrongTG}" or "時柱為{wrongTG}"
            // when it should be correctHourTenGod
            const wrongTenGods = ['比肩', '劫財', '食神', '傷官', '偏財', '正財', '偏官', '正官', '偏印', '正印']
              .filter(tg => tg !== correctHourTenGod);

            for (const wrongTG of wrongTenGods) {
              // Pattern: "時支本氣為{wrong}" or "時支{branch}本氣為{wrong}"
              const wrongPatterns = [
                `時支本氣為${wrongTG}`,
                `時柱十神為${wrongTG}`,
                `時柱為${wrongTG}`,
              ];
              for (const wp of wrongPatterns) {
                const cp = wp.replace(wrongTG, correctHourTenGod);
                if (fullText.includes(wp)) {
                  fullText = fullText.split(wp).join(cp);
                  fixes.push(`Fixed: "${wp}" → "${cp}" in children_analysis.full`);
                }
              }
            }
          }
        }

        // Fix transparent/latent contradiction
        // Pattern: "X透於Y干但藏而不透" — self-contradictory
        const transparentPattern = /([甲乙丙丁戊己庚辛壬癸][火木金水土]?(?:食神|傷官))透[於出]([年月時])干[，、但而].*?藏而不透/g;
        const transparentMatch = fullText.match(transparentPattern);
        if (transparentMatch) {
          for (const match of transparentMatch) {
            // The stem is transparent (透), so it should NOT say "藏而不透"
            // Remove the contradictory part
            const fixed = match.replace(/[，、但而].*?藏而不透/, '，屬顯現食傷');
            fullText = fullText.replace(match, fixed);
            fixes.push(`Fixed self-contradiction: "${match.substring(0, 30)}..." → removed "藏而不透" (it IS transparent)`);
          }
        }
      }
    }

    // Strip 📊 綜合評分 text line from full (guide style outputs score as JSON field instead)
    fullText = fullText.replace(/📊\s*綜合評分[：:]\s*[★☆]+\n?/g, '');

    if (fixes.length > 0 || fullText !== section.full) {
      return {
        section: { preview: previewText, full: fullText, score: section.score },
        fixes,
      };
    }

    return { section, fixes };
  }

  /**
   * Apply auto-fix to all sections in a parsed result.
   * Returns the fixed result and a log of all applied fixes.
   */
  private autoFixAllSections(
    parsed: AIInterpretationResult,
    calculationData: Record<string, unknown>,
  ): { result: AIInterpretationResult; allFixes: string[] } {
    const allFixes: string[] = [];
    const fixedSections: Record<string, InterpretationSection> = {};

    for (const [key, section] of Object.entries(parsed.sections)) {
      const { section: fixedSection, fixes } = this.autoFixSection(key, section, calculationData);
      fixedSections[key] = fixedSection;
      allFixes.push(...fixes);
    }

    if (allFixes.length > 0) {
      this.logger.log(`Auto-fix applied ${allFixes.length} corrections: ${allFixes.join('; ')}`);
    }

    return {
      result: {
        sections: fixedSections,
        summary: parsed.summary,
      },
      allFixes,
    };
  }

  /**
   * Career-specific auto-fix: corrects ten god translation swaps, DM strength mislabeling,
   * and raw Bazi term leaks. Applied AFTER generic autoFixSection().
   */
  private autoFixCareerSection(
    sectionKey: string,
    section: InterpretationSection,
    calculationData: Record<string, unknown>,
  ): { section: InterpretationSection; fixes: string[] } {
    const fixes: string[] = [];
    let fullText = section.full;
    let previewText = section.preview;

    const enhanced = calculationData['careerEnhancedInsights'] as Record<string, unknown> | undefined;
    if (!enhanced) return { section, fixes };

    // ---- Fix 1: 偏印↔正印 translation swap (section-aware) ----
    // Only apply when the section's ten god is known from pre-analysis data
    const annuals = (enhanced['annualForecasts'] || []) as Array<Record<string, unknown>>;
    const monthlies = (enhanced['monthlyForecasts'] || []) as Array<Record<string, unknown>>;

    let sectionTenGod: string | null = null;

    // Match annual_forecast_YYYY → look up that year's ten god
    const yearMatch = sectionKey.match(/^annual_forecast_(\d{4})$/);
    if (yearMatch) {
      const year = parseInt(yearMatch[1], 10);
      const af = annuals.find(a => a['year'] === year);
      if (af) {
        sectionTenGod = (af['tenGod'] as string) || null;
      }
    }

    // Match monthly_forecast_MM → look up that month's ten god
    const monthMatch = sectionKey.match(/^monthly_forecast_(\d{2})$/);
    if (monthMatch) {
      const monthNum = parseInt(monthMatch[1], 10);
      const mf = monthlies.find(m => m['month'] === monthNum);
      if (mf) {
        sectionTenGod = (mf['tenGod'] as string) || null;
      }
    }

    if (sectionTenGod) {
      // If section's ten god is 偏印 but AI wrote 學習力 (正印's translation), fix it
      if (sectionTenGod === '偏印' && fullText.includes('學習力') && !fullText.includes('獨特才華')) {
        fullText = fullText.split('學習力').join('獨特才華');
        fixes.push(`Fixed 偏印 translation: "學習力" → "獨特才華" in ${sectionKey}.full`);
      }
      if (sectionTenGod === '偏印' && previewText.includes('學習力') && !previewText.includes('獨特才華')) {
        previewText = previewText.split('學習力').join('獨特才華');
        fixes.push(`Fixed 偏印 translation: "學習力" → "獨特才華" in ${sectionKey}.preview`);
      }
      // If section's ten god is 正印 but AI wrote 獨特才華 (偏印's translation), fix it
      if (sectionTenGod === '正印' && fullText.includes('獨特才華') && !fullText.includes('學習力')) {
        fullText = fullText.split('獨特才華').join('學習力');
        fixes.push(`Fixed 正印 translation: "獨特才華" → "學習力" in ${sectionKey}.full`);
      }
      if (sectionTenGod === '正印' && previewText.includes('獨特才華') && !previewText.includes('學習力')) {
        previewText = previewText.split('獨特才華').join('學習力');
        fixes.push(`Fixed 正印 translation: "獨特才華" → "學習力" in ${sectionKey}.preview`);
      }
    }

    // ---- Fix 2: DM strength mislabeling (anchored regex, scoped to DM context) ----
    const preAnalysis = calculationData['preAnalysis'] as Record<string, unknown> | undefined;
    const sv2 = preAnalysis?.['strengthV2'] as Record<string, unknown> | undefined;
    if (sv2) {
      const correctClass = STRENGTH_V2_ZH[(sv2['classification'] as string) || ''] || '';
      if (correctClass) {
        const wrongLabels = ['極弱', '偏弱', '中和', '偏強', '極旺'].filter(l => l !== correctClass);
        for (const wrong of wrongLabels) {
          // Only match in DM-strength context: "核心屬性" within 6 chars of the wrong label
          // Use .replace() directly — no .test() guard to avoid g-flag lastIndex drift
          fullText = fullText.replace(
            new RegExp(`(核心屬性.{0,6})${wrong}`, 'g'),
            `$1${correctClass}`,
          );
        }
      }
    }

    // ---- Fix 3: Raw Bazi term leak stripping ----
    // Remove leaked stem parenthetical references like （甲）（丙）（戊土）
    // But preserve legitimate parenthetical content (longer phrases, scores, etc.)
    fullText = fullText.replace(/（[甲乙丙丁戊己庚辛壬癸][木火土金水]?）/g, '');
    previewText = previewText.replace(/（[甲乙丙丁戊己庚辛壬癸][木火土金水]?）/g, '');

    if (fixes.length > 0 || fullText !== section.full || previewText !== section.preview) {
      if (fixes.length > 0) {
        this.logger.log(`Career auto-fix applied: ${fixes.join('; ')}`);
      }
      return {
        section: { preview: previewText, full: fullText, score: section.score },
        fixes,
      };
    }

    return { section, fixes };
  }

  // ============================================================
  // Love V2 (八字愛情姻緣) — Multi-call Architecture
  // ============================================================

  /**
   * Generate Love V2 interpretation (non-streaming, two parallel AI calls).
   */
  async generateLoveV2Interpretation(
    calculationData: Record<string, unknown>,
    userId?: string,
    readingId?: string,
  ): Promise<AIGenerationResult> {
    if (this.providers.length === 0) {
      throw new Error('No AI providers configured');
    }

    const timeoutMs = parseInt(
      this.configService.get<string>('AI_CALL_TIMEOUT_MS') || '60000',
      10,
    );

    const { systemPrompt, userPromptCall1, userPromptCall2 } =
      this.buildLoveV2Prompts(calculationData);

    let lastError: Error | undefined;

    for (const providerConfig of this.providers) {
      try {
        const call1Promise = this.callProviderWithTimeout(
          providerConfig, systemPrompt, userPromptCall1, timeoutMs,
        );
        const call2Promise = this.callProviderWithTimeout(
          providerConfig, systemPrompt, userPromptCall2, timeoutMs,
        );

        const startTime = Date.now();
        const [result1, result2] = await Promise.allSettled([call1Promise, call2Promise]);
        const latencyMs = Date.now() - startTime;

        const call1Success = result1.status === 'fulfilled';
        const call2Success = result2.status === 'fulfilled';

        if (!call1Success) {
          this.logger.warn(`Love V2 Call 1 failed (${providerConfig.provider}): ${(result1 as PromiseRejectedResult).reason}`);
        }
        if (!call2Success) {
          this.logger.warn(`Love V2 Call 2 failed (${providerConfig.provider}): ${(result2 as PromiseRejectedResult).reason}`);
        }

        if (!call1Success && !call2Success) {
          lastError = new Error(`Provider ${providerConfig.provider}: both love V2 calls failed`);
          continue;
        }

        let sections: Record<string, InterpretationSection> = {};
        let summary: InterpretationSection = { preview: '', full: '' };
        let totalInputTokens = 0;
        let totalOutputTokens = 0;

        if (call1Success) {
          const r1 = (result1 as PromiseFulfilledResult<{ content: string; inputTokens: number; outputTokens: number }>).value;
          totalInputTokens += r1.inputTokens;
          totalOutputTokens += r1.outputTokens;

          const parsed1 = this.parseLifetimeV2CallResponse(r1.content, 'call1');
          const { result: fixed1 } = this.autoFixAllSections(parsed1, calculationData);
          for (const [key, section] of Object.entries(fixed1.sections)) {
            const { section: loveFixed } = this.autoFixLoveSection(key, section, calculationData);
            fixed1.sections[key] = loveFixed;
          }
          sections = { ...sections, ...fixed1.sections };
          if (fixed1.summary && (fixed1.summary.preview || fixed1.summary.full)) {
            summary = fixed1.summary;
          }

          this.logUsage(userId, readingId, providerConfig, {
            tokenUsage: {
              inputTokens: r1.inputTokens,
              outputTokens: r1.outputTokens,
            },
            latencyMs,
            isCacheHit: false,
          }, 'LOVE' as ReadingType).catch(() => {});
        }

        if (call2Success) {
          const r2 = (result2 as PromiseFulfilledResult<{ content: string; inputTokens: number; outputTokens: number }>).value;
          totalInputTokens += r2.inputTokens;
          totalOutputTokens += r2.outputTokens;

          const parsed2 = this.parseLifetimeV2CallResponse(r2.content, 'call2');
          const { result: fixed2 } = this.autoFixAllSections(parsed2, calculationData);
          for (const [key, section] of Object.entries(fixed2.sections)) {
            const { section: loveFixed } = this.autoFixLoveSection(key, section, calculationData);
            fixed2.sections[key] = loveFixed;
          }
          sections = { ...sections, ...fixed2.sections };

          this.logUsage(userId, readingId, providerConfig, {
            tokenUsage: {
              inputTokens: r2.inputTokens,
              outputTokens: r2.outputTokens,
            },
            latencyMs,
            isCacheHit: false,
          }, 'LOVE' as ReadingType).catch(() => {});
        }

        // Merge with deterministic data from loveEnhancedInsights
        const enhancedInsights = calculationData['loveEnhancedInsights'] as Record<string, unknown> | undefined;
        const rawDeterministic = (enhancedInsights?.['deterministic'] || {}) as Record<string, unknown>;
        const deterministic: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(rawDeterministic)) {
          const camelKey = key.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
          deterministic[camelKey] = value;
        }

        const totalCost =
          this.priceOrZero(providerConfig.model, { inputTokens: totalInputTokens, outputTokens: totalOutputTokens });

        const interpretation: AIInterpretationResult & { deterministic: Record<string, unknown>; schemaVersion: string } = {
          sections,
          summary,
          deterministic,
          schemaVersion: 'v2',
        };

        this.logger.log(
          `Love V2 generated via ${providerConfig.provider} in ${latencyMs}ms, ` +
          `${totalInputTokens}+${totalOutputTokens} tokens, $${totalCost.toFixed(4)}, ` +
          `call1=${call1Success ? 'ok' : 'FAIL'}, call2=${call2Success ? 'ok' : 'FAIL'}`,
        );

        return {
          interpretation,
          provider: providerConfig.provider,
          model: providerConfig.model,
          tokenUsage: {
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            totalTokens: totalInputTokens + totalOutputTokens,
            estimatedCostUsd: totalCost,
          },
          latencyMs,
          isCacheHit: false,
        };
      } catch (err: unknown) {
        // ⚠️ Our OWN refusals must NOT fail over to the next provider.
        //
        // `isRetryableError` already refuses to retry AI_BUSY / AI_SPEND_CAP —
        // but that governs the INNER retry loop only, and this outer loop caught
        // everything and tried the next provider anyway, undoing the same fix one
        // level up. One request then queued once PER provider (3 × the 15s
        // reading-pool timeout = 45s of queue occupancy applied exactly when the
        // pool is full), fired the cap's Sentry alert three times, and finally
        // threw a plain `Error('All AI providers failed…')` — so the typed 503
        // body was gone and no caller downstream could recognise it.
        if (isSelfRefusal(err)) throw err;
        const message = err instanceof Error ? err.message : String(err);
        lastError = new Error(`${providerConfig.provider}: ${message}`);
        this.logger.warn(`Love V2 interpretation failed: ${message}`);
        continue;
      }
    }

    throw lastError || new Error('All providers failed for love V2');
  }

  /**
   * Stream Love V2 interpretation via SSE.
   */
  streamLoveV2(
    calculationData: Record<string, unknown>,
    readingId: string,
    /**
     * Ob1 #12 — REQUIRED. A streamed reading used to log `userIdHash: null`,
     * so the most expensive generation in the app could be attributed to no
     * account. An optional parameter would let the next caller reintroduce
     * that silently; a required one makes it a compile error.
     */
    userId: string | null,
  ): Observable<MessageEvent> {
    return new Observable((subscriber: Subscriber<MessageEvent>) => {
      this._executeStreamLoveV2(calculationData, readingId, userId, subscriber)
        .catch((err) => {
          const message = err instanceof Error ? err.message : 'Stream failed';
          subscriber.next({
            data: JSON.stringify({ message }),
            type: 'error',
          } as MessageEvent);
          subscriber.complete();
        });
    });
  }

  private async _executeStreamLoveV2(
    calculationData: Record<string, unknown>,
    readingId: string,
    userId: string | null,
    subscriber: Subscriber<MessageEvent>,
  ) {
    const call2ExpectedKeys = this.buildLoveV2Call2ExpectedKeys(calculationData);

    await this._executeStreamV2Common({
      calculationData,
      readingId,
      userId,
      subscriber,
      readingType: ReadingType.LOVE,
      promptsBuilder: () => this.buildLoveV2Prompts(calculationData),
      call1SectionKeys: LOVE_V2_PROMPTS.call1Sections as string[],
      call2ExpectedKeysProvider: () => call2ExpectedKeys,
      enhancedInsightsKey: 'loveEnhancedInsights',
      // Love applies its own additional auto-fix on top of base
      autoFixCallback: (key, section, calc) => {
        const { section: loveFixed } = this.autoFixLoveSection(key, section, calc);
        return loveFixed;
      },
    });
  }

  /**
   * Build Love V2 Call 2 expected keys: capped annual_love_YYYY + 12 monthly_love_MM.
   * Reads from enhancedInsights.annualForecasts (top-level, camelCase) — same
   * source buildLoveV2Prompts uses, so streamer/prompt always agree on which
   * years are requested.
   */
  private buildLoveV2Call2ExpectedKeys(
    calculationData: Record<string, unknown>,
  ): string[] {
    const enhancedInsights = calculationData['loveEnhancedInsights'] as Record<string, unknown> | undefined;
    const annualForecasts = (enhancedInsights?.['annualForecasts'] || []) as Array<{ year: number }>;
    const keys: string[] = [];
    for (const af of annualForecasts.slice(0, LOVE_V2_ANNUAL_FORECAST_CAP)) {
      keys.push(`annual_love_${af.year}`);
    }
    for (let m = 1; m <= 12; m++) {
      keys.push(`monthly_love_${String(m).padStart(2, '0')}`);
    }
    return keys;
  }

  /**
   * Build Love V2 prompts (system + user Call 1 + user Call 2).
   */
  private buildLoveV2Prompts(
    calculationData: Record<string, unknown>,
  ): { systemPrompt: string; userPromptCall1: string; userPromptCall2: string } {
    const basePrompt = buildLoveSystemPrompt();
    const systemPrompt = basePrompt + '\n\n' + LOVE_V2_PROMPTS.systemAddition + '\n' + LOVE_V2_STYLE_RULES;

    let call1Template = LOVE_V2_PROMPTS.userTemplateCall1;
    let call2Template = LOVE_V2_PROMPTS.userTemplateCall2;

    // Apply standard interpolation
    call1Template = this.interpolateTemplate(call1Template, calculationData, ReadingType.LOVE);
    call2Template = this.interpolateTemplate(call2Template, calculationData, ReadingType.LOVE);

    // Interpolate love-specific placeholders
    call1Template = this.interpolateLoveV2Fields(call1Template, calculationData);
    call2Template = this.interpolateLoveV2Fields(call2Template, calculationData);

    // Call 2 output format needs dynamic year substitution
    let outputFormatCall2 = LOVE_V2_PROMPTS.outputFormatCall2;
    const enhancedInsights = calculationData['loveEnhancedInsights'] as Record<string, unknown> | undefined;
    const annualForecasts = (enhancedInsights?.['annualForecasts'] || []) as Array<{ year: number }>;
    if (annualForecasts.length > 0) {
      const years = annualForecasts.map(af => af.year);
      for (let i = 0; i < Math.min(LOVE_V2_ANNUAL_FORECAST_CAP, years.length); i++) {
        outputFormatCall2 = outputFormatCall2.replace(
          new RegExp(`YYYY${i + 1}`, 'g'),
          String(years[i]),
        );
      }
    }
    // Strip any unreplaced YYYY tokens (edge case: fewer than LOVE_V2_ANNUAL_FORECAST_CAP annual forecasts)
    outputFormatCall2 = outputFormatCall2.replace(/\n[^\n]*YYYY\d[^\n]*/g, '');

    const userPromptCall1 = call1Template + '\n\n' + LOVE_V2_PROMPTS.outputFormatCall1;
    const userPromptCall2 = call2Template + '\n\n' + outputFormatCall2;

    return { systemPrompt, userPromptCall1, userPromptCall2 };
  }

  /**
   * Interpolate love-specific placeholders in prompt templates.
   */
  private interpolateLoveV2Fields(
    template: string,
    data: Record<string, unknown>,
  ): string {
    let result = template;
    // 時辰未知 (Phase 2c): prepend the suppression directive. LOVE's core (配偶宮=日支,
    // 配偶星, 正緣桃花, 紅鸞) is day-based and SURVIVES — the directive says so, so the
    // AI doesn't over-withhold; only 時柱-derived items (子女, 時柱桃花, 晚婚指標) are
    // suppressed/undetermined (Phase 2b). Gated → hour-known byte-identical.
    if (data['hourKnown'] === false) {
      result = `${this.buildHourUnknownSuppressionBlock(data, {
        readingLabel: '愛情姻緣解讀',
        extraLines: [
          '配偶宮（日支）、配偶星、正緣桃花、紅鸞等以日柱／年月推算的內容不受影響，仍須完整分析；僅「時柱」衍生項目（子女、時柱桃花、晚婚指標）因缺時辰從略或標為待確認。',
          '若命局未見配偶星透干，須註明「就現有三柱未見，時柱未知無法完全確定」，不可斷言配偶星不透出。',
        ],
      })}\n${result}`;
    }
    const enhanced = data['loveEnhancedInsights'] as Record<string, unknown> | undefined;
    if (!enhanced) return result;

    // Love pre-analysis (Call 1)
    if (result.includes('{{lovePreAnalysis}}')) {
      const lines: string[] = [];

      // DM Strength
      const preAnalysis = data['preAnalysis'] as Record<string, unknown> | undefined;
      const strengthV2Data = preAnalysis?.['strengthV2'] as Record<string, unknown> | undefined;
      if (strengthV2Data) {
        const cls = STRENGTH_V2_ZH[(strengthV2Data['classification'] as string) || ''] || '';
        const sc = strengthV2Data['score'] || 0;
        lines.push(`⚠️ 日主強弱分類（以此為準，不可自行判斷）：${cls}（${sc}/100）`);
      }

      // Peach blossoms summary
      const peach = enhanced['peachBlossoms'] as Record<string, unknown> | undefined;
      if (peach) {
        const pos = (peach['positive'] || []) as Array<Record<string, unknown>>;
        const neg = (peach['negative'] || []) as Array<Record<string, unknown>>;
        if (pos.length > 0) {
          lines.push(`\n正桃花：`);
          for (const p of pos) {
            lines.push(`- ${p['type']}（${p['pillar']}柱）：${p['description']}`);
          }
        }
        if (neg.length > 0) {
          lines.push(`爛桃花：`);
          for (const n of neg) {
            lines.push(`- ${n['type']}（${n['pillar']}柱，${n['severity']}）：${n['description']}`);
          }
        }
        if (peach['summary']) {
          lines.push(`桃花總結：${peach['summary']}`);
        }
      }

      // Spouse star analysis
      const spouse = enhanced['spouseStarAnalysis'] as Record<string, unknown> | undefined;
      if (spouse) {
        lines.push(`\n配偶星：${spouse['spouseStar']}，可見度：${spouse['visibility']}，角色：${spouse['spouseRole']}`);
        lines.push(`平衡：${spouse['balanceDescription']}`);
        const challenges = (spouse['challenges'] || []) as Array<Record<string, unknown>>;
        for (const c of challenges) {
          if (c['type'] === '傷官見官') {
            // Phase 12g.7 Issue F — gate legacy 傷官見官 directive on dayun-level transient.
            // Intent: only emit the legacy `⚠️ 傷官見官：` directive when the new framing block
            // (Phase 12g.6 Gap 2) will ALSO emit, which only happens for dayun-level activation.
            // Flow-year-only transients (level='liunian' without level='dayun') are intentionally
            // NOT given the legacy directive — narrative for those is handled by per-year
            // annual_love section, not the natal_marriage section. Latent natal (no transient
            // at all) gets neither — per Phase 12g.6 Gap 2 prompt rule.
            // Verified pre-impl (Phase 12g.7 NEW-1): love_enhanced.py:745 emits level='dayun',
            // love_enhanced.py:764 emits level='liunian' (snake_case literals match below).
            const transientActivations = (c['transientActivations'] || []) as Array<Record<string, unknown>>;
            const hasFramingBlock = transientActivations.some((t) => t['level'] === 'dayun');
            if (hasFramingBlock) {
              const buffer = c['hasFinancialBuffer'] ? '有財星化解' : '無化解';
              lines.push(`⚠️ 傷官見官：${c['severity']}，${buffer}`);
            }
          } else if (c['type'] === '比劫奪財') {
            // Phase 12h.B Item 8 — gate legacy 比劫奪財 directive on dayun-level transient
            // (mirrors Phase 12g.7 Issue F gating for 傷官見官). Latent (no transient) charts
            // suppress legacy line; AI gets the framing block below instead.
            // Verified pre-impl: love_enhanced.py emits transientActivations with level='dayun'/'liunian'.
            const bjTransientActivations = (c['transientActivations'] || []) as Array<Record<string, unknown>>;
            const bjHasFramingBlock = bjTransientActivations.some((t) => t['level'] === 'dayun');
            if (bjHasFramingBlock) {
              const venting = c['hasVentingFlow'] ? '有食傷洩氣' : '無洩氣';
              lines.push(`⚠️ 比劫奪財：${c['severity']}，${venting}`);
            }
          } else if (c['type']) {
            lines.push(`⚠️ ${c['type']}`);
          }
        }

        // Phase 12g.6 Gap 2 — Deterministic 傷官見官 transient framing block
        // Pre-formats the "現行大運(YYYY-YYYY 干支)期間…" sentence so AI is
        // required to splice it verbatim, not paraphrase or omit.
        // Doctrine: 三命通會「如官為忌，傷官見官反以吉論」 / Phase 12g.3 layered detection.
        const sgChallenge = challenges.find(
          (c) => c['type'] === '傷官見官',
        ) as Record<string, unknown> | undefined;
        if (sgChallenge) {
          const transientActivations =
            (sgChallenge['transientActivations'] || []) as Array<Record<string, unknown>>;
          const dayunActivation = transientActivations.find(
            (t) => t['level'] === 'dayun',
          );
          if (dayunActivation) {
            // valence-aware sentence; explicit null fallback for missing/unknown valence
            const valence = sgChallenge['valence'] as string | undefined;
            const valenceNote =
              valence === 'beneficial'
                ? '正官在你命中為忌神，傷官制官反為調節壓力，並非為禍'
                : valence === 'harmful'
                  ? '正官為用神/喜神，傷官攻官真為禍，須慎防'
                  : valence === 'neutral'
                    ? '正官為閒神，傷官見官影響有限'
                    : null;
            const framingLines: string[] = ['\n傷官見官時間框架 (必須以下列文字為主敘述,不可省略):'];
            if (sgChallenge['natalDetail']) {
              framingLines.push(`- 命局層次：${sgChallenge['natalDetail']}`);
            }
            framingLines.push(
              `- 大運觸發：現行大運(${dayunActivation['period']} ${dayunActivation['stems']})期間${dayunActivation['detail']}`,
            );
            if (valenceNote) {
              framingLines.push(`- 性質判定：${valenceNote}`);
            }
            // Resolution conditions
            const resolutionParts: string[] = [];
            if (sgChallenge['hasFinancialBuffer']) resolutionParts.push('命局有財星化解');
            if (sgChallenge['shangGuanHeSha']) resolutionParts.push('傷官合殺結構存在');
            if (resolutionParts.length > 0) {
              framingLines.push(`- 化解條件：${resolutionParts.join('；')}`);
            }
            lines.push(framingLines.join('\n'));
          }
        }

        // Phase 12h.B Item 8 — Deterministic 比劫奪財 transient framing block
        // (mirrors Phase 12g.6 Gap 2 傷官見官 pattern). Pre-formats the
        // "現行大運(YYYY-YYYY 干支)期間…" sentence with valence dispatch.
        // 3-state valence: harmful / beneficial / neutral.
        // Suppress when valence='not_applicable' (engine doesn't emit challenge).
        // Gender-specific valence_note already pre-computed by engine.
        const bjChallenge = challenges.find(
          (c) => c['type'] === '比劫奪財',
        ) as Record<string, unknown> | undefined;
        if (bjChallenge && bjChallenge['valence'] !== 'not_applicable') {
          const bjTransients = (bjChallenge['transientActivations'] || []) as Array<Record<string, unknown>>;
          const bjDayun = bjTransients.find((t) => t['level'] === 'dayun');
          if (bjDayun) {
            const valence = bjChallenge['valence'] as string | undefined;
            const valenceNote = bjChallenge['valenceNote'] as string | undefined;
            const wealthRole = bjChallenge['wealthRole'] as string | undefined;
            const bjFramingLines: string[] = ['\n比劫奪財時間框架 (必須以下列文字為主敘述,不可省略):'];
            bjFramingLines.push(`- 命局層次：比劫${bjChallenge['biJieCount']}個 + 財星${bjChallenge['caiCount']}個 (財為${wealthRole || '閒神'})`);
            bjFramingLines.push(
              `- 大運觸發：現行大運(${bjDayun['period']} ${bjDayun['stems']})期間${bjDayun['detail']}`,
            );
            if (valenceNote) {
              bjFramingLines.push(`- 性質判定：${valenceNote}`);
            }
            // Resolution conditions
            const bjResolution: string[] = [];
            if (bjChallenge['hasVentingFlow']) bjResolution.push('命局有食傷洩比劫');
            if (bjChallenge['biJieInDayBranch']) bjResolution.push('比劫在配偶宮 — 配偶緣分受影響');
            if (bjResolution.length > 0) {
              bjFramingLines.push(`- 化解條件：${bjResolution.join('；')}`);
            }
            // Doctrinal note for valence='beneficial' (印旺制忌財 condition met)
            if (valence === 'beneficial') {
              bjFramingLines.push(`- 注意：印旺制忌財結構存在，比劫奪財反為福；非真為破財/損妻`);
            }
            lines.push(bjFramingLines.join('\n'));
          }
        }

        // Phase 12g.1 — Informational notes (露官藏殺/露殺藏官)
        const infoNotes = (spouse['informationalNotes'] || []) as Array<Record<string, unknown>>;
        for (const note of infoNotes) {
          if (note['doctrineType'] === 'lu_guan_cang_sha') {
            lines.push(`\n${note['doctrineDetail']}：${note['description']}`);
          } else if (note['doctrineType'] === 'lu_sha_cang_guan') {
            lines.push(`\n${note['doctrineDetail']}：${note['description']}`);
          }
        }
      }

      // Marriage palace
      const palace = enhanced['marriagePalace'] as Record<string, unknown> | undefined;
      if (palace) {
        lines.push(`\n配偶宮：${palace['dayBranch']}（${palace['element']}行）`);
        lines.push(`十神：${palace['palaceTenGod']}，性格：${palace['personalityArchetype']}`);
        lines.push(`外貌：${palace['appearanceHint']}，十二長生：${palace['twelveStage']}`);
        // Phase 12h.A Item 5 — engine emits `isKongWang` only (camelCase).
        // Removed `palace['kongWang']` fallback (verified via grep — no consumer emits it).
        if (palace['isKongWang']) lines.push(`空亡：是`);
        // Phase 12g.7 Issue 2 — removed legacy `六害：${JSON.stringify(palace['natalHarm'])}` injection.
        // Superseded by Gap 3 `配偶宮自然互動 (沖刑害破)` block below which covers six_harm + 沖/刑/半刑/破.
        // Engine-side `meta.natalHarm` field still emitted for Phase 12h-tracked deprecation
        // (frontend has NO consumers per grep; field is dead data pending removal).
        // NOTE: The unrelated annual-prompt 六害 injection at line ~2283 is OUT OF SCOPE — it
        // serves a different prompt path (annual reading) and uses different data shape.
        // Phase 12g.6 Gap 3 — natal frictions (沖/刑/半刑/害/破) on 配偶宮
        const meta = palace['meta'] as Record<string, unknown> | undefined;
        const natalFrictions = (meta?.['natalFrictions'] || []) as Array<Record<string, unknown>>;
        if (natalFrictions.length > 0) {
          // Phase 12h.A Item 6 — surface window/window_branch markers for transit-via-three_punishment
          // entries so AI can distinguish window-bound 三刑 from lifelong natal 三刑
          // (per spouse_appearance prompt rule: type='three_punishment_via_transit' = window-bound).
          const frictionDescs = natalFrictions.map((f) => {
            const baseDesc = `${f['description']}`;
            if (f['type'] === 'three_punishment_via_transit') {
              const window = f['window'] || '';
              const windowLabel = window === 'dayun' ? '大運引動' : window === 'liunian' ? '流年引動' : '';
              return windowLabel ? `${baseDesc} [type=three_punishment_via_transit, window=${window}, window-bound非一輩子]` : baseDesc;
            }
            return baseDesc;
          }).join('；');
          lines.push(`配偶宮自然互動 (沖刑害破)：${frictionDescs}`);
        }
      }

      // Love personality
      const personality = enhanced['lovePersonality'] as Record<string, unknown> | undefined;
      if (personality) {
        const archetype = personality['archetype'] as Record<string, unknown> | undefined;
        const elemStyle = personality['elementStyle'] as Record<string, unknown> | undefined;
        if (archetype) {
          lines.push(`\n戀愛原型：${archetype['label']}（${archetype['trait']}）`);
        }
        if (elemStyle) {
          lines.push(`日主元素風格：${elemStyle['style']}`);
        }
        if (personality['strengthImpact']) {
          lines.push(`身強弱影響：${personality['strengthImpact']}`);
        }

        // Phase 12g.6 Gap 1 — polarity-aware personalityDimensions injection
        // Surfaces 月令格主導 + 月干透副主導 keywords (Phase 12g.4 Fix 1).
        // Doctrine: 子平真詮·論用神「月令為提綱」.
        // AI prompt rule (love_personality 寫作規則) requires this block as PRIMARY
        // narrative source, with archetype/elementStyle as SECONDARY context.
        const dimensions = (personality['personalityDimensions'] || []) as Array<Record<string, unknown>>;
        if (dimensions.length > 0) {
          const layerLabel = (layer: string) =>
            layer === 'yueling_dominant'
              ? '月令格主導'
              : layer === 'month_stem_secondary'
                ? '月干透副主導'
                : layer;
          const citations = dimensions
            .map((d) => d['citation'] as string)
            .filter(Boolean);
          const citationStr = citations.length > 0 ? `,出處:${citations.join(' / ')}` : '';
          const dimLines: string[] = [
            `\n性格維度 (polarity-aware,必須優先引用${citationStr}):`,
          ];
          for (const d of dimensions) {
            const layer = layerLabel((d['layer'] as string) || '');
            const tg = d['tenGod'] || '';
            const role = d['role'] || '';
            const keywords = (d['keywords'] || []) as string[];
            dimLines.push(
              `- ${layer}：${tg}（${role}）— 關鍵詞：${keywords.join('、')}`,
            );
          }
          lines.push(dimLines.join('\n'));
        } else {
          // Sentinel for empty fallback (debuggability)
          lines.push('\n性格維度：(無 — fallback 至 archetype/elementStyle)');
        }
      }

      // Marriage timing indicators
      const timing = enhanced['marriageTimingIndicators'] as Record<string, unknown> | undefined;
      if (timing) {
        const early = (timing['earlySignals'] || []) as string[];
        const late = (timing['lateSignals'] || []) as string[];
        if (early.length > 0) lines.push(`\n早婚指標：${early.join('、')}`);
        if (late.length > 0) lines.push(`晚婚指標：${late.join('、')}`);
        const favLPs = (timing['favorableLuckPeriods'] || []) as Array<Record<string, unknown>>;
        if (favLPs.length > 0) {
          lines.push(`有利大運：${favLPs.map(lp => `${lp['startYear']}-${lp['endYear']}（${lp['reason']}）`).join('、')}`);
        }
      }

      // Partner recommendations
      const partner = enhanced['partnerRecommendations'] as Record<string, unknown> | undefined;
      if (partner) {
        const favPrimary = (partner['favorablePrimary'] || []) as string[];
        const favSecondary = (partner['favorableSecondary'] || []) as string[];
        const avoidance = (partner['avoidance'] || []) as Array<Record<string, unknown>>;
        if (favPrimary.length > 0) lines.push(`\n最佳生肖（配偶宮）：${favPrimary.join('、')}`);
        if (favSecondary.length > 0) lines.push(`次佳生肖（年支）：${favSecondary.join('、')}`);
        if (avoidance.length > 0) {
          lines.push(`避開生肖：${avoidance.map(a => `${a['zodiac']}（${a['type']}）`).join('、')}`);
        }
        if (partner['seasonRecommendation']) lines.push(`季節建議：${partner['seasonRecommendation']}`);
        if (partner['elementRecommendation']) lines.push(`五行建議：${partner['elementRecommendation']}`);
      }

      result = result.replace(/\{\{lovePreAnalysis\}\}/g, lines.join('\n'));
    }

    // Call 1 Anchors — read from narrativeAnchors
    const anchors = enhanced['narrativeAnchors'] as Record<string, string> | undefined;
    if (anchors) {
      for (const [key, text] of Object.entries(anchors)) {
        const placeholder = `{{anchors_${key}}}`;
        if (result.includes(placeholder)) {
          result = result.replace(new RegExp(placeholder.replace(/[{}]/g, '\\$&'), 'g'), text || '（無數據）');
        }
      }
    }
    // Clear any remaining anchor placeholders
    result = result.replace(/\{\{anchors_[a-z_]+\}\}/g, '（無數據）');

    // Love context bridge (Call 2)
    if (result.includes('{{loveContextBridge}}')) {
      const bridgeLines: string[] = [];
      const preAnalysis2 = data['preAnalysis'] as Record<string, unknown> | undefined;
      const sv2 = preAnalysis2?.['strengthV2'] as Record<string, unknown> | undefined;
      if (sv2) {
        const cls2 = STRENGTH_V2_ZH[(sv2['classification'] as string) || ''] || '';
        const sc2 = sv2['score'] || 0;
        bridgeLines.push(`⚠️ 日主強弱（以此為準）：${cls2}（${sc2}/100）`);
      }
      const spouse = enhanced['spouseStarAnalysis'] as Record<string, unknown> | undefined;
      if (spouse) {
        bridgeLines.push(`配偶星：${spouse['spouseStar']}（${spouse['spouseRole']}）`);
      }
      const peach = enhanced['peachBlossoms'] as Record<string, unknown> | undefined;
      if (peach) {
        bridgeLines.push(`桃花概況：${peach['summary'] || ''}`);
      }
      result = result.replace(/\{\{loveContextBridge\}\}/g, bridgeLines.join('\n'));
    }

    // Active luck period (Call 2)
    if (result.includes('{{loveActiveLuckPeriod}}')) {
      const timing = enhanced['marriageTimingIndicators'] as Record<string, unknown> | undefined;
      const activeLp = timing?.['activeLuckPeriod'] as Record<string, unknown> | undefined;
      if (activeLp) {
        const lpTG = activeLp['tenGod'] as string;
        const lpTGTrans = TEN_GOD_LOVE_TRANSLATION[lpTG] || lpTG;
        result = result.replace(/\{\{loveActiveLuckPeriod\}\}/g,
          `${activeLp['stem']}${activeLp['branch']}大運（${activeLp['startYear']}-${activeLp['endYear']}），十神：${lpTG}（→${lpTGTrans}）`);
      } else {
        result = result.replace(/\{\{loveActiveLuckPeriod\}\}/g, '（未提供）');
      }
    }

    // Annual love forecasts anchors (Call 2) — ENHANCED with cross-reference signals
    if (result.includes('{{anchors_annual_love_forecasts}}')) {
      const annuals = (enhanced['annualForecasts'] || []) as Array<Record<string, unknown>>;
      const anchorLines: string[] = [];
      let idx = 1;
      let prevLpContext: string | null = null;
      for (const af of annuals) {
        // M3 fix: Python outputs 'stemTenGod', not 'tenGod'
        const yearTG = (af['stemTenGod'] || af['tenGod'] || '') as string;
        const yearTGTrans = TEN_GOD_LOVE_TRANSLATION[yearTG] || yearTG;

        // Extract LP ten god from lpContext format "甲辰（偏官）" into explicit labeled field
        const lpContextRaw = (af['lpContext'] || '（無）') as string;
        const lpTenGodMatch = lpContextRaw.match(/（(.+?)）/);
        const lpTenGod = lpTenGodMatch ? lpTenGodMatch[1] : '';
        const lpTenGodTrans = lpTenGod ? (TEN_GOD_LOVE_TRANSLATION[lpTenGod] || lpTenGod) : '';

        // Build LP anchor text with explicit ten god field (instead of buried parenthetical)
        let lpAnchorText = `大運背景：${lpContextRaw}`;
        if (lpTenGod) {
          lpAnchorText += `，大運十神：「${lpTenGod}」（→${lpTenGodTrans}）——⚠️ 此大運十神標籤不可更改`;
        }

        let anchor = `${idx}. ⚠️ ${af['year']}年：` +
          `流年十神為「${yearTG}」（翻譯：${yearTGTrans}），` +
          `天干角色：${af['stemRole'] || ''}，` +
          `${lpAnchorText}，` +
          `吉凶判定為「${af['auspiciousness']}」——此吉凶等級不可更改`;

        // Cross-reference signals for richer narrative guidance
        const signals: string[] = [];
        if (af['isGoodYear']) signals.push(`桃花訊號：${af['goodYearType']}`);
        if (af['isDangerYear']) signals.push(`桃花劫：${af['dangerYearTrigger']}`);
        if (af['isChangeYear']) signals.push(`感情變動：${af['changeYearType']}`);
        if (af['isVoid']) signals.push('空亡年');

        if (signals.length > 0) {
          anchor += `。${signals.join('、')}`;
        }
        // Narrative guidance for conflicted years
        if (af['isGoodYear'] && af['isDangerYear']) {
          anchor += `。⚠️ 敘述中必須同時提及桃花機會和桃花劫風險`;
        }

        // LP transition detection — separate line BEFORE the year's anchor for visibility
        const currentLpContext = (af['lpContext'] || '') as string;
        if (prevLpContext !== null && currentLpContext !== prevLpContext) {
          const transitionLine = `\n⚠️⚠️ ${af['year']}年大運切換！從「${prevLpContext || '無'}」進入「${currentLpContext}」，感情階段背景改變——AI 必須在此年敘述中明確指出大運切換`;
          anchorLines.push(transitionLine);
        }
        prevLpContext = currentLpContext;

        anchorLines.push(anchor);
        idx++;
      }
      if (anchorLines.length === 0) anchorLines.push('1. （無年度預測數據）');
      result = result.replace(/\{\{anchors_annual_love_forecasts\}\}/g, anchorLines.join('\n'));
    }

    // Monthly love forecasts anchors (Call 2) — ENHANCED with romance signals
    if (result.includes('{{anchors_monthly_love_forecasts}}')) {
      const monthlies = (enhanced['monthlyForecasts'] || []) as Array<Record<string, unknown>>;
      const anchorLines: string[] = [];
      let idx = 1;
      for (const mf of monthlies) {
        // Support both stemTenGod (new) and tenGod (old) field names
        const mfTG = ((mf['stemTenGod'] || mf['tenGod'] || '') as string);
        const mfTGTrans = TEN_GOD_LOVE_TRANSLATION[mfTG] || mfTG;

        let anchor = `${idx}. ${mf['month']}月：` +
          `十神為「${mfTG}」（翻譯：${mfTGTrans}），` +
          `天干角色：${mf['stemRole'] || ''}，` +
          `吉凶為「${mf['auspiciousness']}」——此吉凶等級不可更改`;

        // Romance signals
        const signals: string[] = [];
        if (mf['hasRomanceStar']) signals.push('桃花月');
        if (mf['isVoid']) signals.push('空亡月');
        const ints = (mf['interactions'] || []) as string[];
        if (ints.length > 0) signals.push(`配偶宮互動：${ints.join('、')}`);

        if (signals.length > 0) {
          anchor += `。${signals.join('、')}`;
        }

        anchorLines.push(anchor);
        idx++;
      }
      if (anchorLines.length === 0) anchorLines.push('1. （無月度預測數據）');
      result = result.replace(/\{\{anchors_monthly_love_forecasts\}\}/g, anchorLines.join('\n'));
    }

    // Annual love forecasts data (Call 2) — ENHANCED with cross-reference signals
    if (result.includes('{{loveAnnualForecasts}}')) {
      const annuals = (enhanced['annualForecasts'] || []) as Array<Record<string, unknown>>;
      const afLines: string[] = [];
      for (const af of annuals) {
        // M3 fix: Python outputs 'stemTenGod', not 'tenGod'
        const yearTenGod = (af['stemTenGod'] || af['tenGod'] || '') as string;
        const yearTGTrans = TEN_GOD_LOVE_TRANSLATION[yearTenGod] || yearTenGod;
        // Extract LP ten god into explicit field (matching anchor pattern)
        const dataLpContext = (af['lpContext'] || '') as string;
        const dataLpTGMatch = dataLpContext.match(/（(.+?)）/);
        const dataLpTG = dataLpTGMatch ? dataLpTGMatch[1] : '';
        const dataLpTGTrans = dataLpTG ? (TEN_GOD_LOVE_TRANSLATION[dataLpTG] || dataLpTG) : '';
        const line = [
          `${af['year']}年（${af['stem']}${af['branch']}年）`,
          `流年十神：${yearTenGod}（→${yearTGTrans}）`,
          `天干角色：${af['stemRole'] || ''}`,
          `大運背景：${af['lpContext'] || '（無）'}`,
          ...(dataLpTG ? [`大運十神：${dataLpTG}（→${dataLpTGTrans}）`] : []),
          `吉凶：${af['auspiciousness']}`,
        ];
        // Romance cross-references (from Part A scoring)
        if (af['isGoodYear']) line.push(`桃花訊號：${af['goodYearType']}`);
        if (af['isDangerYear']) line.push(`桃花劫訊號：${af['dangerYearTrigger']}`);
        if (af['isChangeYear']) line.push(`感情變動：${af['changeYearType']}`);
        if (af['isVoid']) line.push(`空亡年`);
        // Branch interactions with day branch
        const ints = (af['interactions'] || []) as string[];
        if (ints.length > 0) line.push(`配偶宮互動：${ints.join('、')}`);
        afLines.push(line.join(' / '));
      }
      result = result.replace(/\{\{loveAnnualForecasts\}\}/g, afLines.join('\n'));
    }

    // Monthly love forecasts data (Call 2) — ENHANCED with romance signals
    if (result.includes('{{loveMonthlyForecasts}}')) {
      const monthlies = (enhanced['monthlyForecasts'] || []) as Array<Record<string, unknown>>;
      const mfLines: string[] = [];
      for (const mf of monthlies) {
        // Support both stemTenGod (new) and tenGod (old) field names
        const mfTenGod = ((mf['stemTenGod'] || mf['tenGod'] || '') as string);
        const mfTGTrans = TEN_GOD_LOVE_TRANSLATION[mfTenGod] || mfTenGod;
        const line = [
          `${mf['month']}月（${mf['stem']}${mf['branch']}）`,
          `十神：${mfTenGod}（→${mfTGTrans}）`,
          `天干角色：${mf['stemRole'] || ''}`,
          `吉凶：${mf['auspiciousness']}`,
        ];
        if (mf['hasRomanceStar']) line.push('桃花月');
        if (mf['isVoid']) line.push('空亡月');
        const ints = (mf['interactions'] || []) as string[];
        if (ints.length > 0) line.push(`配偶宮互動：${ints.join('、')}`);
        mfLines.push(line.join(' / '));
      }
      result = result.replace(/\{\{loveMonthlyForecasts\}\}/g, mfLines.join('\n'));
    }

    return result;
  }

  // ============================================================
  // Compatibility Romance V2 — Three-Call Generation
  // ============================================================

  /**
   * Generate Compatibility Romance V2 interpretation using 3 parallel AI calls.
   * Call 1: Per-person profiles + personality + enrichment + wealth (8 sections)
   * Call 2: Cross-chart sweetness/stability + crisis + advice (6 sections)
   * Call 3: Annual love forecasts + compatibility summary (3 sections)
   */
  async generateCompatibilityRomanceV2(
    calculationData: Record<string, unknown>,
    userId?: string,
    readingId?: string,
  ): Promise<AIGenerationResult> {
    if (this.providers.length === 0) {
      throw new Error('No AI providers configured');
    }

    // Compatibility V2 uses 3 parallel AI calls — needs longer per-call timeout
    const timeoutMs = this.getCompatTimeoutMs();

    const { systemPrompt, call1User, call2User, call3User } =
      this.buildCompatibilityRomanceV2Prompts(calculationData);

    let lastError: Error | undefined;

    for (const providerConfig of this.providers) {
      try {
        // Fire all 3 calls in PARALLEL (context bridges are deterministic, not AI-dependent)
        const startTime = Date.now();

        const [r1, r2, r3] = await Promise.allSettled([
          this.callProviderWithTimeout(providerConfig, systemPrompt, call1User, timeoutMs),
          this.callProviderWithTimeout(providerConfig, systemPrompt, call2User, timeoutMs),
          this.callProviderWithTimeout(providerConfig, systemPrompt, call3User, timeoutMs),
        ]);

        // Check for failures — at least Call 1 must succeed
        if (r1.status === 'rejected') throw r1.reason;
        const result1 = r1.value;
        const result2 = r2.status === 'fulfilled' ? r2.value : null;
        const result3 = r3.status === 'fulfilled' ? r3.value : null;

        if (r2.status === 'rejected') {
          this.logger.warn(`Compat V2 Call 2 failed: ${(r2.reason as Error)?.message}`);
        }
        if (r3.status === 'rejected') {
          this.logger.warn(`Compat V2 Call 3 failed: ${(r3.reason as Error)?.message}`);
        }

        const latencyMs = Date.now() - startTime;

        let sections: Record<string, InterpretationSection> = {};
        let summary: InterpretationSection = { preview: '', full: '' };
        let totalInputTokens = 0;
        let totalOutputTokens = 0;

        /**
         * ⚠️ Record EVERY fulfilled call, and do it here rather than once at the
         * end.
         *
         * `callProviderWithTimeout` checks the cap and holds a slot, but it does
         * NOT record — each generator logs its own usage. This one did not, so
         * the app's single most expensive action (3 parallel calls, 3 credits,
         * ~$0.70 a reveal) contributed exactly $0.00 to the figure the breaker
         * reads. That is the same blindness S2 was built to end, hiding inside
         * the file the CI guard marks compliant because its OTHER generators log.
         *
         * Per-call, because `Promise.allSettled` means calls 2 and 3 can fail
         * independently — a summed record at the end would be skipped entirely
         * when call 1 rejects, after all three had already spent.
         */
        const recordCall = (r: { inputTokens: number; outputTokens: number }) =>
          this.logUsage(
            userId,
            readingId,
            providerConfig,
            {
              tokenUsage: {
                inputTokens: r.inputTokens,
                outputTokens: r.outputTokens,
              },
              latencyMs,
              isCacheHit: false,
            },
            ReadingType.COMPATIBILITY,
          ).catch(() => {});

        // Parse Call 1
        recordCall(result1);
        totalInputTokens += result1.inputTokens;
        totalOutputTokens += result1.outputTokens;
        // Use parseAIResponse directly (generic JSON parser) — avoid parseLifetimeV2CallResponse
        // which falls back to LIFETIME_V2_PROMPTS keys (wrong for Compat V2)
        const parsed1 = this.parseAIResponse(result1.content, ReadingType.COMPATIBILITY);
        if (Object.keys(parsed1.sections).length === 0) {
          const extracted = this.extractCompletedSections(result1.content, COMPAT_V2_SECTIONS.CALL1, new Set<string>());
          Object.assign(parsed1.sections, extracted);
        }
        const { result: fixed1 } = this.autoFixAllSections(parsed1, calculationData);
        sections = { ...sections, ...fixed1.sections };

        // Parse Call 2 (may be null if timed out — partial result still useful)
        if (result2) {
          recordCall(result2);
          totalInputTokens += result2.inputTokens;
          totalOutputTokens += result2.outputTokens;
          const parsed2 = this.parseAIResponse(result2.content, ReadingType.COMPATIBILITY);
          if (Object.keys(parsed2.sections).length === 0) {
            const extracted = this.extractCompletedSections(result2.content, COMPAT_V2_SECTIONS.CALL2, new Set<string>());
            Object.assign(parsed2.sections, extracted);
          }
          const { result: fixed2 } = this.autoFixAllSections(parsed2, calculationData);
          sections = { ...sections, ...fixed2.sections };
        }

        // Parse Call 3 (may be null if timed out — partial result still useful)
        if (result3) {
          recordCall(result3);
          totalInputTokens += result3.inputTokens;
          totalOutputTokens += result3.outputTokens;
          const parsed3 = this.parseAIResponse(result3.content, ReadingType.COMPATIBILITY);
          if (Object.keys(parsed3.sections).length === 0) {
            const extracted = this.extractCompletedSections(result3.content, COMPAT_V2_SECTIONS.CALL3, new Set<string>());
            Object.assign(parsed3.sections, extracted);
          }
          const { result: fixed3 } = this.autoFixAllSections(parsed3, calculationData);
          sections = { ...sections, ...fixed3.sections };
          if (fixed3.summary && (fixed3.summary.preview || fixed3.summary.full)) {
            summary = fixed3.summary;
          }
        }

        const totalCost =
          this.priceOrZero(providerConfig.model, { inputTokens: totalInputTokens, outputTokens: totalOutputTokens });

        this.logger.log(
          `Compat Romance V2 generated via ${providerConfig.provider} in ${latencyMs}ms, ` +
          `${totalInputTokens}+${totalOutputTokens} tokens, $${totalCost.toFixed(4)}, ` +
          `${Object.keys(sections).length} sections`,
        );

        const interpretation: AIInterpretationResult & { schemaVersion: string } = {
          sections,
          summary,
          schemaVersion: 'v2',
        };

        return {
          interpretation,
          provider: providerConfig.provider,
          model: providerConfig.model,
          tokenUsage: {
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            totalTokens: totalInputTokens + totalOutputTokens,
            estimatedCostUsd: totalCost,
          },
          latencyMs,
          isCacheHit: false,
        };
      } catch (err: unknown) {
        // ⚠️ Our OWN refusals must NOT fail over to the next provider.
        //
        // `isRetryableError` already refuses to retry AI_BUSY / AI_SPEND_CAP —
        // but that governs the INNER retry loop only, and this outer loop caught
        // everything and tried the next provider anyway, undoing the same fix one
        // level up. One request then queued once PER provider (3 × the 15s
        // reading-pool timeout = 45s of queue occupancy applied exactly when the
        // pool is full), fired the cap's Sentry alert three times, and finally
        // threw a plain `Error('All AI providers failed…')` — so the typed 503
        // body was gone and no caller downstream could recognise it.
        if (isSelfRefusal(err)) throw err;
        const message = err instanceof Error ? err.message : String(err);
        lastError = new Error(`${providerConfig.provider}: ${message}`);
        this.logger.warn(`Compat Romance V2 interpretation failed: ${message}`);
        continue;
      }
    }

    throw lastError || new Error('All providers failed for compatibility romance V2');
  }

  /**
   * Stream Compatibility Romance V2 interpretation via SSE.
   */
  streamCompatibilityRomanceV2(
    calculationData: Record<string, unknown>,
    comparisonId: string,
    /**
     * Ob1 #12 — REQUIRED. A streamed reading used to log `userIdHash: null`,
     * so the most expensive generation in the app could be attributed to no
     * account. An optional parameter would let the next caller reintroduce
     * that silently; a required one makes it a compile error.
     */
    userId: string | null,
  ): Observable<MessageEvent> {
    return new Observable((subscriber: Subscriber<MessageEvent>) => {
      this._executeStreamCompatRomanceV2(calculationData, comparisonId, userId, subscriber)
        .catch((err) => {
          const message = err instanceof Error ? err.message : 'Stream failed';
          subscriber.next({
            data: JSON.stringify({ message }),
            type: 'error',
          } as MessageEvent);
          subscriber.complete();
        });
    });
  }

  private async _executeStreamCompatRomanceV2(
    calculationData: Record<string, unknown>,
    comparisonId: string,
    userId: string | null,
    subscriber: Subscriber<MessageEvent>,
  ) {
    const startTime = Date.now();
    const timeoutMs = parseInt(
      this.configService.get<string>('AI_STREAM_TIMEOUT_MS') ||
      this.configService.get<string>('AI_CALL_TIMEOUT_MS') || '300000',
      10,
    );
    this.logger.log(`[CompatV2Stream] START comparisonId=${comparisonId}, timeoutMs=${timeoutMs} (5min/call)`);

    if (this.providers.length === 0) {
      throw new Error('No AI providers configured');
    }

    const { systemPrompt, call1User, call2User, call3User } =
      this.buildCompatibilityRomanceV2Prompts(calculationData);

    this.logger.log(`[CompatV2Stream] Prompts built — system=${systemPrompt.length}chars, call1=${call1User.length}chars, call2=${call2User.length}chars, call3=${call3User.length}chars`);

    // Heartbeat to keep SSE alive
    const heartbeatInterval = setInterval(() => {
      subscriber.next({ data: '', type: 'heartbeat' } as MessageEvent);
    }, 15000);

    let activeTimeout!: ReturnType<typeof setTimeout>;

    try {
      let v2Succeeded = false;
      let totalSections = 0;

      for (const providerConfig of this.providers) {
        this.logger.log(`[CompatV2Stream] Trying provider=${providerConfig.provider}, model=${providerConfig.model}`);
        try {
          // === Call 1: Stream per-person sections ===
          const call1Sections: Record<string, InterpretationSection> = {};
          let call1Buffer = '';
          let call1ChunkCount = 0;

          const call1Controller = new AbortController();
          // #8 — armed on S1 slot acquisition, not before. See the reading
          // Call 1 site: queue wait must not be charged to the provider budget.
          const armCompatCall1 = () => {
            activeTimeout = setTimeout(() => {
              this.logger.warn(`[CompatV2Stream] Call 1 TIMEOUT after ${timeoutMs}ms`);
              call1Controller.abort();
            }, timeoutMs);
          };

          const call1ExtractedKeys = new Set<string>();
          const call1Keys = [...COMPAT_V2_SECTIONS.CALL1];
          this.logger.log(`[CompatV2Stream] Call 1 START — expecting keys: ${call1Keys.join(', ')}`);

          try {
            const streamGen = this.streamProvider(
              providerConfig, systemPrompt, call1User, call1Controller.signal,
              undefined,
              {
                route: 'stream:COMPATIBILITY:call1',
                userId,
                readingType: ReadingType.COMPATIBILITY,
              },
              armCompatCall1,
            );

            for await (const chunk of streamGen) {
              call1Buffer += chunk;
              call1ChunkCount++;

              // Log progress every 50 chunks
              if (call1ChunkCount % 50 === 0) {
                this.logger.log(`[CompatV2Stream] Call 1 chunk #${call1ChunkCount}, buffer=${call1Buffer.length}chars, extracted=${call1ExtractedKeys.size}/${call1Keys.length} sections`);
              }

              const newSections = this.extractCompletedSections(
                call1Buffer, call1Keys, call1ExtractedKeys,
              );

              for (const [key, rawSection] of Object.entries(newSections)) {
                const { section } = this.autoFixSection(key, rawSection, calculationData);
                call1Sections[key] = section;
                totalSections++;
                this.logger.log(`[CompatV2Stream] Call 1 SECTION EMITTED: ${key} (${section.full?.length || 0}chars)`);
                subscriber.next({
                  data: JSON.stringify({ key, preview: section.preview, full: section.full }),
                  type: 'section_complete',
                } as MessageEvent);
              }
            }

            this.logger.log(`[CompatV2Stream] Call 1 stream COMPLETE — ${call1ChunkCount} chunks, buffer=${call1Buffer.length}chars, ${Object.keys(call1Sections).length} sections extracted during stream`);

            // Parse remaining from complete buffer — use generic parser (NOT parseLifetimeV2CallResponse
            // which falls back to LIFETIME_V2_PROMPTS keys, wrong for Compat V2)
            const finalParsed1 = this.parseAIResponse(call1Buffer, ReadingType.COMPATIBILITY);
            if (Object.keys(finalParsed1.sections).length === 0) {
              const extracted = this.extractCompletedSections(call1Buffer, COMPAT_V2_SECTIONS.CALL1, call1ExtractedKeys);
              Object.assign(finalParsed1.sections, extracted);
            }
            const finalParsed1Keys = Object.keys(finalParsed1.sections);
            this.logger.log(`[CompatV2Stream] Call 1 final parse found ${finalParsed1Keys.length} sections: ${finalParsed1Keys.join(', ')}`);

            for (const [key, rawSection] of Object.entries(finalParsed1.sections)) {
              if (!call1Sections[key]) {
                const { section } = this.autoFixSection(key, rawSection, calculationData);
                call1Sections[key] = section;
                totalSections++;
                this.logger.log(`[CompatV2Stream] Call 1 LATE SECTION: ${key}`);
                subscriber.next({
                  data: JSON.stringify({ key, preview: section.preview, full: section.full }),
                  type: 'section_complete',
                } as MessageEvent);
              }
            }
          } catch (streamErr) {
            const errMsg = streamErr instanceof Error ? streamErr.message : String(streamErr);
            const errName = (streamErr as Error).name || 'unknown';
            this.logger.warn(`[CompatV2Stream] Call 1 STREAM ERROR: name=${errName}, message=${errMsg}, chunks=${call1ChunkCount}, buffer=${call1Buffer.length}chars, extracted=${call1ExtractedKeys.size} sections`);

            // Try to salvage sections from partial buffer
            if (call1Buffer.length > 100) {
              this.logger.log(`[CompatV2Stream] Call 1 attempting salvage from ${call1Buffer.length}char buffer...`);
              try {
                const salvaged = this.parseAIResponse(call1Buffer, ReadingType.COMPATIBILITY);
                if (Object.keys(salvaged.sections).length === 0) {
                  const extracted = this.extractCompletedSections(call1Buffer, COMPAT_V2_SECTIONS.CALL1, call1ExtractedKeys);
                  Object.assign(salvaged.sections, extracted);
                }
                for (const [key, rawSection] of Object.entries(salvaged.sections)) {
                  if (!call1Sections[key]) {
                    const { section } = this.autoFixSection(key, rawSection, calculationData);
                    call1Sections[key] = section;
                    totalSections++;
                    this.logger.log(`[CompatV2Stream] Call 1 SALVAGED: ${key}`);
                    subscriber.next({
                      data: JSON.stringify({ key, preview: section.preview, full: section.full }),
                      type: 'section_complete',
                    } as MessageEvent);
                  }
                }
              } catch (salErr) {
                this.logger.warn(`[CompatV2Stream] Call 1 salvage failed: ${salErr}`);
              }
            }
          }
          clearTimeout(activeTimeout);
          this.logger.log(`[CompatV2Stream] Call 1 DONE — ${Object.keys(call1Sections).length} total sections, elapsed=${Date.now()-startTime}ms`);

          subscriber.next({
            data: JSON.stringify({ call: 1 }),
            type: 'call_complete',
          } as MessageEvent);

          // === Call 2: Stream cross-chart sections ===
          this.logger.log(`[CompatV2Stream] Call 2 START — elapsed=${Date.now()-startTime}ms`);
          const call2Sections: Record<string, InterpretationSection> = {};
          const call2Controller = new AbortController();
          // #8 — see Call 1 above.
          const armCompatCall2 = () => {
            activeTimeout = setTimeout(() => {
              this.logger.warn(`[CompatV2Stream] Call 2 TIMEOUT after ${timeoutMs}ms`);
              call2Controller.abort();
            }, timeoutMs);
          };

          const call2ExtractedKeys = new Set<string>();
          const call2Keys = [...COMPAT_V2_SECTIONS.CALL2];
          let call2Buffer = '';
          let call2ChunkCount = 0;

          try {
            const streamGen2 = this.streamProvider(
              providerConfig, systemPrompt, call2User, call2Controller.signal,
              undefined,
              {
                route: 'stream:COMPATIBILITY:call2',
                userId,
                readingType: ReadingType.COMPATIBILITY,
              },
              armCompatCall2,
            );

            for await (const chunk of streamGen2) {
              call2Buffer += chunk;
              call2ChunkCount++;

              const newSections = this.extractCompletedSections(
                call2Buffer, call2Keys, call2ExtractedKeys,
              );

              for (const [key, rawSection] of Object.entries(newSections)) {
                const { section } = this.autoFixSection(key, rawSection, calculationData);
                call2Sections[key] = section;
                totalSections++;
                this.logger.log(`[CompatV2Stream] Call 2 SECTION EMITTED: ${key} (${section.full?.length || 0}chars)`);
                subscriber.next({
                  data: JSON.stringify({ key, preview: section.preview, full: section.full }),
                  type: 'section_complete',
                } as MessageEvent);
              }
            }

            this.logger.log(`[CompatV2Stream] Call 2 stream COMPLETE — ${call2ChunkCount} chunks, buffer=${call2Buffer.length}chars, ${Object.keys(call2Sections).length} sections extracted during stream`);

            // Parse remaining from complete buffer — use generic parser (NOT parseLifetimeV2CallResponse)
            const finalParsed2 = this.parseAIResponse(call2Buffer, ReadingType.COMPATIBILITY);
            if (Object.keys(finalParsed2.sections).length === 0) {
              const extracted = this.extractCompletedSections(call2Buffer, COMPAT_V2_SECTIONS.CALL2, call2ExtractedKeys);
              Object.assign(finalParsed2.sections, extracted);
            }
            for (const [key, rawSection] of Object.entries(finalParsed2.sections)) {
              if (!call2Sections[key]) {
                const { section } = this.autoFixSection(key, rawSection, calculationData);
                call2Sections[key] = section;
                totalSections++;
                this.logger.log(`[CompatV2Stream] Call 2 LATE SECTION: ${key}`);
                subscriber.next({
                  data: JSON.stringify({ key, preview: section.preview, full: section.full }),
                  type: 'section_complete',
                } as MessageEvent);
              }
            }
          } catch (streamErr) {
            const errMsg = streamErr instanceof Error ? streamErr.message : String(streamErr);
            this.logger.warn(`[CompatV2Stream] Call 2 STREAM ERROR: ${errMsg}, chunks=${call2ChunkCount}, buffer=${call2Buffer.length}chars`);

            // Try to salvage sections from partial buffer
            if (call2Buffer.length > 100) {
              try {
                const salvaged = this.parseAIResponse(call2Buffer, ReadingType.COMPATIBILITY);
                if (Object.keys(salvaged.sections).length === 0) {
                  const extracted = this.extractCompletedSections(call2Buffer, COMPAT_V2_SECTIONS.CALL2, call2ExtractedKeys);
                  Object.assign(salvaged.sections, extracted);
                }
                for (const [key, rawSection] of Object.entries(salvaged.sections)) {
                  if (!call2Sections[key]) {
                    const { section } = this.autoFixSection(key, rawSection, calculationData);
                    call2Sections[key] = section;
                    totalSections++;
                    this.logger.log(`[CompatV2Stream] Call 2 SALVAGED: ${key}`);
                    subscriber.next({
                      data: JSON.stringify({ key, preview: section.preview, full: section.full }),
                      type: 'section_complete',
                    } as MessageEvent);
                  }
                }
              } catch (salErr) {
                this.logger.warn(`[CompatV2Stream] Call 2 salvage failed: ${salErr}`);
              }
            }
          }
          clearTimeout(activeTimeout);
          this.logger.log(`[CompatV2Stream] Call 2 DONE — ${Object.keys(call2Sections).length} total sections, elapsed=${Date.now()-startTime}ms`);

          subscriber.next({
            data: JSON.stringify({ call: 2 }),
            type: 'call_complete',
          } as MessageEvent);

          // === Call 3: Stream annual + summary sections ===
          this.logger.log(`[CompatV2Stream] Call 3 START — elapsed=${Date.now()-startTime}ms`);
          const call3Sections: Record<string, InterpretationSection> = {};
          let call3Summary: InterpretationSection = { preview: '', full: '' };
          const call3Controller = new AbortController();
          // #8 — see Call 1 above.
          const armCompatCall3 = () => {
            activeTimeout = setTimeout(() => {
              this.logger.warn(`[CompatV2Stream] Call 3 TIMEOUT after ${timeoutMs}ms`);
              call3Controller.abort();
            }, timeoutMs);
          };

          const call3ExtractedKeys = new Set<string>();
          const call3Keys = [...COMPAT_V2_SECTIONS.CALL3];
          let call3Buffer = '';
          let call3ChunkCount = 0;

          try {
            const streamGen3 = this.streamProvider(
              providerConfig, systemPrompt, call3User, call3Controller.signal,
              undefined,
              {
                route: 'stream:COMPATIBILITY:call3',
                userId,
                readingType: ReadingType.COMPATIBILITY,
              },
              armCompatCall3,
            );

            for await (const chunk of streamGen3) {
              call3Buffer += chunk;
              call3ChunkCount++;

              const newSections = this.extractCompletedSections(
                call3Buffer, call3Keys, call3ExtractedKeys,
              );

              for (const [key, rawSection] of Object.entries(newSections)) {
                const { section } = this.autoFixSection(key, rawSection, calculationData);
                call3Sections[key] = section;
                totalSections++;
                this.logger.log(`[CompatV2Stream] Call 3 SECTION EMITTED: ${key} (${section.full?.length || 0}chars)`);
                subscriber.next({
                  data: JSON.stringify({ key, preview: section.preview, full: section.full }),
                  type: 'section_complete',
                } as MessageEvent);
              }
            }

            this.logger.log(`[CompatV2Stream] Call 3 stream COMPLETE — ${call3ChunkCount} chunks, buffer=${call3Buffer.length}chars, ${Object.keys(call3Sections).length} sections extracted during stream`);

            // Parse remaining from complete buffer — use generic parser (NOT parseLifetimeV2CallResponse)
            const finalParsed3 = this.parseAIResponse(call3Buffer, ReadingType.COMPATIBILITY);
            if (Object.keys(finalParsed3.sections).length === 0) {
              const extracted = this.extractCompletedSections(call3Buffer, COMPAT_V2_SECTIONS.CALL3, call3ExtractedKeys);
              Object.assign(finalParsed3.sections, extracted);
            }
            for (const [key, rawSection] of Object.entries(finalParsed3.sections)) {
              if (!call3Sections[key]) {
                const { section } = this.autoFixSection(key, rawSection, calculationData);
                call3Sections[key] = section;
                totalSections++;
                this.logger.log(`[CompatV2Stream] Call 3 LATE SECTION: ${key}`);
                subscriber.next({
                  data: JSON.stringify({ key, preview: section.preview, full: section.full }),
                  type: 'section_complete',
                } as MessageEvent);
              }
            }

            // Extract summary from final parse
            if (finalParsed3.summary && (finalParsed3.summary.preview || finalParsed3.summary.full)) {
              const { section: fixedSummary } = this.autoFixSection('compatibility_summary', finalParsed3.summary, calculationData);
              call3Summary = fixedSummary;
            }
          } catch (streamErr) {
            const errMsg = streamErr instanceof Error ? streamErr.message : String(streamErr);
            this.logger.warn(`[CompatV2Stream] Call 3 STREAM ERROR: ${errMsg}, chunks=${call3ChunkCount}, buffer=${call3Buffer.length}chars`);

            // Try to salvage sections from partial buffer
            if (call3Buffer.length > 100) {
              try {
                const salvaged = this.parseAIResponse(call3Buffer, ReadingType.COMPATIBILITY);
                if (Object.keys(salvaged.sections).length === 0) {
                  const extracted = this.extractCompletedSections(call3Buffer, COMPAT_V2_SECTIONS.CALL3, call3ExtractedKeys);
                  Object.assign(salvaged.sections, extracted);
                }
                for (const [key, rawSection] of Object.entries(salvaged.sections)) {
                  if (!call3Sections[key]) {
                    const { section } = this.autoFixSection(key, rawSection, calculationData);
                    call3Sections[key] = section;
                    totalSections++;
                    this.logger.log(`[CompatV2Stream] Call 3 SALVAGED: ${key}`);
                    subscriber.next({
                      data: JSON.stringify({ key, preview: section.preview, full: section.full }),
                      type: 'section_complete',
                    } as MessageEvent);
                  }
                }
                if (salvaged.summary && (salvaged.summary.preview || salvaged.summary.full)) {
                  call3Summary = salvaged.summary;
                }
              } catch (salErr) {
                this.logger.warn(`[CompatV2Stream] Call 3 salvage failed: ${salErr}`);
              }
            }
          }
          clearTimeout(activeTimeout);
          this.logger.log(`[CompatV2Stream] Call 3 DONE — ${Object.keys(call3Sections).length} total sections, elapsed=${Date.now()-startTime}ms`);

          subscriber.next({
            data: JSON.stringify({ call: 3 }),
            type: 'call_complete',
          } as MessageEvent);

          // Emit summary
          if (call3Summary.preview || call3Summary.full) {
            subscriber.next({
              data: JSON.stringify({ preview: call3Summary.preview, full: call3Summary.full }),
              type: 'summary',
            } as MessageEvent);
          }

          // Merge all sections for DB update
          const allSections: Record<string, InterpretationSection> = {
            ...call1Sections,
            ...call2Sections,
            ...call3Sections,
          };

          const aiInterpretation = {
            schemaVersion: 'v2',
            sections: allSections,
            summary: call3Summary,
          };

          // Update DB record
          try {
            await this.prisma.baziComparison.update({
              where: { id: comparisonId },
              data: {
                aiInterpretation: aiInterpretation as unknown as Prisma.InputJsonValue,
                aiProvider: providerConfig.provider as any,
                aiModel: providerConfig.model,
              },
            });
          } catch (dbErr) {
            this.logger.warn(`Failed to update comparison ${comparisonId}: ${dbErr instanceof Error ? dbErr.message : dbErr}`);
          }

          // Emit completion event
          const latencyMs = Date.now() - startTime;
          this.logger.log(
            `Stream Compat Romance V2 completed via ${providerConfig.provider} in ${latencyMs}ms, ${totalSections} sections delivered`,
          );

          subscriber.next({
            data: JSON.stringify({ totalSections, latencyMs }),
            type: 'done',
          } as MessageEvent);

          v2Succeeded = true;
          break;
        } catch (provErr) {
          const message = provErr instanceof Error ? provErr.message : String(provErr);
          this.logger.warn(`Compat Romance V2 provider failed: ${message}`);
          continue;
        }
      }

      if (!v2Succeeded) {
        throw new Error('All providers failed for compat romance V2 stream');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Stream error';
      subscriber.next({
        data: JSON.stringify({ message }),
        type: 'error',
      } as MessageEvent);
    } finally {
      clearInterval(heartbeatInterval);
      clearTimeout(activeTimeout);
      subscriber.complete();
    }
  }

  /**
   * Build Compatibility Romance V2 prompts (system + 3 user prompts).
   * Extracts romancePreAnalysis from calculationData and interpolates all placeholders.
   */
  private buildCompatibilityRomanceV2Prompts(
    calculationData: Record<string, unknown>,
  ): { systemPrompt: string; call1User: string; call2User: string; call3User: string } {
    const basePrompt = buildCompatRomanceV2SystemPrompt();
    let systemPrompt = basePrompt + '\n\n' +
      COMPAT_ROMANCE_V2_PROMPTS.systemAddition + '\n' +
      COMPAT_ROMANCE_V2_STYLE_RULES;

    const romancePA = calculationData['romancePreAnalysis'] as Record<string, unknown> | undefined;
    const compatEnhanced = calculationData['compatibilityEnhanced'] as Record<string, unknown> | undefined;
    const compatPreAnalysis = calculationData['compatibilityPreAnalysis'] as Record<string, unknown> | undefined;
    const chartA = calculationData['chartA'] as Record<string, unknown> | undefined;
    const chartB = calculationData['chartB'] as Record<string, unknown> | undefined;
    const currentYear = String(calculationData['currentYear'] || new Date().getFullYear());

    // 時辰未知 (Phase 3c): prepend the per-party suppression block to the shared
    // system prompt (governs all 3 calls). Returns '' when both hours known →
    // byte-identical, cache-safe.
    const hourUnknownBlock = this.buildCompatHourUnknownSuppressionBlock(chartA, chartB);
    if (hourUnknownBlock) systemPrompt = hourUnknownBlock + '\n' + systemPrompt;

    // === Call 1: Per-person sections ===
    let call1Template = COMPAT_ROMANCE_V2_PROMPTS.userTemplateCall1;
    call1Template = call1Template.replace(/\{\{currentYear\}\}/g, currentYear);
    call1Template = this.interpolateCompatV2ChartFields(call1Template, chartA, 'A', calculationData['birthDateA'] as string);
    call1Template = this.interpolateCompatV2ChartFields(call1Template, chartB, 'B', calculationData['birthDateB'] as string);

    if (romancePA) {
      call1Template = call1Template.replace(/\{\{pillarTraitsA\}\}/g,
        JSON.stringify(romancePA['lovePersonalityA'] || {}, null, 2));
      call1Template = call1Template.replace(/\{\{pillarTraitsB\}\}/g,
        JSON.stringify(romancePA['lovePersonalityB'] || {}, null, 2));
      call1Template = call1Template.replace(/\{\{spouseEnrichmentA\}\}/g,
        JSON.stringify(romancePA['spouseEnrichmentA'] || {}, null, 2));
      call1Template = call1Template.replace(/\{\{spouseEnrichmentB\}\}/g,
        JSON.stringify(romancePA['spouseEnrichmentB'] || {}, null, 2));
      call1Template = call1Template.replace(/\{\{marriageWealthA\}\}/g,
        JSON.stringify(romancePA['marriageWealthA'] || {}, null, 2));
      call1Template = call1Template.replace(/\{\{marriageWealthB\}\}/g,
        JSON.stringify(romancePA['marriageWealthB'] || {}, null, 2));
      // Top-level shared data (V4-1, V4-2, V4-5)
      call1Template = call1Template.replace(/\{\{fiveElementAssessmentA\}\}/g,
        JSON.stringify(romancePA['fiveElementAssessmentA'] || {}, null, 2));
      call1Template = call1Template.replace(/\{\{fiveElementAssessmentB\}\}/g,
        JSON.stringify(romancePA['fiveElementAssessmentB'] || {}, null, 2));
      call1Template = call1Template.replace(/\{\{luckPeriodSummaryA\}\}/g,
        JSON.stringify(romancePA['luckPeriodSummaryA'] || [], null, 2));
      call1Template = call1Template.replace(/\{\{luckPeriodSummaryB\}\}/g,
        JSON.stringify(romancePA['luckPeriodSummaryB'] || [], null, 2));
      call1Template = call1Template.replace(/\{\{currentLuckPeriodA\}\}/g,
        JSON.stringify(romancePA['currentLuckPeriodA'] || '（資料未提供）', null, 2));
      call1Template = call1Template.replace(/\{\{currentLuckPeriodB\}\}/g,
        JSON.stringify(romancePA['currentLuckPeriodB'] || '（資料未提供）', null, 2));
    }

    // Build dimension breakdown for compatibility_basis section (from compatibilityPreAnalysis, not romancePA)
    const dimSummary = (Array.isArray((compatPreAnalysis as any)?.dimensionSummary) ? (compatPreAnalysis as any).dimensionSummary : [])
      .map((d: any) => `${d.dimension}：${d.score}分（${d.assessment}）— 權重${d.weight}%`)
      .join('\n');
    const adjustedBaseScore = (compatPreAnalysis as any)?.adjustedScore ?? calculationData?.['adjustedScore'] ?? '?';
    call1Template = call1Template
      .replace(/\{\{dimensionBreakdown\}\}/g, dimSummary || '（資料未提供）')
      .replace(/\{\{adjustedScore\}\}/g, String(adjustedBaseScore));

    if (!romancePA) {
      // Fallback: clear placeholders
      call1Template = call1Template.replace(/\{\{pillarTraitsA\}\}/g, '（資料未提供）');
      call1Template = call1Template.replace(/\{\{pillarTraitsB\}\}/g, '（資料未提供）');
      call1Template = call1Template.replace(/\{\{spouseEnrichmentA\}\}/g, '（資料未提供）');
      call1Template = call1Template.replace(/\{\{spouseEnrichmentB\}\}/g, '（資料未提供）');
      call1Template = call1Template.replace(/\{\{marriageWealthA\}\}/g, '（資料未提供）');
      call1Template = call1Template.replace(/\{\{marriageWealthB\}\}/g, '（資料未提供）');
      call1Template = call1Template.replace(/\{\{fiveElementAssessmentA\}\}/g, '（資料未提供）');
      call1Template = call1Template.replace(/\{\{fiveElementAssessmentB\}\}/g, '（資料未提供）');
      call1Template = call1Template.replace(/\{\{luckPeriodSummaryA\}\}/g, '（資料未提供）');
      call1Template = call1Template.replace(/\{\{luckPeriodSummaryB\}\}/g, '（資料未提供）');
      call1Template = call1Template.replace(/\{\{currentLuckPeriodA\}\}/g, '（資料未提供）');
      call1Template = call1Template.replace(/\{\{currentLuckPeriodB\}\}/g, '（資料未提供）');
    }

    const call1User = call1Template + '\n\n' + COMPAT_ROMANCE_V2_PROMPTS.outputFormatCall1;

    // === Call 2: Cross-chart sections ===
    let call2Template = COMPAT_ROMANCE_V2_PROMPTS.userTemplateCall2;
    call2Template = call2Template.replace(/\{\{currentYear\}\}/g, currentYear);

    // Build deterministic context bridge (NOT from AI output)
    const contextBridge = this.buildCompatV2ContextBridge(chartA, chartB, romancePA, compatEnhanced);
    call2Template = call2Template.replace(/\{\{contextBridge\}\}/g, contextBridge);

    if (romancePA) {
      call2Template = call2Template.replace(/\{\{postMarriageQuality\}\}/g,
        JSON.stringify(romancePA['postMarriageQuality'] || {}, null, 2));
      call2Template = call2Template.replace(/\{\{crisisRiskA\}\}/g,
        JSON.stringify(romancePA['crisisRiskA'] || {}, null, 2));
      call2Template = call2Template.replace(/\{\{crisisRiskB\}\}/g,
        JSON.stringify(romancePA['crisisRiskB'] || {}, null, 2));
      // Pre-process combinedCrisis to resolve party labels (甲方→男方, A方→男方)
      const rawCombinedCrisis = (romancePA['combinedCrisis'] || {}) as Record<string, unknown>;
      const processedCombinedCrisis = this.resolvePartyLabelsInCrisis(rawCombinedCrisis);
      call2Template = call2Template.replace(/\{\{combinedCrisis\}\}/g,
        JSON.stringify(processedCombinedCrisis, null, 2));
      // Top-level shared data for Call 2
      call2Template = call2Template.replace(/\{\{fiveElementAssessmentA\}\}/g,
        JSON.stringify(romancePA['fiveElementAssessmentA'] || {}, null, 2));
      call2Template = call2Template.replace(/\{\{fiveElementAssessmentB\}\}/g,
        JSON.stringify(romancePA['fiveElementAssessmentB'] || {}, null, 2));
      call2Template = call2Template.replace(/\{\{luckPeriodSummaryA\}\}/g,
        JSON.stringify(romancePA['luckPeriodSummaryA'] || [], null, 2));
      call2Template = call2Template.replace(/\{\{luckPeriodSummaryB\}\}/g,
        JSON.stringify(romancePA['luckPeriodSummaryB'] || [], null, 2));
    } else {
      call2Template = call2Template.replace(/\{\{postMarriageQuality\}\}/g, '（資料未提供）');
      call2Template = call2Template.replace(/\{\{crisisRiskA\}\}/g, '（資料未提供）');
      call2Template = call2Template.replace(/\{\{crisisRiskB\}\}/g, '（資料未提供）');
      call2Template = call2Template.replace(/\{\{combinedCrisis\}\}/g, '（資料未提供）');
      call2Template = call2Template.replace(/\{\{fiveElementAssessmentA\}\}/g, '（資料未提供）');
      call2Template = call2Template.replace(/\{\{fiveElementAssessmentB\}\}/g, '（資料未提供）');
      call2Template = call2Template.replace(/\{\{luckPeriodSummaryA\}\}/g, '（資料未提供）');
      call2Template = call2Template.replace(/\{\{luckPeriodSummaryB\}\}/g, '（資料未提供）');
    }

    // Cross ten gods, yongshen, landmines from existing compatibilityPreAnalysis
    if (compatPreAnalysis) {
      call2Template = this.interpolateCompatPreAnalysisForV2(call2Template, compatPreAnalysis);
    } else {
      call2Template = call2Template.replace(/\{\{crossTenGods\}\}/g, '（資料未提供）');
      call2Template = call2Template.replace(/\{\{yongshenAnalysis\}\}/g, '（資料未提供）');
      call2Template = call2Template.replace(/\{\{landmines\}\}/g, '（無地雷禁忌）');
    }

    const call2User = call2Template + '\n\n' + COMPAT_ROMANCE_V2_PROMPTS.outputFormatCall2;

    // === Call 3: Annual + summary ===
    let call3Template = COMPAT_ROMANCE_V2_PROMPTS.userTemplateCall3;
    call3Template = call3Template.replace(/\{\{currentYear\}\}/g, currentYear);

    // Extended context bridge for Call 3
    const contextBridge2 = contextBridge + this.buildCompatV2ContextBridge2(romancePA);
    call3Template = call3Template.replace(/\{\{contextBridge2\}\}/g, contextBridge2);

    if (romancePA) {
      call3Template = call3Template.replace(/\{\{annualForecastA\}\}/g,
        JSON.stringify(romancePA['annualForecastA'] || {}, null, 2));
      call3Template = call3Template.replace(/\{\{annualForecastB\}\}/g,
        JSON.stringify(romancePA['annualForecastB'] || {}, null, 2));
    } else {
      call3Template = call3Template.replace(/\{\{annualForecastA\}\}/g, '（資料未提供）');
      call3Template = call3Template.replace(/\{\{annualForecastB\}\}/g, '（資料未提供）');
    }

    // Scoring data for summary section
    const postMarriage = romancePA?.['postMarriageQuality'] as Record<string, unknown> | undefined;
    const sweetness = postMarriage?.['sweetness'] as Record<string, unknown> | undefined;
    const stability = postMarriage?.['stability'] as Record<string, unknown> | undefined;
    const combined = romancePA?.['combinedCrisis'] as Record<string, unknown> | undefined;

    // V7: Use blended score for V2 romance when available, fallback to adjustedScore
    const isV2Romance = romancePA?.['blendedScore'] !== undefined;
    const displayScore = isV2Romance ? romancePA!['blendedScore'] : (compatEnhanced?.['adjustedScore'] || 0);
    const displayLabel = isV2Romance ? (romancePA!['blendedLabel'] as string) || '' : (compatEnhanced?.['label'] as string) || '';

    call3Template = call3Template.replace(/\{\{enhancedScore\}\}/g, String(displayScore));
    call3Template = call3Template.replace(/\{\{enhancedLabel\}\}/g, displayLabel);
    call3Template = call3Template.replace(/\{\{sweetnessScore\}\}/g,
      String(sweetness?.['score'] ?? '（未計算）'));
    call3Template = call3Template.replace(/\{\{stabilityScore\}\}/g,
      String(stability?.['score'] ?? '（未計算）'));
    call3Template = call3Template.replace(/\{\{destructiveLevel\}\}/g,
      (combined?.['destructiveLevel'] as string) || '（未評估）');

    // V7: Score breakdown for summary section
    const breakdown = romancePA?.['scoreBreakdown'] as Record<string, unknown> | undefined;
    if (breakdown) {
      call3Template = call3Template.replace(/\{\{scoreBreakdown\}\}/g,
        `配對基礎分${breakdown['baseScore']}分×60% + 婚後品質(甜蜜${breakdown['sweetnessScore']}+穩定${breakdown['stabilityScore']})平均${breakdown['romanceAvg']}分×40% = ${romancePA!['blendedScore']}分`);
    } else {
      call3Template = call3Template.replace(/\{\{scoreBreakdown\}\}/g, '');
    }

    let outputFormatCall3 = COMPAT_ROMANCE_V2_PROMPTS.outputFormatCall3;
    outputFormatCall3 = outputFormatCall3.replace(/\{\{currentYear\}\}/g, currentYear);

    const call3User = call3Template + '\n\n' + outputFormatCall3;

    return { systemPrompt, call1User, call2User, call3User };
  }

  /**
   * Interpolate chart fields for Compatibility Romance V2 (per-person data).
   */
  private interpolateCompatV2ChartFields(
    template: string,
    chart: Record<string, unknown> | undefined,
    suffix: string,
    birthDate?: string,
  ): string {
    if (!chart) return template;
    let result = template;

    const fourPillars = chart['fourPillars'] as Record<string, Record<string, unknown>> | undefined;
    const dayMaster = chart['dayMaster'] as Record<string, unknown> | undefined;
    const preAnalysis = chart['preAnalysis'] as Record<string, unknown> | undefined;
    const luckPeriods = chart['luckPeriods'] as Array<Record<string, unknown>> | undefined;

    // Gender
    result = result.replace(new RegExp(`\\{\\{gender${suffix}\\}\\}`, 'g'),
      GENDER_ZH[(chart['gender'] as string) || 'male'] || '男');

    // Four pillars formatted
    if (fourPillars) {
      const pillarLines: string[] = [];
      for (const pillar of ['year', 'month', 'day', 'hour']) {
        const p = fourPillars[pillar];
        if (p) {
          const pillarZh = pillar === 'year' ? '年柱' : pillar === 'month' ? '月柱' : pillar === 'day' ? '日柱' : '時柱';
          pillarLines.push(`- ${pillarZh}：${p['stem']}${p['branch']}`);
        }
      }
      result = result.replace(new RegExp(`\\{\\{fourPillars${suffix}\\}\\}`, 'g'),
        pillarLines.join('\n'));
    } else {
      result = result.replace(new RegExp(`\\{\\{fourPillars${suffix}\\}\\}`, 'g'), '（資料未提供）');
    }

    // Day master stem
    result = result.replace(new RegExp(`\\{\\{dayMaster${suffix}\\}\\}`, 'g'),
      (chart['dayMasterStem'] as string) || (dayMaster?.['stem'] as string) || '');

    // Strength label
    if (preAnalysis) {
      const sv2 = preAnalysis['strengthV2'] as Record<string, unknown> | undefined;
      if (sv2) {
        const cls = STRENGTH_V2_ZH[(sv2['classification'] as string) || ''] || '';
        const score = sv2['score'] || 0;
        result = result.replace(new RegExp(`\\{\\{strengthLabel${suffix}\\}\\}`, 'g'),
          `${cls}（${score}/100）`);
      } else {
        result = result.replace(new RegExp(`\\{\\{strengthLabel${suffix}\\}\\}`, 'g'), '（資料未提供）');
      }
    } else {
      result = result.replace(new RegExp(`\\{\\{strengthLabel${suffix}\\}\\}`, 'g'), '（資料未提供）');
    }

    // Pattern
    result = result.replace(new RegExp(`\\{\\{pattern${suffix}\\}\\}`, 'g'),
      (dayMaster?.['pattern'] as string) || '');

    // Nayin
    result = result.replace(new RegExp(`\\{\\{nayin${suffix}\\}\\}`, 'g'),
      ((chart as any).fourPillars?.year?.naYin as string) || '');

    // Birth season (from month branch) and zodiac (from year branch)
    const BRANCH_TO_SEASON: Record<string, string> = {
      '寅': '春天', '卯': '春天', '辰': '春天',
      '巳': '夏天', '午': '夏天', '未': '夏天',
      '申': '秋天', '酉': '秋天', '戌': '秋天',
      '亥': '冬天', '子': '冬天', '丑': '冬天',
    };
    const BRANCH_TO_ZODIAC: Record<string, string> = {
      '子': '鼠', '丑': '牛', '寅': '虎', '卯': '兔',
      '辰': '龍', '巳': '蛇', '午': '馬', '未': '羊',
      '申': '猴', '酉': '雞', '戌': '狗', '亥': '豬',
    };
    const monthBranch = fourPillars?.['month']?.['branch'] as string || '';
    const yearBranch = fourPillars?.['year']?.['branch'] as string || '';
    result = result.replace(new RegExp(`\\{\\{birthSeason${suffix}\\}\\}`, 'g'),
      BRANCH_TO_SEASON[monthBranch] || '');
    result = result.replace(new RegExp(`\\{\\{zodiac${suffix}\\}\\}`, 'g'),
      BRANCH_TO_ZODIAC[yearBranch] || '');

    // Birth year (from passed-in birthDate parameter, e.g., "1987-09-06")
    const birthDateStr = birthDate || (chart['solarDate'] as string) || (chart['birthDate'] as string) || '';
    const birthYearMatch = birthDateStr.match(/(\d{4})/);
    result = result.replace(new RegExp(`\\{\\{birthYear${suffix}\\}\\}`, 'g'),
      birthYearMatch ? birthYearMatch[1] : '');

    // Five element count — Seer-style raw counts (e.g., "3金1木0水2火2土")
    const elementCounts = chart['elementCounts'] as Record<string, Record<string, number>> | undefined;
    if (elementCounts) {
      const stemCounts = elementCounts['stems'] || {};
      const branchCounts = elementCounts['branches'] || {};
      const total: Record<string, number> = {};
      for (const el of ['金', '木', '水', '火', '土']) {
        total[el] = (stemCounts[el] || 0) + (branchCounts[el] || 0);
      }
      const fiveElementCount = `${total['金']}金${total['木']}木${total['水']}水${total['火']}火${total['土']}土`;
      result = result.replace(new RegExp(`\\{\\{fiveElementCount${suffix}\\}\\}`, 'g'),
        fiveElementCount);
    } else {
      result = result.replace(new RegExp(`\\{\\{fiveElementCount${suffix}\\}\\}`, 'g'), '（資料未提供）');
    }

    // Current luck period
    if (luckPeriods && luckPeriods.length > 0) {
      const now = new Date().getFullYear();
      const currentLP = luckPeriods.find((lp) => {
        const start = lp['startYear'] as number;
        const end = lp['endYear'] as number;
        return now >= start && now <= end;
      });
      if (currentLP) {
        result = result.replace(new RegExp(`\\{\\{currentLP${suffix}\\}\\}`, 'g'),
          `${currentLP['stem']}${currentLP['branch']}（${currentLP['startYear']}-${currentLP['endYear']}）`);
      } else {
        result = result.replace(new RegExp(`\\{\\{currentLP${suffix}\\}\\}`, 'g'), '（未進入大運）');
      }
    } else {
      result = result.replace(new RegExp(`\\{\\{currentLP${suffix}\\}\\}`, 'g'), '（資料未提供）');
    }

    // Favorable gods
    if (dayMaster) {
      const fav = dayMaster['favorableGod'] || '';
      const useful = dayMaster['usefulGod'] || '';
      result = result.replace(new RegExp(`\\{\\{favorableGods${suffix}\\}\\}`, 'g'),
        `喜=${fav} 用=${useful}`);
    } else {
      result = result.replace(new RegExp(`\\{\\{favorableGods${suffix}\\}\\}`, 'g'), '（資料未提供）');
    }

    return result;
  }

  /**
   * Build deterministic context bridge for Call 2 (from pre-analysis data, NOT AI output).
   */
  private buildCompatV2ContextBridge(
    chartA: Record<string, unknown> | undefined,
    chartB: Record<string, unknown> | undefined,
    romancePA: Record<string, unknown> | undefined,
    compatEnhanced: Record<string, unknown> | undefined,
  ): string {
    const lines: string[] = [];

    // Person A summary
    const dmA = chartA?.['dayMaster'] as Record<string, unknown> | undefined;
    const preA = chartA?.['preAnalysis'] as Record<string, unknown> | undefined;
    const sv2A = preA?.['strengthV2'] as Record<string, unknown> | undefined;
    const clsA = sv2A ? (STRENGTH_V2_ZH[(sv2A['classification'] as string) || ''] || '') : '';
    const patternA = dmA?.['pattern'] || '';
    lines.push(`男方日主${chartA?.['dayMasterStem'] || ''}${clsA ? `${clsA}` : ''}，格局${patternA}。`);

    // Person B summary
    const dmB = chartB?.['dayMaster'] as Record<string, unknown> | undefined;
    const preB = chartB?.['preAnalysis'] as Record<string, unknown> | undefined;
    const sv2B = preB?.['strengthV2'] as Record<string, unknown> | undefined;
    const clsB = sv2B ? (STRENGTH_V2_ZH[(sv2B['classification'] as string) || ''] || '') : '';
    const patternB = dmB?.['pattern'] || '';
    lines.push(`女方日主${chartB?.['dayMasterStem'] || ''}${clsB ? `${clsB}` : ''}，格局${patternB}。`);

    // Spouse enrichment summary
    if (romancePA) {
      const seA = romancePA['spouseEnrichmentA'] as Record<string, unknown> | undefined;
      const seB = romancePA['spouseEnrichmentB'] as Record<string, unknown> | undefined;
      if (seA) {
        lines.push(`旺妻程度${seA['level'] || '一般'}（${seA['totalScore'] || 0}分）。`);
      }
      if (seB) {
        lines.push(`旺夫程度${seB['level'] || '一般'}（${seB['totalScore'] || 0}分）。`);
      }

      // Post-marriage quality
      const pmq = romancePA['postMarriageQuality'] as Record<string, unknown> | undefined;
      if (pmq) {
        const sw = pmq['sweetness'] as Record<string, unknown> | undefined;
        const st = pmq['stability'] as Record<string, unknown> | undefined;
        if (sw) lines.push(`婚後甜蜜度${sw['score'] || 0}分。`);
        if (st) lines.push(`婚後穩定度${st['score'] || 0}分。`);
      }
    }

    // Current luck period (V4-5)
    if (romancePA) {
      const clpA = romancePA['currentLuckPeriodA'] as Record<string, unknown> | undefined;
      const clpB = romancePA['currentLuckPeriodB'] as Record<string, unknown> | undefined;
      if (clpA) {
        const elRole = clpA['elementRole'] ? `，${clpA['elementRole']}` : '';
        lines.push(`男方當前大運${clpA['ganZhi']}（${clpA['period']}）${elRole}。`);
      }
      if (clpB) {
        const elRole = clpB['elementRole'] ? `，${clpB['elementRole']}` : '';
        lines.push(`女方當前大運${clpB['ganZhi']}（${clpB['period']}）${elRole}。`);
      }
    }

    // Enhanced score — V7: prefer blended score when available
    if (romancePA?.['blendedScore'] !== undefined) {
      lines.push(`配對指數${romancePA['blendedScore']}分（${romancePA['blendedLabel'] || ''}）。`);
    } else if (compatEnhanced) {
      lines.push(`配對指數${compatEnhanced['adjustedScore'] || 0}分（${compatEnhanced['label'] || ''}）。`);
    }

    return lines.join('');
  }

  /**
   * Build extended context bridge for Call 3 (adds crisis summary from Call 2 data).
   */
  private buildCompatV2ContextBridge2(
    romancePA: Record<string, unknown> | undefined,
  ): string {
    if (!romancePA) return '';
    const lines: string[] = ['\n'];

    const crA = romancePA['crisisRiskA'] as Record<string, unknown> | undefined;
    const crB = romancePA['crisisRiskB'] as Record<string, unknown> | undefined;
    const cc = romancePA['combinedCrisis'] as Record<string, unknown> | undefined;

    if (crA) {
      const factors = (crA['riskFactors'] || []) as Array<Record<string, unknown>>;
      lines.push(`男方婚變風險因素${factors.length}項。`);
    }
    if (crB) {
      const factors = (crB['riskFactors'] || []) as Array<Record<string, unknown>>;
      lines.push(`女方婚變風險因素${factors.length}項。`);
    }
    if (cc) {
      lines.push(`合婚危機等級：${cc['destructiveLevel'] || '未評估'}。`);
    }

    return lines.join('');
  }

  /**
   * Resolve party labels in combinedCrisis flags (belt-and-suspenders for Python source fix).
   * Replaces 甲方→男方, 乙方→女方, A方→男方, B方→女方 in all flag descriptions.
   */
  private resolvePartyLabelsInCrisis(crisis: Record<string, unknown>): Record<string, unknown> {
    const resolveDesc = (desc: string): string =>
      (desc || '').replace(/甲方/g, '男方').replace(/乙方/g, '女方')
        .replace(/A方/g, '男方').replace(/B方/g, '女方');

    const result = { ...crisis };
    const processFlags = (flags: unknown[]): unknown[] =>
      (flags || []).map((f: any) => ({ ...f, desc: resolveDesc(f.desc || '') }));

    if (Array.isArray(crisis['warningFlags'])) {
      result['warningFlags'] = processFlags(crisis['warningFlags'] as unknown[]);
    }
    if (Array.isArray(crisis['noteFlags'])) {
      result['noteFlags'] = processFlags(crisis['noteFlags'] as unknown[]);
    }
    if (Array.isArray(crisis['crisisFlags'])) {
      result['crisisFlags'] = processFlags(crisis['crisisFlags'] as unknown[]);
    }
    return result;
  }

  /**
   * Interpolate cross ten gods, yongshen, and landmines from existing compatibilityPreAnalysis
   * for use in V2 Call 2. Reuses the same data as V1 but with targeted placeholder replacement.
   */
  private interpolateCompatPreAnalysisForV2(
    template: string,
    preAnalysis: Record<string, unknown>,
  ): string {
    let result = template;

    // Cross ten gods
    const crossTenGods = preAnalysis['crossTenGods'] as Record<string, unknown> | undefined;
    if (crossTenGods) {
      const ctLines: string[] = [];
      const aInB = crossTenGods['aInB'] as Record<string, unknown> | undefined;
      const bInA = crossTenGods['bInA'] as Record<string, unknown> | undefined;
      if (aInB) {
        ctLines.push(`男方在女方命盤中的角色：${aInB['tenGod']}→${aInB['meaning'] || ''}（⚠️此翻譯為唯一正確翻譯）`);
      }
      if (bInA) {
        ctLines.push(`女方在男方命盤中的角色：${bInA['tenGod']}→${bInA['meaning'] || ''}（⚠️此翻譯為唯一正確翻譯）`);
      }
      result = result.replace(/\{\{crossTenGods\}\}/g, ctLines.join('\n'));
    } else {
      result = result.replace(/\{\{crossTenGods\}\}/g, '（資料未提供）');
    }

    // Yongshen analysis
    const yongshen = preAnalysis['yongshenAnalysis'] as Record<string, unknown> | undefined;
    if (yongshen) {
      result = result.replace(/\{\{yongshenAnalysis\}\}/g,
        JSON.stringify(yongshen, null, 2));
    } else {
      result = result.replace(/\{\{yongshenAnalysis\}\}/g, '（資料未提供）');
    }

    // Landmines
    const landmines = preAnalysis['landmines'] as Array<Record<string, unknown>> | undefined;
    if (landmines && landmines.length > 0) {
      const lmLines = landmines.map((lm, i) => {
        const severity = lm['severity'] === 'high' ? '🔴' :
          lm['severity'] === 'medium' ? '🟠' : '🟡';
        return `${severity} ${i + 1}. ${lm['description']}${lm['trigger'] ? `\n   觸發場景：${lm['trigger']}` : ''}`;
      });
      result = result.replace(/\{\{landmines\}\}/g, lmLines.join('\n'));
    } else {
      result = result.replace(/\{\{landmines\}\}/g, '（無地雷禁忌）');
    }

    return result;
  }

  /**
   * Love-specific auto-fix: corrects ten god translation swaps, DM strength mislabeling,
   * and raw Bazi term leaks. Applied AFTER generic autoFixSection().
   * Mirrors autoFixCareerSection with 3 params.
   */
  private autoFixLoveSection(
    sectionKey: string,
    section: InterpretationSection,
    calculationData: Record<string, unknown>,
  ): { section: InterpretationSection; fixes: string[] } {
    const fixes: string[] = [];
    let fullText = section.full;
    let previewText = section.preview;

    const enhanced = calculationData['loveEnhancedInsights'] as Record<string, unknown> | undefined;
    if (!enhanced) return { section, fixes };

    // ---- Fix 1: 偏印↔正印 translation swap (section-aware) ----
    const annuals = (enhanced['annualForecasts'] || []) as Array<Record<string, unknown>>;
    const monthlies = (enhanced['monthlyForecasts'] || []) as Array<Record<string, unknown>>;

    let sectionTenGod: string | null = null;

    const yearMatch = sectionKey.match(/^annual_love_(\d{4})$/);
    if (yearMatch) {
      const year = parseInt(yearMatch[1], 10);
      const af = annuals.find(a => a['year'] === year);
      // M3 fix: Python outputs 'stemTenGod', not 'tenGod'
      if (af) sectionTenGod = (af['stemTenGod'] || af['tenGod'] || null) as string | null;
    }

    const monthMatch = sectionKey.match(/^monthly_love_(\d{2})$/);
    if (monthMatch) {
      const monthNum = parseInt(monthMatch[1], 10);
      const mf = monthlies.find(m => m['month'] === monthNum);
      // M3 fix: Python outputs 'stemTenGod', not 'tenGod'
      if (mf) sectionTenGod = (mf['stemTenGod'] || mf['tenGod'] || null) as string | null;
    }

    if (sectionTenGod) {
      if (sectionTenGod === '偏印' && fullText.includes('安全感') && !fullText.includes('獨特品味')) {
        fullText = fullText.split('安全感').join('獨特品味');
        fixes.push(`Fixed 偏印 translation: "安全感" → "獨特品味" in ${sectionKey}.full`);
      }
      if (sectionTenGod === '偏印' && previewText.includes('安全感') && !previewText.includes('獨特品味')) {
        previewText = previewText.split('安全感').join('獨特品味');
        fixes.push(`Fixed 偏印 translation: "安全感" → "獨特品味" in ${sectionKey}.preview`);
      }
      if (sectionTenGod === '正印' && fullText.includes('獨特品味') && !fullText.includes('安全感')) {
        fullText = fullText.split('獨特品味').join('安全感');
        fixes.push(`Fixed 正印 translation: "獨特品味" → "安全感" in ${sectionKey}.full`);
      }
      if (sectionTenGod === '正印' && previewText.includes('獨特品味') && !previewText.includes('安全感')) {
        previewText = previewText.split('獨特品味').join('安全感');
        fixes.push(`Fixed 正印 translation: "獨特品味" → "安全感" in ${sectionKey}.preview`);
      }
    }

    // ---- Fix 2: DM strength mislabeling ----
    const preAnalysis = calculationData['preAnalysis'] as Record<string, unknown> | undefined;
    const sv2 = preAnalysis?.['strengthV2'] as Record<string, unknown> | undefined;
    if (sv2) {
      const correctClass = STRENGTH_V2_ZH[(sv2['classification'] as string) || ''] || '';
      if (correctClass) {
        const wrongLabels = ['極弱', '偏弱', '中和', '偏強', '極旺'].filter(l => l !== correctClass);
        for (const wrong of wrongLabels) {
          fullText = fullText.replace(
            new RegExp(`(核心特質.{0,6})${wrong}`, 'g'),
            `$1${correctClass}`,
          );
        }
      }
    }

    // ---- Fix 3: Raw Bazi term leak stripping ----
    fullText = fullText.replace(/（[甲乙丙丁戊己庚辛壬癸][木火土金水]?）/g, '');
    previewText = previewText.replace(/（[甲乙丙丁戊己庚辛壬癸][木火土金水]?）/g, '');

    if (fixes.length > 0 || fullText !== section.full || previewText !== section.preview) {
      if (fixes.length > 0) {
        this.logger.log(`Love auto-fix applied: ${fixes.join('; ')}`);
      }
      return {
        section: { preview: previewText, full: fullText, score: section.score },
        fixes,
      };
    }

    return { section, fixes };
  }

  // ============================================================
  // Provider Calls
  // ============================================================

  private async callProvider(
    config: ProviderConfig,
    systemPrompt: string,
    userPrompt: string,
    signal?: AbortSignal,
  ): Promise<{ content: string; inputTokens: number; outputTokens: number }> {
    switch (config.provider) {
      case AIProvider.CLAUDE:
        return this.callClaude(config, systemPrompt, userPrompt, signal);
      case AIProvider.GPT:
        return this.callGPT(config, systemPrompt, userPrompt, signal);
      case AIProvider.GEMINI:
        return this.callGemini(config, systemPrompt, userPrompt, signal);
      default:
        throw new Error(`Unknown provider: ${config.provider}`);
    }
  }

  private async *streamProvider(
    config: ProviderConfig,
    systemPrompt: string,
    userPrompt: string,
    signal?: AbortSignal,
    usageOut?: StreamUsageOut,
    attribution?: AiCallAttribution,
    /**
     * #8 — invoked once the S1 slot is HELD, immediately before the upstream
     * call. Arm abort timeouts here, not before calling this method: queue wait
     * would otherwise be charged against the provider's own budget.
     */
    onSlotAcquired?: () => void,
  ): AsyncGenerator<string> {
    // `usageOut` is a mutable ref populated by the underlying stream. On NORMAL
    // stream completion, usageOut reflects actual token usage. On ABORT or
    // truncation, it stays at the caller-provided default (usually {0, 0}).
    // Known asymmetry: Anthropic emits usage on `message_delta` before stream end
    // (most reliable). OpenAI's `stream_options.include_usage` + Gemini's
    // `usageMetadata` only arrive on normal completion. Callers must tolerate
    // {0, 0} as a legitimate "aborted before final chunk" signal.

    // S2 — the CHOKE POINT for every streaming provider call.
    //
    // ⚠️ Streaming was the production path for readings and compat, and it was
    // BOTH uncapped and UNCOUNTED: `usageOut` is optional and 5 of 6 call sites
    // omitted it, so the tokens were discarded at the source. A breaker cannot
    // trip on spend it never sees, so the largest single generation in the app
    // was invisible to the ceiling AND to everything else the ceiling protects.
    await this.aiSpend.assertUnderCap(`stream:${config.provider}`);

    // Own the ref when the caller didn't supply one, so metering no longer
    // depends on every call site remembering to ask for it.
    const usage: StreamUsageOut = usageOut ?? { inputTokens: 0, outputTokens: 0, outputTextChars: 0 };
    // S1 — the slot is held until the LAST token, not until first byte:
    // releasing early would let N slots admit far more than N upstream calls.
    // Delegated to `runGenerator` rather than hand-rolling acquire/finally: the
    // hand-rolled version meant the governor's own release-on-abandon tests
    // covered a method production never called. Same behaviour, one owner.
    yield* this.aiGovernor.runGenerator('reading', `stream:${config.provider}`, () =>
      this._streamProviderInner(
        config, systemPrompt, userPrompt, signal, usage, attribution, onSlotAcquired,
      ),
    );
  }

  /**
   * The provider dispatch itself, split out so the slot (S1) wraps it in one
   * place while the spend record (S2) stays attached to the usage it measures.
   */
  private async *_streamProviderInner(
    config: ProviderConfig,
    systemPrompt: string,
    userPrompt: string,
    signal: AbortSignal | undefined,
    usage: StreamUsageOut,
    attribution?: AiCallAttribution,
    onSlotAcquired?: () => void,
  ): AsyncGenerator<string> {
    // #8 — S1 GATE PASSED. `runGenerator` awaits `acquire()` before invoking
    // this factory, so reaching this line means the slot is held and the
    // upstream call is about to begin.
    //
    // Callers arm their abort timeout HERE rather than before the call, so
    // queue wait is not charged against the provider's own budget. The
    // non-streaming path already worked this way (`callProviderWithTimeout`
    // arms inside `aiGovernor.run`); the streaming path did not, and it is the
    // more expensive one.
    //
    // Safe because queue wait is separately bounded: `acquire` rejects with
    // AI_BUSY after QUEUE_TIMEOUT_MS (15s for `reading`), so moving the clock
    // cannot turn a slow queue into an unbounded hang — it converts budget
    // erosion into an honest, retryable refusal.
    try {
      onSlotAcquired?.();
    } catch (err) {
      // A caller's timer bookkeeping must never take down the generation.
      this.logger.error(`onSlotAcquired threw: ${err}`);
    }
    const aiStartedAt = Date.now();
    // Ob1 — this site already emitted a line on abort (the `finally` below), but
    // it was a `$0` line indistinguishable from a cache hit. Capturing the error
    // lets the same line say WHICH it was.
    let streamError: unknown;
    // Set only when the switch runs to completion. A consumer that abandons the
    // generator jumps straight to `finally` from the current yield, so this
    // stays false and the ending is reported as `abandoned` rather than `ok`.
    let completed = false;
    try {
      switch (config.provider) {
        case AIProvider.CLAUDE:
          yield* this.streamClaude(config, systemPrompt, userPrompt, signal, usage);
          break;
        case AIProvider.GPT:
          yield* this.streamGPT(config, systemPrompt, userPrompt, signal, usage);
          break;
        case AIProvider.GEMINI:
          yield* this.streamGemini(config, systemPrompt, userPrompt, signal, usage);
          break;
        default:
          throw new Error(`Unknown provider: ${config.provider}`);
      }
      completed = true;
    } catch (err) {
      streamError = err;
      throw err;
    } finally {
      // `finally` on a generator also runs when the consumer abandons it
      // (client disconnect, watchdog abort, `break`). That matters: Anthropic
      // bills the tokens generated before an abort, so recording only on clean
      // completion would systematically under-count exactly the disconnect case
      // mobile produces most. Whatever the adapter managed to populate is
      // recorded; a genuine {0,0} costs nothing and is skipped by `record`.
      // #20 — an abort never sees `message_delta`, which is the ONLY event
      // carrying the real `output_tokens` and arrives once, near the end. Before
      // this, a partially-streamed reading booked its output as a confident
      // ZERO while Anthropic billed every token. Measured in production:
      // `inTok:22222 outTok:0 costUsd:0.066666` — input only, for a call that
      // had produced most of 14 sections (~45% under-count).
      //
      // ⚠️ `Math.max`, never assignment: some responses emit more than one
      // `message_delta`, so a late abort can hold a real-but-partial count that
      // must not be moved DOWN by the estimate.
      const estimatedOut = estimateOutputTokensFromChars(usage.outputTextChars ?? 0);
      if (estimatedOut > usage.outputTokens) {
        usage.outputTokens = estimatedOut;
        usage.outputTokensEstimated = true;
      }

      // #6 — ALWAYS the five-field shape, `?? 0`, never conditional keys: the
      // cache counters are most of a reading's input once the system prompt is
      // cached, and the row below must price from the same five fields.
      const cacheTokens = {
        cacheReadTokens: usage.cacheReadTokens ?? 0,
        cacheWriteTokens: usage.cacheWriteTokens ?? 0,
        cacheWrite5mTokens: usage.cacheWrite5mTokens ?? 0,
      };
      void this.aiSpend.record({
        provider: config.provider,
        model: config.model,
        usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, ...cacheTokens },
        outputTokensEstimated: usage.outputTokensEstimated ?? false,
        // Ob1 #12 — the route was `stream:CLAUDE` for every streamed call, so
        // Call 1 and Call 2 of a reading, and all three of a compat reveal,
        // were indistinguishable. The fallback keeps the old shape for any
        // site that has not been threaded.
        context: attribution?.route ?? `stream:${config.provider}`,
        durationMs: Date.now() - aiStartedAt,
        // ⚠️ Reported through `record()`, not `recordFailure()`, precisely
        // BECAUSE a partially-streamed abort has real usage — Anthropic bills
        // the tokens produced before the abort. Marking the outcome must not
        // stop that spend being counted.
        outcome:
          streamError !== undefined ? 'error' : completed ? 'ok' : 'abandoned',
        errorKind: streamError === undefined ? null : classifyAiError(streamError),
        // Ob1 #12 — threaded from the five public stream entry points, whose
        // `userId` parameter is REQUIRED precisely so a new streaming caller
        // cannot reintroduce the `userIdHash: null` this closed. Hashed at the
        // log boundary; the raw id never reaches the line.
        userId: attribution?.userId ?? null,
      });

      // #19 — the DB row `/admin/ai-costs` reads. `record()` above moves the
      // Redis counter and emits the Ob1 line; neither is that table, so the
      // streamed path — the most expensive in the app — was absent from the
      // dashboard entirely.
      //
      // ⚠️ NOT `logUsage()`: that calls `record()` too, which would double-count
      // this call against the daily cap. Only the DB half belongs here.
      //
      // ⚠️ The row is priced by `persistUsageRow` (via `priceOrZero`), NOT by
      // awaiting `record()`'s return value. `record()` here is a deliberate
      // fire-and-forget `void` inside a generator's `finally`, and awaiting it
      // would change when the generator settles. Both end up in the same
      // `estimateCostUsd`, which is the point.
      if (attribution?.readingType || attribution?.readingId) {
        void this.persistUsageRow({
          userId: attribution.userId,
          readingId: attribution.readingId,
          readingType: attribution.readingType,
          provider: config.provider,
          model: config.model,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          ...cacheTokens,
          // F4 — the same fact the AI-CALL line carries as `outEst`, so the
          // dashboard can eventually tell inferred spend from measured.
          outputTokensEstimated: usage.outputTokensEstimated ?? false,
          latencyMs: Date.now() - aiStartedAt,
        });
      }
    }
  }

  // ---- Claude ----

  private async callClaude(
    config: ProviderConfig,
    systemPrompt: string,
    userPrompt: string,
    signal?: AbortSignal,
  ): Promise<{ content: string; inputTokens: number; outputTokens: number }> {
    if (!this.claudeClient) {
      const { createAnthropicClient } = await import('./anthropic-client');
      this.claudeClient = createAnthropicClient({ apiKey: config.apiKey });
    }

    const response = await this.claudeClient.messages.create(
      {
        model: config.model,
        max_tokens: CLAUDE_READING_MAX_TOKENS,
        ...claudeThinkingParams(config.model),
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      },
      signal ? { signal } : undefined,
    );

    const content = response.content
      .filter((block: { type: string }) => block.type === 'text')
      .map((block: { type: string; text?: string }) => block.text || '')
      .join('');

    return {
      content,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
    };
  }

  private async *streamClaude(
    config: ProviderConfig,
    systemPrompt: string,
    userPrompt: string,
    signal?: AbortSignal,
    usageOut?: StreamUsageOut,
  ): AsyncGenerator<string> {
    if (!this.claudeClient) {
      const { createAnthropicClient } = await import('./anthropic-client');
      this.claudeClient = createAnthropicClient({ apiKey: config.apiKey });
    }

    // #6 — the V2 system prompt is byte-identical across a reading's calls AND
    // across every reading of that type (~15.7k tokens for LIFETIME), so it is
    // cached. 5-MINUTE TTL, deliberately: a reading is one-shot, and the 1-hour
    // write premium (2x vs 1.25x) makes an ISOLATED reading cost MORE than not
    // caching. Never add `ttl: '1h'` here — chat uses 1h because its turns
    // repeat; readings do not. The saving also depends on Call 2 starting after
    // Call 1 has begun streaming (see PROMPT_CACHE_GATE_MAX_WAIT_MS): parallel
    // requests all WRITE and none read.
    const stream = this.claudeClient.messages.stream(
      {
        model: config.model,
        max_tokens: CLAUDE_READING_MAX_TOKENS,
        ...claudeThinkingParams(config.model),
        system: this.isReadingPromptCacheEnabled()
          ? [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }]
          : systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      },
      signal ? { signal } : undefined,
    );

    for await (const event of stream) {
      // input_tokens arrive on message_start; output_tokens are cumulative
      // on each message_delta (final value wins). SDK docs confirmed.
      if (event.type === 'message_start' && usageOut) {
        // #6 — the whole input side, cache counters included. Shared reader, so
        // this and chat/fortune cannot disagree on how a TTL split is read.
        absorbInputSideUsage(event.message?.usage, usageOut);
      } else if (
        event.type === 'content_block_delta' &&
        'delta' in event &&
        event.delta.type === 'text_delta'
      ) {
        // #20 — the abort-survivable output signal. See StreamUsageOut.
        if (usageOut) {
          usageOut.outputTextChars = (usageOut.outputTextChars ?? 0) + event.delta.text.length;
        }
        yield event.delta.text;
      } else if (event.type === 'message_delta' && usageOut) {
        const u = (event as any).usage;
        if (u?.output_tokens != null) usageOut.outputTokens = u.output_tokens;
        // stop_reason arrives on message_delta (Anthropic SDK). Capture it so the
        // degraded-reading failedReason can record WHY a call ended short:
        // 'max_tokens' (truncation), 'end_turn' (model emitted fewer sections), etc.
        const sr = (event as any).delta?.stop_reason;
        if (sr) usageOut.stopReason = sr;
      }
    }
  }

  // ---- GPT ----

  private async callGPT(
    config: ProviderConfig,
    systemPrompt: string,
    userPrompt: string,
    signal?: AbortSignal,
  ): Promise<{ content: string; inputTokens: number; outputTokens: number }> {
    if (!this.openaiClient) {
      const { default: OpenAI } = await import('openai');
      this.openaiClient = new OpenAI({ apiKey: config.apiKey });
    }

    const response = await this.openaiClient.chat.completions.create({
      model: config.model,
      max_tokens: 16384,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }, signal ? { signal } : undefined);

    return {
      content: response.choices[0]?.message?.content || '',
      inputTokens: response.usage?.prompt_tokens || 0,
      outputTokens: response.usage?.completion_tokens || 0,
    };
  }

  private async *streamGPT(
    config: ProviderConfig,
    systemPrompt: string,
    userPrompt: string,
    signal?: AbortSignal,
    usageOut?: StreamUsageOut,
  ): AsyncGenerator<string> {
    if (!this.openaiClient) {
      const { default: OpenAI } = await import('openai');
      this.openaiClient = new OpenAI({ apiKey: config.apiKey });
    }

    const stream = await this.openaiClient.chat.completions.create({
      model: config.model,
      max_tokens: 16384,
      stream: true,
      // stream_options emits a final chunk with .usage on NORMAL completion only.
      // Aborted/truncated streams will NOT emit usage — callers tolerate {0, 0}.
      stream_options: { include_usage: true },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }, signal ? { signal } : undefined);

    for await (const chunk of stream) {
      // Usage chunk arrives last with empty choices and a .usage object.
      const u = (chunk as any).usage;
      if (u && usageOut) {
        if (u.prompt_tokens != null) usageOut.inputTokens = u.prompt_tokens;
        if (u.completion_tokens != null) usageOut.outputTokens = u.completion_tokens;
      }
      const text = chunk.choices[0]?.delta?.content;
      if (text) {
        // #20 — count on EVERY provider, not just Claude. The fallback chain is
        // used precisely when things are going wrong, which is when aborts are
        // most likely; counting only on the happy-path provider would leave the
        // under-count exactly where it hurts.
        if (usageOut) usageOut.outputTextChars = (usageOut.outputTextChars ?? 0) + text.length;
        yield text;
      }
    }
  }

  // ---- Gemini ----

  /**
   * ⚠️ Gemini must be raced against its own signal.
   *
   * `callProviderWithTimeout` arms `setTimeout(() => controller.abort(), …)`
   * INSIDE the governor slot, but this adapter took `_signal` and dropped it,
   * and the SDK sets no default timeout of its own. So the abort fired, nothing
   * listened, and the `reading` slot stayed held until Gemini answered in its
   * own time — the bound `AI_MAX_CONCURRENT_READING` is supposed to guarantee
   * simply not enforced on this provider. Gemini is third in the fallback chain,
   * i.e. reached precisely when Claude and GPT are already failing and the pool
   * is at its most contended.
   *
   * `requestOptions.signal` is honoured by the SDK; the race is belt-and-braces
   * for an SDK version that ignores it, and costs one already-settled promise.
   */
  private async raceSignal<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return work;
    if (signal.aborted) {
      // The SDK call was already dispatched by the caller's argument
      // evaluation, so throwing here leaves it unowned — an unhandled rejection
      // when it settles, and there is no process-level handler. Adopt it first.
      // (Unreachable today: `callProviderWithTimeout` mints a fresh controller
      // inside the governor slot, so the signal is never pre-aborted on entry.)
      work.catch(() => undefined);
      throw new Error('Gemini call aborted before it started');
    }
    let onAbort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Error('Gemini call aborted by timeout'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([work, aborted]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private async callGemini(
    config: ProviderConfig,
    systemPrompt: string,
    userPrompt: string,
    signal?: AbortSignal,
  ): Promise<{ content: string; inputTokens: number; outputTokens: number }> {
    if (!this.geminiAI) {
      const { GoogleGenerativeAI } = await import('@google/generative-ai');
      this.geminiAI = new GoogleGenerativeAI(config.apiKey);
    }
    const model = this.geminiAI.getGenerativeModel({
      model: config.model,
      systemInstruction: systemPrompt,
      generationConfig: { maxOutputTokens: 8192 },
    });

    // The SDK's model handle is loosely typed, so the generic needs pinning or
    // `result` collapses to `unknown`.
    const result = await this.raceSignal<{
      response: {
        text(): string;
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      };
    }>(model.generateContent(userPrompt, { signal }), signal);
    const response = result.response;

    return {
      content: response.text(),
      inputTokens: response.usageMetadata?.promptTokenCount || 0,
      outputTokens: response.usageMetadata?.candidatesTokenCount || 0,
    };
  }

  private async *streamGemini(
    config: ProviderConfig,
    systemPrompt: string,
    userPrompt: string,
    signal?: AbortSignal,
    usageOut?: StreamUsageOut,
  ): AsyncGenerator<string> {
    if (!this.geminiAI) {
      const { GoogleGenerativeAI } = await import('@google/generative-ai');
      this.geminiAI = new GoogleGenerativeAI(config.apiKey);
    }
    const model = this.geminiAI.getGenerativeModel({
      model: config.model,
      systemInstruction: systemPrompt,
    });

    const result = await this.raceSignal<{
      stream: AsyncIterable<{ text(): string }>;
    }>(model.generateContentStream(userPrompt, { signal }), signal);

    for await (const chunk of result.stream) {
      // usageMetadata arrives only on NORMAL completion chunks.
      const um = (chunk as any).usageMetadata;
      if (um && usageOut) {
        if (um.promptTokenCount != null) usageOut.inputTokens = um.promptTokenCount;
        if (um.candidatesTokenCount != null) usageOut.outputTokens = um.candidatesTokenCount;
      }
      const text = chunk.text();
      if (text) {
        // #20 — see streamGPT.
        if (usageOut) usageOut.outputTextChars = (usageOut.outputTextChars ?? 0) + text.length;
        yield text;
      }
    }
  }

  // ============================================================
  // Prompt Building
  // ============================================================

  /**
   * Build the system and user prompts from calculation data.
   * First checks DB for admin-customized prompt, falls back to defaults.
   */
  async buildPrompt(
    calculationData: Record<string, unknown>,
    readingType: ReadingType,
    promptVariant?: string,
  ): Promise<{ systemPrompt: string; userPrompt: string }> {
    // Handle special prompt variants (cross-system, deep-stars)
    if (promptVariant === 'cross-system') {
      const { CROSS_SYSTEM_PROMPT } = await import('./prompts');
      const baseSystemPrompt = ZWDS_BASE_SYSTEM_PROMPT + '\n\n' + BASE_SYSTEM_PROMPT;
      const systemPrompt = baseSystemPrompt + '\n\n' + CROSS_SYSTEM_PROMPT.systemAddition;
      const userPrompt = this.interpolateTemplate(
        CROSS_SYSTEM_PROMPT.userTemplate,
        calculationData,
        readingType,
      ) + '\n\n' + OUTPUT_FORMAT_INSTRUCTIONS;
      return { systemPrompt, userPrompt };
    }

    if (promptVariant === 'deep-stars') {
      const { DEEP_STAR_PROMPT } = await import('./prompts');
      const systemPrompt = ZWDS_BASE_SYSTEM_PROMPT + '\n\n' + DEEP_STAR_PROMPT.systemAddition;
      const userPrompt = this.interpolateTemplate(
        DEEP_STAR_PROMPT.userTemplate,
        calculationData,
        readingType,
      ) + '\n\n' + OUTPUT_FORMAT_INSTRUCTIONS;
      return { systemPrompt, userPrompt };
    }

    // Try to load admin-customized prompt from DB
    const dbPrompt = await this.loadPromptFromDB(readingType);

    if (dbPrompt) {
      const userPrompt = this.interpolateTemplate(
        dbPrompt.userPromptTemplate,
        calculationData,
        readingType,
      );
      return {
        systemPrompt: dbPrompt.systemPrompt,
        userPrompt: userPrompt + '\n\n' + (dbPrompt.outputFormatInstructions || OUTPUT_FORMAT_INSTRUCTIONS),
      };
    }

    // Fall back to hardcoded defaults — check both Bazi and ZWDS prompt maps
    const isZwds = readingType.startsWith('ZWDS_');
    const readingConfig = isZwds
      ? ZWDS_READING_PROMPTS[readingType]
      : READING_PROMPTS[readingType];

    if (!readingConfig) {
      throw new Error(`No prompt template for reading type: ${readingType}`);
    }

    const baseSystemPrompt = isZwds ? ZWDS_BASE_SYSTEM_PROMPT : BASE_SYSTEM_PROMPT;
    const systemPrompt = baseSystemPrompt + '\n\n' + readingConfig.systemAddition;
    const userPrompt = this.interpolateTemplate(
      readingConfig.userTemplate,
      calculationData,
      readingType,
    ) + '\n\n' + OUTPUT_FORMAT_INSTRUCTIONS;

    return { systemPrompt, userPrompt };
  }

  private async loadPromptFromDB(readingType: ReadingType) {
    try {
      const prompt = await this.prisma.promptTemplate.findFirst({
        where: {
          readingType,
          isActive: true,
        },
        orderBy: { version: 'desc' },
      });
      return prompt;
    } catch {
      return null;
    }
  }

  /**
   * Replace {{placeholders}} in prompt template with actual calculation data.
   */
  private interpolateTemplate(
    template: string,
    data: Record<string, unknown>,
    readingType: ReadingType,
  ): string {
    let result = template;

    // Extract data structures
    const fourPillars = data['fourPillars'] as Record<string, Record<string, unknown>> | undefined;
    const dayMaster = data['dayMaster'] as Record<string, unknown> | undefined;
    const balance = data['fiveElementsBalance'] as Record<string, number> | undefined;
    const balanceZh = data['fiveElementsBalanceZh'] as Record<string, number> | undefined;
    const trueSolarTime = data['trueSolarTime'] as Record<string, unknown> | undefined;
    const lunarDate = data['lunarDate'] as Record<string, unknown> | undefined;
    const luckPeriods = data['luckPeriods'] as Record<string, unknown>[] | undefined;
    const annualStars = data['annualStars'] as Record<string, unknown>[] | undefined;
    const monthlyStars = data['monthlyStars'] as Record<string, unknown>[] | undefined;
    const allShenSha = data['allShenSha'] as Record<string, unknown>[] | undefined;
    const tenGodDist = data['tenGodDistribution'] as Record<string, number> | undefined;
    const elementCounts = data['elementCounts'] as Record<string, Record<string, number>> | undefined;

    // Current year — anchors all time-related analysis to the correct year
    result = result.replace(/\{\{currentYear\}\}/g, String(new Date().getFullYear()));

    // Basic fields
    const genderRaw = data['gender'] as string;
    if (!genderRaw) {
      this.logger.warn('Gender missing in calculation data, defaulting to male');
    }
    result = result.replace(/\{\{gender\}\}/g, GENDER_ZH[genderRaw || 'male'] || '男');
    result = result.replace(/\{\{birthDate\}\}/g, (data['birthDate'] as string) || '');
    result = result.replace(/\{\{birthTime\}\}/g, (data['birthTime'] as string) || '');

    // Lunar date
    if (lunarDate) {
      result = result.replace(/\{\{lunarDate\}\}/g,
        `農曆${lunarDate['year']}年${lunarDate['isLeapMonth'] ? '閏' : ''}${lunarDate['month']}月${lunarDate['day']}日`);
    }

    // True Solar Time
    if (trueSolarTime) {
      result = result.replace(/\{\{trueSolarTime\}\}/g, (trueSolarTime['true_solar_time'] as string) || '');
    }

    // Four Pillars
    if (fourPillars) {
      for (const [pillar, pillarData] of Object.entries(fourPillars)) {
        const stem = pillarData['stem'] as string || '';
        const branch = pillarData['branch'] as string || '';
        const tenGod = pillarData['tenGod'] as string || '';
        const hidden = (pillarData['hiddenStems'] as string[]) || [];
        const naYin = pillarData['naYin'] as string || '';

        result = result.replace(new RegExp(`\\{\\{${pillar}Pillar\\}\\}`, 'g'), `${stem}${branch}`);
        result = result.replace(new RegExp(`\\{\\{${pillar}TenGod\\}\\}`, 'g'), tenGod);
        result = result.replace(new RegExp(`\\{\\{${pillar}Hidden\\}\\}`, 'g'), hidden.join('、'));
        result = result.replace(new RegExp(`\\{\\{${pillar}NaYin\\}\\}`, 'g'), naYin);
      }
    }

    // Day Master
    if (dayMaster) {
      result = result.replace(/\{\{dayMaster\}\}/g, (data['dayMasterStem'] as string) || '');
      result = result.replace(/\{\{dayMasterElement\}\}/g, (dayMaster['element'] as string) || '');
      result = result.replace(/\{\{dayMasterYinYang\}\}/g, (dayMaster['yinYang'] as string) || '');
      result = result.replace(/\{\{pattern\}\}/g, (dayMaster['pattern'] as string) || '');
      result = result.replace(/\{\{sameParty\}\}/g, String(dayMaster['sameParty'] || 0));
      result = result.replace(/\{\{oppositeParty\}\}/g, String(dayMaster['oppositeParty'] || 0));
      result = result.replace(/\{\{favorableGod\}\}/g, (dayMaster['favorableGod'] as string) || '');
      result = result.replace(/\{\{usefulGod\}\}/g, (dayMaster['usefulGod'] as string) || '');
      result = result.replace(/\{\{idleGod\}\}/g, (dayMaster['idleGod'] as string) || '');
      result = result.replace(/\{\{tabooGod\}\}/g, (dayMaster['tabooGod'] as string) || '');
      result = result.replace(/\{\{enemyGod\}\}/g, (dayMaster['enemyGod'] as string) || '');
    }

    // Five Elements balance
    const elemData = balanceZh || balance;
    if (elemData) {
      result = result.replace(/\{\{wood\}\}/g, String(elemData['木'] ?? elemData['wood'] ?? 0));
      result = result.replace(/\{\{fire\}\}/g, String(elemData['火'] ?? elemData['fire'] ?? 0));
      result = result.replace(/\{\{earth\}\}/g, String(elemData['土'] ?? elemData['earth'] ?? 0));
      result = result.replace(/\{\{metal\}\}/g, String(elemData['金'] ?? elemData['metal'] ?? 0));
      result = result.replace(/\{\{water\}\}/g, String(elemData['水'] ?? elemData['water'] ?? 0));
    }

    // Seasonal state labels (旺相休囚死)
    const seasonalStates = data['seasonalStates'] as Record<string, string> | undefined;
    if (seasonalStates) {
      const stateText = Object.entries(seasonalStates)
        .map(([elem, state]) => `${elem}${state}`)
        .join('、');
      result = result.replace(/\{\{seasonalStates\}\}/g, `五行旺衰：${stateText}`);
    } else {
      result = result.replace(/\{\{seasonalStates\}\}/g, '');
    }

    // Luck Periods
    if (luckPeriods) {
      const lpText = luckPeriods.map((lp) => {
        const isCurrent = lp['isCurrent'] ? ' ← 目前' : '';
        return `${lp['startAge']}-${lp['endAge']}歲（${lp['startYear']}-${lp['endYear']}）：${lp['stem']}${lp['branch']}（${lp['tenGod']}）${isCurrent}`;
      }).join('\n');
      result = result.replace(/\{\{luckPeriods\}\}/g, lpText);

      // Current luck period
      const current = luckPeriods.find((lp) => lp['isCurrent']);
      if (current) {
        result = result.replace(/\{\{currentLuckPeriod\}\}/g,
          `${current['stem']}${current['branch']}（${current['tenGod']}），${current['startAge']}-${current['endAge']}歲`);
      }
    }

    // Annual Stars
    if (annualStars) {
      const targetYear = data['targetYear'] as number;
      if (targetYear) {
        const annualStar = annualStars.find((s) => s['year'] === targetYear);
        if (annualStar) {
          result = result.replace(/\{\{annualStar\}\}/g,
            `${annualStar['stem']}${annualStar['branch']}年（${annualStar['tenGod']}）`);
        }
        result = result.replace(/\{\{targetYear\}\}/g, String(targetYear));
      }
    }

    // Monthly Stars
    if (monthlyStars) {
      const msText = monthlyStars.map((ms) => {
        return `${ms['month']}月（${ms['solarTermDate']}）：${ms['stem']}${ms['branch']}（${ms['tenGod']}）`;
      }).join('\n');
      result = result.replace(/\{\{monthlyStars\}\}/g, msText);
    }

    // Shen Sha
    if (allShenSha) {
      const shaText = allShenSha.map((sha) => {
        return `${sha['name']}（${sha['pillar']}柱·${sha['branch']}）`;
      }).join('、');
      result = result.replace(/\{\{shenSha\}\}/g, shaText || '無特殊神煞');
    }

    // Ten God Distribution
    if (tenGodDist) {
      const tgText = Object.entries(tenGodDist)
        .map(([god, count]) => `${god}: ${count}`)
        .join(' / ');
      result = result.replace(/\{\{tenGodDistribution\}\}/g, tgText);
    }

    // Element Counts
    if (elementCounts) {
      const ecText = ['木', '火', '土', '金', '水'].map((elem) => {
        const stems = elementCounts['stems']?.[elem] || 0;
        const branches = elementCounts['branches']?.[elem] || 0;
        const hidden = elementCounts['hidden']?.[elem] || 0;
        const total = elementCounts['total']?.[elem] || 0;
        return `${elem}: ${stems}/${branches}/${hidden}/${total}`;
      }).join(' | ');
      result = result.replace(/\{\{elementCounts\}\}/g, ecText);
    }

    // Phase 11A: Life Stages summary
    const lifeStagesSummary = data['lifeStagesSummary'] as Record<string, string> | undefined;
    if (lifeStagesSummary) {
      const lsText = ['year', 'month', 'day', 'hour']
        .map((p) => {
          const zh = { year: '年柱', month: '月柱', day: '日柱', hour: '時柱' }[p];
          return `${zh}：${lifeStagesSummary[p] || '—'}`;
        })
        .join('、');
      result = result.replace(/\{\{lifeStages\}\}/g, lsText);
    } else {
      result = result.replace(/\{\{lifeStages\}\}/g, '（資料未提供）');
    }

    // Phase 11A: Kong Wang summary
    const kongWangSummary = data['kongWangSummary'] as string[] | string | undefined;
    if (kongWangSummary) {
      const kwText = Array.isArray(kongWangSummary)
        ? kongWangSummary.join('、')
        : String(kongWangSummary);
      result = result.replace(/\{\{kongWang\}\}/g, kwText || '無空亡');
    } else {
      result = result.replace(/\{\{kongWang\}\}/g, '（資料未提供）');
    }

    // Phase 11A: Pillar Elements
    const pillarElements = data['pillarElements'] as Record<string, Record<string, string>> | undefined;
    if (pillarElements) {
      const peText = ['year', 'month', 'day', 'hour']
        .map((p) => {
          const zh = { year: '年', month: '月', day: '日', hour: '時' }[p];
          const pe = pillarElements[p];
          if (!pe) return `${zh}：—`;
          return `${zh}：${pe['stem']}(${pe['stemElement']}) ${pe['branch']}(${pe['branchElement']})`;
        })
        .join(' / ');
      result = result.replace(/\{\{pillarElements\}\}/g, peText);
    } else {
      result = result.replace(/\{\{pillarElements\}\}/g, '（資料未提供）');
    }

    // Phase 11B: Strength V2
    const preAnalysis = data['preAnalysis'] as Record<string, unknown> | undefined;
    const strengthV2 = preAnalysis?.['strengthV2'] as Record<string, unknown> | undefined;
    if (strengthV2) {
      const classification = STRENGTH_V2_ZH[(strengthV2['classification'] as string) || ''] || '';
      const score = strengthV2['score'] || 0;
      const factors = strengthV2['factors'] as Record<string, number> | undefined;
      const factorText = factors
        ? `得令=${factors['deling']}、得地=${factors['dedi']}、得勢=${factors['deshi']}`
        : '';
      result = result.replace(/\{\{strengthV2\}\}/g,
        `${classification}（${score}/100）[${factorText}]`);
    } else {
      result = result.replace(/\{\{strengthV2\}\}/g, '（資料未提供）');
    }

    // 時辰未知 + 從格 uncertain: detect per-chart so formatPreAnalysis reframes
    // the 從格用神 line instead of asserting it (BUG-3, comprehensive QA 2026-06-15).
    const geJuUndet = (d: Record<string, unknown> | undefined) =>
      ((d?.['dayMaster'] as Record<string, unknown> | undefined)?.['geJuStatus']) === 'undetermined_without_hour';

    // Phase 11C: Pre-Analysis (compressed format for AI consumption)
    if (preAnalysis) {
      const preAnalysisText = this.formatPreAnalysis(preAnalysis, readingType, geJuUndet(data));
      result = result.replace(/\{\{preAnalysis\}\}/g, preAnalysisText);
    } else {
      result = result.replace(/\{\{preAnalysis\}\}/g, '（本次分析未包含預分析數據）');
    }

    // Pre-analysis for compatibility charts (A/B)
    const chartA = data['chartA'] as Record<string, unknown> | undefined;
    const chartB = data['chartB'] as Record<string, unknown> | undefined;
    if (chartA?.['preAnalysis']) {
      result = result.replace(/\{\{preAnalysisA\}\}/g,
        this.formatPreAnalysis(chartA['preAnalysis'] as Record<string, unknown>, readingType, geJuUndet(chartA)));
    } else {
      result = result.replace(/\{\{preAnalysisA\}\}/g, '（資料未提供）');
    }
    if (chartB?.['preAnalysis']) {
      result = result.replace(/\{\{preAnalysisB\}\}/g,
        this.formatPreAnalysis(chartB['preAnalysis'] as Record<string, unknown>, readingType, geJuUndet(chartB)));
    } else {
      result = result.replace(/\{\{preAnalysisB\}\}/g, '（資料未提供）');
    }

    // ZWDS-specific fields
    if (readingType.startsWith('ZWDS_')) {
      result = this.interpolateZwdsFields(result, data, readingType);
    }

    // Compatibility-specific fields (Bazi)
    if (readingType === ReadingType.COMPATIBILITY) {
      const compatibility = data['compatibility'] as Record<string, unknown> | undefined;
      const compatEnhanced = data['compatibilityEnhanced'] as Record<string, unknown> | undefined;
      const compatPreAnalysis = data['compatibilityPreAnalysis'] as Record<string, unknown> | undefined;
      const chartA = data['chartA'] as Record<string, unknown> | undefined;
      const chartB = data['chartB'] as Record<string, unknown> | undefined;

      // Comparison type (from enrichedData set by bazi.service.ts)
      const compType = (data['comparisonType'] as string) ||
        (compatibility?.['comparisonType'] as string) || 'romance';
      result = result.replace(/\{\{comparisonType\}\}/g, compType);
      result = result.replace(/\{\{comparisonTypeZh\}\}/g, COMPARISON_TYPE_ZH[compType] || '配對');

      // Legacy compatibility fields (backward compat)
      if (compatibility) {
        result = result.replace(/\{\{overallScore\}\}/g, String(compatibility['overallScore'] || 0));
        result = result.replace(/\{\{level\}\}/g, (compatibility['levelZh'] as string) || '');
        result = result.replace(/\{\{dayMasterInteraction\}\}/g,
          JSON.stringify(compatibility['dayMasterInteraction'] || {}));
        result = result.replace(/\{\{stemCombination\}\}/g,
          JSON.stringify(compatibility['stemCombination'] || {}));
        result = result.replace(/\{\{branchRelationships\}\}/g,
          JSON.stringify(compatibility['branchRelationships'] || []));
        result = result.replace(/\{\{elementComplementarity\}\}/g,
          JSON.stringify(compatibility['elementComplementarity'] || {}));
      }

      // Enhanced compatibility fields (8-dimension scoring)
      // V7: prefer blended score from romancePreAnalysis when available
      const romancePAForV1 = data['romancePreAnalysis'] as Record<string, unknown> | undefined;
      if (romancePAForV1?.['blendedScore'] !== undefined) {
        result = result.replace(/\{\{enhancedScore\}\}/g,
          String(romancePAForV1['blendedScore']));
        result = result.replace(/\{\{enhancedLabel\}\}/g,
          (romancePAForV1['blendedLabel'] as string) || '');
        const specialLabel = compatEnhanced?.['specialLabel'] as string | null;
        result = result.replace(/\{\{enhancedSpecialLabel\}\}/g,
          specialLabel ? `【特殊標籤】${specialLabel}` : '');
      } else if (compatEnhanced) {
        result = result.replace(/\{\{enhancedScore\}\}/g,
          String(compatEnhanced['adjustedScore'] || 0));
        result = result.replace(/\{\{enhancedLabel\}\}/g,
          (compatEnhanced['label'] as string) || '');
        const specialLabel = compatEnhanced['specialLabel'] as string | null;
        result = result.replace(/\{\{enhancedSpecialLabel\}\}/g,
          specialLabel ? `【特殊標籤】${specialLabel}` : '');
      } else {
        result = result.replace(/\{\{enhancedScore\}\}/g, String(compatibility?.['overallScore'] || 0));
        result = result.replace(/\{\{enhancedLabel\}\}/g, (compatibility?.['levelZh'] as string) || '');
        result = result.replace(/\{\{enhancedSpecialLabel\}\}/g, '');
      }

      // Compatibility pre-analysis fields (Layer 2 structured data for AI)
      if (compatPreAnalysis) {
        result = this.interpolateCompatPreAnalysis(result, compatPreAnalysis);
      } else {
        // Fallback: clear all enhanced placeholders
        result = result.replace(/\{\{dimensionSummary\}\}/g, '（資料未提供）');
        result = result.replace(/\{\{pillarFindings\}\}/g, '（資料未提供）');
        result = result.replace(/\{\{knockoutConditions\}\}/g, '（無加減分條件）');
        result = result.replace(/\{\{crossTenGods\}\}/g, '（資料未提供）');
        result = result.replace(/\{\{yongshenAnalysis\}\}/g, '（資料未提供）');
        result = result.replace(/\{\{landmines\}\}/g, '（無地雷禁忌）');
        result = result.replace(/\{\{timingSync\}\}/g, '（資料未提供）');
        result = result.replace(/\{\{attractionSection\}\}/g, '');
        result = result.replace(/\{\{suggestedTone\}\}/g, 'balanced');
        result = result.replace(/\{\{highlightDimensions\}\}/g, '');
      }

      // Strength V2 for chart A and B
      if (chartA?.['preAnalysis']) {
        const preA = chartA['preAnalysis'] as Record<string, unknown>;
        const sv2A = preA['strengthV2'] as Record<string, unknown> | undefined;
        if (sv2A) {
          const classA = STRENGTH_V2_ZH[(sv2A['classification'] as string) || ''] || '';
          const scoreA = sv2A['score'] || 0;
          result = result.replace(/\{\{strengthV2A\}\}/g, `${classA}（${scoreA}/100）`);
        } else {
          result = result.replace(/\{\{strengthV2A\}\}/g, '（資料未提供）');
        }
      } else {
        result = result.replace(/\{\{strengthV2A\}\}/g, '（資料未提供）');
      }
      if (chartB?.['preAnalysis']) {
        const preB = chartB['preAnalysis'] as Record<string, unknown>;
        const sv2B = preB['strengthV2'] as Record<string, unknown> | undefined;
        if (sv2B) {
          const classB = STRENGTH_V2_ZH[(sv2B['classification'] as string) || ''] || '';
          const scoreB = sv2B['score'] || 0;
          result = result.replace(/\{\{strengthV2B\}\}/g, `${classB}（${scoreB}/100）`);
        } else {
          result = result.replace(/\{\{strengthV2B\}\}/g, '（資料未提供）');
        }
      } else {
        result = result.replace(/\{\{strengthV2B\}\}/g, '（資料未提供）');
      }

      // Chart A & B pillar fields
      if (chartA) result = this.interpolateChartFields(result, chartA, 'A');
      if (chartB) result = this.interpolateChartFields(result, chartB, 'B');
    }

    return result;
  }

  /**
   * Interpolate chart-specific fields for compatibility (chartA, chartB).
   */
  private interpolateChartFields(
    template: string,
    chart: Record<string, unknown>,
    suffix: string,
  ): string {
    let result = template;
    const fourPillars = chart['fourPillars'] as Record<string, Record<string, unknown>> | undefined;
    const dayMaster = chart['dayMaster'] as Record<string, unknown> | undefined;
    const balance = chart['fiveElementsBalanceZh'] as Record<string, number> | undefined;

    result = result.replace(new RegExp(`\\{\\{gender${suffix}\\}\\}`, 'g'),
      GENDER_ZH[(chart['gender'] as string) || 'male'] || '男');

    if (fourPillars) {
      for (const [pillar, pillarData] of Object.entries(fourPillars)) {
        result = result.replace(
          new RegExp(`\\{\\{${pillar}Pillar${suffix}\\}\\}`, 'g'),
          `${pillarData['stem']}${pillarData['branch']}`,
        );
      }
    }

    if (dayMaster) {
      result = result.replace(new RegExp(`\\{\\{dayMaster${suffix}\\}\\}`, 'g'),
        (chart['dayMasterStem'] as string) || '');
      result = result.replace(new RegExp(`\\{\\{dayMasterElement${suffix}\\}\\}`, 'g'),
        (dayMaster['element'] as string) || '');
      result = result.replace(new RegExp(`\\{\\{pattern${suffix}\\}\\}`, 'g'),
        (dayMaster['pattern'] as string) || '');
      result = result.replace(new RegExp(`\\{\\{favorableGod${suffix}\\}\\}`, 'g'),
        (dayMaster['favorableGod'] as string) || '');
      result = result.replace(new RegExp(`\\{\\{usefulGod${suffix}\\}\\}`, 'g'),
        (dayMaster['usefulGod'] as string) || '');
    }

    if (balance) {
      result = result.replace(new RegExp(`\\{\\{wood${suffix}\\}\\}`, 'g'), String(balance['木'] ?? 0));
      result = result.replace(new RegExp(`\\{\\{fire${suffix}\\}\\}`, 'g'), String(balance['火'] ?? 0));
      result = result.replace(new RegExp(`\\{\\{earth${suffix}\\}\\}`, 'g'), String(balance['土'] ?? 0));
      result = result.replace(new RegExp(`\\{\\{metal${suffix}\\}\\}`, 'g'), String(balance['金'] ?? 0));
      result = result.replace(new RegExp(`\\{\\{water${suffix}\\}\\}`, 'g'), String(balance['水'] ?? 0));
    }

    return result;
  }

  // ============================================================
  // Compatibility Pre-Analysis Interpolation (Phase C — Enhanced 合盤)
  // ============================================================

  /**
   * Interpolate compatibility pre-analysis fields into the prompt template.
   * Converts structured JSON into compressed Chinese text for AI consumption.
   */
  private interpolateCompatPreAnalysis(
    template: string,
    preAnalysis: Record<string, unknown>,
  ): string {
    let result = template;

    // ---- Dimension Summary ----
    const dimSummary = preAnalysis['dimensionSummary'] as Array<Record<string, unknown>> | undefined;
    if (dimSummary && dimSummary.length > 0) {
      const dimText = dimSummary.map((d) =>
        `${d['dimension']}：${d['score']}分（${d['assessment']}，權重${d['weight']}%）`
      ).join('\n');
      result = result.replace(/\{\{dimensionSummary\}\}/g, dimText);
    } else {
      result = result.replace(/\{\{dimensionSummary\}\}/g, '（資料未提供）');
    }

    // ---- Pillar Findings ----
    const findings = preAnalysis['pillarFindings'] as Array<Record<string, unknown>> | undefined;
    if (findings && findings.length > 0) {
      const findText = findings.map((f, i) => {
        const sig = f['significance'] === 'critical' ? '🔴' :
          f['significance'] === 'high' ? '🟠' : '🟡';
        let line = `${sig} ${f['type']}：${f['description']}`;
        if (f['narrativeHint']) line += `\n   提示：${f['narrativeHint']}`;
        return line;
      }).join('\n');
      result = result.replace(/\{\{pillarFindings\}\}/g, findText);
    } else {
      result = result.replace(/\{\{pillarFindings\}\}/g, '（無特殊發現）');
    }

    // ---- Knockout Conditions ----
    const knockouts = preAnalysis['knockoutConditions'] as Array<Record<string, unknown>> | undefined;
    if (knockouts && knockouts.length > 0) {
      const koText = knockouts.map((k) => {
        const impact = k['impact'] as number;
        const sign = impact > 0 ? '+' : '';
        const mitigated = k['mitigated'] ? '（已被天德/月德化解部分）' : '';
        return `${sign}${impact}分：${k['description']}${mitigated}`;
      }).join('\n');
      result = result.replace(/\{\{knockoutConditions\}\}/g, koText);
    } else {
      result = result.replace(/\{\{knockoutConditions\}\}/g, '（無加減分條件）');
    }

    // ---- Cross Ten Gods ----
    const crossTenGods = preAnalysis['crossTenGods'] as Record<string, unknown> | undefined;
    if (crossTenGods) {
      const aInB = crossTenGods['aDaymasterInB'] as Record<string, unknown>;
      const bInA = crossTenGods['bDaymasterInA'] as Record<string, unknown>;
      const spouseA = crossTenGods['aSpouseStar'] as Record<string, unknown>;
      const spouseB = crossTenGods['bSpouseStar'] as Record<string, unknown>;

      let ctgText = '';
      if (aInB) {
        ctgText += `你在對方命盤中的角色：${aInB['tenGod']}（${aInB['forComparison']}）\n`;
      }
      if (bInA) {
        ctgText += `對方在你命盤中的角色：${bInA['tenGod']}（${bInA['forComparison']}）\n`;
      }
      if (spouseA) {
        ctgText += `你的配偶星：${spouseA['star']}，位置：${spouseA['positionsZh']}（${spouseA['implication']}）\n`;
      }
      if (spouseB) {
        ctgText += `對方配偶星：${spouseB['star']}，位置：${spouseB['positionsZh']}（${spouseB['implication']}）`;
      }
      result = result.replace(/\{\{crossTenGods\}\}/g, ctgText);
    } else {
      result = result.replace(/\{\{crossTenGods\}\}/g, '（資料未提供）');
    }

    // ---- Yongshen Analysis ----
    const yongshen = preAnalysis['yongshenAnalysis'] as Record<string, unknown> | undefined;
    if (yongshen) {
      const ysText = [
        `你的用神：${yongshen['aUsefulElement']}，對方用神：${yongshen['bUsefulElement']}`,
        `互補程度：${yongshen['complementary'] ? '互補' : '不互補'}（${yongshen['score']}分）`,
        `分析：${yongshen['explanation']}`,
        yongshen['sharedJishenRisk'] ? `⚠️ 共同忌神風險：${yongshen['aTabooElement']}` : '',
        yongshen['congGeAffectsYongshen'] ? '⚠️ 從格影響用神判定' : '',
        yongshen['elementComplementaryHint'] ? `五行互補提示：${yongshen['elementComplementaryHint']}` : '',
      ].filter(Boolean).join('\n');
      result = result.replace(/\{\{yongshenAnalysis\}\}/g, ysText);
    } else {
      result = result.replace(/\{\{yongshenAnalysis\}\}/g, '（資料未提供）');
    }

    // ---- Landmines ----
    const landmines = preAnalysis['landmines'] as Array<Record<string, unknown>> | undefined;
    if (landmines && landmines.length > 0) {
      const lmText = landmines.map((lm, i) => {
        const sev = lm['severity'] === 'high' ? '⚠️ 重要提醒' :
          lm['severity'] === 'medium' ? '💡 注意事項' : '📝 小提醒';
        return [
          `${i + 1}. ${sev}【${lm['trigger']}】`,
          `   警示：${lm['warning']}`,
          `   避免：${lm['avoidBehavior']}`,
          `   建議：${lm['suggestion']}`,
          `   依據：${lm['dataSource']}`,
        ].join('\n');
      }).join('\n\n');
      result = result.replace(/\{\{landmines\}\}/g, lmText);
    } else {
      result = result.replace(/\{\{landmines\}\}/g, '（無地雷禁忌）');
    }

    // ---- Timing Sync ----
    const timing = preAnalysis['timingSync'] as Record<string, unknown> | undefined;
    if (timing) {
      const golden = timing['goldenYears'] as Array<Record<string, unknown>> | undefined;
      const challenge = timing['challengeYears'] as Array<Record<string, unknown>> | undefined;
      const syncScore = timing['luckCycleSyncScore'] as number | undefined;

      let timingText = `大運同步度：${syncScore ?? 50}分\n`;

      if (golden && golden.length > 0) {
        timingText += '🌟 黃金年份：\n' +
          golden.map((y) => {
            let line = `  ${y['year']}年：${y['reason']}`;
            if (y['narrativeHint']) line += `（${y['narrativeHint']}）`;
            return line;
          }).join('\n') + '\n';
      }
      if (challenge && challenge.length > 0) {
        timingText += '⚡ 挑戰年份：\n' +
          challenge.map((y) => {
            let line = `  ${y['year']}年：${y['reason']}`;
            if (y['narrativeHint']) line += `（${y['narrativeHint']}）`;
            return line;
          }).join('\n');
      }
      result = result.replace(/\{\{timingSync\}\}/g, timingText);
    } else {
      result = result.replace(/\{\{timingSync\}\}/g, '（資料未提供）');
    }

    // ---- Attraction Analysis (romance only) ----
    const attraction = preAnalysis['attractionAnalysis'] as Record<string, unknown> | undefined;
    if (attraction) {
      const signals = attraction['signals'] as string[] | undefined;
      const conclusion = attraction['conclusion'] as string;
      const conclusionZh: Record<string, string> = {
        strong: '強烈', medium: '中等', weak: '微弱', unclear: '不明確',
      };
      let attrText = `【對方是否喜歡你？】\n`;
      attrText += `吸引力指數：${attraction['score']}分（${conclusionZh[conclusion] || '待觀察'}）\n`;
      if (signals && signals.length > 0) {
        attrText += `信號：\n${signals.map((s) => `  ✦ ${s}`).join('\n')}`;
      }
      result = result.replace(/\{\{attractionSection\}\}/g, attrText);
    } else {
      result = result.replace(/\{\{attractionSection\}\}/g, '');
    }

    // ---- Narration Guidance ----
    const guidance = preAnalysis['narrationGuidance'] as Record<string, unknown> | undefined;
    if (guidance) {
      const toneZh: Record<string, string> = {
        enthusiastic: '熱情鼓勵', positive: '正面積極',
        balanced: '客觀平衡', cautious: '謹慎提醒', constructive: '建設性鼓勵',
      };
      result = result.replace(/\{\{suggestedTone\}\}/g,
        toneZh[(guidance['suggestedTone'] as string) || ''] || '客觀平衡');
      const highlights = guidance['highlightDimensions'] as string[] | undefined;
      if (highlights && highlights.length > 0) {
        const dimNameMap: Record<string, string> = {
          yongshenComplementarity: '用神互補', dayStemRelationship: '日柱天干',
          spousePalace: '配偶宮', tenGodCross: '十神交叉',
          elementComplementarity: '五行互補', fullPillarInteraction: '全盤互動',
          shenShaInteraction: '神煞互動', luckPeriodSync: '大運同步',
        };
        result = result.replace(/\{\{highlightDimensions\}\}/g,
          highlights.map((h) => dimNameMap[h] || h).join('、'));
      } else {
        result = result.replace(/\{\{highlightDimensions\}\}/g, '');
      }
    } else {
      result = result.replace(/\{\{suggestedTone\}\}/g, '客觀平衡');
      result = result.replace(/\{\{highlightDimensions\}\}/g, '');
    }

    return result;
  }

  // ============================================================
  // Pre-Analysis Formatting (Phase 11C)
  // ============================================================

  /**
   * Format the pre-analysis JSON into compressed Chinese text for AI consumption.
   * Uses abbreviated format to minimize token usage (~200-300 tokens).
   */
  private formatPreAnalysis(
    preAnalysis: Record<string, unknown>,
    readingType: ReadingType,
    // 時辰未知 + 從格 uncertain (geJuStatus='undetermined_without_hour'): the
    // engine still computes a 從格 + effectiveFavorableGods, but the 時柱 could
    //補根/破格, so we must NOT feed the AI a confident 從格用神 (BUG-3, QA 2026-06-15).
    geJuUndetermined = false,
  ): string {
    const lines: string[] = [];

    // Summary line
    const summary = preAnalysis['summary'] as string;
    if (summary) {
      lines.push(`命格概要：${summary}`);
    }

    // Key findings (high significance only to save tokens)
    const keyFindings = preAnalysis['keyFindings'] as Array<Record<string, unknown>>;
    if (keyFindings?.length) {
      const highFindings = keyFindings
        .filter((f) => f['significance'] === 'high' || f['significance'] === 'critical')
        .map((f) => f['finding'] as string)
        .filter(Boolean);
      if (highFindings.length > 0) {
        lines.push(`重要發現：${highFindings.join('；')}`);
      }
    }

    // Stem combinations
    const pillarRel = preAnalysis['pillarRelationships'] as Record<string, unknown>;
    if (pillarRel) {
      const stemCombos = pillarRel['stemCombinations'] as Array<Record<string, unknown>>;
      if (stemCombos?.length) {
        const comboText = stemCombos.map((c) => c['description'] as string).filter(Boolean).join('；');
        lines.push(`天干合化：${comboText}`);
      }

      const stemClashes = pillarRel['stemClashes'] as Array<Record<string, unknown>>;
      if (stemClashes?.length) {
        const clashText = stemClashes.map((c) => c['description'] as string).filter(Boolean).join('；');
        lines.push(`天干沖：${clashText}`);
      }

      // Branch relationships
      const branchRel = pillarRel['branchRelationships'] as Record<string, unknown>;
      if (branchRel) {
        const branchParts: string[] = [];

        const harmonies = branchRel['harmonies'] as Array<Record<string, unknown>>;
        if (harmonies?.length) {
          branchParts.push(harmonies.map((h) => h['description'] as string).filter(Boolean).join('、'));
        }

        const clashes = branchRel['clashes'] as Array<Record<string, unknown>>;
        if (clashes?.length) {
          branchParts.push(clashes.map((c) =>
            `${c['description']}${c['pillarEffect'] ? `（${c['pillarEffect']}）` : ''}`
          ).filter(Boolean).join('、'));
        }

        const tripleHarmonies = branchRel['tripleHarmonies'] as Array<Record<string, unknown>>;
        if (tripleHarmonies?.length) {
          branchParts.push(tripleHarmonies.map((t) => t['description'] as string).filter(Boolean).join('、'));
        }

        const threeMeetings = branchRel['threeMeetings'] as Array<Record<string, unknown>>;
        if (threeMeetings?.length) {
          branchParts.push(threeMeetings.map((m) => m['description'] as string).filter(Boolean).join('、'));
        }

        const punishments = branchRel['punishments'] as Array<Record<string, unknown>>;
        if (punishments?.length) {
          branchParts.push(punishments.map((p) => p['description'] as string).filter(Boolean).join('、'));
        }

        const harms = branchRel['harms'] as Array<Record<string, unknown>>;
        if (harms?.length) {
          branchParts.push(harms.map((h) => h['description'] as string).filter(Boolean).join('、'));
        }

        if (branchParts.length > 0) {
          lines.push(`地支關係：${branchParts.join('；')}`);
        }
      }
    }

    // Ten God position analysis (top findings only)
    const tenGodFindings = preAnalysis['tenGodPositionAnalysis'] as Array<Record<string, unknown>>;
    if (tenGodFindings?.length) {
      const topFindings = tenGodFindings
        .slice(0, 6)  // limit to 6 most important
        .map((f) => `${f['tenGod']}在${f['pillar']}柱（${f['meaning'] || ''}）`)
        .filter(Boolean);
      lines.push(`十神位置：${topFindings.join('；')}`);
    }

    // 透干 analysis
    const tougan = preAnalysis['touganAnalysis'] as Array<Record<string, unknown>>;
    if (tougan?.length) {
      const touganText = tougan
        .map((t) => `${t['stem']}${t['isTransparent'] ? '透干' : '藏而不透'}（${t['tenGod']}）`)
        .filter(Boolean)
        .join('、');
      lines.push(`透干分析：${touganText}`);
    }

    // 從格
    const congGe = preAnalysis['congGe'] as Record<string, unknown>;
    if (congGe) {
      lines.push(`特殊格局：${congGe['name']}（${congGe['description']}）`);
    }

    // 官殺 narrative (Fix 1b): true 混雜 OR 露官藏殺 OR 露殺藏官.
    // `name` field carries the classical label per type; type ∈
    // {'guan_sha_hunza','lu_guan_cang_sha','lu_sha_cang_guan'}.
    const guanSha = preAnalysis['guanShaHunza'] as Record<string, unknown>;
    if (guanSha) {
      const label = (guanSha['name'] as string) || '官殺混雜';
      lines.push(`${label}：${guanSha['description']}`);
    }

    // 用神合絆
    const yongShenLocked = preAnalysis['yongShenLocked'] as Array<Record<string, unknown>>;
    if (yongShenLocked?.length) {
      lines.push(`用神合絆：${yongShenLocked.map((l) => l['description']).join('、')}`);
    }

    // 墓庫
    const tombStorage = preAnalysis['tombStorage'] as Array<Record<string, unknown>>;
    if (tombStorage?.length) {
      lines.push(`墓庫：${tombStorage.map((t) => t['description'] as string).filter(Boolean).join('、')}`);
    }

    // Conflict resolution
    const conflicts = preAnalysis['conflictResolution'] as Array<Record<string, unknown>>;
    if (conflicts?.length) {
      lines.push(`衝突調解：${conflicts.map((c) => c['resolution'] as string).filter(Boolean).join('；')}`);
    }

    // Domain-specific insights
    const careerInsights = preAnalysis['careerInsights'] as Record<string, unknown>;
    if (careerInsights) {
      const industries = (careerInsights['suitableIndustries'] as string[])?.join('、') || '';
      const workStyle = careerInsights['workStyle'] as string || '';
      const useful = careerInsights['usefulElement'] as string || '';
      lines.push(`事業方向：用神${useful}→${industries}（${workStyle}）`);
    }

    const loveInsights = preAnalysis['loveInsights'] as Record<string, unknown>;
    if (loveInsights) {
      const spouseStar = loveInsights['spouseStar'] as string || '';
      const spousePalaceGod = loveInsights['spousePalaceGod'] as string || '';
      const challenges = (loveInsights['challenges'] as string[])?.join('、') || '';
      const loveLines: string[] = [];
      if (spouseStar) loveLines.push(`配偶星=${spouseStar}`);
      if (spousePalaceGod) loveLines.push(`配偶宮=${spousePalaceGod}`);
      if (challenges) loveLines.push(`注意：${challenges}`);
      if (loveLines.length > 0) {
        lines.push(`感情提示：${loveLines.join('、')}`);
      }
    }

    const healthInsights = preAnalysis['healthInsights'] as Record<string, unknown>;
    if (healthInsights) {
      const weakOrgans = (healthInsights['weakOrgans'] as string[])?.join('、') || '';
      const warnings = (healthInsights['warnings'] as string[])?.join('、') || '';
      const healthLines: string[] = [];
      if (weakOrgans) healthLines.push(`弱臟腑：${weakOrgans}`);
      if (warnings) healthLines.push(warnings);
      if (healthLines.length > 0) {
        lines.push(`健康提示：${healthLines.join('；')}`);
      }
    }

    // Effective favorable gods (may differ from original if 從格)
    const effectiveGods = preAnalysis['effectiveFavorableGods'] as Record<string, string>;
    if (effectiveGods && congGe) {
      if (geJuUndetermined) {
        // 時辰未知: the 從格 itself is unconfirmed. Do NOT name the 從格 用神 here
        // (the AI would adopt it over the chart's primary 用神). Defer entirely to
        // {{usefulGod}} (= dayMaster 用神, what the chart displays). BUG-3b, QA 2026-06-15.
        lines.push(
          '格局待確認（時辰未知）：本命三柱看似有從格傾向，但時柱可能補根或破格，本次無法斷定是否成從格 —— 禁止逕稱本命為從格／從勢／從財，亦禁止另立「從格用神」；用神一律沿用本盤「日主分析」所列之用神（即本命用神）並註明「僅供參考」。',
        );
      } else {
        lines.push(`從格用神：${effectiveGods['usefulGod']}（忌=${effectiveGods['tabooGod']}）`);
      }
    }

    // Special day pillars (Phase 11D)
    const specialDayPillars = preAnalysis['specialDayPillars'] as Array<Record<string, unknown>>;
    if (specialDayPillars?.length) {
      const sdpText = specialDayPillars
        .map((s) => `${s['name']}：${s['effect'] || s['meaning']}`)
        .filter(Boolean)
        .join('；');
      lines.push(`特殊日柱：${sdpText}`);
    }

    // Timing insights (Phase 11D)
    const timingInsights = preAnalysis['timingInsights'] as Record<string, unknown>;
    if (timingInsights) {
      const timingLines: string[] = [];

      const currentPeriod = timingInsights['currentPeriod'] as Record<string, unknown>;
      if (currentPeriod) {
        const periodInteractions = currentPeriod['interactions'] as Array<Record<string, unknown>>;
        const intText = periodInteractions?.length
          ? periodInteractions.slice(0, 3).map((i) => i['description'] as string).filter(Boolean).join('、')
          : '無特殊互動';
        timingLines.push(
          `當前大運：${currentPeriod['stem']}${currentPeriod['branch']}`
          + `（${currentPeriod['tenGod']}，${currentPeriod['startYear']}-${currentPeriod['endYear']}）`
          + `→${intText}`
        );
      }

      const currentYear = timingInsights['currentYear'] as Record<string, unknown>;
      if (currentYear) {
        const yearInteractions = currentYear['interactions'] as Array<Record<string, unknown>>;
        const yIntText = yearInteractions?.length
          ? yearInteractions.slice(0, 3).map((i) => i['description'] as string).filter(Boolean).join('、')
          : '無特殊互動';
        timingLines.push(
          `目標流年：${currentYear['stem']}${currentYear['branch']}`
          + `（${currentYear['tenGod']}）→${yIntText}`
        );

        const lpInt = currentYear['lpInteraction'] as Array<Record<string, unknown>>;
        if (lpInt?.length) {
          timingLines.push(`大運流年交互：${lpInt.map((i) => i['description'] as string).filter(Boolean).join('、')}`);
        }
      }

      const sigFindings = timingInsights['significantFindings'] as Array<Record<string, unknown>>;
      if (sigFindings?.length) {
        timingLines.push(`時運重要事件：${sigFindings.map((f) => f['description'] as string).filter(Boolean).join('；')}`);
      }

      if (timingLines.length > 0) {
        lines.push(`時運分析：${timingLines.join('；')}`);
      }
    }

    return lines.join('\n') || '（預分析數據為空）';
  }

  // ============================================================
  // ZWDS-specific Interpolation
  // ============================================================

  /**
   * Interpolate ZWDS-specific placeholders in prompt templates.
   * Handles palace data, star data, horoscope overlays, etc.
   */
  private interpolateZwdsFields(
    template: string,
    data: Record<string, unknown>,
    readingType: ReadingType,
  ): string {
    let result = template;

    // Basic ZWDS fields
    result = result.replace(/\{\{solarDate\}\}/g, (data['solarDate'] as string) || '');
    result = result.replace(/\{\{lunarDate\}\}/g, (data['lunarDate'] as string) || '');
    result = result.replace(/\{\{birthTime\}\}/g, (data['birthTime'] as string) || '');
    result = result.replace(/\{\{timeRange\}\}/g, (data['timeRange'] as string) || '');
    result = result.replace(/\{\{zodiac\}\}/g, (data['zodiac'] as string) || '');
    result = result.replace(/\{\{fiveElementsClass\}\}/g, (data['fiveElementsClass'] as string) || '');
    result = result.replace(/\{\{soulStar\}\}/g, (data['soulStar'] as string) || '');
    result = result.replace(/\{\{bodyStar\}\}/g, (data['bodyStar'] as string) || '');
    result = result.replace(/\{\{soulPalaceBranch\}\}/g, (data['soulPalaceBranch'] as string) || '');
    result = result.replace(/\{\{bodyPalaceBranch\}\}/g, (data['bodyPalaceBranch'] as string) || '');
    result = result.replace(/\{\{gender\}\}/g, (data['gender'] as string) || '');

    const palaces = data['palaces'] as Array<Record<string, unknown>> | undefined;

    if (palaces) {
      // Format palace data for specific palaces
      const palaceByName = new Map<string, Record<string, unknown>>();
      for (const palace of palaces) {
        palaceByName.set(palace['name'] as string, palace);
      }

      // Individual palace data placeholders
      const palaceFieldMap: Record<string, string> = {
        '命宮': 'lifePalaceData',
        '官祿宮': 'careerPalaceData',
        '財帛宮': 'wealthPalaceData',
        '遷移宮': 'travelPalaceData',
        '夫妻宮': 'spousePalaceData',
        '子女宮': 'childrenPalaceData',
        '交友宮': 'friendsPalaceData',
        '福德宮': 'fortunePalaceData',
        '疾厄宮': 'healthPalaceData',
        '父母宮': 'parentsPalaceData',
      };

      for (const [palaceName, placeholder] of Object.entries(palaceFieldMap)) {
        const palace = palaceByName.get(palaceName);
        if (palace) {
          result = result.replace(
            new RegExp(`\\{\\{${placeholder}\\}\\}`, 'g'),
            this.formatPalaceText(palace),
          );
        }
      }

      // Body palace location
      const bodyPalace = palaces.find((p) => p['isBodyPalace']);
      result = result.replace(/\{\{bodyPalaceLocation\}\}/g,
        bodyPalace ? `${bodyPalace['name']}（${bodyPalace['earthlyBranch']}）` : '');

      // All palaces overview
      const allPalacesText = palaces.map((p) => this.formatPalaceText(p)).join('\n\n');
      result = result.replace(/\{\{allPalacesData\}\}/g, allPalacesText);

      // Decadal periods
      const decadalText = palaces.map((p) => {
        const decadal = p['decadal'] as Record<string, unknown>;
        if (!decadal) return '';
        return `${decadal['startAge']}-${decadal['endAge']}歲：${decadal['stem']}${decadal['branch']}（${p['name']}）`;
      }).filter(Boolean).join('\n');
      result = result.replace(/\{\{decadalPeriods\}\}/g, decadalText);

      // All mutagens across palaces
      const mutagenList: string[] = [];
      for (const palace of palaces) {
        const allStars = [
          ...((palace['majorStars'] as Array<Record<string, unknown>>) || []),
          ...((palace['minorStars'] as Array<Record<string, unknown>>) || []),
        ];
        for (const star of allStars) {
          if (star['mutagen']) {
            mutagenList.push(`${star['name']}${star['mutagen']}（${palace['name']}）`);
          }
        }
      }
      result = result.replace(/\{\{allMutagens\}\}/g, mutagenList.join('、') || '無四化');

      // Peach blossom stars (桃花星)
      const peachStars = ['貪狼', '廉貞', '天姚', '紅鸞', '天喜', '咸池'];
      const peachList: string[] = [];
      for (const palace of palaces) {
        const allStars = [
          ...((palace['majorStars'] as Array<Record<string, unknown>>) || []),
          ...((palace['minorStars'] as Array<Record<string, unknown>>) || []),
          ...((palace['adjectiveStars'] as Array<Record<string, unknown>>) || []),
        ];
        for (const star of allStars) {
          if (peachStars.includes(star['name'] as string)) {
            peachList.push(`${star['name']}在${palace['name']}`);
          }
        }
      }
      result = result.replace(/\{\{peachBlossomStars\}\}/g, peachList.join('、') || '無明顯桃花星');
    }

    // Horoscope data
    const horoscope = data['horoscope'] as Record<string, unknown> | undefined;
    if (horoscope) {
      const decadal = horoscope['decadal'] as Record<string, unknown>;
      const yearly = horoscope['yearly'] as Record<string, unknown>;

      if (decadal) {
        result = result.replace(/\{\{currentDecadal\}\}/g,
          `${decadal['name']}大限（${decadal['stem']}${decadal['branch']}）四化：${(decadal['mutagen'] as string[] || []).join('、')}`);
      }

      if (yearly) {
        result = result.replace(/\{\{yearlyInfo\}\}/g,
          `${yearly['name']}（${yearly['stem']}${yearly['branch']}）`);
        result = result.replace(/\{\{yearlyMutagen\}\}/g,
          (yearly['mutagen'] as string[] || []).join('、'));
      }

      result = result.replace(/\{\{yearlyOverlay\}\}/g,
        `大限：${decadal?.['name'] || ''}，流年：${yearly?.['name'] || ''}`);

      // Monthly horoscope data
      const monthly = horoscope['monthly'] as Record<string, unknown> | undefined;
      if (monthly) {
        result = result.replace(/\{\{monthlyInfo\}\}/g,
          `${monthly['name']}（${monthly['stem']}${monthly['branch']}）`);
        result = result.replace(/\{\{monthlyMutagen\}\}/g,
          (monthly['mutagen'] as string[] || []).join('、'));
      }

      // Daily horoscope data
      const daily = horoscope['daily'] as Record<string, unknown> | undefined;
      if (daily) {
        result = result.replace(/\{\{dailyInfo\}\}/g,
          `${daily['name']}（${daily['stem']}${daily['branch']}）`);
        result = result.replace(/\{\{dailyMutagen\}\}/g,
          (daily['mutagen'] as string[] || []).join('、'));
      }
    }

    // Q&A question text
    const questionText = data['questionText'] as string | undefined;
    if (questionText) {
      result = result.replace(/\{\{questionText\}\}/g, questionText);
    }

    // ZWDS Compatibility fields
    if (readingType === ReadingType.ZWDS_COMPATIBILITY) {
      const compType = (data['comparisonType'] as string) || 'ROMANCE';
      result = result.replace(/\{\{comparisonType\}\}/g, compType);
      result = result.replace(/\{\{comparisonTypeZh\}\}/g,
        COMPARISON_TYPE_ZH[compType.toLowerCase()] || '配對');

      // Chart A and B
      const chartA = data['chartA'] as Record<string, unknown> | undefined;
      const chartB = data['chartB'] as Record<string, unknown> | undefined;

      if (chartA) {
        result = this.interpolateZwdsChartFields(result, chartA, 'A');
      }
      if (chartB) {
        result = this.interpolateZwdsChartFields(result, chartB, 'B');
      }
    }

    return result;
  }

  /**
   * Format a single palace into readable text for AI prompts.
   */
  private formatPalaceText(palace: Record<string, unknown>): string {
    const majorStars = (palace['majorStars'] as Array<Record<string, unknown>>) || [];
    const minorStars = (palace['minorStars'] as Array<Record<string, unknown>>) || [];

    const majorText = majorStars.map((s) => {
      let text = s['name'] as string;
      if (s['brightness']) text += `（${s['brightness']}）`;
      if (s['mutagen']) text += `${s['mutagen']}`;
      return text;
    }).join('、');

    const minorText = minorStars.map((s) => {
      let text = s['name'] as string;
      if (s['mutagen']) text += `${s['mutagen']}`;
      return text;
    }).join('、');

    const lines = [
      `【${palace['name']}】（${palace['heavenlyStem']}${palace['earthlyBranch']}）`,
    ];
    if (majorText) lines.push(`主星：${majorText}`);
    if (minorText) lines.push(`輔星：${minorText}`);
    if (palace['changsheng12']) lines.push(`十二長生：${palace['changsheng12']}`);
    if (palace['isBodyPalace']) lines.push(`※ 身宮所在`);

    return lines.join('\n');
  }

  /**
   * Interpolate ZWDS chart fields for compatibility (chartA/chartB).
   */
  private interpolateZwdsChartFields(
    template: string,
    chart: Record<string, unknown>,
    suffix: string,
  ): string {
    let result = template;

    result = result.replace(new RegExp(`\\{\\{gender${suffix}\\}\\}`, 'g'),
      (chart['gender'] as string) || '');
    result = result.replace(new RegExp(`\\{\\{fiveElementsClass${suffix}\\}\\}`, 'g'),
      (chart['fiveElementsClass'] as string) || '');

    const palaces = chart['palaces'] as Array<Record<string, unknown>> | undefined;
    if (palaces) {
      const palaceByName = new Map<string, Record<string, unknown>>();
      for (const palace of palaces) {
        palaceByName.set(palace['name'] as string, palace);
      }

      const fieldMap: Record<string, string> = {
        '命宮': `lifePalaceData${suffix}`,
        '夫妻宮': `spousePalaceData${suffix}`,
        '官祿宮': `careerPalaceData${suffix}`,
        '交友宮': `friendsPalaceData${suffix}`,
        '福德宮': `fortunePalaceData${suffix}`,
      };

      for (const [palaceName, placeholder] of Object.entries(fieldMap)) {
        const palace = palaceByName.get(palaceName);
        if (palace) {
          result = result.replace(
            new RegExp(`\\{\\{${placeholder}\\}\\}`, 'g'),
            this.formatPalaceText(palace),
          );
        }
      }
    }

    return result;
  }

  // ============================================================
  // Response Parsing
  // ============================================================

  /**
   * Parse the AI's raw text response into structured InterpretationResult.
   * Handles JSON responses and gracefully degrades for non-JSON responses.
   */
  parseAIResponse(
    rawContent: string,
    readingType: ReadingType,
  ): AIInterpretationResult {
    // Strip markdown code fences if present (```json ... ```)
    const cleaned = rawContent
      .replace(/^```(?:json)?\s*\n?/gm, '')
      .replace(/\n?```\s*$/gm, '')
      .trim();

    // Try to extract JSON from the response
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      // Fallback: treat entire response as a single section
      return this.fallbackParse(rawContent, readingType);
    }

    try {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(jsonMatch[0]);
      } catch {
        // JSON might be truncated (AI ran out of tokens) — try to repair
        const repaired = this.repairTruncatedJSON(jsonMatch[0]);
        parsed = JSON.parse(repaired);
      }

      // Validate structure — try { sections: { ... } } wrapper first
      if (parsed.sections && typeof parsed.sections === 'object') {
        const sections: Record<string, InterpretationSection> = {};

        for (const [key, value] of Object.entries(parsed.sections)) {
          const section = value as Record<string, unknown>;
          sections[key] = {
            preview: (section.preview as string) || '',
            full: (section.full as string) || (section.preview as string) || '',
            ...(typeof section.score === 'number' && { score: section.score }),
          };
        }

        const summary: InterpretationSection = parsed.summary
          ? {
              preview: (parsed.summary as Record<string, string>).preview || '',
              full: (parsed.summary as Record<string, string>).full || '',
            }
          : { preview: '', full: '' };

        return { sections, summary };
      }

      // Handle flat structure — AI returned sections at top level without "sections" wrapper
      // e.g., { personality: { preview, full }, career: { preview, full }, summary: { preview, full } }
      const topLevelKeys = Object.keys(parsed);
      const sectionLikeKeys = topLevelKeys.filter((key) => {
        const val = parsed[key];
        return (
          key !== 'summary' &&
          val &&
          typeof val === 'object' &&
          ('preview' in val || 'full' in val)
        );
      });

      if (sectionLikeKeys.length > 0) {
        const sections: Record<string, InterpretationSection> = {};

        for (const key of sectionLikeKeys) {
          const section = parsed[key] as Record<string, unknown>;
          sections[key] = {
            preview: (section.preview as string) || '',
            full: (section.full as string) || (section.preview as string) || '',
            ...(typeof section.score === 'number' && { score: section.score }),
          };
        }

        const summary: InterpretationSection = parsed.summary
          ? {
              preview: (parsed.summary as Record<string, string>).preview || '',
              full: (parsed.summary as Record<string, string>).full || '',
            }
          : { preview: '', full: '' };

        return { sections, summary };
      }

      // If parsed but wrong structure, try fallback
      return this.fallbackParse(rawContent, readingType);
    } catch {
      return this.fallbackParse(rawContent, readingType);
    }
  }

  /**
   * Attempt to repair truncated JSON from AI that ran out of tokens.
   * Closes any open strings, arrays, and objects to make it parseable.
   */
  private repairTruncatedJSON(json: string): string {
    let repaired = json.trim();

    // If it ends mid-string, close the string
    // Count unescaped quotes to see if we're inside a string
    let inString = false;
    let lastCharBeforeEnd = '';
    for (let i = 0; i < repaired.length; i++) {
      const ch = repaired[i];
      if (ch === '\\' && inString) {
        i++; // skip escaped char
        continue;
      }
      if (ch === '"') {
        inString = !inString;
      }
      if (i === repaired.length - 1) {
        lastCharBeforeEnd = ch;
      }
    }

    if (inString) {
      // We're inside an unclosed string — close it
      // Remove trailing incomplete escape sequence if any
      if (repaired.endsWith('\\')) {
        repaired = repaired.slice(0, -1);
      }
      repaired += '"';
    }

    // Now close any open braces/brackets
    const stack: string[] = [];
    inString = false;
    for (let i = 0; i < repaired.length; i++) {
      const ch = repaired[i];
      if (ch === '\\' && inString) {
        i++;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === '{') stack.push('}');
      else if (ch === '[') stack.push(']');
      else if (ch === '}' || ch === ']') {
        if (stack.length > 0 && stack[stack.length - 1] === ch) {
          stack.pop();
        }
      }
    }

    // Remove trailing comma before closing (invalid JSON)
    repaired = repaired.replace(/,\s*$/, '');

    // Close all open braces/brackets in reverse order
    while (stack.length > 0) {
      repaired += stack.pop();
    }

    return repaired;
  }

  /**
   * Fallback parser when AI doesn't return proper JSON.
   * Splits the raw text into sections based on common headers.
   */
  private fallbackParse(
    rawContent: string,
    readingType: ReadingType,
  ): AIInterpretationResult {
    const isZwds = readingType.startsWith('ZWDS_');
    const readingConfig = isZwds
      ? ZWDS_READING_PROMPTS[readingType]
      : READING_PROMPTS[readingType];
    const sectionKeys = readingConfig?.sections || ['analysis'];

    // Split text into roughly equal parts for each expected section
    const paragraphs = rawContent.split(/\n\n+/).filter((p) => p.trim().length > 0);
    const perSection = Math.max(1, Math.ceil(paragraphs.length / sectionKeys.length));

    const sections: Record<string, InterpretationSection> = {};

    for (let i = 0; i < sectionKeys.length; i++) {
      const sectionParagraphs = paragraphs.slice(i * perSection, (i + 1) * perSection);
      const fullText = sectionParagraphs.join('\n\n');
      const previewText = sectionParagraphs[0] || '';

      sections[sectionKeys[i]] = {
        preview: previewText.slice(0, 200),
        full: fullText,
      };
    }

    return {
      sections,
      summary: {
        preview: paragraphs[0]?.slice(0, 100) || '',
        full: paragraphs[0] || '',
      },
    };
  }

  // ============================================================
  // Usage Logging
  // ============================================================

  private async logUsage(
    userId: string | undefined,
    readingId: string | undefined,
    config: ProviderConfig,
    /**
     * ⚠️ Deliberately NARROWER than `AIGenerationResult`.
     *
     * It used to take the whole result, whose `tokenUsage.estimatedCostUsd` is a
     * required `number` — so nine call sites had to supply one, and every one of
     * them hardcoded `0`. The row is priced from `model` + tokens now, and
     * narrowing the type is what makes that invariant COMPILER-ENFORCED rather
     * than dependent on a source test nobody runs.
     *
     * It also drops `interpretation`, `provider` and `model`, which this method
     * never read — the compat site was building an empty `interpretation`
     * literal purely to satisfy the wider type.
     *
     * #6 — no cache counters here, on purpose: this is the NON-streaming path,
     * and `callClaude` sends no `cache_control`, so its cache usage is zero.
     */
    result: {
      tokenUsage: { inputTokens: number; outputTokens: number };
      latencyMs: number;
      isCacheHit?: boolean;
    },
    readingType?: ReadingType,
  ) {
    // S2 — the spend counter the breaker reads. Recorded here because every
    // provider adapter (Claude/GPT/Gemini, sync and streaming) funnels through
    // this one method, so a new adapter is metered by construction.
    //
    // Cache hits are recorded too when they carry usage: a `isCacheHit` reading
    // costs nothing, but `record` prices from the token counts, and a cache hit
    // reports none — so it contributes 0 without a special case.
    void this.aiSpend.record({
      provider: config.provider,
      model: config.model,
      usage: {
        inputTokens: result.tokenUsage.inputTokens,
        outputTokens: result.tokenUsage.outputTokens,
      },
      context: `reading:${readingType ?? 'unknown'}`,
      durationMs: result.latencyMs,
      userId,
    });

    await this.persistUsageRow({
      userId,
      readingId,
      readingType,
      provider: config.provider,
      model: config.model,
      inputTokens: result.tokenUsage.inputTokens,
      outputTokens: result.tokenUsage.outputTokens,
      latencyMs: result.latencyMs,
      isCacheHit: result.isCacheHit,
    });
  }

  /**
   * Write one `AIUsageLog` row — the table `/admin/ai-costs` reads.
   *
   * ## Why this is separate from `logUsage` (#19)
   *
   * `logUsage` does TWO things: `aiSpend.record()` (the Redis counter the
   * breaker reads, plus the Ob1 line) and this DB row. The streaming path
   * already calls `record()` directly, so calling `logUsage` from there would
   * DOUBLE-COUNT spend against the cap. It needs the DB half alone.
   *
   * Before this split, `_executeStreamV2Common` wrote no row at all, so the
   * dashboard omitted the most expensive path in the app while showing 1,383
   * retained load-test fabrications (#17) — close to the inverse of reality.
   *
   * Never throws: every caller treats usage logging as best-effort, and losing
   * a metrics row must not fail a paid reading.
   */
  /**
   * The only place `AIService` computes a cost. Never throws, never returns a
   * non-finite value.
   *
   * (`AiSpendService.record` computes one too, and must — it is the breaker's
   * path and cannot depend on `AIService`.)
   *
   * ⚠️ The post-fix property is ONE CALCULATION, TWO REPRESENTATIONS — not
   * equality. `record()` increments Redis with the UNROUNDED result, and that is
   * deliberate: rounding there to "make them agree" would change what the
   * breaker counts. The drift is bounded at 5e-7 per call, and
   * `AIUsageLog.costUsd` is `Decimal(10,6)`, which rounds anyway.
   *
   * ⚠️ `Number.isFinite` is checked BEFORE the rounding. `Math.round(NaN)` is
   * `NaN`, and Prisma rejects that for a `Decimal` column — from inside the
   * caller's `create`, i.e. past the try below, so the ROW would be lost. Token
   * counts are the part that cannot be recomputed later; a $0 row that says so
   * in the log can be repaired.
   */
  private priceOrZero(model: string, tokens: TokenUsage): number {
    let priced = 0;
    try {
      priced = this.aiSpend.estimateCostUsd(model, tokens);
    } catch (err) {
      // ⚠️ Name the likely cause. In a test environment this is almost always an
      // `aiSpend` stub missing `estimateCostUsd` rather than a real pricing
      // failure, and the two need completely different fixes.
      this.logger.error(
        `Failed to price (${model}) — typeof estimateCostUsd=` +
          `${typeof this.aiSpend?.estimateCostUsd}: ${err}`,
      );
    }
    if (!Number.isFinite(priced)) return 0;
    return Math.round(priced * 1_000_000) / 1_000_000;
  }

  private async persistUsageRow(row: {
    userId?: string | null;
    readingId?: string | null;
    readingType?: ReadingType | null;
    provider: AIProvider | string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    latencyMs: number;
    isCacheHit?: boolean;
    /**
     * #20 / F4 — the output token count was ESTIMATED from streamed characters
     * because the stream aborted before `message_delta`, so `costUsd` is
     * inferred rather than measured.
     *
     * ⚠️ Only the streaming path can set this. `logUsage`'s narrowed parameter
     * deliberately has no such field: the non-streaming path never estimates,
     * and widening that type would undo what D1 narrowed it for.
     */
    outputTokensEstimated?: boolean;
    /** #6 — persisted, because they are priced: `costUsd` must stay recomputable. */
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    cacheWrite5mTokens?: number;
    // costUsd — REMOVED. Priced here, from `model` + tokens, so a caller cannot
    // supply a wrong one. Nine of them used to hardcode `0`.
  }): Promise<void> {
    // #6 — ONE object is both written and priced, so a token cannot be priced
    // without being persisted: `costUsd` stays recomputable from the row.
    const tokens = {
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cacheReadTokens: row.cacheReadTokens ?? 0,
      cacheWriteTokens: row.cacheWriteTokens ?? 0,
      cacheWrite5mTokens: row.cacheWrite5mTokens ?? 0,
    };
    try {
      await this.prisma.aIUsageLog.create({
        data: {
          userId: row.userId ?? null,
          readingId: row.readingId ?? null,
          readingType: row.readingType ?? null,
          aiProvider: row.provider as AIProvider,
          aiModel: row.model,
          ...tokens,
          costUsd: this.priceOrZero(row.model, tokens),
          outputTokensEstimated: row.outputTokensEstimated ?? false,
          latencyMs: row.latencyMs,
          isCacheHit: row.isCacheHit ?? false,
        },
      });
    } catch (err) {
      this.logger.error(`Failed to log AI usage: ${err}`);
    }
  }

  // ============================================================
  // Reading Cache
  // ============================================================

  /**
   * Get a cached interpretation for identical birth data + reading type.
   */
  /**
   * Build a versioned cache key. V2 reading types use ':v2' suffix
   * to avoid collision with old V1 format entries.
   */
  private buildCacheKey(hash: string, readingType: ReadingType): string {
    const isV2 = readingType === ReadingType.LIFETIME || readingType === ReadingType.CAREER;
    return `reading_cache:${hash}:${readingType}${isV2 ? ':v2' : ''}`;
  }

  async getCachedInterpretation(
    birthDataHash: string,
    readingType: ReadingType,
  ): Promise<AIInterpretationResult | null> {
    try {
      // Try Redis first (fast) — uses versioned cache key
      const cacheKey = this.buildCacheKey(birthDataHash, readingType);
      const cached = await this.redis.getJson<AIInterpretationResult>(cacheKey);
      if (cached) {
        return cached;
      }

      // Try DB cache (slower but persistent)
      const dbCache = await this.prisma.readingCache.findFirst({
        where: {
          birthDataHash,
          readingType,
          expiresAt: { gt: new Date() },
        },
      });

      if (dbCache?.interpretationJson) {
        const interpretation = dbCache.interpretationJson as unknown as AIInterpretationResult;
        // Reject stale V1 entries for V2 reading types
        const isV2Type = readingType === ReadingType.LIFETIME || readingType === ReadingType.CAREER;
        if (isV2Type && (interpretation as unknown as Record<string, unknown>).schemaVersion !== 'v2') {
          // Stale V1 entry — let it expire naturally (30-day TTL)
          return null;
        }
        // Populate Redis cache for next time
        await this.redis.setJson(cacheKey, interpretation, 86400); // 24h in Redis
        return interpretation;
      }

      return null;
    } catch {
      return null;
    }
  }

  /**
   * Cache an interpretation result.
   */
  async cacheInterpretation(
    birthDataHash: string,
    readingType: ReadingType,
    calculationJson: Record<string, unknown>,
    interpretation: AIInterpretationResult,
  ): Promise<void> {
    try {
      // Redis cache (24h) — uses versioned cache key
      const cacheKey = this.buildCacheKey(birthDataHash, readingType);
      await this.redis.setJson(cacheKey, interpretation, 86400);

      // DB cache (30 days)
      const expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + 30);

      await this.prisma.readingCache.upsert({
        where: {
          birthDataHash_readingType: {
            birthDataHash,
            readingType,
          },
        },
        update: {
          interpretationJson: interpretation as unknown as Prisma.InputJsonValue,
          calculationJson: calculationJson as unknown as Prisma.InputJsonValue,
          expiresAt,
        },
        create: {
          birthDataHash,
          readingType,
          calculationJson: calculationJson as unknown as Prisma.InputJsonValue,
          interpretationJson: interpretation as unknown as Prisma.InputJsonValue,
          expiresAt,
        },
      });
    } catch (err) {
      this.logger.error(`Failed to cache interpretation: ${err}`);
    }
  }

  /**
   * Generate a hash for birth data to use as cache key.
   */
  generateBirthDataHash(
    birthDate: string,
    birthTime: string,
    birthCity: string,
    gender: string,
    readingType: ReadingType,
    targetYear?: number,
    targetMonth?: number,
    targetDay?: string,
    questionText?: string,
  ): string {
    const crypto = require('crypto');
    // Per-reading-type cache version. Bumping a row invalidates all cached
    // readings of that type on next request (no operator FLUSHALL needed —
    // though Redis flush is still recommended to release memory).
    //
    // ZWDS_*, HEALTH stay at v1.1.0 unless a future engine change actually
    // touches their output. Avoid spurious cross-type invalidation by NOT
    // using a default-bump pattern.
    //
    // Phase 12g (2026-05): LOVE + COMPATIBILITY entries added (were missing
    // from this map → cache never invalidated despite engine bumps). LOVE
    // and LIFETIME bumped through Phase 12g.1-12g.4 cumulative changes.
    //
    // ⚠️ SYNC REQUIRED: when bumping LIFETIME / LOVE / CAREER / ANNUAL versions
    // here, ALSO bump the matching constant in
    // `apps/api/src/chat/chat-context.service.ts`
    // (`PRE_ANALYSIS_VERSIONS_FOR_CHAT_HASH`) — the chat feature has its own
    // 24h cache keyed on those values. Forgetting to sync causes the chat
    // AI to serve stale doctrine while the reading itself reflects the new
    // doctrine, which silently breaks the central anti-hallucination
    // promise of the chat feature (next-the-big-feature-proud-manatee plan
    // Issue 22 — duplicate-source-of-truth drift risk identified in Phase 1.3 audit).
    const PRE_ANALYSIS_VERSIONS: Record<string, string> = {
      [ReadingType.LIFETIME]:      'v2.9.0',  // bumped Phase 12g.2 + 12g.4 (romance archetype + 月令格 personality cascade)
      [ReadingType.CAREER]:        'v2.5.0',  // Fix 1a weighted dominance (Phase 12f)
      [ReadingType.ANNUAL]:        'v2.5.1',  // PR#56 — annual 官殺 vocab fix (OFFICIAL_GODS): compute_annual_career_analysis (官印相生) + compute_indirect_effects (官殺間接催財) + _compute_single_month aspects.career (官殺當令) now fire for 偏官 flow-years/months (were dead against the 七殺 literal). v2.5.0: PR#55 followup SPOUSE_STAR_FEMALE 偏官 配偶星. v2.4.0: Phase 12h.B Item 2 傷官見官 favorability propagation
      // ⚠️ DEPLOY COST (PR#55 followup): the ANNUAL bump above busts ALL cached ANNUAL readings (paid tier; regen = Claude API spend). Per CLAUDE.md, confirm with product owner + deploy off-peak + monitor spend for 48h. The doctrine change (偏官 配偶星) only affects female 偏官 flow-years, but the version bump is coarse (invalidates all).
      [ReadingType.LOVE]:          'v1.11.0', // Phase 12h.B Item 8 — 比劫奪財 framing parity (3-state valence + gender + transient framing block); supersedes 12h.A v1.10.0
      [ReadingType.COMPATIBILITY]: 'v1.8.0',  // Phase 12i — 三刑/半刑/子卯刑 spouse-palace detection (score_spouse_palace additive pass); new findings types + narrativeHint pre-rendered; preanalysis whitelist extended; 六破 omitted per 任鐵樵《滴天髓闡微》
    };
    const preAnalysisVersion = PRE_ANALYSIS_VERSIONS[readingType] ?? 'v1.1.0';
    const data = `${birthDate}|${birthTime}|${birthCity}|${gender}|${readingType}|${targetYear || ''}|${targetMonth || ''}|${targetDay || ''}|${questionText || ''}|${preAnalysisVersion}`;
    return crypto.createHash('sha256').update(data).digest('hex');
  }

  /**
   * Generate a hash for compatibility comparison cache key.
   * Profiles are sorted by birth date to ensure A+B == B+A for the same pair.
   */
  generateComparisonHash(
    profileA: { birthDate: string; birthTime: string; birthCity: string; gender: string },
    profileB: { birthDate: string; birthTime: string; birthCity: string; gender: string },
    comparisonType: string,
  ): string {
    const crypto = require('crypto');
    // v1.2.0 bumped 2026-04: Phase 12 Fix 1a 用神 cascade affects compat
    // scoring (3 documented regressions in `tests/validation/README.md`
    // §"Known flag-on test regressions"). Bumping now means stale comparison
    // caches auto-invalidate when Fix 1a flag eventually flips ON.
    const preAnalysisVersion = 'v1.5.0';  // bumped 2026-04 for Phase 12f BAZI_USE_WEIGHTED_IMBALANCE flag flip default ON
    // Sort profiles to ensure order-independent cache hits (A+B == B+A)
    const pA = `${profileA.birthDate}|${profileA.birthTime}|${profileA.birthCity}|${profileA.gender}`;
    const pB = `${profileB.birthDate}|${profileB.birthTime}|${profileB.birthCity}|${profileB.gender}`;
    const [first, second] = [pA, pB].sort();
    const year = new Date().getFullYear();
    const data = `comparison|${first}|${second}|${comparisonType}|${year}|${preAnalysisVersion}`;
    return crypto.createHash('sha256').update(data).digest('hex');
  }
}
