# Shop API — the Parity example

A small, dependency-free HTTP API in one file ([`server.mjs`](./server.mjs)) that runs as two
behaviours: a **baseline** and a **candidate** with deliberately seeded differences. It exists
so you can watch Parity find regressions you already know are there.

This is demonstration software with in-memory state. Do not deploy it.

## Run it

```bash
# in this directory; needs Node.js 22 or newer and nothing else
node server.mjs --variant baseline  --port 8080 &
node server.mjs --variant candidate --port 8081 &

parity validate     # 89 scenarios from three sources
parity compare      # exits 1: behaviour changed
parity report --open
```

## What is seeded

Every difference can be switched on individually with `--flags a,b`. `--variant candidate`
enables all of them.

| Flag | What changes | Found by |
|---|---|---|
| `price_as_string` | `GET /products/{sku}` returns `price` as a string | `openapi:GET /products/{sku}#valid` |
| `cancel_returns_200` | `DELETE /orders/{id}` returns 200 with a body instead of 204 | `workflow:order-cancel` |
| `omit_null_phone` | customers without a phone omit `phone` instead of returning `null` | `workflow:customer-profile` |
| `accept_zero_quantity` | `POST /orders` accepts quantity 0 | `openapi:POST /orders#numeric_boundary:body.items[0].quantity=below_minimum` |
| `float_tax` | invoice tax is no longer rounded to cents | `workflow:invoice` |
| `duplicate_payments` | `POST /payments` ignores `Idempotency-Key` and charges twice | `workflow:payment-idempotency` |
| `discount_not_persisted` | the discount endpoint answers identically but never saves the discount | `workflow:order-lifecycle` |
| `product_currency` | products gain a `currency` field — an *intentional* change | `openapi:GET /products#valid` |
| `random_ids` | identifiers are random instead of sequential — not a behavioural change | nothing, by design |

Two endpoints are nondeterministic in *both* variants (`GET /health`, `GET /recommendations`).
Parity re-runs the baseline, sees the same fields vary on their own, and reports those
scenarios as **inconclusive** rather than changed.

`discount_not_persisted` is the one to look at first. The request that applies the discount
returns exactly the same response from both versions; only the follow-up `GET /orders/{id}`
shows that the candidate lost the write. Matching responses do not prove matching state.

## Files

- [`parity.yaml`](./parity.yaml) — configuration
- [`openapi.yaml`](./openapi.yaml) — the source for generated scenarios
- [`tests/parity/`](./tests/parity) — stateful workflows
- [`tests/requests.yaml`](./tests/requests.yaml) — manually defined requests
- [`.github/workflows/parity.yml`](./.github/workflows/parity.yml) — the CI setup to copy (the action it uses is pre-release)

## Licence

The example is released under the MIT licence (see [`LICENSE`](./LICENSE)) so that it can be
copied freely. Parity itself is proprietary software and is not part of this directory.
