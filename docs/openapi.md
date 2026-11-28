---
title: OpenAPI generation
description: How Parity turns an OpenAPI 3 document into single-request scenarios — what is generated for each variation kind, how the set is bounded and seeded, and what it cannot cover.
section: Scenarios
order: 3
---

# OpenAPI generation

Given an OpenAPI 3.x or Swagger 2.0 document, Parity builds one valid request for every operation and then varies it one aspect at a time. Each variation is a separate scenario with a stable id. Where a request refers to a resource, the scenario [creates it first](#reaching-the-success-path).

```yaml
sources:
  - openapi: ./openapi.yaml
```

Or without a configuration file:

```bash
parity compare --baseline http://localhost:8080 --candidate http://localhost:8081 --openapi openapi.yaml
```

Generation is rule-based. The result is a **bounded, reproducible sample** of the input space: it says nothing about inputs it did not try, and it is not a measure of coverage.

## What a scenario looks like

```bash
parity validate --list --filter "POST /orders*"
```

```text
  openapi:POST /orders#valid  POST /orders · valid request
  openapi:POST /orders#valid:random-1  POST /orders · valid request, seeded sample 1
  openapi:POST /orders#missing_required:body.customer_id  POST /orders · `customer_id` omitted
  openapi:POST /orders#missing_required:body.items  POST /orders · `items` omitted
  openapi:POST /orders#missing_required:body.items[0].quantity  POST /orders · `items[0].quantity` omitted
  …
```

The id is `openapi:<METHOD> <path template>#<variation>`. It does not change when other operations are added or when the seed changes, so reviews and history can refer to it. Each scenario is tagged with the operation's OpenAPI `tags` and with its variation kind, so `--tag missing_required` runs only those.

## The valid request

For each operation Parity resolves `$ref`s, merges `allOf`, and takes the first alternative of `oneOf` / `anyOf`. It then builds a value for every required parameter and for the JSON request body:

1. an `example` (on the parameter, the media type or the schema), the first of `examples`, or a `default`, if present;
2. otherwise a `const` or the first `enum` value;
3. otherwise a value built from the type: `"string"`, a number inside `minimum` / `maximum`, and format-specific strings for `date-time`, `date`, `email`, `uuid`, `uri`, `hostname`, `ipv4`, `ipv6` and `byte`.

Only `application/json`-like request bodies are generated. Cookie parameters and the `Authorization`, `Content-Type` and `Accept` header parameters are skipped; authentication comes from the [environment's `auth`](./configuration.md#auth).

Up to three kinds of valid scenario are produced:

| Id suffix | Request |
|---|---|
| `#valid` | Required parameters only, examples preferred. |
| `#valid:all_parameters` | Every optional parameter included (only when the operation has optional parameters). |
| `#valid:random-N` | Seeded random choices: random enum members, random strings, optional parameters included by coin flip. `generation.random_valid` of these per operation (default 1). Random values replace examples, so these requests are often rejected by a real API; they are treated as edge cases, not as requests that are expected to succeed. |

## Where the requests are sent

A description's paths are relative to the address it says the API is served at. With

```yaml
servers:
  - url: /api/v2
paths:
  /projects: …
```

the request is `GET {environment url}/api/v2/projects`. Parity takes the path of the **first** `servers` entry (an absolute URL contributes only its path; `{variables}` take their defaults), and Swagger 2's `basePath`. Each run that adds a base path says so:

```text
  openapi.json: requests are sent under `/api/v2`, the base path the description declares.
```

If an environment URL already ends with that path (`http://localhost:3456/api/v2`), nothing is added. If your environments serve the API somewhere else than the description says, say where:

```yaml
sources:
  - openapi: ./openapi.json
    base_path: /gateway/tasks     # or "" to send the paths exactly as written
```

A wrong address is usually obvious as a wall of 404s. It is not obvious on a server that also hosts a web application, which answers any address it does not know with its front page and a 200: two identical pages, on both sides. So when an operation the description says returns JSON is answered by **both** environments with `text/html`, the scenario is **inconclusive** (`not_the_operation`), not unchanged, and the run carries a warning with the count.

## Reaching the success path

A request for `GET /orders/{id}` only compares real behaviour if the order exists. A description rarely says which identifiers exist, so generation creates what a request refers to:

| The description has | So the scenario |
|---|---|
| `POST /orders` and `GET /orders/{id}` | creates an order first (setup, not compared), then reads **that** order |
| `POST /orders/{id}/discount` and `GET /orders/{id}` | creates an order, applies the discount, then **reads the order back** — so a write that is acknowledged but not stored is found |
| a body member named `customer_id` and `POST /customers` | creates a customer first and uses its identifier |
| `POST /customers` and `GET /customers/{id}` | reads the customer back after creating it |
| `DELETE /customers/{id}` | deletes what the setup created, afterwards |

The identifiers each environment issues are paired, so they are not reported as differences. Members that are unique by convention (`email`, `username`, `slug`) get a value that differs per scenario and is the same in both environments.

### Reading an item that already exists

Where nothing can create the resource — the description has no `POST`, or generation is limited to reads with `generation.methods: [GET]` — a read of one item uses a resource that is already there. When the description has `GET /products` and `GET /products/{sku}` (or `GET /products/{sku}/reviews`), the list is read once while [identity is established](./identity.md#where-the-evidence-comes-from), and the item request is sent for the first product that is in **both** environments, each under its own identifier. This applies to read-only requests whose address has exactly one parameter; nothing that writes is ever pointed at existing data this way. If the list is empty, or no resource is found in both, the documented example is sent as before.

The inference uses only the shape of the paths and the names of the members. Where that does not say how a resource comes to exist, and there is no list to take one from, nothing is guessed and the request is sent with the documented example. It is a way to exercise more operations with a successful response; it is not a claim that every dependency of an API has been understood, and it does not replace a [workflow](./workflows.md) for a business flow.

Chained scenarios make mutating requests, so they need [authorisation](./security.md#the-mutation-guard) on non-local environments. Switch chaining off for one operation with `x-parity-chain: false`, or everywhere with [`generation.chain: false`](./configuration.md#generation).

## Variations

Each variation changes exactly one thing in the valid request. Body variations go `generation.max_depth` levels into nested objects (default 4) and into the first element of arrays.

| Kind | What is sent | Applies to |
|---|---|---|
| `missing_required` | The request without one required member or parameter | Required body members; required query and header parameters |
| `null` | `null` in place of the value | Body members |
| `numeric_boundary` | The `minimum`, one step below it, the `maximum`, one step above it. Without a bound: `0`, `-1`, and `2147483648` | Integers and numbers |
| `invalid_enum` | A value outside the enum (`__parity_invalid_enum__`) | Members and parameters with `enum` |
| `empty` | `""`, `[]` or `{}`; and an empty object as the whole body | Strings without an enum, arrays, objects |
| `string_length` | A string exactly at `minLength`, one below it, exactly at `maxLength`, one above it | Strings with length bounds |
| `invalid_type` | A string where a number, boolean or object is expected; a number where a string is expected; an object where an array is expected | Everything |

The step for numeric boundaries is `1` for integers and `0.01` for numbers; exclusive bounds are honoured.

Query, path and header parameters get the same variations with two exceptions: values with no faithful URL encoding (`null`, arrays, objects) are not sent, and a path parameter is never omitted or emptied, because the request would address a different route.

Whether a variation *should* succeed is not Parity's concern. It sends the same request to both versions and compares what comes back. A request that both versions reject with the same 422 is unchanged; one that the baseline rejects and the candidate accepts is a difference — that is how the Shop API's loosened validation is found:

```text
  ✗ POST /orders · `items[0].quantity` below its minimum (0)  openapi · 1ms
      ~ Status changed from 422 Unprocessable Content to 201 Created.
```

Choose kinds with `generation.variations`, and methods with `generation.methods`:

```yaml
generation:
  seed: 42
  variations: [valid, missing_required, numeric_boundary]
  methods: [GET, HEAD]
```

## Bounding

Variation counts grow quickly with schema size, so generation is bounded twice.

**Per operation** (`max_per_operation`, default 40): valid requests are kept first; the remaining slots are filled by taking one variation from each kind in turn, so no kind crowds out the others. Within a kind, the order is a seeded shuffle.

**Overall** (`max_scenarios`, default 500): when the total exceeds the bound, scenarios are taken from every operation in turn, so no endpoint is starved by a larger one.

Which variations survive a cut depends only on the document and the seed.

## Seeding and reproducibility

Every random choice — random valid requests, the shuffle that decides which variations survive — is derived from `generation.seed` and the operation it belongs to. There is no other source of randomness.

- The same document, configuration and seed generate the same scenarios with the same ids and the same request bodies, on any machine.
- Changing the seed changes the random samples and, when bounds apply, which variations are kept. `--seed <N>` overrides the configuration for one run.
- Adding an operation to the document does not change the scenarios generated for other operations (unless the overall bound is reached).

The seed is printed in the run header and stored in the report as `run.seed`.

## Skipping operations

Mark an operation in the document:

```yaml
paths:
  /internal/metrics:
    get:
      x-parity-skip: true
      responses:
        "200": { description: OK }
```

or filter in `parity.yaml`, which leaves the document untouched:

```yaml
sources:
  - openapi: ./openapi.yaml
    include: ["* /orders*", "GET /products*"]
    exclude: ["DELETE *"]
```

## Limits

- **Only simple state is inferred.** Creating what a request refers to and reading back after a write are generated (see [reaching the success path](#reaching-the-success-path)). Behaviour that depends on a particular sequence — idempotency, state transitions, anything spanning several business steps — is out of reach. Use [workflows](./workflows.md) for that.
- **Path parameters with nothing to create them need examples.** When the description has no operation that creates the resource, `GET /products/{sku}` is sent with the documented example, or a placeholder such as `string`, and both versions may answer 404. That is reported as [matched only on an error response](./reports.md#what-unchanged-means). Add an `example` that exists in both environments:

  ```yaml
  parameters:
    - name: orderId
      in: path
      required: true
      schema: { type: string }
      example: ord_demo
  ```

- **References to other files.** A `$ref` to a file beside the document (`./schemas/order.yaml#/Order`) is followed, up to 64 files of 4 MiB each. A reference to a URL, to an absolute path, to a file outside the document's directory, or to something that does not exist is an error that names the reference; nothing is substituted for it.
- **A header or query parameter your environment configures is never generated.** If the description declares `X-API-Key` as a parameter and the environment sets it under `auth` or `headers`, the configured value is sent.
- **Mutating requests are sent.** POST, PUT, PATCH and DELETE scenarios really do create and delete things. Parity only sends them to local addresses unless you [authorise mutations](./security.md#the-mutation-guard).
- **Generated identifiers are not correlated.** A response containing a server-generated ID will differ between the two versions. Ignore the field for the source (`compare: { ignore: [$.id] }`) or use a workflow.
- **Swagger 2.0 is converted, not natively read.** Body parameters, `definitions`, shared parameters and `basePath` are understood; form uploads (`formData`) and security definitions are not.
- **No claim of coverage.** Parity does not measure which code paths or what share of the input space the scenarios reach, and an unchanged result is not a proof that two versions are equivalent.
