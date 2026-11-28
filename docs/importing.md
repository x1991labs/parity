---
title: Importing requests
description: Start from requests that already work — a browser recording, cURL commands, a Postman collection or an API description — with or without an OpenAPI document.
section: Scenarios
order: 2
---

# Importing requests

An API description is one way to get scenarios. It is not required. A request somebody has actually sent is known to work, which a generated request is not, so recordings and copied commands are often the faster route to a comparison that means something.

| You have | Do this | You get |
|---|---|---|
| A running API that publishes its description | `parity init` | The description, found and saved, and scenarios generated from it |
| An OpenAPI 3 or Swagger 2 file | `parity import openapi.yaml`, or `--openapi` | Generated scenarios. See [OpenAPI generation](./openapi.md) |
| A recording from a browser or proxy (HAR) | `parity import session.har`, or `--har` | Requests, and workflows where requests depend on each other |
| cURL commands | `parity import calls.sh`, or `--curl` | One request per command |
| A Postman collection | `parity import collection.json`, or `--postman` | One request per item. See [Postman import](./workflows.md#postman-import) |
| Nothing | Write [requests or workflows](./workflows.md) by hand | Exactly what you wrote |

`parity import` recognises the file by its content and writes ordinary Parity files under `tests/parity/`. They are yours to read, edit, review and commit; nothing is kept in a private format. The same sources can be named in `parity.yaml` (`har:`, `curl:`) or on the command line, in which case nothing is written:

```bash
parity compare --baseline http://localhost:8080 --candidate http://localhost:8081 --curl calls.sh
```

## Finding the description

`parity init` looks for a description on disk first. If there is none, it asks the baseline at the addresses frameworks conventionally use — `/openapi.json`, `/swagger.json`, `/v3/api-docs` and some thirty more, ending with the root address, where servers whose whole surface is generated describe themselves — with plain GET requests, and saves the first answer that really is an OpenAPI or Swagger document:

```text
  + ./openapi.json
  + ./parity.yaml

  Found the Swagger 2 description at http://localhost:8080/swagger.json (8 operations).
```

Pass `--no-discover` to skip this.

### A description is not the whole API

Discovery finds a description; it does not tell you that the description is complete or current, and `init` says so every time it saves one. Two cases are called out specifically.

**The description depends on who asks.** Many products list only public operations to an anonymous caller. When a description read without credentials declares that the API uses authentication, `init` says that a signed-in caller may be shown more, and how to find out:

```text
  Found the OpenAPI description at http://localhost:8055/server/specs/oas (10 operations).
  This API uses authentication, and its description was read without credentials. It lists 10 operations; a signed-in caller may be shown more. To find out: parity init --bearer-env NAME --force (or --header-env HEADER=NAME).
```

Name the environment variable that holds the credential, and `init` asks both ways and keeps the fuller answer:

```bash
API_TOKEN=… parity init --baseline http://localhost:8055 --candidate http://localhost:8056 --bearer-env API_TOKEN --force
```

```text
  Found the OpenAPI description at http://localhost:8055/server/specs/oas (43 operations).
  Without credentials the server lists 10 operations; with them, 43 operations. The fuller description was saved.
```

The configuration it writes refers to the variable (`bearer: ${API_TOKEN}`) for both environments. The value is read from the environment, sent only to the server you named, and never written to a file. `--header-env X-API-Key=API_KEY` does the same for a credential carried in another header.

**The server asks for credentials.** When no description is found and a conventional address answered 401 or 403, `init` reports that instead of saying the server publishes none.

## A recording (HAR)

Use the application while the browser's network panel is recording, then export the session as a HAR file (in Chrome and Firefox: right-click the request list, *Save all as HAR*).

```bash
parity import session.har
```

- Only API calls are kept: requests that sent or received JSON, or that change something. Pages, scripts and images are left out.
- A recording usually touches several hosts. Requests to the baseline's host are imported; without a configuration, the host called most. Choose with `--host`.
- The same call recorded twice becomes one scenario.

### Recorded identifiers

A recording contains the identifiers of one environment at one moment: the order created at 10:42 was `ord_7f3a91`. Replaying that identifier against two other environments compares two "not found" answers.

So where a recorded response returns an identifier (`id`, `uuid`, or a member ending in `_id` or `Id`) and a later request uses it — in the path, the query or the body — the requests become one **workflow**: the creating request first, with the identifier extracted, and every request that uses it afterwards, in recorded order.

```yaml
workflows:
  - name: POST /orders and what follows
    steps:
      - request: { method: POST, path: /orders, body: { sku: BOOK-1 } }
        extract: { id_1: $.id }
      - request: { method: POST, path: "/orders/{{id_1}}/discount", body: { code: TEN } }
      - request: { method: GET, path: "/orders/{{id_1}}" }
```

Each environment then works with the identifier it issued itself. A request that names a resource the recording did not create keeps the recorded identifier; the import says how many there are, because they only compare real behaviour if that resource exists in both environments.

## cURL

One command per request, as copied from a terminal, from documentation, or with a browser's *Copy as cURL*. Lines may be continued with `\`.

```bash
curl -X POST https://api.example.test/v1/orders \
  -H "Content-Type: application/json" \
  --data-raw '{"customer_id": "cus_1"}'
```

`-X`, `-H`, `-d` and its variants, `--json`, `-G`, `--url` and `-I` are understood. The host is not kept: every request is sent to the baseline and the candidate you configure.

## Credentials are never imported

`Authorization`, cookies, `-u`, API-key and token headers are dropped, and the import says which. Scenario files are meant to be committed; credentials belong in each environment's [`auth`](./configuration.md#auth), read from the process environment:

```yaml
environments:
  baseline:
    url: http://localhost:8080
    auth: { header: { name: X-API-Key, value: "${API_KEY}" } }
```

Headers a client adds on its own (`User-Agent`, `Accept`, `Origin`, `sec-*`) are dropped as well. Other headers are kept.

## What an import does not give you

- **Coverage.** A recording covers what was clicked. Nothing is known about the endpoints that were not used.
- **Negative cases.** Recordings are of things that worked. Generation from a description is what produces invalid inputs.
- **A guarantee that requests still make sense.** If the API needs data that only existed in the recorded environment, the requests fail equally in both versions. Parity reports those as [matched only on an error response](./reports.md#what-unchanged-means), not as a pass.
