import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import {
  CLAUDE_READING_MAX_TOKENS,
  DEFAULT_CLAUDE_JUDGE_MODEL,
  DEFAULT_CLAUDE_MODEL,
  claudeThinkingParams,
  resolveClaudeModel,
} from '../src/ai/claude-model';
import { AiSpendService } from '../src/ai/ai-spend.service';

const SRC = join(__dirname, '../src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [path] : [];
  });
}

/** Ids Anthropic has retired: every request to one answers 404. */
const RETIRED = [/claude-sonnet-4-5/, /claude-sonnet-4-2025/, /claude-opus-4-1/, /claude-3-/];

describe('Claude model selection', () => {
  it('defaults to models that have not been retired', () => {
    for (const model of [DEFAULT_CLAUDE_MODEL, DEFAULT_CLAUDE_JUDGE_MODEL]) {
      expect(RETIRED.some((id) => id.test(model))).toBe(false);
    }
  });

  it('lets CLAUDE_MODEL override the default, and ignores an empty value', () => {
    expect(resolveClaudeModel({ get: () => 'claude-x' as never })).toBe('claude-x');
    expect(resolveClaudeModel({ get: () => '' as never })).toBe(DEFAULT_CLAUDE_MODEL);
    expect(resolveClaudeModel({ get: () => undefined })).toBe(DEFAULT_CLAUDE_MODEL);
  });

  it('is the only place that reads CLAUDE_MODEL or falls back to a Claude id', () => {
    const offenders = sourceFiles(SRC)
      .filter((path) => !path.endsWith('claude-model.ts'))
      .filter((path) =>
        /get<string>\(\s*'CLAUDE_MODEL'|(\|\||\?\?)\s*'claude-/.test(readFileSync(path, 'utf8')),
      );
    expect(offenders).toEqual([]);
  });

  // Each model accepts one value here and answers 400 to the others.
  it('turns thinking off with the value each default model accepts', () => {
    expect(claudeThinkingParams(DEFAULT_CLAUDE_MODEL)).toEqual({ thinking: { type: 'between_tools' } });
    expect(claudeThinkingParams(DEFAULT_CLAUDE_JUDGE_MODEL)).toEqual({ thinking: { type: 'disabled' } });
  });

  it('sends nothing to a model it does not know, so an override cannot 400', () => {
    for (const model of ['claude-sonnet-4-6', 'claude-sonnet-5-6', 'claude-opus-5-6']) {
      expect(claudeThinkingParams(model)).toEqual({});
    }
  });

  it('reaches every Claude request, and none sends a sampling setting 5.x rejects', () => {
    let requests = 0;
    for (const path of sourceFiles(SRC)) {
      const source = readFileSync(path, 'utf8');
      const calls = source.match(/\.messages\.(create|stream)\(\s*\{/g)?.length ?? 0;
      if (!calls) continue;
      requests += calls;
      expect([path, source.match(/\.\.\.claudeThinkingParams\(/g)?.length ?? 0]).toEqual([path, calls]);
      expect([path, /^\s*(temperature|top_p|top_k):/m.test(source)]).toEqual([path, false]);
    }
    expect(requests).toBeGreaterThanOrEqual(11);
  });

  it('keeps the reading cap below the size the SDK refuses without streaming', () => {
    expect(CLAUDE_READING_MAX_TOKENS).toBeLessThan(21_333);
  });

  it('prices both default models at their own rates', () => {
    const spend = new AiSpendService({} as never, {} as never);
    const M = 1_000_000;
    expect(spend.estimateCostUsd(DEFAULT_CLAUDE_MODEL, { inputTokens: M, outputTokens: 0 })).toBeCloseTo(2);
    expect(spend.estimateCostUsd(DEFAULT_CLAUDE_MODEL, { inputTokens: 0, outputTokens: M })).toBeCloseTo(10);
    expect(
      spend.estimateCostUsd(DEFAULT_CLAUDE_MODEL, { inputTokens: 0, outputTokens: 0, cacheReadTokens: M }),
    ).toBeCloseTo(0.1);
    expect(spend.estimateCostUsd(DEFAULT_CLAUDE_JUDGE_MODEL, { inputTokens: M, outputTokens: 0 })).toBeCloseTo(0.1);
  });
});
