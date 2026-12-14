# `subscriptions/v1` conformance fixtures

Authored here: this repository owns the `subscriptions/v1` contract
([ADR 0027](../../../adr/0027-subscriptions-v1-and-quota-storage.md)). Other implementations, such as
the `ak` collector in `bestagentkits/agentkit`, copy these files byte for byte and run them as
vectors; the nested `biome.json` keeps the formatter away so the bytes stay stable.

`snapshots.json` holds the limits, the consumer and merge rules, documents every implementation
must accept (`valid`), documents it must refuse with `expectedCode` at `expectedPath` (`invalid`,
one violation each), raw `inputs` it must read the same way, and `merge` cases whose `expected` view
it must reproduce exactly. Every value is synthetic.

- An `inputs` vector is the text `input` (or the bytes `inputBase64`) followed by `padding` ASCII
  spaces (none when absent). It must parse to the `valid` document named by `equals`, or be refused
  with `expectedCode` at `expectedPath`. These pin the size limit, UTF-8 and byte order marks, a
  repeated member name (refused, even when spelled through an escape) and number spellings (judged by
  value: `6.048e5` is the integer `604800`; `1e400` is not a finite number).
- `accountKey` has one form: `akd1_` and the unpadded base64url of HMAC-SHA-256 over the provider's
  stable account id, 48 characters in all, with the last character canonical. A raw provider id, a UUID or a token never matches it. The fixtures' keys are
  deliberately low-entropy placeholders of that shape. A device collector keys it with its owner's
  identity salt from `GET /api/v1/subscriptions/devices/identity-salt`: HMAC-SHA-256 under the 32
  bytes the salt decodes to, over the UTF-8 of provider ‖ 0x00 ‖ provider account id, so every
  device of one owner reports one key per provider account
  ([ADR 0027](../../../adr/0027-subscriptions-v1-and-quota-storage.md#device-pairing-ingestion-and-refresh-76),
  item 7). Any other reporter keys it under a key it holds. The gateway never receives the raw
  account id. A consumer only checks the form; it never needs the key.
- In a `merge` case, the samples of one binding are listed oldest first and applied in order: `ok`
  and `unsupported` replace that binding's windows, `partial` replaces the pools it names, `unknown`
  and `error` keep the earlier windows, which age to stale.

The gateway runs them in
[`snapshot-fixtures.test.ts`](../../../../packages/core/test/subscriptions/snapshot-fixtures.test.ts).
A change to a fixture is a contract change: record its new sha256 below and tell the consumers.

| File             | sha256                                                             |
| ---------------- | ------------------------------------------------------------------ |
| `snapshots.json` | `056382c2120a12d6bcd1cba831f664294c6aa7f98c320ed3a1e21764f06db9bd` |
