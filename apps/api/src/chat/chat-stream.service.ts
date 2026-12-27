import {
  Injectable,
  Logger,
  HttpException,
  HttpStatus,
  ForbiddenException,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Response } from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { createAnthropicClient } from '../ai/anthropic-client';
import { claudeThinkingParams, resolveClaudeModel } from '../ai/claude-model';
import { ChatRole } from '@prisma/client';
import * as Sentry from '@sentry/nestjs';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { AiSpendService } from '../ai/ai-spend.service';
import { AiGovernorService } from '../ai/ai-governor.service';
import { QuotaService } from '../ai/quota.service';
import {
  ChatPaymentService,
  CHAT_SESSION_HARD_CAP_MESSAGES,
  CHAT_CONSECUTIVE_REFUSE_REFUND_LIMIT,
} from './chat-payment.service';
import { ChatContextService, CHAT_CONTEXT_ENGINE_TIMEOUT_MS } from './chat-context.service';
import { ChatValidatorsService } from './chat-validators.service';
import { DEFAULT_POOL_TIMEOUT } from '../common/database-url';
import { buildPrompt } from './chat-prompt-builder';
import { sanitizeUserContent } from './chat.service';
import { isTopicBoundaryRefuse } from '../ai/prompts';
import {
  absorbStreamUsage,
  emptyStreamUsage,
  finalizeStreamUsage,
  hasUsage,
  mergeFinalUsage,
  readInputSideUsage,
} from '../ai/stream-usage';
import { classifyAiError } from '../ai/ai-call-log';
import { ShutdownService } from '../common/shutdown.service';

// ============================================================
// Constants
// ============================================================

const CHAT_OUTPUT_MAX_TOKENS_LOCAL = 1200;
const CHAT_REGROUNDING_TRIGGER_TURN_LOCAL = 4;
const CHAT_RECENT_MESSAGES_FOR_PROMPT = 10;

/** The watchdog interval polls this often; it is also the deadline's precision. */
const WATCHDOG_POLL_MS = 5_000;

/** Watchdog: if no text_delta event for this many milliseconds, abort the
 *  stream + refund. Per plan Layer 6 streaming pipeline step 10. */
const STREAM_WATCHDOG_MS = 60_000;

/**
 * Anthropic SDK `timeout` option for the chat stream.
 *
 * ⚠️ This is NOT a ceiling on the whole stream (corrected 2026-10-01, todo #26).
 * It is a PER-ATTEMPT bound on time-to-HEADERS: the SDK's `fetchWithTimeout`
 * clears its timer as soon as `fetch` resolves (`@anthropic-ai/sdk/client.js`),
 * and the client keeps the SDK default `maxRetries: 2`. What bounds the stream
 * is the WATCHDOG above — which FIRES ≤ 60s + one poll after `lastDeltaAt`,
 * covering slot queueing, time-to-headers and the SDK's retry attempts, since
 * `lastDeltaAt` starts before them — plus the total DEADLINE below. ⚠️ Firing
 * is not observing: an abort fired while the SDK is inside a retry sleep is
 * seen only when that sleep ends (`SDK_RETRY_SLEEP_MAX_MS`); that lag is
 * budgeted in the lock's margin, not here.
 */
const ANTHROPIC_STREAM_TIMEOUT_MS = 90_000;

// ============================================================
// Total deadline + lock TTL (todo #26)
//
// The per-session lock is held for the WHOLE of `_streamWithLock`, so its TTL
// must be derived from a bound on that work — and until #26 the work had no
// bound: the SDK timeout is per-attempt time-to-headers, the watchdog is
// per-gap, and the context build runs inside the lock. The deadline below
// gives the work a bound; the TTL is deadline + the longer post-deadline tail.
// Every number is a module-load constant computed from NAMED bounds (imported
// constants and `Math.max` over them — which is what lets the guard spec probe
// the derivation with `jest.doMock`) — no env input, the #15 lesson: a
// malformed env value once reached Redis as a TTL.
//
// Phase labels used below (the plan's numbering, `.claude/plans/
// todo-26-chat-stream-deadline.md` §1): P1 cap + quota + deduct tx ·
// P2 chat-context build (the F5/F6 entitlement re-check runs inside P2's try
// and is counted with P2's round trips below; the plan's §1 table lists it
// under P1 — same unbudgeted query either way) · P3 recent messages + Tier C
// lookup · P4 S2 cap + S1 slot · P5a to first delta · P5b stream body ·
// P6 post-validate + persist.
// ============================================================

/**
 * P2 bound: the slowest cold context build is compat's 60s engine call (ONE
 * call — `engineFetch` never retries). Read from the constants the engine
 * calls themselves use, so the two cannot drift.
 */
const CHAT_CONTEXT_BUILD_BOUND_MS = Math.max(...Object.values(CHAT_CONTEXT_ENGINE_TIMEOUT_MS));
/**
 * P4+P5a bound on when the watchdog FIRES: ≤ 60s + one poll after
 * `lastDeltaAt`, which is set BEFORE the slot wait and the SDK's retries. When
 * the abort is OBSERVED is an abort-path question, budgeted in `ABORT_TAIL_MS`.
 */
const FIRST_DELTA_BOUND_MS = STREAM_WATCHDOG_MS + WATCHDOG_POLL_MS;
/** P5b bound: 1200 tokens at a degraded 15 tok/s. At 50–80 tok/s a full-length reply takes 15–24s. */
const STREAM_BODY_BOUND_MS = 80_000;
/**
 * From the moment the lock is REQUESTED to the end of the Anthropic stream.
 * P1/P3, and P2's own DB/Redis round trips around the engine call (the
 * entitlement query, profile/snapshot lookups, the context cache get/set),
 * are NOT budgeted — ms in health; under pool saturation the pre-check
 * refuses rather than start a doomed stream.
 */
export const CHAT_STREAM_DEADLINE_MS =
  CHAT_CONTEXT_BUILD_BOUND_MS + FIRST_DELTA_BOUND_MS + STREAM_BODY_BOUND_MS; // 205_000
/**
 * Pre-check floor: a normal turn needs ≤ 3s to first delta + ≤ 24s body, so
 * 30s leaves no cushion for a slow first token or a single SDK retry. A stream
 * started with less than this is one hiccup from being cut — and the first
 * turn's ~30k-token cache WRITE (1h TTL, 2× rate: ~$0.16) would be spent on a
 * cut stream, recovered only if the user retries within the hour.
 */
const MIN_STREAM_BUDGET_MS = 30_000;

/**
 * The SDK's retry sleep honours `retry-after` up to 59.99s and IGNORES our
 * signal (`@anthropic-ai/sdk` client.js `retryRequest` → `sleep`, a bare
 * setTimeout); the abort is seen only by the next `makeRequest`. A property of
 * the SDK, not a knob — re-check it on an SDK major bump.
 */
