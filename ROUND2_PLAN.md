# Round 2: diagnosis and proposed remediation scope

Status, 29 November 2026: **approved by the owner on 29 November 2026 at 00:08 UTC, all six
items (section 6). The items are committed on `main`: item 1 `6aab12c`, item 5 `25bcc7c`, item 2
`0837760`, item 3 `7bfbc5a`, item 4 `7e6d6e9` with `1af6ad4`, item 6 `781b38c`. They are under
review before the freeze. Nothing has been measured, the rig changes are not on `main`, and
there is no `engine-freeze-2` tag.** Sections 1 to 5 are the plan as it was approved, unchanged.

Evidence: the saved reports of acceptance round 1 (`tests/acceptance/round-1/`), read without
running anything. Counts below are from the first default run of each application unless a line
says otherwise. Five applications: Mailpit, Grocy, CTFd, Traccar, Planka.

## 1. What failed, by mechanism

Across the five applications 66 of 819 scenarios were reported as changed between identical
copies. Three mechanisms account for 62 of them and a fourth for the other 4. One further mechanism
caused every concealed fault, and one caused every preflight miss.

| # | Mechanism | Where it showed | Frequency |
|---|---|---|---|
| M1 | **A timestamp is recognised only in RFC 3339.** `2026-11-28 23:22:26` and epoch seconds are compared as plain strings: no "a moment apart" evidence, no proposal, a change | Grocy, CTFd | 43 of Grocy's 44 changed scenarios; 3 of CTFd's 5. **46 of 66** |
| M2 | **An identifier is recognised only under `id`, `_id` or `uuid`, in that spelling.** A list whose items are identified by `ID`, or that carry a generated `stock_id`, is not seen as a list of resources, so "this list's identifiers are generated per environment" is never established and each differing identifier is a change | Mailpit, Grocy | All 10 of Mailpit's `/messages` scenarios (180 differences), 9 of Grocy's (overlapping M1). **10 of 66** beyond M1 |
| M3 | **A request written with one environment's identifier.** Hand-written requests name a resource by the baseline's own identifier; the candidate has no such identifier and answers 404. Reported as a status change | Planka | **6 of 66** (6 of Planka's 11 scenarios) |
| M4 | **Values an installation computes from its own state**: a database path, memory in use, an issued token under a member not named as a secret. Stable in each environment, different between them, and indistinguishable from a regression from outside | Mailpit, CTFd, Grocy | **4 of 66** |
| M5 | **A `volatile` rule proposed for a whole answer.** A text body that varies per request (an HTML error page with a nonce, an iCalendar export) is a single string to the engine, so it qualified as "a scalar that varies" and a rule was proposed at `$`. A rule applies to its operation, so once accepted it also covered that operation's JSON answers, where "same type on both sides" is satisfied by any two objects | CTFd (3 operations), Grocy (1) | 4 proposals of 20. **Every concealed fault of the round: 4 of 116 after acceptance, 17 of 68 planted** |
| M6 | **Imported requests lose the fact that they carried credentials.** The importer rightly drops the credential, and with it the knowledge of which requests need one. The preflight then cannot tell a public route from a protected one, and one public route answering normally was enough for it to conclude nothing | Traccar, Planka | 4 of 4 wrong-credential runs on imported scenario sets. **Every H6 miss** |
| M7 | **A fault in a scenario that already reports a false change cannot be attributed.** Not a defect of its own: the consequence of M1 and M2 | Mailpit, Grocy | 25 of 47 faults there were masked. **Every S3 miss on those two** |
| M8 | **A resource whose identity is unresolved is not compared, so a fault inside it is inconclusive.** By design; the cost is detection | Planka | 14 of 24 faults inconclusive |
| M9 | **A read of one item is sent for a made-up identifier** when the item's address does not match its list's by the rule the engine uses (`/message/{ID}` against `/messages`), when the parameter is not an identifier at all (`/statistics/users/{column}`), or when nothing exists to read | Mailpit, CTFd, Grocy | Of valid read scenarios answered with an error: Mailpit 12 of 17, CTFd 20 of 74, Grocy 11 of 41 |
| M10 | **The rig stopped on the application's own rate limit** (Unleash, 429 on a rig request after the faults), and **7 of 30 fault draws per application had nothing to act on**, leaving the round at 116 injected faults of the required 150 | Rig | 1 application lost; H1 volume short |

Not a mechanism but a fact: accepting everything proposed changed almost nothing (S2). The
proposals that existed were for the minority of differences the engine could explain (clock
values in RFC 3339); the majority had no proposal because of M1 and M2.

## 2. Proposed remediation, bounded

Six items. Each is general, each has a regression test that reproduces the round 1 finding
from a small synthetic server, and none names an application.

### R1. Proposals may never cover a whole answer, an object, a list or a text body (M5)

- **Change.** A value rule (`volatile`, `secret`, `clock`, `recorded_time`) is proposed only for
  a scalar JSON value reached through at least one member name. Never `$`, never a value that
  is an object or a list on either side, never a body that is not JSON. A rules file containing
  such a rule is refused when loaded. When applied, a value rule settles nothing unless both
  values are scalars, whatever the file says.
- **Invariants instead of "any value".** `volatile` is replaced by a rule that keeps what the
  samples have in common: presence, JSON type, and format class (UUID, integer, hexadecimal of
  a length, timestamp, or free string with its length range). A value that leaves the class is a
  difference. The proposal states the class it observed and what it will still report.
- **A response that varies as a whole** (a page with a nonce) stays inconclusive with no
  proposal, and says so.
- **Effect.** False positives: none. Detection: removes every concealment seen in round 1.
- **Risk.** Low. It only removes proposals and narrows what a rule accepts.
- **Tests.** For each rule kind: faults planted at its location (null, type change, removal,
  format change) and at every sibling are reported; a rule at `$`, on an object, on a list and
  on a text body is refused at load and never proposed; the round 1 case (an operation that
  answers JSON for valid input and a varying page for invalid input).
- **Fallback if it fails H1 in round 2:** format-preserving rules are removed from the beta;
  varying values stay inconclusive.

### R2. Timestamps in the formats APIs actually use (M1)

- **Change.** Recognise, as timestamps, `YYYY-MM-DD HH:MM:SS` with or without fraction and
  zone, RFC 2822 dates, and integers or digit strings that are epoch seconds or milliseconds
  within a plausible range **in a member whose name says it is a time**. Recognition changes
  only what is *said* about a difference: two such values a moment apart become unsettled with
  a `clock` proposal instead of a change. Nothing becomes equal without an accepted rule, and
  the rule keeps the invariant: same format on both sides, no further apart than its allowance.
- **Effect.** False positives: removes 46 of 66 changed scenarios (they become inconclusive
  with a proposal, then settled by accepted rules). Detection: unmasks the faults in those
  scenarios (M7).
- **Risk.** Medium. Epoch detection by member name is a heuristic; it is confined to proposing,
  and a proposal for an integer that is not a time would be visible in review. Tested against
  counters, prices and identifiers that must not be proposed.
- **Tests.** Each format: a moment apart → unsettled with a proposal; accepted → equal and
  counted; five minutes apart, a changed format, a missing value → changes; numbers that are
  not times are never proposed.

### R3. Which member identifies a resource (M2)

- **Change.** The identifier of a list's items is found case-insensitively (`ID`, `Id`, `id`)
  and by the configured names. A list whose identifiers have nothing in common between the two
  sides is then established as generated per environment, as it already is for lower-case
  `id`: unpaired resources are inconclusive, not changed, and a natural key is proposed when a
  member qualifies. For a *second* identifier-named member on the same resource that differs
  on every item (`stock_id`, `MessageID`), the difference is unsettled and a rule is proposed
  that keeps identity relationships: present on both sides, same format class, and consistent
  (the same baseline value always meets the same candidate value throughout the run).
- **Effect.** False positives: removes the remaining 10 of 66. Detection: converts masked
  faults into inconclusive until a key is declared, and into detected afterwards.
- **Risk.** Medium. The consistency rule is new comparison logic; it is applied only when
  approved, and it is tested against swapped and fresh identifiers.
- **Tests.** A list keyed by `ID`; a swapped reference, a fresh identifier and a missing
  resource are each still reported with the key declared and the rule accepted.
- **Fallback:** the consistency rule is removed; such members stay unsettled.

### R4. A request that names one environment's resource (M3)

- **Change.** When a request's address contains an identifier that the discovery reads saw only
  in the baseline's lists, the engine no longer sends the baseline's identifier to the
  candidate and calls the 404 a change. With a declared or accepted key it sends each
  environment its own identifier for the paired resource. Without one the scenario is
  inconclusive (`identity_unresolved`), names the identifier, and proposes the key.
- **Effect.** False positives: removes 6 of 66. Coverage: those scenarios reach the success
  path once a key is accepted.
- **Risk.** Medium. It rewrites a request the user wrote, only for the candidate, only with an
  established pair, and reports that it did.
- **Tests.** The Planka shape in small: hand-written item reads with the baseline's
  identifiers; inconclusive before the key, compared after; a resource that genuinely does not
  exist in the candidate is still a change.

### R5. Credentials for imported requests (M6)

- **Change.** The importer records, per request, that it carried a credential (an
  `Authorization` header, a cookie, a key in a header or the query), without keeping the value.
  The preflight asks those operations first. Its answer has three values instead of two:
  **rejected** (stop), **accepted** (a request known to need credentials succeeded) and
  **not established** (only operations open to everyone answered). "Not established" is
  reported as a warning with the reason; it is never shown as a successful check. With
  credentials configured, a 401 from most probes of an environment is a rejection even when a
  public route answers. A mostly open API used without credentials is still not stopped.
- **Effect.** H6: stops the four runs it missed. Risk of false stops is covered by the
  existing mixed-API tests plus new ones.
- **Risk.** Low to medium. An API where most operations need a second kind of credential would
  be stopped; the message says how to switch the check off.
- **Tests.** Imported requests with and without credentials, public routes first in the file,
  wrong credentials on one side and on both, the three outcomes, six requests at most.

### R6. Reading an item that exists, where the description allows it (M9)

- **Change.** Match an item address to its list by the parameter and the list's identifier
  member as well as by address shape, so `/message/{ID}` is served from `/messages`. Where a
  list is empty in both environments, the item read is reported as "nothing exists to read"
  (inconclusive), not as an unexpected error. Parameters that are not identifiers are left
  alone; they need an `enum` or an `example` in the description, and the report says which.
- **Effect.** Coverage only. It does not affect any hard criterion.
- **Risk.** Low. Read-only requests, existing mechanism.
- **Bounded:** two-parameter addresses and required query parameters are **out of scope**.

### Rig, not engine (M10)

- Retries with back-off on 429 and on connection errors for the rig's own requests, a pause
  between blocks, and an application's rate limit raised at start where it is configurable.
- Fault draws continue until 30 have been applied per application (and 10 aimed at
  identifiers and times), up to a fixed cap, so the 150 and 50 minimums are met by drawing
  more, never by counting less.
- Reserve targets are written and verified before the round starts, so a lost application can
  be replaced on the same engine revision.
- The six applications are chosen so that at least four have pairs the rig can judge (H3 rested
  on 3 pairs in round 1).
- Criteria, thresholds, fault kinds and denominators are unchanged.

## 3. Out of scope for round 2

- **M4, values an installation computes for itself.** No evidence distinguishes them from a
  regression, so no proposal is made. They remain reported as changes, to be ignored by a rule
  the user writes. Documented as a limitation; S1 counts a changed scenario under a documented
  limitation separately, as the criterion already allows.
- **M8.** Resources whose identity is unresolved stay uncompared. Detection there needs a key.
- Stateful workflow construction, two-parameter addresses, pagination.
- Any change to what is automatic. Only the environment's own address remains automatic.

## 4. What round 2 can and cannot be expected to show

Stated before the work, so that it cannot be adjusted afterwards.

- **H1 and H6** have identified single causes with direct fixes. If either fails again, the
  capability responsible is switched off for the beta (format-preserving rules; the preflight
  falls back to "not established" rather than a verdict).
- **S1** (at most 2% changed before any rule) is likely to be met only where M4 is absent.
- **S2** (no change after accepting the proposals) depends on R2 and R3 producing proposals for
  what is now unexplained. It will not be met on an application dominated by M4.
- **S3** (90% detected) will improve where false changes disappear. Where identifiers are
  generated per environment it depends on keys being proposed and accepted; faults inside
  resources that stay unpaired remain inconclusive and count against it.
- **S4** will remain a documented limitation on applications whose item addresses need more
  than R6.

If round 2 fails soft criteria only, the stopping condition applies: the beta scope is narrowed
to what was verified (for example: environments that share identifiers, or that declare keys;
descriptions served by the API), documented, and the release configuration is verified again
against every hard criterion.

## 5. Order of work, once approved

R1 (hard criterion), R5 (hard criterion), R2, R3, R4, R6, then the rig. Each with its test
first. Then the internal examples, the exposed applications as regression checks, a rehearsal
of the rig on exposed applications, the freeze, and the round.

## 6. The owner's approval and its requirements

The owner's message of 29 November 2026, 00:08 UTC, reproduced whole and unedited. It is the
specification the six items are reviewed against. Its section numbers are the message's own and
follow the item numbers used in the commits, not the order of work in section 5.

> # Round 2 — Final engine quality authorization
>
> Approve all six items in ROUND2_PLAN.md.
>
> This is the final bounded engine remediation phase before formal acceptance round 2. Do not expand its scope without a demonstrated correctness or security requirement.
>
> ## 1. Normalization safety
>
> Approve prohibiting generated rules over entire responses, objects, collections and text bodies.
>
> Enforce this in both the proposal generator and configuration loader.
>
> Preserving presence, type and format alone does not establish semantic equivalence. A changed value can remain a meaningful regression despite satisfying all three.
>
> Every proposed rule must identify:
>
> - The exact operation and response path.
> - The evidence supporting the proposal.
> - Which differences would be disregarded.
> - Which invariants remain enforced.
> - Which meaningful changes the rule could potentially conceal.
>
> Reject rules that are excessively broad or unsupported by the available evidence.
>
> Do not automatically accept any proposed rule.
>
> If volatile normalization cannot pass the adversarial acceptance criteria, disable it for the beta.
>
> ## 2. Timestamp recognition
>
> Approve RFC 3339, common date-time formats and epoch timestamps.
>
> For numeric epochs, use conservative field-name hints, plausible ranges and unambiguous units. Do not interpret arbitrary integers as timestamps.
>
> Recognition is for reporting and rule proposals only.
>
> Never automatically normalize a timestamp based on its name, format or apparent proximity to another timestamp.
>
> Where appropriate, use repeated observations to distinguish execution-time variability from persistent business timestamps.
>
> Preserve meaningful temporal relationships and report uncertainty.
>
> ## 3. Resource identity
>
> Approve case-insensitive recognition of identifier member names.
>
> Preserve the actual case-sensitive semantics of JSON properties. If multiple properties conflict under case-insensitive recognition, report ambiguity.
>
> Additional generated identifiers may be mapped only when supported by established resource correspondence and consistent relationships.
>
> Do not establish identity solely through matching object contents, identifier naming conventions or inferred natural keys.
>
> Enforce one-to-one mappings and detect conflicting evidence.
>
> ## 4. Request rewriting
>
> Approve candidate request rewriting when an explicit or verified resource correspondence exists.
>
> This is necessary to execute logically equivalent workflows against independently initialized environments.
>
> Requirements:
>
> - Preserve the original scenario definition.
> - Resolve identifiers independently for each environment.
> - Rewrite only the specific request parameter associated with the established resource identity.
> - Never perform arbitrary string replacement across requests.
> - Show the original and resolved requests in the report.
> - Treat ambiguous or missing correspondence as inconclusive.
> - Verify that incorrect relationships and identifier substitutions remain detectable.
>
> Rewriting must not modify credentials, destination authorization or unrelated request values.
>
> ## 5. Credential preflight
>
> Approve preserving authentication metadata from imported requests and the three-outcome preflight.
>
> A public operation succeeding does not establish that credentials are valid.
>
> Distinguish rejected credentials, established credential acceptance and credential validity not established.
>
> Preserve the six-request maximum.
>
> Do not count an unestablished credential check as a successful authentication verification.
>
> Ensure credentials remain redacted throughout discovery, execution and reporting.
>
> ## 6. List-to-item discovery
>
> Keep this item within round 2.
>
> Meaningful successful-path coverage is commercially important and directly affects our onboarding experience.
>
> Only establish list-to-item relationships where operation structure, parameter semantics and identifier evidence support them.
>
> Do not invent resource identifiers or infer arbitrary relationships.
>
> Empty collections must be reported as unavailable test prerequisites, not successful item-read coverage.
>
> Keep pagination, multi-parameter resource addresses and broader workflow-generation changes outside this phase.
>
> ## 7. Evaluation
>
> Preserve the previously agreed acceptance thresholds and denominators.
>
> Prepare six fresh applications and reserve targets before starting the evaluation.
>
> Meet the minimum injected-fault count. Handle rate limits and infrastructure failures without modifying the comparison engine or silently dropping difficult cases.
>
> Freeze and tag the engine before formal evaluation.
>
> Preserve all first-pass evidence.
>
> Report default results and results after approved rules separately.
>
> In addition to the existing hard and soft criteria, explicitly report:
>
> - How many rules were proposed.
> - How many meaningful regressions remained masked or inconclusive.
> - How much successful-path coverage was gained.
> - How much manual configuration was required.
> - Which capabilities would need disabling if acceptance fails.
>
> ## 8. Stopping condition
>
> Round 2 is the final formal R&D round.
>
> If nonessential automatic capabilities fail, disable them and narrow the beta scope.
>
> Verify that the resulting release configuration satisfies the hard correctness and security criteria.
>
> Do not initiate another open-ended optimization cycle.
>
> Parity does not need to automatically understand every API before launch. It needs to be trustworthy, useful and transparent within its supported capabilities.
>
> Continue executor verification and other independent production-readiness work in parallel.
>
> Preserve the existing design and commercial model.

Where the implementation knowingly differs from the text of section 2:

- **Item 1.** R1 says `volatile` "is replaced by a rule that keeps" presence, JSON type and
  format class. As committed (`6aab12c`), the kinds `volatile`, `secret` and `recorded_time` are
  off unless the configuration names them under `experimental_rules`, because a fault at such a
  rule's own location cannot be seen (`crates/parity-engine/tests/rules.rs`,
  `a_rule_is_on_by_default_only_if_a_fault_at_its_own_location_is_still_seen`). This applies
  R1's own fallback before the round instead of after it, and the owner's "If volatile
  normalization cannot pass the adversarial acceptance criteria, disable it for the beta." The
  previous session decided it and reported it to the owner only in its last message
  (29 November, 00:31 UTC). No answer from the owner is on record.
- **Item 3.** R3 says the rule for a second identifier "is applied only when approved". As
  committed (`7bfbc5a`), no rule is proposed: a second identifier seen with the same counterpart
  in two requests is paired without approval (evidence `derived`). The owner's section 3 above
  allows a mapping "only when supported by established resource correspondence and consistent
  relationships", and section 3 of this plan lists "Any change to what is automatic" as out of
  scope. Whether the committed code meets both is under review, and not settled.
- Other differences between this plan's text and the code are review findings, and whether they
  were intended is not established. They are recorded in `agents/STATE.md` and in
  `RESEARCH_LEDGER.md` (entry E-open), not here.
