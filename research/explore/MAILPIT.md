# Native Mailpit EX-1 and state-drift results

29 November 2026, 15:57 UTC. Mailpit was exposed in acceptance round 1. The Docker registry
returned the same OCI index bytes for the frozen image and the `v1.34.0` tag. This check used
the official Darwin arm64 executable for that release. Both native copies served the exact
Swagger bytes saved from round 1.

## EX-1

Both copies were seeded with the six original fixture messages. The previous engine, `781b38c`,
and the EX-1 probe ran the historical GET-only configuration. The probe used 20 repeats and
the binding ladder. The base binary's checksum matches the original EX-1 record.

| Measure | Before | After |
|---|---:|---:|
| Verified reads of the 11 nominated Mailpit reads | 0/11 | 4/11 |
| Verified reads whose bindings used a producer other than the message list | 0/11 | 0/11 |
| Unread messages in baseline, of six messages | 6/6 | 1/6 |
| Unread messages in candidate, of six messages | 6/6 | 5/6 |

The prior engine left six unread on both sides. The probe reached four new reads through
the message list. Its reading schedule also marked five messages read on the baseline and
one on the candidate. The fixture records show that restricting HTTP methods to GET is
insufficient to preserve equivalent application state during this form of exploration.
The four new reads establish reach. Comparing equivalent state requires preventing or
restoring the read side effects. Grocy and CTFd account for the other 14 original
nominations, which remain unmeasured.

## State reset and drift

Each 20-run block started with a fresh pair and six unread messages on either side. The
workflow listed the mailbox, fetched one message by each environment's own identifier and
listed the mailbox again. The documented message GET marks the selected message read.
Both blocks disabled preflight and replay to keep the observations tied to those three steps.
The reset block used the engine's `state.reset` to call Mailpit's documented
`PUT /api/v1/messages` with a nonempty `IDs` array and `Read: false`. Rendered IDs came from
the appropriate environment's variables. Parity reported `prepared` with HTTP 200 on both
sides for all 20 resets. The equivalent handwritten reset configuration is three lines:

```yaml
state:
  reset:
    - request: { method: PUT, path: /api/v1/messages, body: { IDs: ["{{message_id}}"], Read: false } }
```

| Block | Qualified observations | Unread before the scenario on both sides | Unread after, both sides | Raw Parity verdict |
|---|---:|---|---|---|
| Parity reset before every run | 20/20 | 6 on all 20 runs | 5 on all 20 runs | `inconclusive:identity_unresolved`, exit 4, 20/20 |
| No reset | 20/20 | 6 on run 1, 5 on runs 2–20 | 5 on all 20 runs | `inconclusive:identity_unresolved`, exit 4, 20/20 |

Qualification checked the complete listing body against a snapshot of the same installation.
It also required a 200 response from that installation's own message URL. The reset restores
the measured mailbox state for this workflow. Without resetting, the first read changes the
starting state for the remaining 19 runs. The raw scenario outcome stayed inconclusive
throughout. The result concerns one targeted workflow on the native app and supplies a
regression check for the amended evaluation protocol.

## Reproduction

Use the tagged Darwin arm64 binary and the round 1 Swagger. The runner checks their hashes and
the hash of the preserved `781b38c` comparison binary. Use an EX-1 binary built from
`research/ex1-provenance-recovery` at `510c693`, or the preserved binary whose hash is in
`results/mailpit-native-2026-11-29.json`. Run from `research/explore`:

```sh
node mailpit-native.mjs ex1      "$MAILPIT_BIN" "$PREVIOUS_PARITY" "$EX1_BIN" "$MAILPIT_SWAGGER"
node mailpit-native.mjs reset    "$MAILPIT_BIN" "$PREVIOUS_PARITY" "$EX1_BIN" "$MAILPIT_SWAGGER"
node mailpit-native.mjs no-reset "$MAILPIT_BIN" "$PREVIOUS_PARITY" "$EX1_BIN" "$MAILPIT_SWAGGER"
```

Each invocation creates fresh databases under `/private/tmp`, verifies loopback listeners
by PID, disables Mailpit's version check and uses only the documented local API. It prints
the directory where it keeps the ledgers, reports, and snapshots. The committed summary
preserves the measured counts and every drift run's qualification and verdict. The runner
used for the measurements supplied the same four file paths from its scratch directory.

[Official release](https://github.com/axllent/mailpit/releases/tag/v1.34.0),
[release asset hashes](https://api.github.com/repos/axllent/mailpit/releases/tags/v1.34.0),
[tagged Swagger](https://github.com/axllent/mailpit/blob/v1.34.0/server/ui/api/v1/swagger.json),
[tagged runtime flags](https://github.com/axllent/mailpit/blob/v1.34.0/cmd/root.go).
