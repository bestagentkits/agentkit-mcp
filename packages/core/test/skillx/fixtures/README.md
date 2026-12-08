# SkillX conformance fixtures

Byte-exact copies of the vendored SkillX fixtures in `bestagentkits/agentkit`
`docs/conformance/skillx/` (copied at commit `70d59e782b13f9d91f059cf9b943a2beaa13d786`). Never edit
them here; the nested `biome.json` keeps the formatter away. To update, copy them again and re-run the
tests: a changed hash is a contract change.

| File | Origin | sha256 |
|---|---|---|
| `release-manifest-v1.json` | SkillX `packages/contracts/src/fixtures/` | `7872efc3da007f311c49df28cc42b3fc93e65196e94baa5114f86bed09125918` |
| `release-manifest-v2.json` | SkillX `packages/contracts/src/fixtures/` | `ab70849b4f0e807652590fd854d20267ac76aefe8f7f4be509f290890720d259` |
| `release-status-v1.json` | SkillX `packages/contracts/src/fixtures/` | `fcfd706df6870a43c4426e745edaadb9da59143b278af9dcf5a20afce0f92902` |
| `http-status-fixtures.json` | AgentKit-authored status mapping (illustrative bodies) | `dbb6a44fc4c52d219dba908bfd1b7b50e9db21b888ff17336358daadf45b178f` |

The test key in these files is derived from a public seed and is never trusted outside tests.
