import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_SKILL_FILES } from '../src/skills/builtin-skills.js';
import { createStaticSkillProvider } from '../src/skills/skill-provider.js';
import { withSkillxSkills } from '../src/skills/skillx-skills.js';

const SETTINGS = {
  baseUrl: 'https://skillx.example',
  packages: [`@publisher/review-guardrails@1.2.0@sha256:${'a'.repeat(64)}`],
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('withSkillxSkills', () => {
  it('returns the built-in provider unchanged when SkillX is not configured', async () => {
    const builtin = await createStaticSkillProvider(BUILTIN_SKILL_FILES);
    expect(withSkillxSkills(builtin, undefined)).toBe(builtin);
  });

  it('serves built-ins while SkillX is offline, hands refreshes to onRefresh and rate-limits warnings', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    const builtin = await createStaticSkillProvider(BUILTIN_SKILL_FILES);
    const warnings: string[][] = [];
    const refreshes: Promise<void>[] = [];
    const skills = withSkillxSkills(builtin, SETTINGS, {
      onRefresh: (refresh) => refreshes.push(refresh),
      warn: (...message) => warnings.push(message),
    });
    expect(skills).not.toBe(builtin);
    const uris = (await skills.list(undefined)).map((entry) => entry.uri);
    expect(uris).toContain('skill://conventional-commits/SKILL.md');
    expect(refreshes.length).toBeGreaterThan(0);
    await Promise.allSettled(refreshes);
    expect(warnings).toContainEqual([
      'SkillX package @publisher/review-guardrails is unavailable',
      expect.stringContaining('source.offline'),
    ]);
    // The same cause is reported once per interval, not once per request.
    const reported = warnings.length;
    await skills.list(undefined);
    await Promise.allSettled(refreshes);
    expect(warnings.length).toBe(reported);
  });

  it('sends registry requests through the injected fetch instead of the global one', async () => {
    const globalFetch = vi.fn(async () => {
      throw new TypeError('global fetch must not be used');
    });
    vi.stubGlobal('fetch', globalFetch);
    const requested: string[] = [];
    const refreshes: Promise<void>[] = [];
    const skills = withSkillxSkills(await createStaticSkillProvider(BUILTIN_SKILL_FILES), SETTINGS, {
      fetch: async (input) => {
        requested.push(new URL(input).origin);
        throw new TypeError('fetch failed');
      },
      onRefresh: (refresh) => refreshes.push(refresh),
      warn: () => {},
    });
    await skills.list(undefined);
    await Promise.allSettled(refreshes);
    expect(requested).toContain('https://skillx.example');
    expect(globalFetch).not.toHaveBeenCalled();
  });
});
