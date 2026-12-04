# ADR 0012: SkillX packages served beside the built-in skills

Status: proposed. Records a decision already implemented; the owner accepts or revises it.

## Context

The gateway serves a fixed set of built-in skills
([`builtin-skills.ts`](../../packages/core/src/skills/builtin-skills.ts)). The SkillX registry client
([`skillx/`](../../packages/core/src/skillx/)) verifies signed release manifests and file digests,
and `createSkillxSkillProvider` serves an explicit package list from it. Wiring that provider in
directly would replace the built-in skills instead of adding to them, a registry outage would take
skill delivery down with it, and the client's single entitlement token would be shared by every
caller of the instance.

## Decision

1. **A composite provider merges ordered sources**
   ([`composite-skill-provider.ts`](../../packages/core/src/skills/composite-skill-provider.ts)). The
   runtime adapters compose `[built-in, SkillX]` through `withSkillxSkills`
   ([`skillx-skills.ts`](../../packages/core/src/skills/skillx-skills.ts)) in both the
   [Worker](../../apps/worker/src/index.ts) and the [Node adapter](../../apps/node/src/gateway.ts).
2. **Built-ins win every URI collision, nested ones included.** A skill whose URI space
   (`skill://<name>/`) equals, contains or sits inside an earlier source's is dropped and reported
   once, so each URI has exactly one owner and `resources/read` reaches only that owner.
3. **Entries are never rewritten.** Each source serves its own digests: SkillX entries carry the
   signed manifest's digests, and every SkillX byte served is checked against them. The trust set
   is the published SkillX production key plus any revocation learned from `/api/v1/keys`
   ([`verify.ts`](../../packages/core/src/skillx/verify.ts)); `SKILLX_BASE_URL` changes where
   releases are fetched from, not which key must sign them.
4. **Outages degrade to the built-ins.** A source that throws or does not list within 5 s is skipped
   for 30 s, then retried; a failing package is retried once per refresh interval. Startup never
   contacts SkillX, so `/healthz` and the built-in skills answer while the registry is down.
   Warnings repeat at most once a minute per cause and never carry a credential.
5. **Opt-in through configuration** ([`config.ts`](../../packages/core/src/config.ts)
   `parseSkillx`). `SKILLX_PACKAGES` lists exact pins, `@publisher/slug@<version>@sha256:<digest>`,
   so a publisher cannot change what every caller receives without the operator changing the pin.
   `SKILLX_BASE_URL` selects the registry origin (bare public `https://` host). Unset, the gateway
   serves only the built-ins, as before.
6. **Public packages only.** `SKILLX_TOKEN` is a startup error whose message never echoes the value:
   one token would hand entitled content to every caller. Paid content waits for per-caller
   signed entitlement leases.

Tests: [`composite-skill-provider.test.ts`](../../packages/core/test/composite-skill-provider.test.ts),
[`skillx-skills.test.ts`](../../packages/core/test/skillx-skills.test.ts),
[`config.test.ts`](../../packages/core/test/config.test.ts),
[`worker-skillx.test.ts`](../../apps/worker/test/worker-skillx.test.ts).

## Rejected alternatives

- **SkillX replaces the built-ins when configured:** loses the skills every deployment relies on
  and makes skill delivery depend on one remote registry.
- **SkillX wins collisions:** a registry publisher could shadow a bundled skill's URI for every
  caller.
- **Fail startup when SkillX is unreachable:** couples gateway availability to the registry, against
  [ADR 0006](0006-optional-modules-and-skills-isolation.md)'s rule that skill delivery survives a
  failing dependency.
- **Accept a shared entitlement token now:** discloses paid content to every caller of the
  instance.
- **Floating versions or unpinned digests:** a new release would reach callers without operator
  review.

## Consequences

- An operator adds a public SkillX skill by appending one pin; removing it restores today's
  behaviour.
- A pinned package that the registry stops serving, or whose signature no longer verifies, drops out
  of `skills/list` with a warning while everything else keeps serving.
- Paid SkillX content and per-caller entitlement remain open until signed leases exist
  ([threat model](../threat-model.md#b7-gateway-to-skillx)).
