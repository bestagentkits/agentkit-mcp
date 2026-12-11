# `subscriptions/v1` conformance fixtures

Authored here: this repository owns the `subscriptions/v1` contract
([ADR 0027](../../../adr/0027-subscriptions-v1-and-quota-storage.md)). Other implementations, such as
the `ak` collector in `bestagentkits/agentkit`, copy these files byte for byte and run them as
vectors; the nested `biome.json` keeps the formatter away so the bytes stay stable.

`snapshots.json` holds the limits, the consumer and merge rules, documents every implementation
must accept (`valid`), documents it must refuse with `expectedCode` at `expectedPath` (`invalid`,
one violation each), and `merge` cases whose `expected` view it must reproduce exactly. Every value
is synthetic.

The gateway runs them in
[`snapshot-fixtures.test.ts`](../../../../packages/core/test/subscriptions/snapshot-fixtures.test.ts).
A change to a fixture is a contract change: record its new sha256 below and tell the consumers.

| File             | sha256                                                             |
| ---------------- | ------------------------------------------------------------------ |
| `snapshots.json` | `0d431cfc1ccd96cf91fe31862eaf885976ce0f998782880ee01aa932dcb32332` |
