# ADR 0073: Skills go into a Swarm run as a snapshot

Status: accepted on 2026-12-25. It extends [ADR 0049](0049-swarm-execution-contracts.md).
Amended on 2026-12-29 to allow run-scoped reads in Pi. Deploy the runtime that understands them first.

## Context

An agent of a run worked without the skills its owner uses in chat. It reaches the gateway only as a runtime
that receives an authorized request, and it has to stay that way.

## Decision

1. **Explicit selection creates a snapshot.** A request may name up to three skills by URI (`skills`). The gateway reads
   them as the caller, who needs `skills:read`, and puts one snapshot per skill into the run as an input of
   `kind: "skill"`, with its digest in the terms. A person who approves reads their names and that their text
   goes to the model provider; the run gets exactly those bytes, whatever changes in the library meanwhile.
   Skills and attached files share the limits on inputs.
2. **Which skills.** The general skills that come with the gateway (`BUILTIN_SKILL_FILES`; not the built-in
   `swarm` skill) and those installed in the owner's library, which the plan names with their publisher. Paid
   kit skills are refused: their source is never asked. Commercial content must not reach a model provider or
   the files of a run. SkillX packages the operator pins are not offered either.
3. **Guidance only.** The prompt lists name and description, `skill_read(name, path)` reads a file. A skill
   adds no capability, tool, scope or budget.
4. **Chosen for the person only when clear.** A run within the owner's limits starts before anyone reads the
   plan, so with `skills` left out a skill is taken only when the goal or instructions name it: the words of its
   name as a phrase, in no sentence that also holds a negation. A one-word name counts only next to the word
   "skill". None is taken that the owner's preference rules hold down, nor one of two skills with the same name.
   Up to three are taken, in the order of the deterministic routing of the Decision Layer
   ([ADR 0025](0025-unified-discovery-and-decision-layer.md)); no model is asked. A library skill that is not
   loaded yet may be missed, and one that cannot be read or stored is left out. The preview, the request for
   approval and the start name what was taken; `skills: []` takes none. A trigger rule takes none: the text of
   an issue must not choose what an agent reads.
5. **An older runtime refuses.** `kind` is a new field of a strict contract, so a runtime from before it
   refuses such a run instead of working without the skills. Deploy the runtime first, then set the flag.

6. **On-demand guidance in Pi.** When the caller omits `skills`, an eligible run also gets a read-only
   AgentKit MCP connection over the private gateway binding. The access decision is part of the plan and
   the stored terms. The Worker checks the run, assignment, deadline, original grant expiry and stop
   controls on each exchange. Pi never receives a bearer token. Only the skill compatibility tools and
   two public Store tools are registered. Store reads check publication, the signature, file bytes and
   the selected release digest. Search sends short public topic keywords to SkillX. The model may see
   guidance read after approval. A caller who needs fixed bytes can select explicit URIs.
   User runs require `skills:read`. Triggers, dedicated deployments, connected-tool runs and
   delegated callers have no live connection. Setting `skills: []` also disables snapshots.

## Consequences

- Skills need the gateway's file storage and a runtime that moves files, like attached files. Without them a
  named skill is refused and none is chosen.
- A snapshot is stored as a file of the run's client, scanned for credentials like any attached file, and
  shown among the input files of the result.
- Terms and request digests of runs without skills are unchanged. With the flag off, an approved request with
  skills has to be asked for again.
- The rule is narrow: it misses paraphrases and finds skills by their English names. A negation in another
  sentence is not seen. Widening it needs evidence that it does not surprise.
