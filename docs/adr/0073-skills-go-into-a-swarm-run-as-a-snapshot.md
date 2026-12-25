# ADR 0073: Skills go into a Swarm run as a snapshot

Status: accepted on 2026-12-25. It extends [ADR 0049](0049-swarm-execution-contracts.md).
`SWARM_SKILLS_ENABLED` is off everywhere until the runtime that understands it is deployed.

## Context

An agent of a run worked without the skills its owner uses in chat. It reaches the gateway only as a runtime
that receives an authorized request, and it has to stay that way.

## Decision

1. **A copy, not a path back.** A request may name up to three skills by URI (`skills`). The gateway reads
   them as the caller, who needs `skills:read`, and puts one snapshot per skill into the run as an input of
   `kind: "skill"`, with its digest in the terms. A person who approves reads their names and that their text
   goes to the model provider; the run gets exactly those bytes, whatever changes in the library meanwhile.
   Skills and attached files share the limits on inputs.
2. **Which skills.** Those that come with the gateway and those installed in the owner's library. Paid kit
   skills are refused: their source is never asked. Commercial content must not reach a model provider or the
   files of a run. SkillX packages the operator pins are not offered either.
3. **Guidance only.** The prompt lists name and description, `skill_read(name, path)` reads a file. A skill
   adds no capability, tool, scope or budget.
4. **Chosen for the person only when clear.** With `skills` left out, the deterministic routing of the
   Decision Layer ([ADR 0025](0025-unified-discovery-and-decision-layer.md)) ranks the skills under the
   owner's preferences, and one is taken only when every word of its name is in the goal or instructions (a
   one-word name also has to match three words of its text). No model is asked. The preview, the request for
   approval and the start name what was taken; `skills: []` takes none. A trigger rule takes none: the text
   of an issue must not choose what an agent reads.
5. **An older runtime refuses.** `kind` is a new field of a strict contract, so a runtime from before it
   refuses such a run instead of working without the skills. Deploy the runtime first, then set the flag.

## Consequences

- Skills need the gateway's file storage and a runtime that moves files, like attached files. Without them a
  named skill is refused and none is chosen.
- A snapshot is stored as a file of the run's client, scanned for credentials like any attached file, and
  shown among the input files of the result.
- Terms and request digests of runs without skills are unchanged. With the flag off, an approved request with
  skills has to be asked for again.
- The strong-match rule is narrow and in practice finds skills named in English. Widening it needs evidence
  that it does not surprise.
