# Held-out application exploration

29 November 2026 UTC. The pilot is frozen at `eb4c41f`, the study code at
`9f8c722`, and the executing Parity binary at source revision `b0c329e`.
The [preregistration](PREREGISTRATION.md) fixes the case manifest, budgets,
comparison controls and decision criteria. The [README](README.md) gives the
binary hashes and commands.

## Results

The structure-first hybrid failed the preregistered joint criterion. It used
89.0% fewer metered tokens and 87.8% less wall time than adaptive model planning.
It proved 2/9 workflows against 6/9 for the adaptive model, a 44.4 percentage
point gap. The threshold was five points. Static model planning proved the same
six workflows as the adaptive arm.

| Approach | Paired HTTP stages / 33 | Proved workflows / 9 | Qualified detections / 9 | Calls | Input + output tokens | Wall time | Rust time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Existing deterministic generator | 12 | 0 | 0 | 0 | 0 | 13.07 s | 1.073 s |
| LLM-assisted static | 31 | 6 | 4 | 18 | 228,452 | 115.20 s | 0.846 s |
| LLM-assisted adaptive | 31 | 6 | 4 | 18 | 229,175 | 121.19 s | 0.885 s |
| Structural feedback | 24 | 2 | 2 | 0 | 0 | 7.63 s | 0.377 s |
| Structure-first targeted escalation | 20 | 2 | 2 | 2 | 25,115 | 14.78 s | 0.242 s |

All 45 cells returned measurements. Each of the two model arms detected 4/6
controls on applications whose references had two clean comparator runs.
Structural and hybrid each detected 2/6. Every control at a verified readback
produced the exact requested Rust diff. Two clean comparison failures per model
arm still excluded the Memos detections from the qualified count. The
deterministic arm had three clean comparison failures without workflow proof.
Three deliberate wrong bindings reached every expected HTTP status. The
independent witness rejected all three. PocketBase and etcd each had two
equally wrong sides and Rust returned exit zero on both negative controls.

| App | Deterministic | Static | Adaptive | Structural | Hybrid |
| --- | ---: | ---: | ---: | ---: | ---: |
| Memos | 0 | 2 | 2 | 0 | 0 |
| PocketBase | 0 | 2 | 2 | 1 | 2 |
| etcd | 0 | 2 | 2 | 1 | 0 |

The app table counts proved workflows per three descriptions. No arm proved a
workflow in a misleading-description cell. Both model arms generated the same
normalized workflow in every corresponding first and second proposal. In Memos,
the adaptive arm repeated a rejected bare-ID parent binding after receiving
the HTTP 400. In PocketBase and etcd, both model arms received successful
statuses with the wrong equipment or transaction outcome. Only the independent
witness distinguished those responses. The measured feedback supplied status
and output aliases, with no signal for the business postcondition.

The hybrid called the model twice. It recovered the sparse PocketBase workflow
with one selection. The model abstained on the other call. The target-first
planner stopped at etcd's parameterless readback and omitted the state-changing
prerequisites. In two Memos cells it read the original memo and omitted reply
creation. Each returned HTTP 200 and left the hybrid without a binding
escalation signal. The title-based structural arm reached the
supplied etcd transaction through catalog order.

Both hybrid and adaptive proved PocketBase's supplied and sparse cells. Across
that two-cell subset, hybrid used 75.4% fewer metered tokens, 77.4% less wall
time and 16.3% less Rust time. Across all cells it ran 16 application pairs
with the comparator against 36 for adaptive, including probes and replays.
The larger overall Rust-time reduction reflects this difference in work.
Token totals include cached input. The invoices were outside the experiment.

Post-hoc binding diagnostics found paired HTTP success on a known wrong binding
in four static probes, four adaptive probes, three structural probes and three
hybrid probes. Every identified binding failed workflow proof. This diagnostic
tracks declared model or structural bindings. The stock generator did not record
proposals in this format. All three distinct successful or diagnostic recipes
were compiled and replayed on fresh native copies. Fourteen offline tests passed.

The live evidence, analysis, and independently replayed recipes are in
[`results`](results/). The study supports
targeted selection as a bounded recovery operation for an ambiguous slot.
For complete workflow discovery, the strongest gap was explicit evidence of
required state transitions and the intended readback subject.

## Native application tasks

| Application | Intended workflow | Challenge |
| --- | --- | --- |
| Memos 26.11.3 | Create a memo, add a reply, and read the reply | One route creates both kinds of resource. The relationship uses a full resource name. The final read accepts its last segment. The parent can also return HTTP 200. |
| PocketBase v0.39.9 | Find active equipment, request a checkout, complete it, and read the expanded relation | The alternative equipment ID also produces a technically valid checkout. The fixture's unpublished transition rule requires the requested state and an approved status change. |
| etcd v3.6.16 | Store a reservation, obtain the modification revision, conditionally fulfill it, and read the result | The transaction envelope has tagged read and write alternatives. A stale revision can produce HTTP 200 with a false transaction predicate and no state change. |

The study varied descriptions within the same task and app. Sparse variants
replace one input and one output description with generic text. Misleading
variants swap the first two output descriptions in catalog order. The route
and wire shape stay fixed. The apps ran with synthetic data in disposable
instances. Their reference workflows reached the exact Rust overlay difference
on every application. Memos differed between the clean copies at generated
names, so it could earn workflow proof and raw exact-difference credit only.

## Scope of the inference

There are three application clusters and one task per cluster. The nine cells
share fixtures and wire contracts within each cluster. They are a descriptive
comparison of these policies on fixed application slices. The app releases are
new to this Parity study. The model's prior exposure to them is unknown. The
reserved round-two set stayed untouched.

The common catalog supplies operation IDs and adapter-owned wire templates.
The model can choose order and bindings within the fixture scope. For example,
the etcd adapter supplies the transaction's tagged alternatives. The experiment
measures planning over that shape. The existing Rust generator consumed a
projected OpenAPI slice. Its etcd projection carries the transaction example
but lacks a typed parameter for the nested revision. Its coverage is conditional
on that projection.

The hybrid receives the fixed target operation and uses a different structural
dependency search from the structural-feedback arm. The language-model arms
infer a target from the catalog. The timing includes the planned stopping policy
and all replays. Escalation's marginal contribution is observable on a cell
where the initial structural probe fails and a bounded binding selection
subsequently proves the workflow.

The overlay changes a final readback field. This studies reachable, precise
comparison changes. Container execution, full-application discovery, upstream
regression detection rates, monetary inference cost and general onboarding
effort were outside the measured scope.
