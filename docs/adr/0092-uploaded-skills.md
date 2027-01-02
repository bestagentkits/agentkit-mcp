# ADR 0092: Uploaded skills

Status: accepted (2027-01-02, issue #617). [ADR 0093](0093-agents-write-skills.md) later let agents
write skills.

## Context

The skill library ([ADR 0020](0020-per-owner-skill-library.md)) held only SkillX releases. Owners
have skills of their own as folders, `.zip` and `.skill` files, and want to see what is in a skill
and take it back out.

## Decision

1. **Uploads are a second kind of library skill**, served to the uploader only at
   `skill://uploaded/<name>/SKILL.md`. The publisher name `uploaded` is reserved. Management uses
   the library's routes and rules: `mcp:manage`, no `mcp:invoke` for changes, audited, the same
   `SKILL_LIBRARY_ENABLED` switch. No MCP tool is added, and an agent cannot upload.
2. **One request is one zip.** Every folder holding `SKILL.md` is a skill (the outermost wins).
   The console zips folders in the browser. A `.skill` file is the same zip under another name.
3. **The archive is untrusted** ([`upload-archive.ts`](../../packages/core/src/skills/upload-archive.ts)):
   plain stored or deflated files only, the `agentkit.skill-tree/v1` name rules, no links,
   encryption or zip64, and limits counted on the bytes actually inflated. Nothing uploaded is
   executed. The console shows a file as plain text or a raster image, and a download is a
   sandboxed attachment.
4. **Bytes live in the database**, one row per file, so self-hosted instances need no extra
   storage. The limits that follow from this are in
   [`uploaded-skills.ts`](../../packages/core/src/skills/uploaded-skills.ts).
5. **The uploader's bytes are kept as sent.** Where hosts would refuse a `SKILL.md` (a name like
   `ak:cook`, nested `metadata`), only the served copy gets a normalised header
   ([`upload-package.ts`](../../packages/core/src/skills/upload-package.ts)).
6. **Replacing a skill with other content is asked for by name** (`replace`), never implicit.
7. **Installed SkillX releases get the same details, viewer and download**, limited to the files
   SkillX serves for reading: declared scripts and executables stay unread. Paid kit skills are not
   viewable or downloadable here.

## Consequences

- Uploaded text is not scanned. It reaches only its owner's sessions, and their Swarm runs when a
  run chooses that skill, where the run terms name it and the credential search applies.
- The database holds up to 100 MiB per owner. Moving bytes to object storage is the next step if
  that becomes the limit.

## Rejected alternatives

- **An upload tool over MCP:** an agent could widen its own instructions.
- **Object storage only:** the library would stop working on instances without a bucket.
