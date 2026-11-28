# Evaluation report, 28 November 2026

What the comparison engine was measured to do on third-party applications, at which revision,
and what it does not do. Raw results are in `tests/heldout/`, one file per pass, unmodified.

**Read this first.**

- These are local containers of open-source applications, two identical copies each, with
  generic faults injected by a proxy. They are not customers' APIs.
- Seven applications in total have now been exposed to the engine's developers. **Results on an
  application after the engine was changed because of it are regression checks, not validation.**
  Each table says which is which.
- **No fresh, untouched evaluation of the current engine exists.** The only first-contact
  results are in §2, and they were measured on an earlier revision.
- The engine is frozen at `b664c42` for this report. It has known defects (§5), including one
  introduced during this work.

## 1. Revisions

| Revision | What changed in the engine | Evaluated in |
|---|---|---|
| `928f6d5` | Before this phase | First held-out set (Directus, PostgREST), 28 November, reported earlier |
| `923fe0f` | Resource identity; discovery at the root address and with credentials | §2: first contact with Mealie, Vikunja, Gotify, Meilisearch |
| `dad2fee` | Item reads use an existing resource; base path from the description; a web page is not a JSON answer; identity evidence kept out of uploads | §3, second pass. **Partly invalid:** the Docker disk filled during it |
| `b664c42` | One object alone no longer establishes that identifiers are per-environment | §4, final pass. **Frozen** |

The rig (`scripts/eval/`) changed between passes without touching the engine: a fault lost in
an existing false change is counted as "masked" rather than "concealed"; faults on item reads
are matched on the candidate's address; results carry the engine revision.

Fault outcomes: **detected** (some reliable scenario reported a change); **inconclusive** (not
reported as a change, and a scenario that made the request said it could not tell); **masked**
(only reported by a scenario that reports a change between identical copies anyway);
**concealed** (every scenario that made the request called it unchanged).

## 2. First contact: four applications nobody had tuned against (`923fe0f`)

File: `tests/heldout/heldout-2-first-pass-2026-11-28.json`. Ten identical comparisons and 24
fault draws each. This is the only table in this report that is independent evidence.

| | Mealie | Vikunja | Gotify | Meilisearch |
|---|---|---|---|---|
| Stack | Python, FastAPI | Go, Echo | Go, Gin | Rust, Actix |
| Description found, of reference operations | 285 of 285 | 214 found, **requests sent to the wrong address** | 42 of 42 | None exists |
| Commands · lines by hand | 2 · 3 | 2 · 3 | 2 · 2 | 3 · 12 |
| Scenarios | 500 | 500 | 324 | 10 |
| Operations answered successfully | 53 of 126 | **0 really** (reported: 74 of 74) | 16 of 42 | 8 of 10 |
| Inconclusive scenarios | 13 | 0 | 127 | 0 |
| Identical runs reporting a change | **10 of 10** | 0 of 10 | 0 of 10 | **10 of 10** |
| Faults detected, of injected | 18 of 21 | 0 of 0 | 4 of 4 | 14 of 19 |
| Faults concealed | 1 | n/a | 0 | **2**, plus 3 masked |
| Identity: pairs correct / wrong, of pairs the rig knows | 20 / 0 of 20 | n/a | n/a | 0 / 0 of 2 |
| Median run · peak memory | 7.5 s · 38 MB | 0.2 s · 36 MB | 14.1 s · 24 MB | under 0.1 s · 13 MB |

What first contact showed:

1. **Fabricated success (Vikunja).** The description says the API is under `/api/v2`. The engine
   ignored that, every request reached the web application's front page with a 200, and 487
   scenarios were reported as unchanged on success. Nothing about the API was compared.
2. **A concealed identifier regression (Meilisearch).** A fault that replaced the identifier of
   one document, and one that replaced a count named `id`, were reported as unchanged. The
   engine paired "same content, different identifier" in a single object, in environments
   where every other identifier was the same.
3. **A concealed timestamp (Mealie).** A creation time moved by three days on a paired resource
   was reported as unchanged. This is the timestamp rule working as designed, and the design
   is the problem.
