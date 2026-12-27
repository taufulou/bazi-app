import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Anthropic from '@anthropic-ai/sdk';
import { createAnthropicClient } from '../ai/anthropic-client';
import { claudeThinkingParams, resolveClaudeModel } from '../ai/claude-model';
import { ChatRole, Prisma, ReadingType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  ChatPaymentService,
  CHAT_SESSION_HARD_CAP_MESSAGES,
  CHAT_HISTORY_RETENTION_DAYS,
  ChatPaymentMethod,
} from './chat-payment.service';
import { ChatContextService } from './chat-context.service';
import { ChatValidatorsService } from './chat-validators.service';
import { RedisService } from '../redis/redis.service';
import { AiSpendService } from '../ai/ai-spend.service';
import { AiGovernorService } from '../ai/ai-governor.service';
import { QuotaService } from '../ai/quota.service';
import { readInputSideUsage } from '../ai/stream-usage';
import { buildPrompt } from './chat-prompt-builder';
import {
  CreateChatSessionResponse,
  SendMessageResponse,
  ExtendSessionResponse,
  ChatSessionSummary,
  ChatMessageDto,
  ChatMessageListResponse,
  ChatUsageResponse,
} from './dto';

// mirrors @repo/shared CHAT_OUTPUT_MAX_TOKENS / CHAT_REGROUNDING_TRIGGER_TURN
const CHAT_OUTPUT_MAX_TOKENS_LOCAL = 1200;
const CHAT_REGROUNDING_TRIGGER_TURN_LOCAL = 4;
const CHAT_HISTORY_LOAD_PAGE_SIZE_LOCAL = 5;
const CHAT_RECENT_MESSAGES_FOR_PROMPT = 10; // keep last 10 for context window

/**
 * TTL for the per-session `chat-extend:{sessionId}` lock (T6 fix). Sized
 * generously (30s) vs. the typical extension transaction time (<200ms). The
 * lock is RELEASED in the `finally` block on every code path, so the TTL
 * only matters as a safety net against process crashes between acquire
 * and release.
 */
const EXTEND_LOCK_TTL_SECONDS = 30;

/**
 * Phase 2 — env-driven whitelist of reading types where chat is enabled.
 * Replaces the Phase 1 hard-coded `readingType !== 'LIFETIME'` gate with a
 * comma-separated env var so per-reading-type rollout is a config change,
 * not a redeploy. On parse error / missing env, falls back to LIFETIME-only
 * (the safest default — preserves Phase 1 behavior).
 *
 * Example: `CHAT_ENABLED_READING_TYPES=LIFETIME,LOVE` enables LOVE chat
 * without redeploying when ready to test post-Phase-1 reading types.
 */
