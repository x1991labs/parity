# Research basis for adaptive API workflow inference

The two papers support complementary parts of the prototype. The proposed benchmark
measures their transfer to Parity's task of exercising and comparing the same business
workflow across two installations.

## LlamaRestTest

Kim, Sinha and Orso fine-tuned two Llama3-8B helpers. LlamaREST-IPD generates predicates
relating input parameters, and LlamaREST-EX suggests realistic domain values. The system
feeds descriptions and server responses into those helpers and uses ARAT-RL to choose
requests. That distinguishes the value of language-model inference from the value of
response-driven scheduling.

The full-precision model generated semantically valid values at 72.44% on seven services,
versus 68.82% for RESTGPT and 22.94% for the base model. The fine-tuned dependency model
recovered 12 of 17 annotated dependencies on three services, versus nine and two. The
8-bit setup had the highest end-to-end average coverage among the configurations they
tested. The 2-bit dependency model recovered one of 17 rules. Their ablation supports
testing response feedback as a separate factor. These figures measure parameter handling
and coverage, so the benchmark needs its own tests of resource correspondence and
regression verdicts. [LlamaRestTest, §§3–4](https://arxiv.org/html/2501.08598v2)

## APIPilot

Nguyen and colleagues propose typed links from producer response fields to consumer
parameters, starting with structural candidates and semantic inference. They execute
the candidates, keep observed values with provenance, and traverse the resulting graph
to choose bounded workflows. Responses can refine later candidates and their inputs.
Section III distinguishes execution evidence from proof of a business relationship.
An accepted request or progress past a prerequisite validates the link only in the
observed context.

On 16 services the authors report 92.3% average operation coverage, where one 2xx
response suffices to cover an operation. They report 771 successful workflows of 875
generated, or 88.1%, and 58.6% average line and method coverage on the instrumented
services. The LLM-based comparisons used GPT-4.1-mini and five repetitions. Different
tools generated different numbers of requests. The work was released as a preprint
under review and reports generalization limits for weak or inconsistent specifications.
[APIPilot, §§III–V](https://arxiv.org/html/2608.17546v2)

## Evidence needed for Parity

- Score a binding by its source operation, response field, target slot, resource and
  parent scope. The oracle should recognize alternative correct sources. A schema-valid
  input and a 2xx response establish different facts from a matching business subject.
- Keep baseline-only feedback distinct from inference. Give the same synthetic catalog
  and output schema to static and adaptive planners. Give the adaptive planner bounded
  baseline observations with aliases and statuses. Freeze its plan before the
  candidate is observed. Resolve each installation's values independently in Rust.
- Evaluate semantic inference and adaptation independently. Compare static and
  adaptive planning with and without model proposals against the same deterministic
  compiler, fixture snapshots, hard caps and verdict engine. Report exact binding
  precision and recall, successful-path coverage, planted-regression detection,
  inconclusive outcomes, requests, measured tokens and elapsed time. Segregate fixture
  families before calibration so that renamed variants cannot leak holdout structure.
- Include collisions where distinct resources share public identifiers, valid
  alternatives after a failed prerequisite, and GET reads with state effects.
  A deliberate abstention is correct when the observable evidence cannot distinguish
  two resource relationships. Count an unproven pairing separately from successful reach.