4. **False changes on every run (Mealie, Meilisearch).** Mealie: two maintenance endpoints that
   report each installation's own storage figures. Meilisearch: task durations, and API keys
   and their identifiers derived per installation.
5. **Most of Gotify was not exercised.** 84 scenarios were rejected by both environments and 43
   failed in their setup. Only 3 of 16 routes had anything for a fault to act on.
6. **Identity pairing was right where it could be checked** (Mealie, 20 of 20, none wrong), and
   12 scenarios were left inconclusive rather than guessed.
7. Under half of the operations were answered successfully on every application.

## 3. Second pass (`dad2fee`): partly invalid

Files: `tests/heldout/heldout-2-second-pass-dad2fee-2026-11-28.json`,
`development-dad2fee-2026-11-28.json`.

The Docker disk reached 100% during this pass. PostgREST failed to start. Homebox, new in this
pass, rejected 114 of 125 scenarios; the final pass shows the same with disk space free, so
that is not explained by the disk (§5.6). Faults on item reads were miscounted as concealed by
the rig. **Nothing from this pass is used as a result**, except that it revealed the Directus
regression (§5.1).

## 4. Final pass on the frozen engine (`b664c42`)

Files: `tests/heldout/heldout-2-final-pass-b664c42-2026-11-28.json`,
`development-b664c42-2026-11-28.json`. The results record `5db35af`, the commit checked out,
which differs from `b664c42` only in the rig. Ten identical comparisons and 24 fault draws each.

**Every application here had been seen before. This is a regression check.**

| | Mealie | Gotify | Homebox | Directus | PostgREST | Vikunja | Meilisearch |
|---|---|---|---|---|---|---|---|
| Engine changed because of it | No | No | No | Yes | Yes | Yes | Yes |
| Description found, of reference | 285 of 285 | 42 of 42 | 97 of 97 | 126 of 126 | 11 of 11 | 214 of 214 | None exists |
| Commands · lines by hand | 2 · 3 | 2 · 2 | 2 · 3 | 2 · 1 | 2 · 0 | 2 · 3 | 3 · 12 |
| Operations answered successfully | 59 of 126 | 16 of 42 | 2 of 42 | **0 of 43** | 6 of 11 | 51 of 74 | 8 of 10 |
| Inconclusive scenarios | 43 of 500 | 127 of 324 | 114 of 125 | 0 of 392 | 0 of 134 | 10 of 500 | 0 of 10 |
| Identical runs reporting a change | **10 of 10** | 0 of 10 | 0 of 10 | 0 of 10 | 0 of 10 | **10 of 10** | **10 of 10** |
| Faults detected / inconclusive / masked / concealed, of injected | 18 / 1 / 0 / **1** of 20 | 4 / 0 / 0 / 0 of 4 | 3 / 0 / 0 / 0 of 3 | none injected | 10 / 0 / 0 / 0 of 10 | 16 / 0 / 2 / 0 of 18 | 16 / 0 / 3 / 0 of 19 |
| Median run · peak memory | 7.0 s · 40 MB | 13.0 s · 24 MB | 0.1 s · 20 MB | 1.0 s · 26 MB | 0.1 s · 16 MB | 0.3 s · 39 MB | under 0.1 s · 13 MB |

Across the seven: 67 of 74 injected faults detected, 1 inconclusive, 5 masked, 1 concealed.
That total mixes applications the engine was fixed against with ones it was not, covers only
routes that were reached, and must not be quoted as a detection rate.

Changes from first contact, as regression checks:

- Vikunja: requests now reach the API (51 of 74 operations, was none). It now reports a change
  on every identical run, at `/user/sessions`, whose identifiers are generated per sign-in.
  The earlier engine paired them on content; this one does not, by design.
- Meilisearch: the two concealed identifier faults are now detected. The false changes on
  `/tasks` and `/keys` remain, and three faults are masked by them.
- Mealie: the concealed timestamp remains. Inconclusive scenarios rose from 13 to 43, because
  item reads now reach real resources whose references cannot all be paired.

## 5. Known defects of the frozen engine

