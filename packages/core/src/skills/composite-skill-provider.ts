/**
 * Merges several skill sources into one `SkillProvider`, e.g. the built-in skills followed by SkillX
 * packages. Sources are ordered by precedence: a skill whose URI space (`skill://<name>/...`) equals,
 * contains or sits inside the URI space of a skill from an earlier source is dropped, so every URI
 * has exactly one owner and built-ins always win when listed first. Each source keeps serving its own
 * digests and verifying its own bytes; the composite never rewrites an entry.
 *
 * A source that throws or does not list within `listTimeoutMs` is skipped for `cooldownMs` and then
 * tried again, so a remote outage degrades to the remaining sources instead of failing the request.
 * `get` and `read` consult the sources in order and stop at the first owner, so a skill served by an
 * earlier source is answered without listing the later ones.
 */
import type { Principal } from '../auth/verifier.js';
import type { SkillEntry, SkillFileContent, SkillProvider } from './skill-provider.js';

export interface CompositeSkillProviderOptions {
  /** Sources in precedence order; the earlier source wins on a URI collision. */
  providers: readonly SkillProvider[];
  /** Longest wait for one source's `list` before serving without it; defaults to 5 s. */
  listTimeoutMs?: number;
  /** How long a failed or slow source is skipped before it is tried again; defaults to 30 s. */
  cooldownMs?: number;
  /** A source failed or timed out (`index` into `providers`) and is cooling down. */
  onError?: (index: number, error: unknown) => void;
  /** A skill was dropped because an earlier source owns an overlapping URI; reported once per URI. */
  onShadowed?: (uri: string, index: number) => void;
  now?: () => number;
}

interface Owned {
  entry: SkillEntry;
  base: string;
  index: number;
}

const SKILL_MD = 'SKILL.md';

/** The URI prefix a skill owns: its `SKILL.md` URI without the file name (always ends with `/`). */
function baseOf(uri: string): string {
  return uri.endsWith(SKILL_MD) ? uri.slice(0, -SKILL_MD.length) : uri;
}

function overlaps(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

export function createCompositeSkillProvider(options: CompositeSkillProviderOptions): SkillProvider {
  const { providers } = options;
  const listTimeoutMs = options.listTimeoutMs ?? 5_000;
  const cooldownMs = options.cooldownMs ?? 30_000;
  const now = options.now ?? Date.now;
  const skipUntil = providers.map(() => Number.NEGATIVE_INFINITY);
  const reportedShadows = new Set<string>();

  function fail(index: number, error: unknown): void {
    skipUntil[index] = now() + cooldownMs;
    options.onError?.(index, error);
  }

  async function listOne(index: number, principal: Principal | undefined): Promise<SkillEntry[]> {
    const provider = providers[index];
    if (!provider || now() < (skipUntil[index] ?? 0)) return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), listTimeoutMs);
    });
    // A provider that throws synchronously is a failed source too, not a failed request.
    const listing = Promise.resolve().then(() => provider.list(principal));
    try {
      const outcome = await Promise.race([listing, timeout]);
      if (outcome === 'timeout') {
        // The slow listing may still settle later; never let its rejection go unhandled.
        listing.catch(() => {});
        fail(index, new Error(`skill source did not list within ${listTimeoutMs} ms`));
        return [];
      }
      return outcome;
    } catch (error) {
      fail(index, error);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  /** Adds a source's entries to `owned` unless an earlier owner overlaps them; returns the ones added. */
  function claim(owned: Owned[], entries: readonly SkillEntry[], index: number): Owned[] {
    const added: Owned[] = [];
    for (const entry of entries) {
      const base = baseOf(entry.uri);
      if (owned.some((o) => overlaps(o.base, base))) {
        if (!reportedShadows.has(entry.uri)) {
          reportedShadows.add(entry.uri);
          options.onShadowed?.(entry.uri, index);
        }
        continue;
      }
      const item = { entry, base, index };
      owned.push(item);
      added.push(item);
    }
    return added;
  }

  async function merged(principal: Principal | undefined): Promise<Owned[]> {
    const lists = await Promise.all(providers.map((_, index) => listOne(index, principal)));
    const owned: Owned[] = [];
    lists.forEach((entries, index) => {
      claim(owned, entries, index);
    });
    return owned;
  }

  /**
   * Walks the sources in precedence order and stops at the first owned skill that matches, so a
   * lookup answered by an earlier source (a built-in) never waits for a later, remote one.
   */
  async function firstOwner(
    principal: Principal | undefined,
    match: (o: Owned) => boolean,
  ): Promise<Owned | undefined> {
    const owned: Owned[] = [];
    for (let index = 0; index < providers.length; index++) {
      const found = claim(owned, await listOne(index, principal), index).find(match);
      if (found) return found;
    }
    return undefined;
  }

  return {
    list: async (principal) => (await merged(principal)).map((o) => o.entry),
    get: async (uri, principal) => (await firstOwner(principal, (o) => o.entry.uri === uri))?.entry,
    async read(uri, principal): Promise<SkillFileContent | undefined> {
      const owner = await firstOwner(principal, (o) => uri.startsWith(o.base));
      return owner ? providers[owner.index]?.read(uri, principal) : undefined;
    },
  };
}
