import type Anthropic from '@anthropic-ai/sdk';

/**
 * The one place Claude models, and the request fields tied to them, are named.
 *
 * On 2026-11-30 Anthropic retired `claude-sonnet-4-5-20250929`. Chat had already
 * moved on, but readings and fortunes each carried their own copy of the old id,
 * so every one of those calls answered 404. Seven copies of a value that expires
 * is how one surface gets upgraded and six are forgotten.
 *
 * ⚠️ Model ids EXPIRE. Move before the date passes:
 * https://platform.claude.com/docs/en/about-claude/model-deprecations
 * (as of 2026-12-27: Sonnet 5.5 not sooner than 2027-09-28, Haiku 5.5 not sooner
 * than 2027-10-07.)
 *
 * Why Sonnet 5.5 and not 5.6 (owner's decision, 2026-12-27): same price, but 5.6
 * always thinks before it writes. Our engine computes the chart and the AI only
 * narrates it, so that thinking is waiting time and billed output for little gain.
 *
 * ⚠️ Changing the model is not a one-line change. Check `claudeThinkingParams`
 * below, the `max_tokens` caps (5.x counts ~30% more tokens than 4.x for the same
 * text), and the `PRICE_TABLE` row in `ai-spend.service.ts`. Claude 5.x also
 * rejects `temperature`, `top_p` and `top_k`.
 */
export const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-5-5';

/** The small model behind the sampled chat quality check. */
export const DEFAULT_CLAUDE_JUDGE_MODEL = 'claude-haiku-5-5';

/**
 * Output cap for one reading call. Kept under 21,333: above that the SDK refuses
 * a non-streaming request that sets no timeout, and `callClaude` is one.
 */
export const CLAUDE_READING_MAX_TOKENS = 21_000;

/** `CLAUDE_MODEL` overrides the default without a deploy of new code. */
export function resolveClaudeModel(config: {
  get<T>(key: string): T | undefined;
}): string {
  return config.get<string>('CLAUDE_MODEL') || DEFAULT_CLAUDE_MODEL;
}

/**
 * Turns thinking off, for the models that would otherwise think by default.
 *
 * The accepted value differs per model and the wrong one is a 400, so this is
 * keyed on the model id rather than sent blindly: a `CLAUDE_MODEL` override to a
 * model not listed here sends nothing and runs that model's own default. The
 * installed SDK's types predate `between_tools`, hence the cast.
 */
export function claudeThinkingParams(model: string): {
  thinking?: Anthropic.ThinkingConfigParam;
} {
  if (model.startsWith('claude-sonnet-5-5')) {
    return { thinking: { type: 'between_tools' } as unknown as Anthropic.ThinkingConfigParam };
  }
  if (model.startsWith('claude-haiku-5-5')) return { thinking: { type: 'disabled' } };
  return {};
}
