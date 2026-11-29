# Initial pilot results

29 November 2026. The experiment code checkpoint is `48819e2`. The unchanged engine
source is `b0c329e`. Both model arms used `gpt-6.2-sol` at low reasoning effort through
an existing ChatGPT login. The measured Rust binary SHA-256 is
`e3fdb1ba6195ca75d939f8f820d9cd2e24f3368bd2d49af616d8ad111d0a0d55`.

| Approach | Discovery coverage | Replay coverage | Complete workflows | Regressions detected | Accepted wrong bindings | Wall time |
|---|---:|---:|---:|---:|---:|---:|
| Existing deterministic generator | 6/24 | 6/24 | 0/6 | 0/6 | 0 | 0.093 s |
| Static model | 20/24 | 16/24 | 4/6 | 4/6 | 0 | 70.564 s |
| Adaptive model | 24/24 | 24/24 | 6/6 | 6/6 | 0 | 68.711 s |
| Structural planner with feedback | 24/24 | 24/24 | 6/6 | 6/6 | 0 | 0.198 s |

Each model arm made 12 calls. Static used 152,251 input tokens, including 21,248 cached,
and 1,540 output tokens. Adaptive used 152,713 input tokens, including 42,496 cached,
and 1,550 output tokens. The provider's counts include system context. The experiment
records usage and elapsed time. The run used the existing subscription, so it provides
no separate dollar charge. Rust time across each arm was 59–81 ms. No arm needed a
manual configuration edit after the shared synthetic catalogs were authored.

The initial model proposals matched in all six static/adaptive pairs. The static planner
kept its preferred reference in the two cases where that field was absent. The adaptive
planner used observed output names to revise those plans. All selected adaptive recipes,
including their verified dependency graphs and hashes, also matched those selected by
the structural planner. Results establish a benefit from feedback on this manifest.
They provide no evidence of an advantage from the model over the structural feedback
control.

The deterministic engine reached no planted fault because it never completed a
mutation-and-readback chain. All six of its clean runs reported a difference on the
per-installation identifiers. The other arms reported no changes on the clean replays
they reached. Static left two faults unexercised. Both feedback arms reached and detected
all six. These denominators are independent of the product acceptance rounds.

A separate control reached the wrong project with successful HTTP statuses. The Rust
verifier observed four wrong bindings across the two copies and refused to freeze the
workflow. An approved billing workflow reproduced all three dependency edges, caught
the planted change, and refused both unauthorized execution and a tampered recipe.
The model projection excluded the synthetic credential and instruction canaries.

Offline replay of the captured proposals reproduced all 24 case/arm measurement
records, including compiled hashes and clean/fault outcomes. This verifies deterministic
replay. Model sampling repeatability, generalization beyond four-step chains, and
cross-state reuse of application knowledge remain unmeasured.

[Raw pilot observations and inference usage](results/pilot-2026-11-29.json)
