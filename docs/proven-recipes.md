# Learn and replay a PocketBase transition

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

These are alternative invocations. Each replay uses fresh copies and leaves the test records for inspection. Both commands accept `--config PATH`. Exit 0 means the specified transition and its observed conditions agreed. Exit 1 identifies a verified behavioural difference. Exit 2 indicates an infrastructure failure, 3 an invalid invocation or configuration, and 4 a failed precondition or insufficient evidence. A failed baseline proof stops candidate execution. An unexpected application status that prevents a readback leaves the business outcome inconclusive. The receipt retains the status and stage.

The planner currently supports one required single-valued relation and one required two-state select field on a PocketBase base collection. It supplies synthetic values for required text fields. It needs a unique related row on a complete visible page of at most 100 records. A date or autodate field in the schema adds a literal observation to the independent reads. Missing, inaccessible, mistyped or unequal date values leave their meaning unresolved. Reports retain fingerprints of observable date strings and mark redacted values. A recipe alone cannot establish a clock relationship, a duration or the business meaning of a date.

The customer supplies and restores disposable environments. The CLI uses the schema export and the two HTTP services. Only the evaluation judge reads SQLite. The online request sequence uses the existing Parity transport and per-environment credentials. The frozen recipe is a trusted project artifact. Its digest detects edits and the local engine restricts execution to its versioned operations.

The [evaluation protocol](../tests/recipe-slice/README.md) includes a self-contained native demonstration.