1. **Regression introduced in this phase: a server address without a scheme.** Directus
   publishes `servers: [{ url: "127.0.0.1:8055" }]`. The base-path code takes it for a path,
   every request goes to a wrong address, and nothing is reached: 0 of 43 operations, where
   revision `923fe0f` reached 23. The requests fail with 404, so nothing is reported as a
   success, but the comparison is empty. Not fixed, by instruction; first fix of the next phase.
2. **Automatic timestamp suppression conceals regressions** (Mealie, both passes). Release blocker.
3. **Automatic pairing on content, and on unique members such as `email`.** No wrong pair was
   observed (20 of 20 on Mealie), and one object alone no longer establishes a pair, but lists
   still do. It rests on resemblance, not verification. Release blocker.
4. **False changes on every run on three of seven applications**, from values each installation
   computes or generates for itself: storage figures, task durations, derived keys, session
   identifiers. The engine reports them as changes with no proposal for resolving them, and
   they mask real faults on the same routes (5 of 74).
5. **Rejected credentials produce a run full of inconclusive scenarios** instead of one message
   at the start: 84 on Gotify, 114 on Homebox.
6. **Homebox was not really evaluated.** 114 of 125 scenarios were rejected by both
   environments although the lookups made with the same credentials succeeded. Whether that is
   the rig's credential, the application's rules for particular routes, or the engine, **was
   not established.** Three faults were injected. It tells us almost nothing.
7. **Successful-path coverage is low**: between 2 of 42 and 51 of 74 operations. Generated
   scenarios that need a sequence, a second path parameter, or a precondition do not get one.
8. **Generated writes fail in setup** on an application as left by `parity init` (Gotify, 43).
9. Swagger 2 base paths are added even when the environment URL already ends with them.
10. Verdicts on Mealie's maintenance endpoints differ between identical runs (6 to 8 of 10).

## 6. What was not measured

- Any application with real traffic, real data volumes, pagination beyond a first page, or
  rate limits.
- Stateful business workflows on third-party applications. The faults are single-response
  defects; none needs a sequence to appear.
- Faults on routes that were never reached. Every detection figure is conditional on coverage.
- Identity accuracy beyond Mealie. Directus could not be judged at this revision (§5.1),
  Homebox had no pairs the rig could check, the rest share identifiers.
- Human onboarding. Protocol: `tests/heldout/ONBOARDING-STUDY.md`. Nobody has been timed.
- Assisted proposals with a real model, and their inference cost. No credentials.
- Memory and time beyond 500 scenarios against local targets.

## 7. What can be said

- On the routes it reached, the frozen engine detected most generic single-response faults, and
  the failures to detect are specific and understood: one design decision (timestamps) and
  masking by false changes.
- Both serious false assurances found at first contact (web pages counted as successes; a
  changed identifier explained away) were found by an untouched application within hours of
  adding it. That is the argument for the fresh evaluation in `ENGINE_QUALITY.md`, and it is
  also evidence that more such defects exist.
- The engine is **not ready for an unrestricted public release.** It does not meet the proposed
  hard criteria H1 (concealed faults), H4 (verdict stability) or H6 (rejected credentials), and
  H2 has not been measured.

## 8. Beyond the engine: what a public beta also needs

| Area | State |
|---|---|
| Installation on supported platforms without private repository access | Rehearsed on Linux, macOS (both architectures) and Windows runners with a throwaway key. Not possible for real: nothing is published, and publication waits on incorporation, the founder's signing key and the licence review |
| Sensitive data | No known leak. Identity evidence (emails, names, identifiers) is kept out of uploads below the `full` level and honours field redaction, by test. Not checked on a fresh set (H5) |
| Public documentation | Updated for identity, discovery and base paths. It describes the frozen engine, including the automatic rules the next phase removes |
| A complete onboarding journey in a fresh environment | Scripted only. No person has done it |
| Managed execution | Executor implemented and tested locally (107 tests, CI green). No control plane, no host, no gate passed. Not part of a first beta |
| Usage accounting and release gates | Built and tested locally (351 hosted tests). Nothing applied to a remote database, nothing deployed |
| Legal | Binary licence, terms and privacy policy drafted, unreviewed, blocked on incorporation |
