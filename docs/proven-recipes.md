# Learn and replay a verified workflow

## From a recorded journey

Export one normal successful session as a single-origin HAR with JSON response bodies and synthetic fixture inputs. The recording may contain create, read, update and nested business operations. The CLI reads credentials from the project configuration. Supply a baseline with mutation permission and your application's usual fixture reset.

```sh
parity recipe inspect --recording journey.har
parity recipe learn --recording journey.har --recipe journey.recipe.json
# Restore the baseline and start an independent candidate from the same fixture.
parity recipe compare --recipe journey.recipe.json --json
```

Inspection is offline. It lists the proposed writes, their binding sources and the fields to check. Learning contacts the baseline, issues the authorized operations and checks separate item reads. It can add a missing pre-transition read when the recording supplies both the address and a proposed starting state. Each replay leaves its fixture records available for inspection. A mismatch identifies the step and JSON pointer. The report displays safe comparable scalar values where available and records how each created subject was established.

If a service accepts a supplied key, the engine can select an unused address for its fixture. The receipt records whether a client key was added. To exercise native allocation on a service that issues unpredictable identifiers, supply a complete item inventory contract with `--context inventory.json` when learning. The data owner must establish that the declared request reads all items in the same resource collection. Use `completion` for pagination or truncation indicators. A nonterminal page, duplicate identity or inconsistent membership prevents verification. A read-only RPC may use POST when explicitly declared. The context uses the configured environment origin and credentials.

```json
{
  "complete_item_views": [{
    "collection_path": "/orders/create",
    "request": {
      "method": "GET",
      "path": "/orders",
      "query": [["limit", "100"]]
    },
    "items_pointer": "/orders",
    "identity_pointer": "/id",
    "completion": [{"pointer": "/next", "equals": null}]
  }]
}
```

You can also capture one complete read-only inventory request after the original demonstration and pass it directly. The recording must include the newly created subject. Parity matches the identity and a separate business field, derives the request and JSON pointers locally, and verifies membership during learning and replay. By supplying the capture you declare that the request enumerates the entire target collection. For a paginated endpoint, name the native terminal markers shown by the capture.

```sh
parity recipe learn --recording journey.har --complete-inventory complete-list.har \
  --page-end /next --recipe journey.recipe.json
```

For a multi-resource workflow, a native collection export with declared references or a table export with foreign keys can serve as context. References bind only to independently read parents on the same side. Conditional writes can use a prior item ETag or a corroborated opaque version. The recipe must observe rejection of invalid and stale values and verify retained state.

A local application expert or model may propose additional observable fields. Supply `--hypotheses nominations.json` at learning time. Steps refer to the original HAR, starting at one. For example, `{"observations":[{"step":4,"fields":["/shippingCredit"]}]}` asks the learner to check a derived value on the fourth exchange. Each proposed field needs a before and after observation, with neutral repeat reads confirming stability. Existing verified fields remain part of the contract. Replay requires no inference. The supported recipe format for recordings is version 2. The CLI also verifies exact-vacancy receipts from the preceding version. Early preview recipes that lack evidence of creation require fresh baseline learning.

## From a PocketBase schema and business goal


The experimental `parity recipe` command takes a collection export and a small business goal. It derives a sequence of reads and writes, exercises it on a disposable baseline and saves the recipe after verifying the result. Commit that file alongside your project and replay it against restored baseline and candidate copies in CI.

For an equipment checkout, the goal in `goal.json` identifies the collection, desired state and equipment.

```json
{
  "collection": "parity_checkouts",
  "to": "checked_out",
  "related": { "code": "STUDIO-7", "active": true }
}
```

Supply a PocketBase collection export containing the checkout and equipment collections. The selector should use synthetic fixture data you can keep in version control. The recipe records those values. Credentials belong in the environment configuration and can differ per side. For example, this `parity.yaml` authorizes writes on two disposable copies.

```yaml
version: 1
environments:
  baseline:
    url: http://127.0.0.1:8090
    allow_mutations: true
  candidate:
    url: http://127.0.0.1:8091
    allow_mutations: true
```

```sh
parity recipe learn --schema collections.json --goal goal.json --recipe checkout.recipe.json
```

Learning reads the related collection, verifies the selected item, creates one test checkout and reads it before and after the transition. The initial and final reads must identify the checkout created by the command and corroborate the selected equipment through its expanded relation. The saved file includes the planned operations, initial and final evidence, comparison contract, reset requirements, source digests and recipe version. Learning can use a baseline-only configuration.

Restore the baseline from its fixture and start an independent candidate from equivalent fixture data. Both must allow the test identity to read the related items, create and update the subject, and read back the expanded relation. The related records may have different primary keys on each side.

```sh
parity recipe compare --recipe checkout.recipe.json
# To save a local CI artifact with both sides’ evidence
parity recipe compare --recipe checkout.recipe.json --json > checkout.report.json
```

These are alternative invocations. Each replay uses fresh copies and leaves the test records for inspection. Both commands accept `--config PATH`. Exit 0 means the specified transition and its observed conditions agreed. Exit 1 identifies a verified behavioural difference. Exit 2 indicates an infrastructure failure, 3 an invalid invocation or configuration, and 4 a failed precondition or insufficient evidence. A failed baseline proof withholds candidate workflow writes. Recorded recipes may make read-only candidate observations to check fixture isolation. An unexpected application status that prevents a readback leaves the business outcome inconclusive. The receipt retains the status and stage.

The planner currently supports one required single-valued relation and one required two-state select field on a PocketBase base collection. It supplies synthetic values for required text fields. It needs a unique related row on a complete visible page of at most 100 records. A date or autodate field in the schema adds a literal observation to the independent reads. Missing, inaccessible, mistyped or unequal date values leave their meaning unresolved. Reports retain fingerprints of observable date strings and mark redacted values. A recipe alone cannot establish a clock relationship, a duration or the business meaning of a date.

The customer supplies and restores disposable environments. The CLI uses the schema export and the two HTTP services. Only the evaluation judge reads SQLite. The online request sequence uses the existing Parity transport and per-environment credentials. The frozen recipe is a trusted project artifact. Its digest detects edits and the local engine restricts execution to its versioned operations.

The [evaluation protocol](../tests/recipe-slice/README.md) includes a self-contained native demonstration.
