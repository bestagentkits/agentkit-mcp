# ADR 0020: Per-owner skill library

Status: proposed. Records a decision already implemented; the owner accepts or revises it.

## Context

[ADR 0012](0012-skillx-packages-beside-built-in-skills.md) serves SkillX packages the operator pins
in `SKILLX_PACKAGES`: every caller of the instance gets the same set, and changing it needs a
redeploy. People using a hosted gateway need to choose their own skills, move them to a newer
release, go back when a release misbehaves, and switch a skill off without losing it, all without
an operator and without seeing anyone else's choices.

## Decision

1. **Each owner has a library of installed packages**
   ([`skill-library.ts`](../../packages/core/src/skills/skill-library.ts),
   [`library-store.ts`](../../packages/core/src/skills/library-store.ts), migration
   `0018_skill_library`). A row keys on the token subject and the package identity and pins one
   verified release (version and release digest). It also stores the enabled flag, the three most
   recent earlier pins for rollback, and a revision that every change bumps.
2. **Management is a `mcp:manage` change, like every other gateway setting.** The routes under
   `/api/v1/skills/library` ([`rest-skills.ts`](../../packages/core/src/modules/gateway/rest-skills.ts),
   [OpenAPI](../openapi.yaml) tag `skill-library`) install, read, list, update, roll back, enable,
   disable and remove. They inherit the gateway's separation of duties
   ([ADR 0005](0005-separation-of-duties.md)): a token that can invoke tools cannot change the
   library. Every change is audited as `gateway.skill.<action>` with the package, version and
   release digest, and every refusal is audited as denied with its reason. No new authorization
   server scope is needed.
3. **Changes are safe to retry and to race.** Installing or updating to the release the package is already pinned to
   (same version and digest) answers 200 without a change and without an audit record. Every other change accepts the revision last read and answers 409
   `conflict` when it no longer matches. The store updates with `WHERE revision = ?`, so two
   concurrent changes cannot both apply.
4. **Only verified, servable releases are pinned.** An install or update resolves the release, verifies its
   signed manifest against the SkillX trust set, reads and validates `SKILL.md`, and only then
   writes the pin. A release the gateway cannot serve is refused with 422 and leaves the library
   unchanged. An owner who names no version gets the latest stable release at that moment. That
   is the owner's own choice and reaches only their sessions, so it does not need the operator
   review that ADR 0012 requires for instance-wide pins.
5. **Installed skills reach only their owner.** The library provider lists and reads the calling
   principal's enabled installations and nothing else. It is composed after the instance's own
   skills, so built-in and operator-pinned skills win every URI collision
   ([`composite-skill-provider.ts`](../../packages/core/src/skills/composite-skill-provider.ts)).
6. **Revocation reaches installed skills; outages do not.** A built release is checked with SkillX
   again once it is 60 s old. The check runs in the background while the verified build keeps
   serving, fetches the manifest through the package's own release path and requires the pinned
   digest, and also learns revoked keys. A quarantined release, one signed by a revoked key, or one
   whose manifest no longer matches stops serving as soon as that check answers. A SkillX that is
   down or hanging leaves the build serving. On Workers, builds and checks that outlive a request
   are held with `waitUntil`. The verified manifest is kept in the database, keyed by package, version and release
   digest. The digest covers only the file list, so two packages with identical files never share
   an entry. It is used only while SkillX is unreachable. When the instance binds object storage
   (R2 on Workers, a directory on Node), verified file bytes are kept there too, under a namespaced
   key derived from the file digest. Every read re-verifies the stored manifest signature and each
   file's sha256 and size, so tampered storage is never served.
7. **Paid kit content is synced, not installed.** AgentKit kit releases and the reserved
   `@agentkit` publisher are still refused by the library with 403 `entitlement_required`. Since
   issue #69 they reach their owners another way: with `KIT_SKILLS_ENABLED`, the skills of each kit a
   person owns are synced per person under signed entitlement leases (see the
   [auth contract](../auth-contract.md#entitlement-leases-for-paid-kit-content-issue-69)), never
   installed one by one and never served from shared storage.
8. **Bounded.** A library holds at most 200 packages per owner. The insert checks the count in
   the same statement, so concurrent installs cannot overshoot the cap. A stored manifest is at
   most 1 MiB. Built releases are cached in memory by package, version and digest, with the cache
   bounded at 16 MiB by manifest size, and verified bytes are cached up to 32 MiB.

   One listing builds at most 8 releases it has not seen and waits at most 3 s for them. Later
   listings serve the rest, so a large cold library stays inside a Worker request's budget and
   never trips the composite provider's timeout, which every owner shares. A release that failed
   to build is skipped for 60 s. `skills/get` and `resources/read` look up only the package the
   URI names, with one D1 query.
9. **Opt-in.** `SKILL_LIBRARY_ENABLED=true` turns the library on. It needs the gateway module and a
   database, and uses `SKILLX_BASE_URL` (default `https://skillx.sh`). While it is off, every
   library route answers 404 `skill_library_unavailable`.
10. **Stored copies outlive an uninstall.** Manifests and file blobs are immutable and shared
    between owners who install the same release, so removing an installation leaves them in place.
    They grow only with the distinct releases installed on the instance. Reclaiming unreferenced
    copies is left to a later sweep.

Tests: [`skill-library.test.ts`](../../packages/core/test/skills/skill-library.test.ts),
[`gateway-skill-library.test.ts`](../../packages/core/test/gateway/gateway-skill-library.test.ts),
[`config.test.ts`](../../packages/core/test/config.test.ts),
[`openapi.test.ts`](../../packages/core/test/openapi.test.ts).

## Rejected alternatives

- **A new `skills:manage` scope:** it would need an authorization server change and new consent
  copy. It would also add nothing that `mcp:manage` plus separation of duties does not already
  give.
- **Letting an agent install skills over MCP:** an agent could widen its own instructions. A person
  changes the library through the management API or the dashboard.
- **Re-fetching from SkillX on every cold start:** a registry outage would hide every installed
  skill. Keeping verified manifests and bytes avoids that without trusting the stored copy.
- **One shared library per instance:** that is what `SKILLX_PACKAGES` already does.
