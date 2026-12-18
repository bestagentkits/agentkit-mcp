# Contributing

The product philosophy, ship-fast policy and issue workflow are in [AGENTS.md](AGENTS.md).

1. Find or open an issue and claim it as the [issue workflow](AGENTS.md#issue-workflow-labels)
   describes. `in progress`, `in review` or `done` means someone owns it.
2. Branch from `dev` and open the pull request against `dev`, using the pull request template.
3. Title the pull request as a [Conventional Commit](https://www.conventionalcommits.org/)
   (`feat(skills): ...`, `fix(auth): ...`). Squash-merge titles drive versions and release notes.
4. Run `pnpm lint`, `pnpm test:changed` (or the full `pnpm typecheck && pnpm test`) before pushing.
5. Never commit secrets, private repository details or commercial skill content. Test data is
   synthetic.

Promotion: `dev` releases beta builds; `dev` is promoted to `main` for stable releases after the full
suite passes on the exact commit.