function parseChatEnabledReadingTypes(envValue: string | undefined): Set<ReadingType> {
  const fallback = new Set<ReadingType>(['LIFETIME']);
  if (!envValue) return fallback;
  // Whitelist of reading types where chat is permitted (Phase 2 + 3).
  // ZWDS_* types are intentionally excluded (anti-hallucination prompts
  // not yet hardened for ZWDS — see plan «Out of scope» / Phase 4+).
  // HEALTH / ZWDS_* are placeholders for future phases; not enabled
  // even if an operator typo'd them into env.
  // NOTE on FORTUNE: type added here so a future operator can flip the
  // env flag without a code change once `build_chat_context_fortune` ships
  // in the engine (Phase 2 / chat-scope routing). Until then, FORTUNE chat
  // session creation must be omitted from `CHAT_ENABLED_READING_TYPES` —
  // chat-context fetch will fail (no engine endpoint yet) if enabled
  // prematurely.
  const VALID_TYPES: ReadingType[] = ['LIFETIME', 'LOVE', 'CAREER', 'ANNUAL', 'COMPATIBILITY', 'FORTUNE'];
  const validSet = new Set<string>(VALID_TYPES);
  const parsed = envValue
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => validSet.has(s)) as ReadingType[];
  if (parsed.length === 0) return fallback;
  return new Set(parsed);
}

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);
  private readonly anthropic: Anthropic;
  private readonly model: string;
  /** Phase 2 — whitelist of reading types where chat is enabled. Parsed
   *  from env at construction; falls back to LIFETIME-only on missing/bad
   *  config so we never accidentally disable Phase 1 chat. */
  private readonly enabledReadingTypes: Set<ReadingType>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly paymentService: ChatPaymentService,
    private readonly contextService: ChatContextService,
    private readonly validators: ChatValidatorsService,
    private readonly redis: RedisService,
    private readonly aiSpend: AiSpendService,
    private readonly aiGovernor: AiGovernorService,
    private readonly quota: QuotaService,
  ) {
    const apiKey = this.config.get<string>('ANTHROPIC_API_KEY');
    if (!apiKey) {
      this.logger.warn('ANTHROPIC_API_KEY not set — chat will fail at runtime');
    }
    this.anthropic = createAnthropicClient({ apiKey: apiKey || 'placeholder' });
    // Phase 1.5 follow-up C iter 2: upgraded default from Sonnet 4.5 to
    // Sonnet 4.6 after eval showed dramatic accuracy improvement (judge
    // fail rate 39.6% → 11.3%). Identical pricing — no cost impact.
    // Production env can still override via CLAUDE_MODEL.
    this.model = resolveClaudeModel(this.config);

    // Phase 2 — parse the chat-enabled reading-type whitelist from env.
    // Defaults to LIFETIME-only on parse error. Logged once on boot so
    // operators can verify the config took effect.
    this.enabledReadingTypes = parseChatEnabledReadingTypes(
      this.config.get<string>('CHAT_ENABLED_READING_TYPES'),
    );
    this.logger.log(
      `Chat enabled for reading types: ${Array.from(this.enabledReadingTypes).join(', ')}`,
    );
  }

  // ============================================================
  // Session lifecycle
  // ============================================================

  async createSession(
    clerkUserId: string,
    args: {
      readingId?: string;
      comparisonId?: string;
      /** Phase Fortune — FORTUNE chat subject discriminator. Mutually
       *  exclusive with readingId / comparisonId per ChatSubject. */
      fortune?: {
        profileId: string;
        fortuneScope: 'DAY' | 'MONTH' | 'YEAR';
        fortuneAnchorDate: string; // ISO YYYY-MM-DD
      };
    },
  ): Promise<CreateChatSessionResponse> {
    const { readingId, comparisonId, fortune } = args;

    // Phase Fortune — XOR across three subject kinds (reading, comparison,
    // fortune). Mirrors the DB CHECK constraint at chat_sessions_subject_check
    // (Phase Fortune migration relaxed it to admit the FORTUNE NULL-NULL
    // case + profileId/fortuneScope/fortuneAnchorDate populated).
    const hasReading = Boolean(readingId);
    const hasComparison = Boolean(comparisonId);
    const hasFortune = Boolean(fortune);
    const subjectCount =
      Number(hasReading) + Number(hasComparison) + Number(hasFortune);
    if (subjectCount !== 1) {
      throw new BadRequestException({
        code: 'INVALID_SUBJECT',
        message:
          'Exactly one of (readingId, comparisonId, fortune) must be provided.',
      });
    }

    const user = await this.prisma.user.findUnique({ where: { clerkUserId } });
    if (!user) throw new NotFoundException('User not found');

    let resolvedReadingType: ReadingType;
    let resolvedProfileId: string | null = null;

    if (hasReading) {
      // Validate reading ownership AND entitlement
      const reading = await this.prisma.baziReading.findUnique({
        where: { id: readingId },
        select: { id: true, userId: true, readingType: true, refundedAt: true },
      });
      if (!reading) throw new NotFoundException(`Reading ${readingId} not found`);
      if (reading.userId !== user.id) {
        throw new ForbiddenException('Reading not owned by this user');
      }
      // ⚠️ F6 — ownership is NOT enough, exactly as the comparison branch below
      // says for `paidAt`. That reasoning was never carried across to readings.
      //
      // Chat rebuilds the analysis from the birth profile via the engine — it
      // does not read `aiInterpretation` — so a refunded reading, whose
      // interpretation the refund nulled, still yields a full narration. F2
      // closed `getReading` and `_setupStream`; this is the third door onto the
      // same content, and for LIFETIME the refuse template is `null`, so the
      // session answers anything.
      //
      // Truthiness, not `=== null`: Prisma returns null but a partial select or
      // a mock yields undefined, and `undefined === null` is false — the exact
      // slip that briefly paywalled paying customers during F2.
      if (reading.refundedAt) {
        throw new BadRequestException({
          code: 'READING_REFUNDED',
          message: '此分析已退款，點數已退回。請重新建立一次分析後再開始對話。',
        });
      }
      resolvedReadingType = reading.readingType;
    } else if (hasComparison) {
      // Phase 3 — COMPATIBILITY path. Validate BaziComparison ownership + payment.
      const comparison = await this.prisma.baziComparison.findUnique({
        where: { id: comparisonId! },
        select: { id: true, userId: true, comparisonType: true, paidAt: true },
      });
      if (!comparison) {
        throw new NotFoundException(`Comparison ${comparisonId} not found`);
      }
      if (comparison.userId !== user.id) {
        throw new ForbiddenException('Comparison not owned by this user');
      }
      // ⚠️ Ownership is NOT enough — the comparison must be PAID FOR.
      //
      // The compat chat context is built from `calculationData` via the engine,
      // not from `aiInterpretation`, so it carries the dimension scores, 配偶宮
      // findings, knockouts and the label/score pivot hint. Before Bundle A that
      // was safe only because creating a comparison cost 3 credits. Now creation
      // is free, so without this gate a user could create for 0 and have the
      // chat narrate the paid analysis. The web UI happens to gate the chat
      // mount on `!showPaywall`, but this API is directly reachable.
      if (comparison.paidAt === null) {
        throw new BadRequestException({
          code: 'COMPARISON_NOT_UNLOCKED',
          message: '請先解鎖完整合盤報告，才能開始對話。',
        });
      }
      // H6 (Phase 3 follow-up) — Phase 3 ships ROMANCE only. Engine
      // supports BUSINESS/FRIENDSHIP/PARENT_CHILD but UX doesn't expose
      // them, AND the chat system prompt + refuse template + cross-sell
      // map are all hard-coded to 愛情/婚姻 framing. A BUSINESS-compat
      // chat session would produce nonsensical 愛情-scoped responses.
      // Guard explicitly — error catalog convention is inline-coded
      // SCREAMING_SNAKE_CASE (see CONTEXT_VERSION_DRIFTED / NEEDS_EXTENSION
      // / HARD_CAP_REACHED elsewhere in this file).
      if (comparison.comparisonType !== 'ROMANCE') {
        throw new BadRequestException({
          code: 'COMPARISON_TYPE_NOT_SUPPORTED',
          message: `Chat is only supported for ROMANCE comparisons in Phase 3 (got: ${comparison.comparisonType}).`,
        });
      }
      resolvedReadingType = 'COMPATIBILITY';
    } else {
      // Phase Fortune — validate BirthProfile ownership. FORTUNE chat
      // references a profile + (scope, anchorDate) instead of a reading
      // or comparison. The DB CHECK constraint requires all 3 fortune
      // fields populated together (validated by DTO + this branch).
      const profile = await this.prisma.birthProfile.findUnique({
        where: { id: fortune!.profileId },
        select: { id: true, userId: true },
      });
      if (!profile) {
        throw new NotFoundException(`Birth profile ${fortune!.profileId} not found`);
      }
      if (profile.userId !== user.id) {
        throw new ForbiddenException('Birth profile not owned by this user');
      }
      // Phase 3.5c L3.5c — DAY + MONTH + YEAR all supported.
      if (
        fortune!.fortuneScope !== 'DAY' &&
        fortune!.fortuneScope !== 'MONTH' &&
        fortune!.fortuneScope !== 'YEAR'
      ) {
        throw new BadRequestException({
          code: 'FORTUNE_SCOPE_NOT_SUPPORTED',
          message: `FORTUNE chat supports DAY, MONTH, and YEAR scope (got: ${fortune!.fortuneScope}).`,
        });
      }

      // ⚠️ F5 — the subscription window, same rule the fortune HTTP routes
      // enforce. Without it, ownership + scope were the ONLY checks: a FREE
      // user could anchor a session at 2030 and read a 年運 that
      // `GET /api/fortune/yearly?year=2030` refuses with 403, and a subscriber
      // could read any year at all out of their free-message quota.
      //
      // Enforced here as well as inside `getChatContextForFortune` — this is
      // the fail-fast copy, so an out-of-window request never creates a session
      // row. The context-builder copy is the load-bearing one: it re-checks on
      // every message, catching a tier that changes mid-session.
      this.contextService.assertFortuneWindowForTier(
        user.subscriptionTier,
        fortune!.fortuneScope as 'DAY' | 'MONTH' | 'YEAR',
        fortune!.fortuneAnchorDate,
      );

      resolvedReadingType = 'FORTUNE';
      resolvedProfileId = profile.id;
    }

    // Phase 2 — env-driven whitelist. Phase Fortune — FORTUNE joins the whitelist.
    if (!this.enabledReadingTypes.has(resolvedReadingType)) {
      throw new BadRequestException({
        code: 'READING_TYPE_NOT_ENABLED',
        message: `Chat for reading type ${resolvedReadingType} is not currently enabled.`,
      });
    }

    // Snapshot version strings — stored on session for mid-session drift detection.
    // Phase 2.x L3.5b — for FORTUNE sessions, dispatch by scope so DAY + MONTH
    // version bumps stay isolated (plan H-new-4 active-scope-only emission).
    const versions =
      hasFortune
        ? this.contextService.getCurrentSnapshotVersionsForFortune(
            fortune!.fortuneScope as 'DAY' | 'MONTH' | 'YEAR',
          )
        : this.contextService.getCurrentSnapshotVersions(resolvedReadingType);

    // 12-month PDPA hard-delete date
    const hardDeleteAt = new Date();
    hardDeleteAt.setUTCDate(hardDeleteAt.getUTCDate() + CHAT_HISTORY_RETENTION_DAYS);

    const session = await this.prisma.chatSession.create({
      data: {
        userId: user.id,
        // Phase Fortune — exactly one of (readingId, comparisonId, fortune subject) is set.
        readingId: hasReading ? readingId : null,
        comparisonId: hasComparison ? comparisonId : null,
        readingType: resolvedReadingType,
        // Phase Fortune — FORTUNE subject fields denormalized
        profileId: resolvedProfileId,
        fortuneScope: hasFortune ? fortune!.fortuneScope : null,
        fortuneAnchorDate: hasFortune
          ? new Date(fortune!.fortuneAnchorDate + 'T00:00:00.000Z')
          : null,
        contextVersion: versions.contextVersion,
        preAnalysisVersion: versions.preAnalysisVersion,
        hardDeleteAt,
      },
    });

    // Get usage for response
    const usage = await this.paymentService.getMonthlyUsage(user.id);

    // sessionsThisHour = count of sessions started in last 1h (rate limiter input)
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const sessionsThisHour = await this.prisma.chatSession.count({
      where: { userId: user.id, startedAt: { gte: oneHourAgo } },
    });

    return {
      sessionId: session.id,
      freeQuotaRemaining: Math.max(0, usage.monthlyQuota - usage.chatsUsed),
      monthlyQuota: usage.monthlyQuota,
      currentSessionAllowance: 0, // fresh session — no extensions yet
      sessionsThisHour,
      contextVersion: session.contextVersion,
    };
  }

  /**
   * A comparison chat may only run on an UNLOCKED comparison.
   *
   * ⚠️ Shared by all three entry points — session create, `sendMessage`, and
   * `ChatStreamService._streamWithLock` (which resolves the subject
   * independently and is the surface the web client actually uses). Gating only
   * one of them leaves the others open.
   *
   * The compat chat context is built from `calculationData`, so it carries the
   * paid analysis (dimension scores, 配偶宮 findings, knockouts, score pivot)
   * even when `aiInterpretation` is absent. Since Bundle A made creation free,
   * ownership alone no longer implies entitlement.
   */
  async assertComparisonUnlocked(comparisonId: string): Promise<void> {
    const row = await this.prisma.baziComparison.findUnique({
      where: { id: comparisonId },
      select: { paidAt: true },
    });
    if (!row || row.paidAt === null) {
      throw new BadRequestException({
        code: 'COMPARISON_NOT_UNLOCKED',
        message: '請先解鎖完整合盤報告，才能開始對話。',
      });
    }
  }

  /**
   * F6 — the reading twin of `assertComparisonUnlocked`.
   *
   * Called on EVERY message, not just at session create: sessions are
   * long-lived and a refund can land mid-conversation, at which point the user
   * has their credits back and an open session over the content they returned.
   * Same reasoning, same shape as the comparison helper above.
   *
   * Truthiness, not `=== null` — Prisma returns null but a partial select or a
   * mock gives undefined, and `undefined === null` is false.
   */
  async assertReadingNotRefunded(readingId: string): Promise<void> {
    const row = await this.prisma.baziReading.findUnique({
      where: { id: readingId },
      select: { refundedAt: true },
    });
    if (!row || row.refundedAt) {
      throw new BadRequestException({
        code: 'READING_REFUNDED',
        message: '此分析已退款，點數已退回。請重新建立一次分析後再開始對話。',
      });
    }
  }

  async listSessionsForReading(
    clerkUserId: string,
    readingId: string,
  ): Promise<ChatSessionSummary[]> {
    return this._listSessionsByWhere(clerkUserId, { readingId });
  }

  /** Phase 3 — parallel for COMPATIBILITY sessions. */
  async listSessionsForComparison(
    clerkUserId: string,
    comparisonId: string,
  ): Promise<ChatSessionSummary[]> {
    return this._listSessionsByWhere(clerkUserId, { comparisonId });
  }

  /** Phase Fortune — list FORTUNE chat sessions for a (profileId, anchorDate,
   *  fortuneScope) triplet. The anchorDate filter is the load-bearing piece
   *  per plan Issue 10: date navigation via DateNavigator must spawn a new
   *  session, NOT resume yesterday's.
   *
   *  Phase 2.x L3.5b audit H#1 — fortuneScope filter required. Without it,
   *  on the 1st of any month, DAY drawer's anchor (e.g. '2026-05-01') and
   *  MONTH drawer's anchor (normalized to '2026-05-01') collide → the list
   *  returns BOTH scope sessions. User could resume a MONTH session inside
   *  a DAY drawer (and vice versa) — backend continues using session's
   *  stored fortuneScope, but the surrounding UI is mis-scoped. Filter
   *  defensively by scope.
   */
  async listSessionsForFortune(
    clerkUserId: string,
    args: {
      profileId: string;
      fortuneAnchorDate: string;
      fortuneScope?: 'DAY' | 'MONTH' | 'YEAR';
    },
  ): Promise<ChatSessionSummary[]> {
    return this._listSessionsByWhere(clerkUserId, {
      readingType: 'FORTUNE',
      profileId: args.profileId,
      fortuneAnchorDate: new Date(args.fortuneAnchorDate + 'T00:00:00.000Z'),
      fortuneScope: args.fortuneScope,
    });
  }

  private async _listSessionsByWhere(
    clerkUserId: string,
    where: {
      readingId?: string;
      comparisonId?: string;
      readingType?: ReadingType;
      profileId?: string;
      fortuneAnchorDate?: Date;
      fortuneScope?: 'DAY' | 'MONTH' | 'YEAR';
    },
  ): Promise<ChatSessionSummary[]> {
    const user = await this.prisma.user.findUnique({ where: { clerkUserId } });
    if (!user) throw new NotFoundException('User not found');

    const sessions = await this.prisma.chatSession.findMany({
      where: { userId: user.id, ...where },
      orderBy: { startedAt: 'desc' },
      include: {
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          where: { role: 'ASSISTANT' },
        },
      },
    });

    return sessions.map((s): ChatSessionSummary => {
      const lastMsg = s.messages[0];
      const totalAllowance = s.creditExtensions * 10; // CHAT_INITIAL_MESSAGES_PER_CREDIT
      const unusedPaid = Math.max(0, totalAllowance - s.paidMessagesUsed);
      return {
        id: s.id,
        startedAt: s.startedAt.toISOString(),
        endedAt: s.endedAt?.toISOString() ?? null,
        messageCount: s.messageCount,
        unusedPaidMessages: unusedPaid,
        lastMessagePreview: lastMsg
          ? lastMsg.content.slice(0, 80) + (lastMsg.content.length > 80 ? '...' : '')
          : null,
        // Phase Fortune — surface FORTUNE-specific subject fields to the
        // frontend ChatHistoryPanel (MC-4 — per-date row labels +
        // active-date highlighting).
        fortuneScope: s.fortuneScope ?? null,
        fortuneAnchorDate: s.fortuneAnchorDate
          ? s.fortuneAnchorDate.toISOString().slice(0, 10)
          : null,
        profileId: s.profileId ?? null,
        // Phase Fortune+ — surface consecutive refuse counter so the
        // ChatDrawer can hydrate the dialog-state when resuming a session
        // from history (don't only depend on SSE done events).
        // `consecutiveRefuses` is non-nullable (Int @default(0) in schema).
        consecutiveRefuses: s.consecutiveRefuses,
      };
    });
  }

  async getMessages(
    clerkUserId: string,
    sessionId: string,
    cursor: number | undefined,
    limit: number = CHAT_HISTORY_LOAD_PAGE_SIZE_LOCAL,
  ): Promise<ChatMessageListResponse> {
    const user = await this.prisma.user.findUnique({ where: { clerkUserId } });
    if (!user) throw new NotFoundException('User not found');

    const session = await this.prisma.chatSession.findUnique({
      where: { id: sessionId },
      select: { userId: true },
    });
    if (!session) throw new NotFoundException(`Session ${sessionId} not found`);
    if (session.userId !== user.id) {
      throw new ForbiddenException('Session not owned by this user');
    }

    const totalCount = await this.prisma.chatMessage.count({
      where: { sessionId, isRegrounding: false },
    });

    // Pagination: descending order from newest to oldest. Cursor = number of
    // already-loaded messages from the top (frontend "Load 5 more" semantic).
    const skip = cursor ?? 0;
    const messages = await this.prisma.chatMessage.findMany({
      where: { sessionId, isRegrounding: false },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    });

    const nextCursor = skip + messages.length < totalCount ? skip + messages.length : null;

    return {
      messages: messages.map((m): ChatMessageDto => ({
        id: m.id,
        role: m.role,
        content: m.content,
        sectionContextHint: m.sectionContextHint,
        isRegrounding: m.isRegrounding,
        errorCode: m.errorCode,
        refundedAt: m.refundedAt?.toISOString() ?? null,
        createdAt: m.createdAt.toISOString(),
      })),
      nextCursor,
      totalCount,
    };
  }

  async getUsage(clerkUserId: string): Promise<ChatUsageResponse> {
    const user = await this.prisma.user.findUnique({ where: { clerkUserId } });
    if (!user) throw new NotFoundException('User not found');

    const usage = await this.paymentService.getMonthlyUsage(user.id);

    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const sessionsThisHour = await this.prisma.chatSession.count({
      where: { userId: user.id, startedAt: { gte: oneHourAgo } },
    });

    // Surface tier-upgrade refunds (Option A1) within the last 24h. The
    // frontend renders a one-time banner so users see they got their
    // stranded paid messages refunded as credits. Banner is dismissed
    // client-side via localStorage keyed by refundedAt.
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recentRefunds = await this.prisma.creditLedger.findMany({
      where: {
        userId: user.id,
        amount: { gt: 0 },
        reason: { startsWith: 'tier_upgrade_refund' },
        createdAt: { gte: dayAgo },
      },
      orderBy: { createdAt: 'desc' },
    });
    const totalCreditsRefunded = recentRefunds.reduce(
      (sum, e) => sum + e.amount,
      0,
    );
    const recentTierUpgradeRefund =
      totalCreditsRefunded > 0 && recentRefunds[0]
        ? {
            creditsRefunded: totalCreditsRefunded,
            refundedAt: recentRefunds[0].createdAt.toISOString(),
          }
        : null;

    return {
      thisMonth: {
        chatsUsed: usage.chatsUsed,
        monthlyQuota: usage.monthlyQuota,
        resetsAt: usage.resetsAt.toISOString(),
        subscriptionTier: usage.subscriptionTier,
      },
      sessionsThisHour,
      hourlyRateLimit: 5, // CHAT_SESSIONS_PER_HOUR
      recentTierUpgradeRefund,
    };
  }

  async extendSession(
    clerkUserId: string,
    sessionId: string,
  ): Promise<ExtendSessionResponse> {
    const user = await this.prisma.user.findUnique({ where: { clerkUserId } });
    if (!user) throw new NotFoundException('User not found');

    // T6 fix — concurrent extension purchase double-charge:
    //
    // Without this lock, two near-simultaneous POSTs to /extend (rapid
    // double-click on Dialog 1's primary button, retry-on-network-error,
    // multi-tab clicks) BOTH commit their transactions, charging 2 credits
    // and creating 2 extensions on the same session. The frontend has its
    // own debounce as defense-in-depth, but Redis SETNX is the
    // authoritative deduplication boundary — a malicious / scripted client
    // could bypass any pure-frontend guard.
    //
    // Mirrors the pattern at chat-stream.service.ts:202-225 (per-session
    // stream lock). Lock is held across version-check + credit deduction
    // + creditExtensions++ so even the "first wins, second runs after"
    // race window is closed.
    const lockKey = `chat-extend:${sessionId}`;
    const lockToken = await this.redis.acquireLock(
      lockKey,
      EXTEND_LOCK_TTL_SECONDS,
    );
    if (!lockToken) {
      throw new HttpException(
        {
          code: 'EXTEND_IN_PROGRESS',
          message: '另一個延伸購買請求正在處理中，請稍候再試',
        },
        HttpStatus.CONFLICT,
      );
    }

    try {
      // M1 (Phase 3 follow-up) — explicit existence + ownership guards.
      // Previously these were wrapped in `if (session && session.userId === user.id)`
      // which silently fell through to paymentService when missing/unowned.
      // Now mirrors the eager-throw pattern used in sendMessage / streaming.
      const session = await this.prisma.chatSession.findUnique({
        where: { id: sessionId },
      });
      if (!session) {
        throw new NotFoundException(`ChatSession ${sessionId} not found`);
      }
      if (session.userId !== user.id) {
        throw new ForbiddenException('Session not owned by this user');
      }
      // Reject extension on drifted sessions — otherwise the user pays a
      // credit they cannot spend (next send would be rejected with
      // CONTEXT_VERSION_DRIFTED). Mirrors the check in sendMessage / streaming.
      // Phase 2 (round-2 NEW#2) — pass session.readingType so the version
      // check uses THIS reading-type's CHAT_PROMPT_VERSIONS entry. A
      // LOVE-only prompt bump no longer mass-invalidates LIFETIME sessions.
      // Phase 2.x L3.5b — FORTUNE sessions use scope-aware version lookup.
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
        throw new HttpException(
          {
            code: 'CONTEXT_VERSION_DRIFTED',
            message: 'Engine doctrine has been updated. Please start a new session.',
          },
          HttpStatus.CONFLICT,
        );
      }

      // F6 — same reasoning: don't sell 10 messages every send will refuse.
      // A reading can be refunded between session create and extend.
      if (session.readingId) {
        await this.assertReadingNotRefunded(session.readingId);
      }

      // F5 — same reasoning as the drift check above, for the same reason:
      // don't sell 10 messages that every send will refuse. A FORTUNE session
      // can fall out of window between create and extend (a period rolls over,
      // or the tier is downgraded), and the per-message gate in
      // `getChatContextForFortune` would then reject each one.
      if (
        session.readingType === 'FORTUNE' &&
        session.fortuneScope &&
        session.fortuneAnchorDate
      ) {
        this.contextService.assertFortuneWindowForTier(
          user.subscriptionTier,
          session.fortuneScope as 'DAY' | 'MONTH' | 'YEAR',
          session.fortuneAnchorDate.toISOString().slice(0, 10),
        );
      }

      return await this.paymentService.extendSession(sessionId, user.id);
    } finally {
      await this.redis.releaseLock(lockKey, lockToken).catch((err) => {
        // Non-fatal: TTL will reap the lock if release fails. (`releaseLock`
        // no longer throws — this catch is belt-and-braces.)
        this.logger.warn(`Failed to release extend lock ${lockKey}: ${err}`);
      });
    }
  }

  // ============================================================
  // Message handling (non-streaming for Phase 1.3; streaming in Phase 1.6)
  // ============================================================

  async sendMessage(
    clerkUserId: string,
    sessionId: string,
    content: string,
    sectionContextHint?: string,
  ): Promise<SendMessageResponse> {
    const user = await this.prisma.user.findUnique({ where: { clerkUserId } });
    if (!user) throw new NotFoundException('User not found');

    // Sanitize user content to prevent <system-reminder> prompt-injection attack
    // (Phase 1.3 audit Bug B). The AI is instructed to treat <system-reminder>
    // content as authoritative server-injected fact — without this, a malicious
    // user typing the tag could escalate their input to system-priority.
    const sanitizedContent = sanitizeUserContent(content);

    // Phase 1.4 Layer 7: refuse-list pre-flight. Cheap regex check; if matches
    // (lottery/medical/legal/death prediction), short-circuit with a synthetic
    // refusal — no Anthropic call, no token spend.
    const refusal = this.validators.refuseListPreFlight(sanitizedContent);

    // 1. Load session, verify ownership, age, cap, version
    const session = await this.prisma.chatSession.findUnique({
      where: { id: sessionId },
    });
    if (!session) throw new NotFoundException(`Session ${sessionId} not found`);
    if (session.userId !== user.id) {
      throw new ForbiddenException('Session not owned by this user');
    }

    const sessionAgeMs = Date.now() - session.startedAt.getTime();
    if (sessionAgeMs > 24 * 60 * 60 * 1000) {
      throw new HttpException(
        { code: 'SESSION_EXPIRED', message: 'Session older than 24h. Start a new session.' },
        HttpStatus.GONE,
      );
    }

    if (session.endedAt !== null) {
      throw new BadRequestException('Session has ended');
    }

    // Mid-session version drift check (Layer 4) — Phase 2 (round-2 NEW#2)
    // uses session.readingType so per-readingType version bumps invalidate
    // only that type's sessions.
    // Phase 2.x L3.5b — FORTUNE sessions use scope-aware version lookup.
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
      this.logger.warn(
        `Session ${sessionId} contextVersion drifted: ` +
          `stored=${session.contextVersion}, current=${currentVersions.contextVersion}. ` +
          `Forcing new-session start.`,
      );
      throw new HttpException(
        {
          code: 'CONTEXT_VERSION_DRIFTED',
          message: 'Engine doctrine has been updated. Please start a new session.',
        },
        HttpStatus.CONFLICT,
      );
    }

    // 2. Atomic deduction + user message persistence in one transaction.
    //    Per Phase 1.3 audit Bug C: previously the user-message create was outside
    //    the deduction txn, so a DB write failure could leak a deduction without
    //    persisting the message.
    //    deductForMessage throws 402 NEEDS_EXTENSION or 409 HARD_CAP_REACHED.
    // S4 — OUTSIDE the transaction, deliberately. Inside it, a Redis STALL
    // (as opposed to an error) holds an open Postgres transaction and a pool
    // connection for its duration, so `consume`'s fail-open guarantee did not
    // hold there — it degraded into a transaction timeout that failed the
    // message. This still satisfies "before the deduction".
    // S2 before S4 — see the note at the first site: a refusal we issue must
    // not spend the user's daily allowance. Cheap pre-read; the generation
    // layer's check stays authoritative.
    await this.aiSpend.assertUnderCap('chat:sync');
    await this.quota.consume('chat', user.id);
    const { deduction, userMessage } = await this.prisma.$transaction(async (tx) => {
      const result = await this.paymentService.deductForMessage(sessionId, user.id, tx);
      // Set firstMessageAt on first deduction (idempotent updateMany guard)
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
          paymentMethod: result.method,
        },
      });
      return { deduction: result, userMessage: um };
    });

    // Layer 7 short-circuit: if the user's input matches the refuse list, persist
    // a synthetic refusal message and skip the Anthropic call. The deduction
    // ABOVE still applies (per plan: refusal still consumes 1 quota slot since
    // session creation already commits to that — prevents free abuse vector).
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
      const refreshed = await this.prisma.chatSession.findUniqueOrThrow({
        where: { id: sessionId },
      });
      const remainingFree = await this.computeRemainingFree(user.id, deduction.method);
      const remainingPaid = Math.max(
        0,
        refreshed.creditExtensions * 10 - refreshed.paidMessagesUsed,
      );
      return {
        messageId: refusalMsg.id,
        assistantMessage: refusal.syntheticReply!,
        messagesRemaining: remainingFree + remainingPaid,
        messageCount: refreshed.messageCount,
        hardCap: CHAT_SESSION_HARD_CAP_MESSAGES,
        streaming: false,
      };
    }

    try {
      // 4. Build the prompt
      // Phase 2 — pass session.readingType so the per-type crossSellPivotHint
      // gets computed and substituted into the refuse template.
      // Phase 3 — branch on COMPATIBILITY sessions (comparisonId path).
      // Phase Fortune — branch on FORTUNE sessions (profileId + anchorDate).
      let chatContext;
      if (session.comparisonId) {
        // Re-check payment on every message, not just at session create.
        // Sessions are long-lived, and a refund clears `paidAt` — without this
        // a refunded user keeps an open session over paid content indefinitely.
        await this.assertComparisonUnlocked(session.comparisonId);
        chatContext = await this.contextService.getChatContextForComparison(
          session.comparisonId,
          session.readingType,
        );
      } else if (session.readingId) {
        // F6 — mirrors the comparison re-check above. A refund clears the
        // entitlement mid-session; without this the user keeps an open session
        // over content they were refunded for.
        await this.assertReadingNotRefunded(session.readingId);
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
        // chat-context (different signals + intra-month breakdown for MONTH).
        // Default 'DAY' when scope is null (back-compat with sessions created
        // pre-L3.5b that may have null scope — should be rare).
        // F5 — `userId` is what re-checks the subscription window on EVERY
        // message, not just at session create. A subscriber can open a +4yr
        // session and then downgrade; the anchor is pinned on the row, so
        // without this the session keeps serving content the tier no longer
        // entitles them to. Mirrors the comparison path's mid-session `paidAt`
        // re-check a few branches up.
        chatContext = await this.contextService.getChatContextForFortune(
          session.profileId,
          session.fortuneAnchorDate.toISOString().slice(0, 10),
          session.readingType,
          (session.fortuneScope as 'DAY' | 'MONTH' | 'YEAR' | null) ?? 'DAY',
          session.userId,
        );
      } else {
        throw new Error(
          `Session ${sessionId} has no resolvable subject (readingId/comparisonId/fortune triplet all missing) — CHECK constraint violation`,
        );
      }

      // Load recent messages for context (last N user/assistant exchanges).
      // Phase 1.3 audit Bug A: filter out failed/refunded messages — they are
      // "stuck" user messages with no assistant reply, which would break the
      // alternation requirement in the Anthropic prompt and cause API rejects.
      const recentMessagesRaw = await this.prisma.chatMessage.findMany({
        where: {
          sessionId,
          isRegrounding: false,
          role: { in: [ChatRole.USER, ChatRole.ASSISTANT] },
          // Exclude the just-persisted user message — it's the new turn
          id: { not: userMessage.id },
          // Exclude failed messages and refunded messages (would break alternation)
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
          // USER content at read time. Protects against any unsanitized
          // <system-reminder> tags persisted before this fix landed (the
          // non-streaming path was the asymmetric one — buggy persists could
          // have escaped to DB). Idempotent on already-clean strings.
          content:
            m.role === ChatRole.USER ? sanitizeUserContent(m.content) : m.content,
        }));

      // session.messageCount BEFORE this message — when >= regrounding trigger,
      // inject <system-reminder>
      const shouldInjectRegrounding =
        session.messageCount + 1 >= CHAT_REGROUNDING_TRIGGER_TURN_LOCAL;

      // Tier C — cross-sell targets the user already owns (fresh per message;
      // outside the cached chat-context blob so it never goes stale). Never
      // block a message on the lookup → empty set degrades to original "go
      // unlock" wording. anchorYear: FORTUNE → anchor date's year; else current.
      let ownedCrossSellTargets = new Set<string>();
      try {
        const anchorYear =
          session.readingType === 'FORTUNE' && session.fortuneAnchorDate
            ? session.fortuneAnchorDate.getUTCFullYear()
            : new Date().getUTCFullYear();
        ownedCrossSellTargets = await this.contextService.resolveOwnedCrossSellTargets({
          userId: session.userId,
          readingType: session.readingType,
          birthProfileId: chatContext.birthProfileId,
          anchorYear,
        });
      } catch (err) {
        this.logger.warn(`Tier C ownership lookup failed (non-streaming): ${err}`);
      }

      const { systemPromptText, messages } = buildPrompt({
        chatContext,
        recentMessages,
        // Phase 5 (PR #44 follow-up Issue 1) — use sanitizedContent, NOT raw
        // content. The non-streaming path was the asymmetric one; streaming
        // path at chat-stream.service.ts already passes sanitizedContent.
        // Without this, a user typing <system-reminder>…</system-reminder>
        // escalates to system-priority (Phase 1.3 audit Bug B).
        newUserMessage: sanitizedContent,
        // Phase 2 — per-readingType prompt routing.
        readingType: session.readingType,
        // Phase 2.x L3.5b — for FORTUNE, dispatch by scope (DAY vs MONTH)
        // so the right refuse template + few-shots assemble. Non-FORTUNE
        // sessions: scope is ignored downstream.
        fortuneScope: (session.fortuneScope as 'DAY' | 'MONTH' | 'YEAR' | null) ?? undefined,
        sectionContextHint,
        shouldInjectRegrounding,
        ownedCrossSellTargets,
      });

      // 5. Call Anthropic (non-streaming for Phase 1.3).
      // Phase 1.3 audit Bug D: explicit 60s timeout. Default Anthropic SDK
      // timeout is ~10 min — without this, a hung upstream pins our server
      // resources and racks up output tokens. Phase 1.6 streaming uses a
      // delta-level watchdog instead.
      // S2 — refuse BEFORE spending. Cached reads are unaffected; only new
      // generation stops. Throws a typed 503 that the caller's existing
      // error path maps to a refund where a credit was already taken.
      await this.aiSpend.assertUnderCap('chat:sync');
      // S1 — a non-streaming call IS the whole upstream request, so wrapping
      // it in `run` holds the slot for exactly the right window.
      // Ob1 — set INSIDE the thunk, not before `run`. `run` acquires a slot
      // first, so timing from out here would fold queue wait into the reported
      // duration — and only on this route, making `ms` mean two different
      // things depending on which line emitted it. It would also inflate
      // exactly when the pool is saturated, which is when the number is read.
      let aiStartedAt = Date.now();
      const response = await this.aiGovernor.run('interactive', 'chat:sync', () => {
        aiStartedAt = Date.now();
        return this.anthropic.messages.create(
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
        { timeout: 60_000 },
        );
      });

      // The cache counters and the 5m/1h split, read once through the shared
      // reader (see `stream-usage.ts`) — the spend record below and the
      // ChatMessage row both take them from here.
      const inputSide = readInputSideUsage(response.usage);

      // S2 — meter this call. Chat and fortune bypassed `ai.service`'s usage
      // logger entirely, so before this every token they spent was invisible
      // to both `AIUsageLog` and the spend breaker.
      void this.aiSpend.record({
        provider: 'CLAUDE',
        model: this.model,
        usage: {
          ...inputSide,
          outputTokens: response.usage?.output_tokens ?? 0,
        },
        context: 'chat:sync',
        durationMs: Date.now() - aiStartedAt,
        userId: user.id,
      });
      const assistantContent = response.content
        .filter((b) => b.type === 'text')
        .map((b) => (b as { type: 'text'; text: string }).text)
        .join('');
      // Same rule as the streaming path: a refusal or an empty reply is a failure,
      // refunded by the catch below, not a blank message the user paid for.
      if (response.stop_reason === 'refusal' || !assistantContent.trim()) {
        throw new Error(`unusable reply (stop_reason=${response.stop_reason})`);
      }

      // Phase 1.4 Layer 6 — full 3-stage validator:
      //   Stage A: banned-phrase regex strip (一定/絕對/必定/...)
      //   Stage B: citation enforcement (auto-prepends if missing)
      //   Stage C: LLM-as-judge sample (5% in prod, async, non-blocking)
      const validation = this.validators.postValidate(
        assistantContent,
        chatContext,
        ownedCrossSellTargets, // Tier C output safety-net (owned-reword)
      );
      const finalAssistantContent = validation.text;

      // Stage C — LLM-as-judge async sample. Don't block the response on it;
      // the verdict is persisted on the message row for retro-tuning.
      let llmJudgePromise: Promise<{ verdict: 'pass' | 'fail'; reason: string }> | null = null;
      if (this.validators.shouldJudge()) {
        llmJudgePromise = this.validators.judgeResponse({
          userMessage: sanitizedContent,
          assistantResponse: finalAssistantContent,
          chatContext,
        });
      }

      const usage = response.usage;
      const cacheReadTokens = inputSide.cacheReadTokens;
      const cacheCreationTokens = inputSide.cacheWriteTokens;

      // 6. Persist assistant message + increment session.messageCount
      const assistantMessage = await this.prisma.$transaction(async (tx) => {
        const am = await tx.chatMessage.create({
          data: {
            sessionId,
            role: ChatRole.ASSISTANT,
            content: finalAssistantContent,
            tokensInput: usage.input_tokens,
            tokensOutput: usage.output_tokens,
            cacheReadTokens,
            cacheCreationTokens,
            model: this.model,
            bannedPhraseStripped: validation.bannedPhraseStripped,
            citationAutoPrepended: validation.citationAutoPrepended,
            paymentMethod: null, // assistant messages don't deduct
          },
        });
        // Increment messageCount for THIS exchange (count user msg, not asst)
        const updated = await tx.chatSession.update({
          where: { id: sessionId },
          data: { messageCount: { increment: 1 } },
        });
        // Auto-end session at hard cap
        if (updated.messageCount >= CHAT_SESSION_HARD_CAP_MESSAGES) {
          await tx.chatSession.update({
            where: { id: sessionId },
            data: { endedAt: new Date() },
          });
        }
        return am;
      });

      // 7. Persist LLM-judge verdict in background (non-blocking; just for telemetry)
      if (llmJudgePromise) {
        llmJudgePromise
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
          .catch((err) => {
            this.logger.warn(`LLM-judge background task failed: ${err}`);
          });
      }

      // 8. Compute remaining allowance
      const refreshed = await this.prisma.chatSession.findUniqueOrThrow({
        where: { id: sessionId },
      });
      const remainingFree = await this.computeRemainingFree(user.id, deduction.method);
      const remainingPaid = Math.max(
        0,
        refreshed.creditExtensions * 10 - refreshed.paidMessagesUsed,
      );

      return {
        messageId: assistantMessage.id,
        assistantMessage: finalAssistantContent,
        messagesRemaining: remainingFree + remainingPaid,
        messageCount: refreshed.messageCount,
        hardCap: CHAT_SESSION_HARD_CAP_MESSAGES,
        streaming: false,
        usage: {
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
          cacheReadTokens,
          cacheCreationTokens,
        },
      };
    } catch (err) {
      // ⚠️ An entitlement refusal is NOT an AI failure. The F5 window gate lives
      // inside `getChatContextForFortune`, which is called from this try block,
      // so without this branch a FREE user whose session crossed a period
      // boundary saw «AI 暫時無法回答» — the frontend cannot dispatch its
      // paywall UI (it keys on `code`), the message row is stamped AI_FAILED,
      // and every refusal inflates the AI-failure rate that the Sentry alert
      // and the A6/A7 telemetry watch.
      //
      // Still refund: no Anthropic call was made, so the deduction must come
      // back either way — but report the real reason.
      if (err instanceof HttpException) {
        await this.paymentService
          .refundLastMessage(
            userMessage.id,
            sessionId,
            user.id,
            `entitlement-refused: ${err.message}`,
          )
          .catch((refundErr) =>
            this.logger.warn(`Refund after entitlement refusal failed: ${refundErr}`),
          );
        throw err;
      }

      // Anthropic call failed — refund the deducted message
      this.logger.error(`Anthropic call failed for message ${userMessage.id}: ${err}`);

      // Mark the user message with error code BEFORE refund (refund preserves errorCode)
      await this.prisma.chatMessage.update({
        where: { id: userMessage.id },
        data: { errorCode: 'AI_FAILED' },
      });

      const refundResult = await this.paymentService.refundLastMessage(
        userMessage.id,
        sessionId,
        user.id,
        `ai-failed: ${err instanceof Error ? err.message : String(err)}`,
      );

      this.logger.warn(
        `Refunded ${refundResult.method ?? 'none'} for message ${userMessage.id}: ${refundResult.refunded}`,
      );

      // Never claim a refund that did not happen (an already-refunded row or
      // a message that was never charged come back `refunded: false`) — the
      // twin of `_refundOnError` in chat-stream.service.ts (PR #75 review B).
      throw new HttpException(
        {
          code: 'AI_CALL_FAILED',
          message: refundResult.refunded ? 'AI 暫時無法回答，已退還點數' : 'AI 暫時無法回答',
          refunded: refundResult.refunded,
          refundMethod: refundResult.method,
        },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
  }

  // ============================================================
  // Helpers
  // ============================================================

  private async computeRemainingFree(
    userId: string,
    deductionMethod: ChatPaymentMethod,
  ): Promise<number> {
    if (deductionMethod !== 'FREE_QUOTA') {
      // Paid path — still tell the user how much free they have for OTHER sessions
      const usage = await this.paymentService.getMonthlyUsage(userId);
      return Math.max(0, usage.monthlyQuota - usage.chatsUsed);
    }
    const usage = await this.paymentService.getMonthlyUsage(userId);
    return Math.max(0, usage.monthlyQuota - usage.chatsUsed);
  }
}