const SDK_RETRY_SLEEP_MAX_MS = 60_000;
/** Prisma interactive-transaction defaults: `maxWait` 2s for a connection + `timeout` 5s. Not configured anywhere in this repo. */
const PRISMA_TX_BOUND_MS = 7_000;
/**
 * A plain query's wait for a pooled connection (M2's `pool_timeout`). Its
 * EXECUTION is unbounded (no statement_timeout). Assumed ≤ 20s: an operator
 * `pool_timeout` override in DATABASE_URL is not seen here (one ABOVE 20s is
 * outside this derivation), and when the URL already carries a
 * `connection_limit` Prisma's own default (10s) applies, which is inside it.
 * #27's derivation makes the same assumption.
 */
const POOL_WAIT_BOUND_MS = DEFAULT_POOL_TIMEOUT * 1000;
/**
 * Normal completion after the deadline (P6). The deadline is only checked on
 * the interval's ticks, so a stream can finish normally up to one poll AFTER
 * the deadline and only then run P6: persist tx + optional refuse-refund tx +
 * 3 plain reads.
 */
const NORMAL_TAIL_MS = WATCHDOG_POLL_MS + 2 * PRISMA_TX_BOUND_MS + 3 * POOL_WAIT_BOUND_MS; // 79_000
/** Abort path after the deadline: one poll + the SDK retry sleep + `_refundOnError` (1 plain update + 1 refund tx). */
const ABORT_TAIL_MS =
  WATCHDOG_POLL_MS + SDK_RETRY_SLEEP_MAX_MS + POOL_WAIT_BOUND_MS + PRISMA_TX_BOUND_MS; // 92_000
/** Rounding cushion over the enumerated tail; the enumeration does not bound query execution. */
const LOCK_TAIL_CUSHION_SECONDS = 20;
/** The longer of the two tails that run AFTER the deadline, plus the cushion. */
const STREAM_LOCK_MARGIN_SECONDS =
  Math.ceil(Math.max(NORMAL_TAIL_MS, ABORT_TAIL_MS) / 1000) + LOCK_TAIL_CUSHION_SECONDS; // 112
/**
 * Redis lock TTL for concurrent-stream prevention = deadline + margin.
 *
 * Until todo #26 this was a literal 150s "derived" from the SDK timeout plus
 * the watchdog — neither of which bounds the stream (see above) — with the
 * cold context build running inside the lock on top. A lock that expires
 * under a live holder stops excluding anyone: a second stream on the same
 * session could start, with a double deduction and two assistant rows. Since #23
 * that overrun reports `redis.lock.lost_before_release` `cause=overran_ttl`;
 * with this derivation it is no longer expected — the runbook lists what to
 * suspect if it fires. Deliberately NOT `bazi.service.ts`'s
 * `LOCK_MARGIN_SECONDS`: that margin covers an engine call, this one an
 * enumerated post-deadline tail whose dominant term is the SDK sleep.
 */
export const STREAM_LOCK_TTL_SECONDS =
  Math.ceil(CHAT_STREAM_DEADLINE_MS / 1000) + STREAM_LOCK_MARGIN_SECONDS; // 317

/**
 * A log-safe label for a caught error: its NAME, plus a string `code` when one
 * is set (Prisma's `P2028`, our own typed codes). Never the message — a DB or
 * provider error can echo the failing arguments, and chat rows carry user
 * content. Total by construction, like `classifyAiError`: it runs inside
 * `.catch` handlers whose only job is to keep a failure from escaping.
 */
function errorLabel(err: unknown): string {
  try {
    if (!(err instanceof Error)) return 'error';
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' && code ? `${err.name}/${code}` : err.name || 'error';
  } catch {
    return 'error';
  }
}

// ============================================================
// SSE event types — wire protocol contract with frontend
// ============================================================

type StreamEvent =
  | { type: 'session_start'; messageId: string }
  | { type: 'delta'; text: string }
  | {
      type: 'done';
      messageId: string;
      messageCount: number;
      messagesRemaining: number;
      /**
       * Phase Fortune+ — current value of `ChatSession.consecutiveRefuses`
       * after this message is persisted. Surfaced so the frontend can fire
       * the soft-warning dialog the moment refunding stops (cost-defense
       * policy, see CHAT_CONSECUTIVE_REFUSE_WARNING_THRESHOLD).
       */
      consecutiveRefuses: number;
      usage: TokenUsage;
    }
  | { type: 'error'; code: string; message: string; refunded?: boolean; refundMethod?: string | null };

interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

// ============================================================
// Service
// ============================================================

/**
 * SSE streaming for chat messages (Phase 1.6 of the
 * next-the-big-feature-proud-manatee plan).
 *
 * Replaces the non-streaming `ChatService.sendMessage` flow with token-by-token
 * SSE streaming via Anthropic SDK `messages.stream()`. Adds:
 * - **Concurrent-stream lock**: per-session Redis lock (token-owned, #23)
 *   prevents double-stream from rapid double-click. TTL is
 *   `STREAM_LOCK_TTL_SECONDS`, derived from the total deadline (#26).
 * - **Total deadline** (`CHAT_STREAM_DEADLINE_MS`, clocked from the lock
 *   REQUEST): a pre-check refuses before the Anthropic call when too little
 *   budget is left; the watchdog interval aborts a stream that crosses it.
 * - **60s watchdog**: if no `text_delta` event arrives for 60s, abort + refund.
 *   Default Anthropic SDK timeout is ~10min — without this, hung upstream
 *   pins server resources and accrues output tokens.
 * - **Pre-flight refusal short-circuit**: refuse-list match writes synthetic
 *   refusal as a single 'done' event, no Anthropic call.
 *
 * Layer 5.1 `<system-reminder>` re-grounding inherited from `chat-prompt-builder`.
 *
 * Wire protocol (SSE events):
 *   data: {"type":"session_start","messageId":"..."}
 *   data: {"type":"delta","text":"根據"}
 *   data: {"type":"delta","text":"您的"}
 *   ...
 *   data: {"type":"done","messageId":"...","messageCount":5,"messagesRemaining":10,"usage":{...}}
 *
 * Or on error:
 *   data: {"type":"error","code":"AI_CALL_FAILED","message":"...","refunded":true,"refundMethod":"FREE_QUOTA"}
 */
@Injectable()
export class ChatStreamService {
  private readonly logger = new Logger(ChatStreamService.name);
  private readonly anthropic: Anthropic;
  private readonly model: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly redis: RedisService,
    private readonly paymentService: ChatPaymentService,
    private readonly contextService: ChatContextService,
    private readonly validators: ChatValidatorsService,
    private readonly aiSpend: AiSpendService,
    private readonly aiGovernor: AiGovernorService,
    private readonly quota: QuotaService,
    private readonly shutdown: ShutdownService,
  ) {
    const apiKey = this.config.get<string>('ANTHROPIC_API_KEY');
    if (!apiKey) {
      this.logger.warn('ANTHROPIC_API_KEY not set — chat will fail at runtime');
    }
    this.anthropic = createAnthropicClient({ apiKey: apiKey || 'placeholder' });
    // Phase 1.5 follow-up C iter 2: upgraded default from Sonnet 4.5 to
    // Sonnet 4.6 after eval showed dramatic accuracy improvement (judge
    // fail rate 39.6% → 11.3%). Identical pricing. See chat.service.ts
    // line 57 for matching change.
    this.model = resolveClaudeModel(this.config);
  }

  /**
   * Stream a chat message via SSE. Manages session lifecycle, payment,
   * refusal pre-flight, Anthropic streaming, watchdog, refund, and SSE
   * wire protocol.
   *
   * Caller (controller) handles HTTP response setup (text/event-stream
   * headers, etc.) and passes the Express Response to this method.
   * The service writes events and closes the response.
   */
  async streamMessage(
    clerkUserId: string,
    sessionId: string,
    rawContent: string,
    sectionContextHint: string | undefined,
    response: Response,
  ): Promise<void> {
    // Setup SSE response headers (caller may have set, but ensure)
    if (!response.headersSent) {
      response.setHeader('Content-Type', 'text/event-stream');
      response.setHeader('Cache-Control', 'no-cache');
      response.setHeader('Connection', 'keep-alive');
      response.setHeader('X-Accel-Buffering', 'no'); // disable nginx buffering
      // Phase 1.6 audit Bug D: flush headers immediately so the client sees
      // the connection establish before the first SSE event. Without this,
      // some proxies buffer the response until the first body write —
      // adding 200-500ms of perceived latency.
      response.flushHeaders();
    }

    // ============================================================
    // Pre-flight: auth, ownership, validation, lock acquisition
    // ============================================================

    const user = await this.prisma.user.findUnique({ where: { clerkUserId } });
    if (!user) {
      this._emitError(response, 'NOT_FOUND', 'User not found');
      return;
    }

    const sanitizedContent = sanitizeUserContent(rawContent);
    const refusal = this.validators.refuseListPreFlight(sanitizedContent);

    const session = await this.prisma.chatSession.findUnique({
      where: { id: sessionId },
    });
    if (!session) {
      this._emitError(response, 'NOT_FOUND', `Session ${sessionId} not found`);
      return;
    }
    if (session.userId !== user.id) {
      this._emitError(response, 'FORBIDDEN', 'Session not owned by this user');
      return;
    }

    const sessionAgeMs = Date.now() - session.startedAt.getTime();
    if (sessionAgeMs > 24 * 60 * 60 * 1000) {
      this._emitError(response, 'SESSION_EXPIRED',
        'Session older than 24h. Start a new session.');
      return;
    }
    if (session.endedAt !== null) {
      this._emitError(response, 'SESSION_ENDED', 'Session has ended');
      return;
    }

    // Mid-session version drift check (Layer 4) — Phase 2 (round-2 NEW#2)
    // pass session.readingType so a per-type version bump invalidates only
    // that type's sessions (not all chats globally).
    //
    // Phase 2.x L3.5b — FORTUNE sessions must use scope-aware version lookup
    // (mirror chat.service::createSession line 245). Without this, FORTUNE
    // MONTH sessions created with `fort-month=` version key are compared
    // against the legacy `fort=` key and ALWAYS report drift → every MONTH
    // chat first-message returns CONTEXT_VERSION_DRIFTED. Symmetric for DAY.
    const currentVersions =
      session.readingType === 'FORTUNE' && session.fortuneScope
        ? this.contextService.getCurrentSnapshotVersionsForFortune(
            session.fortuneScope as 'DAY' | 'MONTH' | 'YEAR',
          )
        : this.contextService.getCurrentSnapshotVersions(session.readingType);
    if (
      session.contextVersion !== currentVersions.contextVersion ||
      session.preAnalysisVersion !== currentVersions.preAnalysisVersion
    ) {
      this._emitError(
        response,
        'CONTEXT_VERSION_DRIFTED',
        'Engine doctrine has been updated. Please start a new session.',
      );
      return;
    }

    // Acquire per-session concurrent-stream lock
    const lockKey = `chat-session-stream:${sessionId}`;
    // #26 — the deadline's clock. Taken BEFORE the acquire, not after: the TTL
    // starts when Redis runs the SET, and this client has no `commandTimeout`,
    // so a slow acquire round trip would otherwise start the deadline LATER
    // than the TTL and eat the margin. Taken here it is at or ahead of the TTL
    // clock by construction — the same choice `acquireLock` makes for its own
    // token stamp. (Not parsed from the token: nothing else may parse it.)
    const lockRequestedAt = Date.now();
    const lockToken = await this.redis.acquireLock(lockKey, STREAM_LOCK_TTL_SECONDS);
    if (!lockToken) {
      this._emitError(
        response,
        'CONCURRENT_STREAM',
        '您已有進行中的對話，請稍候再試',
      );
      return;
    }

    try {
      await this._streamWithLock(
        response,
        user.id,
        session,
        sanitizedContent,
        sectionContextHint,
        refusal,
        lockRequestedAt,
      );
    } finally {
      await this.redis.releaseLock(lockKey, lockToken).catch((err) => {
        this.logger.warn(`Failed to release stream lock ${lockKey}: ${err}`);
      });
    }
  }

  /**
   * Inner stream flow — runs while holding the concurrent-stream lock.
   * Handles: deduction, message persistence, refusal short-circuit,
   * Anthropic streaming, watchdog, refund.
   */
  private async _streamWithLock(
    response: Response,
    userId: string,
    // Phase 2 — added `readingType` so the per-type prompt routing (topic
    // scope + refuse template + crossSellPivotHint extractor) can read
    // the session's snapshot type from the in-memory object without
    // re-querying.
    session: {
      id: string;
      messageCount: number;
      firstMessageAt: Date | null;
      readingId: string | null;
      comparisonId: string | null; // Phase 3 — COMPATIBILITY sessions key on this instead
      // Phase Fortune — FORTUNE sessions reference a BirthProfile +
      // anchorDate triplet instead of readingId/comparisonId. The
      // controller passes these through from the session record.
      profileId: string | null;
      fortuneAnchorDate: Date | null;
      // Phase 2.x L3.5b — fortuneScope drives DAY vs MONTH chat-context
      // dispatch + scope-specific refuse template / few-shots routing.
      fortuneScope: import('@prisma/client').FortuneScope | null;
      readingType: import('@prisma/client').ReadingType;
      creditExtensions: number;
      paidMessagesUsed: number;
    },
    sanitizedContent: string,
    sectionContextHint: string | undefined,
    refusal: { refused: boolean; syntheticReply?: string; matchedPattern?: string },
    // #26 — `Date.now()` taken by the caller immediately BEFORE the lock
    // acquire; the deadline and the TTL run on the same clock.
    lockRequestedAt: number,
  ): Promise<void> {
    // #26 — computed at entry, so the pre-check below AND the watchdog interval
    // (created before the AI `try`) both see it.
    const deadlineAt = lockRequestedAt + CHAT_STREAM_DEADLINE_MS;
    const sessionId = session.id;

    // ============================================================
    // Atomic deduction + user-message persistence (mirrors chat.service)
    // ============================================================

    let deduction: { method: 'FREE_QUOTA' | 'PAID_ALLOWANCE' };
    let userMessageId: string;
    try {
      // S4 — OUTSIDE the transaction, deliberately. Inside it, a Redis STALL
      // (as opposed to an error) holds an open Postgres transaction and a pool
      // connection for its duration, so `consume`'s fail-open guarantee did not
      // hold there — it degraded into a transaction timeout that failed the
      // message. This still satisfies "before the deduction".
      // S2 before S4 — see the note at the first site: a refusal we issue must
      // not spend the user's daily allowance. Cheap pre-read; the generation
      // layer's check stays authoritative.
      await this.aiSpend.assertUnderCap('chat:stream');
      await this.quota.consume('chat', userId);
      const result = await this.prisma.$transaction(async (tx) => {
        const d = await this.paymentService.deductForMessage(sessionId, userId, tx);
        if (session.firstMessageAt === null) {
          await tx.chatSession.updateMany({
            where: { id: sessionId, firstMessageAt: null },
            data: { firstMessageAt: new Date() },
          });
        }
        const um = await tx.chatMessage.create({
          data: {
            sessionId,
            role: ChatRole.USER,
            content: sanitizedContent,
            sectionContextHint: sectionContextHint || null,
            paymentMethod: d.method,
          },
        });
        return { deduction: d, userMessageId: um.id };
      });
      deduction = result.deduction;
      userMessageId = result.userMessageId;
    } catch (err) {
      // Map known HttpExceptions to SSE error codes
      if (err instanceof HttpException) {
        const responseObj = err.getResponse();
        const code = (typeof responseObj === 'object' && responseObj !== null
          && 'code' in responseObj)
          ? (responseObj as { code: string }).code
          : 'PAYMENT_FAILED';
        const message = err.message || 'Payment resolution failed';
        this._emitError(response, code, message);
        return;
      }
      this._emitError(response, 'PAYMENT_FAILED',
        err instanceof Error ? err.message : 'Unknown payment error');
      return;
    }

    // Emit session_start so frontend knows the user message is persisted
    this._emitEvent(response, { type: 'session_start', messageId: userMessageId });

    // ============================================================
    // Refuse-list short-circuit — write synthetic refusal, no Anthropic
    // ============================================================

    if (refusal.refused) {
      this.logger.log(
        `Refuse-list pre-flight matched on session ${sessionId}: pattern=${refusal.matchedPattern}`,
      );
      const refusalMsg = await this.prisma.$transaction(async (tx) => {
        const am = await tx.chatMessage.create({
          data: {
            sessionId,
            role: ChatRole.ASSISTANT,
            content: refusal.syntheticReply!,
            errorCode: 'REFUSED_PRE_FLIGHT',
            paymentMethod: null,
          },
        });
        await tx.chatSession.update({
          where: { id: sessionId },
          data: { messageCount: { increment: 1 } },
        });
        return am;
      });

      // Emit the refusal text as a single delta + done
      this._emitEvent(response, { type: 'delta', text: refusal.syntheticReply! });
      const refreshed = await this.prisma.chatSession.findUniqueOrThrow({
        where: { id: sessionId },
      });
      const remainingFree = await this._computeRemainingFree(userId);
      const remainingPaid = Math.max(
        0,
        refreshed.creditExtensions * 10 - refreshed.paidMessagesUsed,
      );
      this._emitEvent(response, {
        type: 'done',
        messageId: refusalMsg.id,
        messageCount: refreshed.messageCount,
        messagesRemaining: remainingFree + remainingPaid,
        // Pre-flight refusals deliberately do NOT increment `consecutiveRefuses`.
        // Rationale: pre-flight rejections (e.g., refuse-list match for lottery
        // queries) incur ZERO Anthropic API cost, so the cost-defense policy
        // (CHAT_CONSECUTIVE_REFUSE_REFUND_LIMIT) doesn't apply. Surface the
        // current counter value unchanged so the FE soft-warning dialog fires
        // ONLY on AI-generated topic-boundary refuses (where each refuse
        // actually costs us API spend). `consecutiveRefuses` is non-nullable
        // (Int @default(0) in schema) — no null-guard needed.
        consecutiveRefuses: refreshed.consecutiveRefuses,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
      });
      response.end();
      return;
    }

    // ============================================================
    // Build prompt + start Anthropic streaming with watchdog
    // ============================================================

    let chatContext;
    try {
      // Phase 2 — pass session.readingType for per-type crossSellPivotHint.
      // Phase 3 — branch on subject type: COMPATIBILITY sessions use
      // comparisonId path (dual-chart slim); all others use readingId.
      // Phase Fortune — third subject path: FORTUNE sessions use
      // profileId + anchorDate (no readingId / comparisonId).
      if (session.comparisonId) {
        // ⚠️ Re-check payment here too. This method resolves the comparison
        // subject INDEPENDENTLY of `ChatService.sendMessage` (its docblock says
        // it replaces that flow), and it is the surface the web client actually
        // uses — so gating only `sendMessage` would leave the real path open.
        // A refund clears `paidAt`, so an open session must stop working.
        const paid = await this.prisma.baziComparison.findUnique({
          where: { id: session.comparisonId },
          select: { paidAt: true },
        });
        if (!paid || paid.paidAt === null) {
          throw new BadRequestException({
            code: 'COMPARISON_NOT_UNLOCKED',
            message: '請先解鎖完整合盤報告，才能開始對話。',
          });
        }
        chatContext = await this.contextService.getChatContextForComparison(
          session.comparisonId,
          session.readingType,
        );
      } else if (session.readingId) {
        // ⚠️ F6 — re-check entitlement here too. This method resolves the
        // subject INDEPENDENTLY of `ChatService.sendMessage` and is the surface
        // the web client actually uses, so gating only `sendMessage` would
        // leave the real path open — the same note the comparison branch above
        // carries. A refund sets `refundedAt`, so an open session must stop.
        const reading = await this.prisma.baziReading.findUnique({
          where: { id: session.readingId },
          select: { refundedAt: true },
        });
        if (!reading || reading.refundedAt) {
          throw new BadRequestException({
            code: 'READING_REFUNDED',
            message: '此分析已退款，點數已退回。請重新建立一次分析後再開始對話。',
          });
        }
        chatContext = await this.contextService.getChatContextForReading(
          session.readingId,
          session.readingType,
        );
      } else if (
        session.readingType === 'FORTUNE' &&
        session.profileId &&
        session.fortuneAnchorDate
      ) {
        // Phase 2.x L3.5b — pass fortuneScope so engine dispatches DAY vs MONTH
        // chat-context. Default 'DAY' for sessions with null scope (pre-L3.5b
        // back-compat).
        // F5 — see the twin call in `chat.service.ts`. This is the surface the
        // web client actually uses, so gating only the non-streaming path would
        // leave the real door open (the same reasoning as the comparison
        // `paidAt` re-check above).
        chatContext = await this.contextService.getChatContextForFortune(
          session.profileId,
          session.fortuneAnchorDate.toISOString().slice(0, 10),
          session.readingType,
          (session.fortuneScope as 'DAY' | 'MONTH' | 'YEAR' | null) ?? 'DAY',
          userId,
        );
      } else {
        // CHECK constraint should prevent this. Defensive guard.
        throw new Error(
          `Session ${sessionId} has no resolvable subject (readingId / comparisonId / fortune triplet all missing)`,
        );
      }
    } catch (err) {
      // ⚠️ An entitlement refusal is NOT an AI failure — see the twin branch in
      // `chat.service.ts`. The F5 window gate throws from inside
      // `getChatContextForFortune`, which this try block owns, so routing it
      // through `_refundOnError` would report «AI 暫時無法回答» and stamp the
      // row AI_FAILED. The frontend keys its paywall UI on `code`, and the
      // AI-failure rate is an alerting signal.
      if (err instanceof HttpException) {
        const body = err.getResponse() as { code?: string; message?: string };
        const refundResult = await this.paymentService
          .refundLastMessage(userMessageId, sessionId, userId, `entitlement-refused: ${err.message}`)
          .catch(() => ({ refunded: false, method: null }));
        this._emitError(
          response,
          body?.code ?? 'FORBIDDEN',
          body?.message ?? err.message,
          refundResult.refunded,
          refundResult.method,
        );
        return;
      }
      await this._refundOnError(response, sessionId, userId, userMessageId,
        `chat-context-fetch-failed: ${err}`);
      return;
    }

    const recentMessagesRaw = await this.prisma.chatMessage.findMany({
      where: {
        sessionId,
        isRegrounding: false,
        role: { in: [ChatRole.USER, ChatRole.ASSISTANT] },
        id: { not: userMessageId },
        errorCode: null,
        refundedAt: null,
      },
      orderBy: { createdAt: 'desc' },
      take: CHAT_RECENT_MESSAGES_FOR_PROMPT,
    });
    const recentMessages = recentMessagesRaw
      .reverse()
      .map((m) => ({
        role: (m.role === ChatRole.USER ? 'user' : 'assistant') as 'user' | 'assistant',
        // Phase 5 (PR #44 follow-up Issue 1) defense-in-depth — re-sanitize
        // USER content at read time. Symmetric with chat.service.ts. Protects
        // against any unsanitized <system-reminder> tags persisted before
        // the Issue 1 fix landed. Idempotent on already-clean strings.
        content:
          m.role === ChatRole.USER ? sanitizeUserContent(m.content) : m.content,
      }));

    const shouldInjectRegrounding =
      session.messageCount + 1 >= CHAT_REGROUNDING_TRIGGER_TURN_LOCAL;

    // Tier C — cross-sell targets the user already owns (fresh per message;
    // outside the cached chat-context blob). Never block a stream on the lookup
    // → empty set degrades to original "go unlock" wording. anchorYear: FORTUNE
    // → anchor date's year; else current. Symmetric with chat.service.ts.
    let ownedCrossSellTargets = new Set<string>();
    try {
      const anchorYear =
        session.readingType === 'FORTUNE' && session.fortuneAnchorDate
          ? session.fortuneAnchorDate.getUTCFullYear()
          : new Date().getUTCFullYear();
      ownedCrossSellTargets = await this.contextService.resolveOwnedCrossSellTargets({
        userId, // _streamWithLock receives userId as a separate param (session subset omits it)
        readingType: session.readingType,
        birthProfileId: chatContext.birthProfileId,
        anchorYear,
      });
    } catch (err) {
      this.logger.warn(`Tier C ownership lookup failed (streaming): ${err}`);
    }

    const { systemPromptText, messages } = buildPrompt({
      chatContext,
      recentMessages,
      newUserMessage: sanitizedContent,
      // Phase 2 — per-readingType prompt routing. session.readingType is
      // the snapshot taken at create time (createSession sets it from
      // BaziReading.readingType). Drives topic-scope clause + refuse
      // template + readingType-specific refuse few-shots.
      readingType: session.readingType,
      // Phase 2.x L3.5b — for FORTUNE, dispatch refuse template + few-shots
      // by scope. DAY → 《八字日運》 + F-1/F-2/F-3; MONTH → 《八字月運》 + M-1/M-2.
      fortuneScope: (session.fortuneScope as 'DAY' | 'MONTH' | 'YEAR' | null) ?? undefined,
      sectionContextHint,
      shouldInjectRegrounding,
      ownedCrossSellTargets,
    });

    // ============================================================
    // #26 — deadline pre-check: refuse BEFORE the Anthropic call when too
    // little budget is left. Everything before this point (P1 deduct, P2
    // context build, P3 history + Tier C) has already elapsed; nothing is
    // registered or scheduled yet and no S1 slot is held.
    //
    // Deliberately OUTSIDE the AI `try` below: that try's catch treats any
    // non-HttpException as an AI failure, and this fires precisely under pool
    // saturation — when the refund tx is likeliest to throw (P2024/P2028).
    // Inside the try, that throw would be relabelled AI_CALL_FAILED, overwrite
    // the stamp with AI_FAILED, write an `AI-CALL outcome:"error"` line for a
    // call that never happened, and escape after headers. Out here, with the
    // `.catch`, none of that can happen. The shape is the entitlement branch
    // above plus a diagnostic `STREAM_TIMEOUT` stamp and a LOGGED `.catch`
    // (the entitlement branch's is silent) — and like it, NOT `_refundOnError`:
    // no AI call was made, so this must not feed the AI-failure signal.
    // ============================================================
    if (deadlineAt - Date.now() < MIN_STREAM_BUDGET_MS) {
      const elapsedMs = Date.now() - lockRequestedAt;
      try {
        await this.prisma.chatMessage.update({
          where: { id: userMessageId },
          data: { errorCode: 'STREAM_TIMEOUT' },
        });
      } catch {
        // Best-effort diagnostic stamp; the refund below is what matters.
      }
      const refundResult = await this.paymentService
        .refundLastMessage(
          userMessageId,
          sessionId,
          userId,
          `stream-deadline-before-ai:${Math.round(elapsedMs / 1000)}s`,
        )
        .catch((refundErr: unknown) => {
          // Swallowed on purpose (the refusal must still reach the client) but
          // never silently: this fires under pool saturation, exactly when the
          // refund is likeliest to fail, and a charged user with no log line is
          // the one an operator cannot help. Error NAME only — never a message.
          this.logger.warn(
            `Pre-AI deadline refund FAILED for message ${userMessageId} (session ${sessionId}): ` +
              errorLabel(refundErr),
          );
          return { refunded: false, method: null };
        });
      this._reportDeadline('pre_ai', {
        elapsedMs,
        aiElapsedMs: null,
        sessionId,
        refunded: refundResult.refunded,
      });
      // The clients render `message` verbatim — never claim a refund that did
      // not happen.
      this._emitError(
        response,
        'STREAM_TIMEOUT',
        refundResult.refunded
          ? '系統忙碌，回覆逾時，點數已退還，請稍後再試'
          : '系統忙碌，回覆逾時，請稍後再試',
        refundResult.refunded,
        refundResult.method,
      );
      return;
    }

    // Phase 1.6 audit Bug A — use AbortController so watchdog actually
    // interrupts a hung Anthropic request mid-await. The original `aborted = true`
    // flag was only checked at iteration boundaries, useless when Anthropic is
    // hung waiting for the next event.
    const abortController = new AbortController();
    let lastDeltaAt = Date.now();
    // M6 — a shutdown abort lands on the SAME abortController the watchdog and
    // the client-disconnect handler use, so a drained stream takes the tested
    // persist-if-parseable path rather than dying as a TCP reset.
    const releaseShutdown = this.shutdown.registerStream(() => abortController.abort());
    let watchdogTriggered = false;
    let deadlineTriggered = false;
    // Ob1 (#14) — captured so the `finally` can say WHY a stream produced no
    // usage. Without it a zero-token abort emitted no AI-CALL line at all.
    let aiCallError: unknown;
    // #26 — ONE branch per tick (an if / else-if chain, not independent ifs):
    // that is what makes the ORDER observable, so a swap flips the label.
    const watchdogTimer = setInterval(() => {
      if (abortController.signal.aborted) {
        // Already aborted (watchdog, client, drain) but not yet OBSERVED — the
        // SDK's retry sleep ignores the signal. Never relabel, never log again.
        return;
      } else if (Date.now() >= deadlineAt) {
        // Most specific cause first: a stream that is both idle and past the
        // deadline is reported as a deadline.
        deadlineTriggered = true;
        abortController.abort();
      } else if (Date.now() - lastDeltaAt > STREAM_WATCHDOG_MS) {
        this.logger.warn(`Stream watchdog timeout for session ${sessionId}`);
        watchdogTriggered = true;
        abortController.abort();
      }
    }, WATCHDOG_POLL_MS);

    // Phase 1.6 audit Bug C — abort the stream if the client disconnects
    // (mobile sleep, tab close, etc.). Without this, we keep streaming
    // Anthropic events to a dead response and hold the lock until the stream
    // ends (up to the deadline) for nothing.
    let clientDisconnected = false;
    const onClientClose = () => {
      this.logger.log(`Client disconnected mid-stream for session ${sessionId}`);
      clientDisconnected = true;
      abortController.abort();
    };
    response.on('close', onClientClose);

    let assistantBuffer = '';
    let usage: TokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    };
    // Accumulated as events arrive; recorded in the `finally`.
    const streamUsage = emptyStreamUsage();

    // S1 — declared outside the try so the `finally` can return the slot.
    let releaseSlot: () => void = () => undefined;
    // Ob1 — reassigned immediately before the provider call so the logged
    // duration is the upstream request, not the time spent queued for a slot.
    let aiStartedAt = Date.now();
    try {
      // S2 — refuse BEFORE spending. Cached reads are unaffected; only new
      // generation stops. Throws a typed 503 that the caller's existing
      // error path maps to a refund where a credit was already taken.
      await this.aiSpend.assertUnderCap('chat:stream');
      // S1 — held until the stream ENDS, released in the `finally` below so a
      // watchdog abort or client disconnect returns the slot.
      releaseSlot = await this.aiGovernor.acquire('interactive', 'chat:stream');
      aiStartedAt = Date.now();
      const stream = this.anthropic.messages.stream(
        {
          model: this.model,
          max_tokens: CHAT_OUTPUT_MAX_TOKENS_LOCAL,
          ...claudeThinkingParams(this.model),
          system: [
            {
              type: 'text',
              text: systemPromptText,
              cache_control: { type: 'ephemeral', ttl: '1h' },
            },
          ],
          messages,
        },
        {
          timeout: ANTHROPIC_STREAM_TIMEOUT_MS,
          signal: abortController.signal,
        },
      );

      for await (const event of stream) {
        // S2 — meter as we go. A chat turn's cost is mostly its ~30k-token
        // cached system block, billed at the 2× cache-WRITE rate on the first
        // turn — and read only from `message_start`, which arrives before any
        // disconnect can happen. See `stream-usage.ts`.
        absorbStreamUsage(event, streamUsage);
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          const text = event.delta.text;
          assistantBuffer += text;
          lastDeltaAt = Date.now();
          this._emitEvent(response, { type: 'delta', text });
        }
      }

      // Stream finished — extract final usage
      const finalMessage = await stream.finalMessage();
      // Cache counters through the shared reader (see `stream-usage.ts`).
      const finalInputSide = readInputSideUsage(finalMessage.usage);
      usage = {
        inputTokens: finalMessage.usage.input_tokens,
        outputTokens: finalMessage.usage.output_tokens,
        cacheReadTokens: finalInputSide.cacheReadTokens,
        cacheCreationTokens: finalInputSide.cacheWriteTokens,
      };
      // Clean completion — prefer the authoritative final numbers. The
      // `finally` does the recording either way.
      mergeFinalUsage(streamUsage, finalMessage.usage);
      // Claude 5.x can end a turn with `refusal` (HTTP 200) and little or no
      // text. Without this the user is charged for a blank or half reply; thrown
      // here, it takes the ordinary failure route and is refunded.
      if (finalMessage.stop_reason === 'refusal' || !assistantBuffer.trim()) {
        throw new Error(`unusable reply (stop_reason=${finalMessage.stop_reason})`);
      }
    } catch (err) {
      aiCallError = err;
      clearInterval(watchdogTimer);
      response.off('close', onClientClose);

      // #26 — report a deadline fire HERE, before the two early-return branches
      // below, or it can be silent: when the abort is observed late (the SDK
      // retry sleep, or `assertUnderCap`/`acquire` still pending — neither
      // takes a signal) the client may close in that window, or the pending
      // call may throw a typed 503, and either branch would then return first.
      // The user is refunded either way; this keeps the telemetry.
      if (deadlineTriggered) {
        this._reportDeadline('mid_stream', {
          elapsedMs: Date.now() - lockRequestedAt,
          aiElapsedMs: Date.now() - aiStartedAt,
          sessionId,
        });
      }

      // If client disconnected, no need to write to dead response.
      // The user message is persisted; refund applies because no assistant
      // reply was completed.
      if (clientDisconnected) {
        this.logger.log(
          `Stream aborted on client disconnect for ${sessionId} — refunding`,
        );
        // Mark message as AI_FAILED + refund (don't write to closed response)
        try {
          await this.prisma.chatMessage.update({
            where: { id: userMessageId },
            data: { errorCode: 'CLIENT_DISCONNECTED' },
          });
          await this.paymentService.refundLastMessage(
            userMessageId,
            sessionId,
            userId,
            'client-disconnected',
          );
        } catch (refundErr) {
          this.logger.warn(`Refund-after-disconnect failed: ${refundErr}`);
        }
        return;
      }

      // A typed refusal is NOT an AI failure — same reasoning as the
      // entitlement branch in the context-build catch above, which this block was missing.
      // `_refundOnError` hard-codes `AI_CALL_FAILED` + «AI 暫時無法回答», stamps
      // the row AI_FAILED, and feeds the AI-failure alerting signal. For an
      // S2 spend cap that is wrong three times over: the AI never failed, the
      // copy invites an immediate retry (and `AI_CALL_FAILED` is not in
      // `LOCK_ERROR_CODES`, so the composer stays enabled at 30/min — the
      // breaker would save Anthropic tokens while RAISING our own load), and it
      // pollutes the metric that says how often generation is broken.
      if (err instanceof HttpException) {
        const body = err.getResponse() as { code?: string; message?: string };
        const code = body?.code ?? 'FORBIDDEN';
        const refundResult = await this.paymentService
          .refundLastMessage(userMessageId, sessionId, userId, `refused: ${code}`)
          .catch(() => ({ refunded: false, method: null }));
        this.logger.warn(`Chat stream refused for ${sessionId}: ${code}`);
        this._emitError(
          response,
          code,
          body?.message ?? err.message,
          refundResult.refunded,
          refundResult.method,
        );
        return;
      }

      // #26 — the deadline is the most specific cause, then the watchdog.
      // Both are AI-path failures (the call was made and did not finish inside
      // its bound) and take the watchdog's existing route.
      const reason = deadlineTriggered
        ? `stream-deadline-exceeded:${Math.round((Date.now() - lockRequestedAt) / 1000)}s`
        : watchdogTriggered
          ? 'watchdog-timeout-no-delta-60s'
          : `ai-stream-failed: ${err instanceof Error ? err.message : String(err)}`;
      this.logger.error(`Anthropic stream failed for ${sessionId}: ${reason}`);
      await this._refundOnError(response, sessionId, userId, userMessageId, reason);
      return;
    } finally {
      clearInterval(watchdogTimer);
      response.off('close', onClientClose);
      // S2 — record in the FINALLY, so a client disconnect (the commonest
      // ending on mobile) still books what Anthropic already billed.
      // #20 — an abort never sees `message_delta`, so without this the output
      // side is recorded as a confident zero while Anthropic bills every token.
      finalizeStreamUsage(streamUsage);
      if (hasUsage(streamUsage)) {
        void this.aiSpend.record({
          provider: 'CLAUDE',
          model: this.model,
          usage: streamUsage,
          outputTokensEstimated: streamUsage.outputTokensEstimated,
          context: 'chat:stream',
          durationMs: Date.now() - aiStartedAt,
          userId,
          outcome: aiCallError === undefined ? 'ok' : 'error',
          errorKind: aiCallError === undefined ? null : classifyAiError(aiCallError),
        });
      } else if (aiCallError !== undefined) {
        // Ob1 (#14) — a stream that died before producing a single token has no
        // usage to price, so `record()` was skipped and the call left NO trace.
        // A failure that emits nothing is the one an operator cannot debug.
        this.aiSpend.recordFailure({
          provider: 'CLAUDE',
          model: this.model,
          error: aiCallError,
          context: 'chat:stream',
          durationMs: Date.now() - aiStartedAt,
          userId,
        });
      }
      releaseSlot(); // S1 — idempotent; returns the slot on every exit path.
      // M6 — released LAST, deliberately. This call is what tells the drain
      // that this stream's persist work has been issued, so the shutdown
      // sequence may safely disconnect Prisma and Redis. Releasing it earlier
      // (as the first version did) makes the post-abort wait a no-op and puts
      // the spend record back in a race with teardown. Aborting an
      // already-finished stream is harmless — the controller's consumer is
      // long gone — so there is no cost to holding the registration to here.
      releaseShutdown();
    }

    // ============================================================
    // Post-validate, persist assistant message, emit done
    // ============================================================

    const validation = this.validators.postValidate(
      assistantBuffer,
      chatContext,
      ownedCrossSellTargets, // Tier C output safety-net (owned-reword)
    );

    // If validator changed the text, emit a final delta with the diff
    // (frontend may show the corrected version)
    if (validation.text !== assistantBuffer) {
      // Simple replace: emit a "replace" delta. For Phase 1.6 minimal, just
      // log the change — Phase 1.7 frontend will fetch the persisted version.
      this.logger.log(
        `Stream ${sessionId}: validator changed assistant content `
        + `(stripped=${validation.bannedPhraseStripped}, cited=${validation.citationAutoPrepended})`,
      );
    }

    // Phase 2 (round-2 NEW#3 + round-3 NEW#9) — detect topic-boundary refuse
    // AFTER `postValidate` (so we see the same text that gets persisted) and
    // BEFORE the assistant-message persist (so `isRefuse=true` is included
    // in the same INSERT, no second UPDATE). Refuses are NOT BILLED — the
    // user's upfront deduction is reversed via `refundLastMessage`.
    //
    // Uses isTopicBoundaryRefuse() rather than direct regex `.test()` because
    // the post-validator may auto-prepend a citation prefix BEFORE the
    // refuse opener (we caught this in the first LOVE chat test —
    // «根據您的日主甲..., 謝謝您的提問。關於...» wouldn't have matched
    // ^-anchored regex). The helper looks at the first 200 chars.
    const isRefuse = isTopicBoundaryRefuse(validation.text);

    const { assistantMessage, sessionAfter } = await this.prisma.$transaction(
      async (tx) => {
        const am = await tx.chatMessage.create({
          data: {
            sessionId,
            role: ChatRole.ASSISTANT,
            content: validation.text,
            tokensInput: usage.inputTokens,
            tokensOutput: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheCreationTokens: usage.cacheCreationTokens,
            model: this.model,
            bannedPhraseStripped: validation.bannedPhraseStripped,
            citationAutoPrepended: validation.citationAutoPrepended,
            isRefuse, // Phase 2 — set in the same insert, no second UPDATE.
            paymentMethod: null,
          },
        });
        const updated = await tx.chatSession.update({
          where: { id: sessionId },
          data: {
            messageCount: { increment: 1 },
            // Phase 2 (round-3 NEW#8) — atomic Prisma `{ increment: 1 }` /
            // `{ set: 0 }` operators. Avoids read-modify-write race when two
            // streams interleave for the same session (rare but possible on
            // user retry).
            consecutiveRefuses: isRefuse ? { increment: 1 } : { set: 0 },
          },
        });
        // Auto-end at hard cap
        if (updated.messageCount >= CHAT_SESSION_HARD_CAP_MESSAGES) {
          await tx.chatSession.update({
            where: { id: sessionId },
            data: { endedAt: new Date() },
          });
        }
        return { assistantMessage: am, sessionAfter: updated };
      },
    );

    // Phase 2 — refund the user's upfront deduction for refuse messages,
    // capped at CHAT_CONSECUTIVE_REFUSE_REFUND_LIMIT consecutive refuses.
    // The deduction at chat-stream.service.ts:~252 happens BEFORE the AI
    // runs (we don't yet know the response will be a refuse). After the
    // assistant message is persisted, we know — undo the deduction via the
    // existing idempotent refundLastMessage helper. Reason: 'topic-boundary-refuse'
    // for audit.
    //
    // Cost-defense policy (CHAT_CONSECUTIVE_REFUSE_REFUND_LIMIT = 2):
    //  - 1st + 2nd consecutive refuses → refund (forgive occasional mistakes)
    //  - 3rd consecutive refuse onward → NO refund (user pays for repeated
    //    off-topic spam; aligns incentive + recovers Anthropic API cost)
    // Counter `consecutiveRefuses` resets to 0 on any in-topic message
    // (existing `{ set: 0 }` semantics in the same-tx update above).
    //
    // The post-update counter value is also returned to the frontend in the
    // SSE done event so the soft-warning dialog can fire when the cap is hit.
    //
    // Out-of-band so a refund failure doesn't break the user's chat
    // experience (they got their refused-but-helpful response).
    // `consecutiveRefuses` is non-nullable (Int @default(0) in schema).
    // We read the post-tx value directly — no null-guard needed.
    const consecutiveRefuses = sessionAfter.consecutiveRefuses;
    if (isRefuse && consecutiveRefuses <= CHAT_CONSECUTIVE_REFUSE_REFUND_LIMIT) {
      try {
        await this.paymentService.refundLastMessage(
          userMessageId,
          sessionId,
          userId,
          'topic-boundary-refuse',
        );
        this.logger.log(
          `Refunded refuse message ${userMessageId} (session ${sessionId}, consecutiveRefuses=${consecutiveRefuses})`,
        );
      } catch (err) {
        this.logger.warn(
          `Failed to refund refuse message ${userMessageId}: ${err}`,
        );
      }
    } else if (isRefuse) {
      this.logger.log(
        `Suppressed refund for refuse message ${userMessageId} (session ${sessionId}, consecutiveRefuses=${consecutiveRefuses} > limit ${CHAT_CONSECUTIVE_REFUSE_REFUND_LIMIT})`,
      );
      // Sentry breadcrumb so product can track refund-cap fire frequency
      // (spam-pattern detection) without scraping server logs. Info-level —
      // not an error (this is by-design cost-defense). `level: 'info'`
      // shows on the breadcrumb timeline if a subsequent ERROR is captured
      // in the same session.
      Sentry.addBreadcrumb({
        category: 'chat.refund_cap',
        level: 'info',
        message: `Refund cap fired (consecutiveRefuses=${consecutiveRefuses})`,
        data: {
          sessionId,
          userId,
          consecutiveRefuses,
          limit: CHAT_CONSECUTIVE_REFUSE_REFUND_LIMIT,
        },
      });
    }

    // LLM-as-judge async — fire and forget
    if (this.validators.shouldJudge()) {
      this.validators
        .judgeResponse({
          userMessage: sanitizedContent,
          assistantResponse: validation.text,
          chatContext,
        })
        .then(async (judgement) => {
          await this.prisma.chatMessage.update({
            where: { id: assistantMessage.id },
            data: { llmJudgeVerdict: judgement.verdict },
          });
          if (judgement.verdict === 'fail') {
            this.logger.warn(
              `LLM-as-judge FAIL on message ${assistantMessage.id}: ${judgement.reason}`,
            );
          }
        })
        .catch((err) => this.logger.warn(`LLM-judge background failed: ${err}`));
    }

    const refreshed = await this.prisma.chatSession.findUniqueOrThrow({
      where: { id: sessionId },
    });
    const remainingFree = await this._computeRemainingFree(userId);
    const remainingPaid = Math.max(
      0,
      refreshed.creditExtensions * 10 - refreshed.paidMessagesUsed,
    );

    this._emitEvent(response, {
      type: 'done',
      messageId: assistantMessage.id,
      messageCount: refreshed.messageCount,
      messagesRemaining: remainingFree + remainingPaid,
      // `consecutiveRefuses` is non-nullable (Int @default(0) in schema).
      consecutiveRefuses: refreshed.consecutiveRefuses,
      usage,
    });
    response.end();
  }

  // ============================================================
  // Helpers
  // ============================================================

  private _emitEvent(response: Response, event: StreamEvent): void {
    if (response.writableEnded) return;
    response.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  /**
   * #26 — a deadline fire is never silent. The session id goes in OUR log; the
   * explicit Sentry payload (tags / extra / fingerprint) carries the phase and
   * the timings only. The request context Sentry attaches on its own is
   * unchanged — `scrubSentryEvent` keeps `request.url`, so the session UUID in
   * the route is still there, as it is for every event raised in this request
   * (a random id, not birth data). Fingerprinted per phase, so the project's
   * any-event alert rule emails once an hour per phase. The whole body is
   * guarded, as `RedisService.reportLostLock` is: a helper whose job is
   * visibility must not be able to throw.
   */
  private _reportDeadline(
    phase: 'pre_ai' | 'mid_stream',
    args: { elapsedMs: number; aiElapsedMs: number | null; sessionId: string; refunded?: boolean },
  ): void {
    try {
      this.logger.warn(
        `Chat stream deadline exceeded (${phase}) for session ${args.sessionId}: ` +
          `elapsed=${args.elapsedMs}ms ai=${args.aiElapsedMs ?? '-'}ms ` +
          `deadline=${CHAT_STREAM_DEADLINE_MS}ms` +
          (args.refunded === undefined ? '' : ` refunded=${args.refunded}`),
      );
      Sentry.captureMessage('chat.stream.deadline_exceeded', {
        level: 'warning',
        tags: { phase },
        extra: {
          elapsedMs: args.elapsedMs,
          aiElapsedMs: args.aiElapsedMs,
          deadlineMs: CHAT_STREAM_DEADLINE_MS,
        },
        fingerprint: ['chat.stream.deadline_exceeded', phase],
      });
    } catch {
      // Reporting is best-effort; the refund and the SSE error already happened.
    }
  }

  private _emitError(
    response: Response,
    code: string,
    message: string,
    refunded?: boolean,
    refundMethod?: string | null,
  ): void {
    this._emitEvent(response, {
      type: 'error',
      code,
      message,
      ...(refunded !== undefined && { refunded }),
      ...(refundMethod !== undefined && { refundMethod }),
    });
    if (!response.writableEnded) {
      response.end();
    }
  }

  private async _refundOnError(
    response: Response,
    sessionId: string,
    userId: string,
    userMessageId: string,
    reason: string,
  ): Promise<void> {
    // Mark user message with errorCode BEFORE refund (refund preserves original)
    try {
      await this.prisma.chatMessage.update({
        where: { id: userMessageId },
        data: { errorCode: 'AI_FAILED' },
      });
    } catch {
      // Non-fatal — message may have been deleted concurrently
    }

    // PR #75 review (B) — this runs AFTER headers, from the AI-failure catch
    // (and the context-build catch), and since #26 it is also the route for a
    // deadline abort: pool saturation, exactly when the refund tx is likeliest
    // to throw (P2024/P2028). Nothing above this (the lock `finally`, the
    // controller) catches: an escaped throw reaches the exception filter on a
    // response whose headers are already flushed, so it can write no `error`
    // event — the client sees a dropped connection and a charge. Same `.catch`
    // shape as the pre-check; error NAME + Prisma code only, never a message.
    const refundResult = await this.paymentService
      .refundLastMessage(userMessageId, sessionId, userId, reason)
      .catch((refundErr: unknown) => {
        this.logger.warn(
          `Refund FAILED for message ${userMessageId} (session ${sessionId}): ${errorLabel(refundErr)}`,
        );
        return { refunded: false, method: null };
      });

    this.logger.warn(
      `Refunded ${refundResult.method ?? 'none'} for message ${userMessageId}: ${refundResult.refunded}`,
    );

    // The clients render `message` verbatim — never claim a refund that did
    // not happen (a thrown refund, an already-refunded row, or a message that
    // was never charged all come back `refunded: false`).
    this._emitError(
      response,
      'AI_CALL_FAILED',
      refundResult.refunded ? 'AI 暫時無法回答，已退還點數' : 'AI 暫時無法回答',
      refundResult.refunded,
      refundResult.method,
    );
  }

  private async _computeRemainingFree(userId: string): Promise<number> {
    const usage = await this.paymentService.getMonthlyUsage(userId);
    return Math.max(0, usage.monthlyQuota - usage.chatsUsed);
  }
}