/**
 * Sanitize user content for prompt-injection prevention. The system prompt
 * instructs the AI to treat `<system-reminder>` tags as authoritative
 * server-injected fact (Layer 5.1). Without this sanitization, a user could
 * type the tag and escalate their input to system-priority — bypassing
 * refuse-list rules and citation requirements (Phase 1.3 audit Bug B).
 *
 * Strategy: HTML-escape `<` and `>` only inside system-reminder-like patterns.
 * Doesn't touch normal Chinese/English text.
 */
export function sanitizeUserContent(input: string): string {
  return input
    // Catch any case-variation of <system-reminder> (open or close) and escape
    // the angle brackets so the AI sees the LITERAL text "&lt;system-reminder&gt;"
    // rather than treating it as a server-injected directive
    .replace(/<\s*\/?\s*system-reminder\s*>/gi, (match) =>
      match.replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    )
    // Also catch the doctrineDirective marker pattern used in the engine's
    // injection blocks — a malicious user typing `[doctrineDirective: shangguanJianGuan]`
    // would forge a doctrine override
    .replace(/\[\s*doctrineDirective\s*:[^\]]*\]/gi, (match) =>
      match.replace(/\[/g, '&lbrack;').replace(/\]/g, '&rbrack;'),
    );
}

// Phase 1.4: stripAbsoluteLanguage replaced by ChatValidatorsService.postValidate()
// (Stages A + B + C). See chat-validators.service.ts.
