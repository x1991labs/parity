# Legal review packet

**Engineer's notes for a lawyer and the owner. Not legal advice. Nothing here has been professionally reviewed.**

This is the single list of legal questions for Parity. It replaces the earlier twelve-question list about the binary licence.

## Documents under review

All three are drafts, marked "DRAFT — not reviewed by a lawyer — not in force" at the top, and none is published or linked from the product.

| Document | Covers |
|---|---|
| [`distribution/public/BINARY-LICENSE.md`](./public/BINARY-LICENSE.md) | The compiled Parity programs |
| [`legal/TERMS-OF-SERVICE.md`](../legal/TERMS-OF-SERVICE.md) | The hosted workspace and managed execution |
| [`legal/PRIVACY-POLICY.md`](../legal/PRIVACY-POLICY.md) | The websites, the hosted workspace and managed execution |
| [`distribution/public/LICENSE`](./public/LICENSE) | MIT, for the Action wrapper, installation scripts and standalone examples only |

Facts a reviewer needs: the product is pre-release (v0.1.0). No binary is published. The hosted workspace is built and not open for sign-up. Managed execution is specified and not built. Billing is in test mode; nobody is charged. The commercial model is in [`docs/reference/entitlements.md`](../docs/reference/entitlements.md).

## Status key

- **Decided** — the owner has decided. The source is quoted or dated.
- **Proposed** — a starting position exists (the owner's or the draft's) and awaits legal review.
- **Open** — no position. The draft has a bracketed gap.

## 0. What blocks publication

| # | Blocker | Status |
|---|---|---|
| X1 | **Incorporation of x1991 Labs, Inc.** The owner (28 November 2026): "The intended licensor is x1991 Labs, Inc., once incorporation is confirmed. Do not publish proprietary binaries under the founder's personal name merely to accelerate release." Until the company exists there is no licensor, no contracting party and no data controller to name. Every document has a bracketed gap for the legal name, state and address | **Decided**, and **not yet satisfied**. Blocks the binary release, the terms and the privacy policy |
| X2 | Legal review of the three drafts | Open |
| X3 | The liability cap (L3) | Open; the owner ruled out finalising a zero cap |
| X4 | The technical gate: `scripts/release/stage.mjs` refuses to mark a release publishable while the licence contains the word "DRAFT" | In place |

## 1. Licence and questions common to all three documents

| # | Question | Why it matters | Status | Draft says |
|---|---|---|---|---|
| L1 | **Who is the licensor and contracting party?** | A licence granted by a name that is not a legal person is granted by the individual behind it, with personal liability | **Decided**: x1991 Labs, Inc., once incorporated (X1). Open: exact legal name, state, address; whether copyright in code written before incorporation must be assigned to the company in writing | "x1991 Labs, Inc. — pending incorporation" in brackets |
| L2 | **Governing law and venue** | Decides which mandatory rules apply and whether a liability cap holds | **Proposed** (owner): "Delaware governing law is the proposed starting point, subject to appropriate legal review and mandatory protections in applicable jurisdictions." Open: venue; whether to name courts at all for consumers; arbitration (not proposed) | Delaware in brackets, with a sentence preserving mandatory local protections and local-court rights |
| L3 | **Liability cap** | See the options below | **Open.** Owner: "Do not finalize a zero-dollar liability cap" | Amount left as an explicit bracketed gap in the licence §9 and the terms §16 |
| L4 | **Consumers and businesses** | Disclaimers and caps that hold between businesses are often invalid against consumers. A developer downloading a free tool at home may be a consumer | **Open.** Owner: do not "assume that describing the software as professional-use-only resolves consumer protection obligations". The drafts therefore contain no professional-use-only clause and state that non-excludable rights are preserved | No reliance on professional use; statutory rights preserved in the warranty and liability sections |
| L5 | **Third-party notices.** The binary statically links about 155 Rust crates (MIT, Apache-2.0, BSD, ISC, Zlib, Unicode-3.0, and aws-lc with its OpenSSL-derived terms); no copyleft licence is among them | Distributing without their notices breaches those licences | **Proposed**: `THIRD-PARTY-NOTICES.txt` is generated per target by `scripts/release/third-party-notices.mjs` and placed in every archive; the script fails if a linked crate has no licence text. Open: confirmation that the file satisfies Apache-2.0 §4 and the aws-lc terms | Licence §3 |
| L6 | **Reverse engineering** and Directive 2009/24/EC (decompilation for interoperability cannot be excluded) | The clause must not claim more than the law allows | **Proposed**; wording unreviewed | Carve-out in licence §2 and terms §11 |
| L7 | **Export control and sanctions.** The binary contains cryptography (TLS) | US EAR and EU dual-use rules have mass-market exceptions; who publishes, from where, matters. Whether any classification or notification is needed has not been checked | **Open** | Bracketed placeholder in licence §11 and terms §20 |
| L8 | **Trade mark and third-party packaging.** May others say "uses Parity"? May package managers (Homebrew core, Nix, distributions) redistribute? | The redistribution ban forbids third-party packaging; that may or may not be wanted | **Open** | Redistribution forbidden; truthful statement of use allowed; clause bracketed |
| L9 | **Relationship between the licence and the paid service** | The licence pointed at terms that did not exist | **Proposed**: the terms and privacy policy are now drafted; the licence points to them and says it does not depend on a paid plan | Licence §5 |
| L10 | **Does the licence need to restrict use in CI?** The licence grants free use on "build and continuous-integration systems". The commercial model makes continuous CI *integration* a paid capability with a time-limited trial on Free | If "CI integration" means the hosted side (ingestion of CI runs, history, annotations), there is no conflict. If the owner intends unattended CI use of the binary itself to be paid, the licence grant must change and the rule "no invasive licence enforcement" must be revisited | **Open — owner's decision first, then legal.** The entitlement specification takes the first reading | Free CI use of the binary granted (unchanged) |
| L11 | **Telemetry and data.** The CLI sends nothing unless an upload is run | If that ever changes, a notice must come first | **Proposed**: now stated in the licence, with a commitment to give notice before any change | Licence §6 |
| L12 | **Which licence version applies to an already-downloaded binary** | Avoids disputes when terms change | **Proposed**: the version shipped inside the archive governs that release | Bracketed in licence §11 |
| L13 | **MIT scope.** MIT covers the Action wrapper, the installation scripts and the standalone examples, and nothing else | Nobody should be able to argue the binaries are MIT because they sit in the same release | **Decided** (owner): MIT only for those three; binaries under the separate proprietary licence; the main repository stays private. Open: confirmation that the carve-out wording in `LICENSE` and in the binary licence is sufficient | Explicit paragraph in both files |
| L14 | **Termination and cure period** in the licence | Automatic termination without cure can be harsh and, for consumers, unfair | **Open** | Bracketed in licence §10 |
| L15 | **Warranty disclaimer in all capitals / conspicuousness** under US state law (UCC 2-316) | A disclaimer that is not conspicuous may not hold | **Open**; the drafts use plain sentence case | Licence §8, terms §15 |

### L3 — the liability cap: options and the problem with each

The cap appears in two places with different facts: the binary is always free; the hosted service may be free or paid.

| Option | Problem |
|---|---|
| A. **Fees paid in the previous twelve months** | Zero for the binary and for every Free workspace. The owner has ruled out finalising a zero cap. In several jurisdictions a cap of nothing may be treated as an exclusion and struck down, leaving no cap at all |
| B. **A fixed amount** (for example US$50 or US$100) | Arbitrary. For a paying Team customer it can be less than they paid. Any fixed number needs a rationale and may still be void against consumers for some kinds of loss |
| C. **The greater of fees paid in twelve months and a fixed floor** | The usual compromise; solves the zero problem. The floor is still a number someone must choose and defend, and total exposure grows with the number of free users |
| D. **No monetary cap; exclude only indirect and consequential loss** | Uncapped direct liability for a pre-revenue company, for software that sends requests to customers' systems |
| E. **Different caps for the free binary and the paid service** (for example a fixed floor for the binary; option C for the service) | More text and two numbers to defend, but matches the facts |
| F. **Higher or separate cap for managed execution** (for example a multiple of usage fees) | Managed execution is where real damage can be done to a customer's environment. A cap tied to tiny per-second fees would be very low; a separate figure may be needed, and insurance becomes relevant |

Whatever is chosen, the drafts keep a carve-out for liability that cannot be limited by law. Questions for counsel: which option; the figure; whether a cap can be relied on at all against consumers in the EU, UK and Germany, where liability for intent and gross negligence, for injury, and (in Germany) for breach of essential obligations cannot be excluded in standard terms; and whether professional-liability or cyber insurance should be in place before managed execution is offered.

## 2. Terms of service

| # | Question | Why it matters | Status | Draft says |
|---|---|---|---|---|
| S1 | **Offer to consumers?** | Decides whether withdrawal rights, mandatory pre-contract information and unfair-terms rules apply (EU Consumer Rights Directive, UK Consumer Rights Act, others) | **Open** (see L4). The draft does not exclude consumers and does not rely on professional use | Terms §15 |
| S2 | **Minimum age** | COPPA and equivalents; capacity to contract | **Proposed**: 18 or age of majority | Terms §4, bracketed |
| S3 | **Price changes and notice period** | Unilateral price changes need notice and often a right to leave | **Proposed**: 30 days, never within a paid period | Terms §5 |
| S4 | **Changes to the terms** | Same | **Proposed**: 30 days for material changes; refund on exit open | Terms §18 |
| S5 | **Indemnity from the customer** for misuse of managed execution or unlawful uploads | Common between businesses; generally unenforceable or unfair against consumers | **Open**; proposed for business customers only | Terms §17, bracketed |
| S6 | **Suspension and termination for non-payment**; notice periods | Needs a defined process | **Open** | Terms §14 |
| S7 | **Export of data on termination** | Customers will ask; GDPR portability applies to some of it | **Open**. There is no export feature beyond the reports the customer already holds locally | Terms §14 |
| S8 | **Service levels** | None is offered pre-release. Paying customers will expect one eventually | **Proposed**: none during pre-release, stated plainly | Terms §3 |
| S9 | **Trial terms**: length, no card, what happens at the end | Automatic conversion to paid is regulated in several jurisdictions | **Proposed**: 14 days (the owner's earlier figure), no card, no automatic conversion. The trial is not built | Terms §5 |
| S10 | **Team price** | $19.99 per seat per month is proposed, not final | **Proposed** (owner) | Terms §5, marked proposed |
| S11 | **Electronic acceptance**: how terms are accepted at sign-up and how acceptance is recorded | Enforceability | **Open**. No acceptance step exists in the product | — |
| S12 | **Taxes**: sales tax, VAT on digital services, invoices | Obligations begin with the first sale in some places | **Open** | Terms §5, bracketed |

## 3. Usage billing for managed execution

Not built. Nothing is billed. These terms are drafted ahead of the feature so they can be reviewed first.

| # | Question | Why it matters | Status | Draft says |
|---|---|---|---|---|
| B1 | **Rate**: $0.00005 per runner-second ($0.18 per hour) | The owner's provisional reference rate, "to be benchmarked before finalising" | **Proposed** (owner); not final | Terms §7.2, bracketed |
| B2 | **What exactly is a billable second**: when metering starts and stops, rounding, minimum charge | The definition is the contract. Sub-cent amounts make rounding rules material | **Proposed** (draft): from runner start to runner finish for the run, including state preparation and teardown the configuration asks for; rounded up to a whole second per run; no minimum. Needs the owner's confirmation | Terms §7.1 |
| B3 | **No charge for queue time** | Required behaviour (owner) | **Decided** | Terms §7.3 |
| B4 | **Monthly consolidated invoicing**: in arrears, one invoice with the subscription; currency; very small invoices; payment-method failure | Required behaviour (owner). The mechanics (minimum invoice amount, carry-over of small balances) are not defined | **Decided** in principle; details **open** | Terms §7.7 |
| B5 | **No billing for infrastructure failures attributable to us; refunds** | Required behaviour (owner). "Attributable to us" needs a definition a customer can check: which failures, who decides, automatic or on request, time limit to claim | **Decided** in principle; definition **open**. Proposed: runner crash, control-plane fault or outage of our systems → not charged, automatically where detected; customer-side failures and the public network path are charged | Terms §7.3, §8 |
| B6 | **Refunds of subscription fees** | Statutory withdrawal rights for consumers; goodwill policy otherwise | **Open** | Terms §8, bracketed with options |
| B7 | **Hard spending limits** | Required behaviour (owner): customer-configurable, enforced by atomic reservation. Legal question: what we promise if metering overshoots the limit | **Decided** in principle. **Proposed**: we never charge usage above the limit. Open: whether a default limit applies to new workspaces | Terms §7.5 |
| B8 | **Promotional compute credits**: expiry, no cash value, non-transferable | Stored-value and gift-card rules can apply to credits that look like money in some jurisdictions | **Proposed**; needs review | Terms §7.8 |
| B9 | **Disputes and metering records** | Which record is authoritative, and for how long a charge can be disputed | **Proposed**: our metering records, 60 days | Terms §7.9 |
| B10 | **Cancelled runs and customer-side errors are charged** | Must be stated before the run, or it reads as a hidden charge | **Proposed** | Terms §7.4 |
| B11 | **Live billing** | Owner: no live billing until authorised | **Decided**: not live | Terms §5 |

## 4. Managed execution: acceptable use

| # | Question | Why it matters | Status | Draft says |
|---|---|---|---|---|
| M1 | **Only destinations the customer has verified it controls**; third-party APIs out of scope for the initial release | Sending requests to systems on a user's say-so is the main legal and abuse risk of the product (unauthorised-access statutes such as the US CFAA and the UK Computer Misuse Act) | **Decided** (owner) | Terms §6.1–6.2 |
| M2 | **Verification proves control, not authority.** A contractor can add a DNS record for a client's host without the client's legal department agreeing | We need the customer's confirmation of authority in addition to the technical check | **Proposed** | Terms §6.3 |
| M3 | **Scope and expiry of a verification** | Exact host and port, one workspace, re-checked and expiring. The periods are engineering proposals (see `docs/reference/entitlements.md`) | **Decided** in principle (owner: "defined ownership scope and expiry"); periods **proposed** | Terms §6.1 |
| M4 | **Our liability if a managed run damages a customer's environment** (for example a mutating scenario deletes data) | The largest realistic claim. Interacts with L3 option F | **Open** | Terms §6.4 puts responsibility for scenario effects on the customer; cap open |
| M5 | **Our position if we are used to attack a third party** despite the controls | Notice-and-takedown process, abuse contact, logs we keep to respond | **Open**. The specification includes a fixed User-Agent with a contact address and a run identifier on every request | Terms §6, last paragraph |
| M6 | **Credentials for customer environments**: duty of care, breach notification | We will hold secrets that open customers' systems | **Open**; to be covered in the data processing agreement and security terms | Terms §6.7; privacy policy §5 |
| M7 | **No load or security testing** through the service | Keeps the service inside "comparison"; protects hosts and our egress address reputation | **Proposed** | Terms §6.6 |

## 5. Privacy and data protection

| # | Question | Why it matters | Status | Draft says |
|---|---|---|---|---|
| P1 | **Roles under GDPR and UK GDPR.** Controller for account data; processor for customer content | Determines every other obligation. Uploaded reports can contain personal data if the customer's test environment does | **Proposed**; needs confirmation, in particular for audit records and run metadata (repository names, pull-request numbers), which sit between the two | Privacy policy §3 |
| P2 | **Data processing agreement** (GDPR Article 28), including sub-processor terms, security measures, breach notification, audits, deletion | Required wherever we are a processor for an EU or UK customer. **Not drafted** | **Open**. Needs drafting before the first EU or UK customer uploads anything | Terms §10; privacy policy §12 |
| P3 | **International transfers.** Data will be processed in the United States by us and by providers | Needs a mechanism for EEA, UK and Swiss data: Data Privacy Framework certification of each provider, or standard contractual clauses and the UK addendum, plus a transfer impact assessment | **Open**. Provider certifications have not been checked. Whether x1991 Labs, Inc. itself should self-certify to the Data Privacy Framework is open | Privacy policy §10 |
| P4 | **EU and UK representatives (Article 27); data protection officer** | A non-EU company offering services to people in the EU or UK may need a representative | **Open** | Privacy policy §1 |
| P5 | **Retention periods** | A policy must state periods. Runs: decided in code (Free 7 days; Pro and Team 90 by default, up to 365; deleted organisations after a 7-day grace period). **Not decided**: audit records (the code keeps them indefinitely unless `PARITY_AUDIT_RETENTION_DAYS` is set), email delivery records, billing and usage records, backups, hosting logs, the audit-log entries of a deleted user | Runs **decided**; the rest **open** | Privacy policy §11 |
| P6 | **CCPA/CPRA** | Applies above thresholds (revenue, volume of personal information) that a pre-revenue company almost certainly does not meet. If it does not apply, the policy should not promise more than intended; if customers are California businesses, they will still want service-provider terms | **Open**: does it apply; service-provider contract terms | Privacy policy §13 |
| P7 | **Analytics.** The PostHog adapter exists and is **off** (no key configured; no browser script). As written it sends server-side events with identifiers and counts only | Enabling it changes the policy, the sub-processor list and possibly the consent position | **Decided** for now by fact: not enabled. **Open**: whether to enable, and the legal basis | Privacy policy §7 |
| P8 | **Cookies and consent.** The identity provider's bot protection sets third-party cookies on sign-in pages | ePrivacy rules in the EU and UK: strictly necessary cookies need no consent; whether bot-protection cookies qualify needs a view. No cookie banner exists | **Open** | Privacy policy §7 |
| P9 | **Sub-processor list**: Clerk, Supabase, Cloudflare, Resend, Stripe (not live), Google Cloud (planned, managed execution), PostHog (off) | Entity names, regions and DPAs with each must be confirmed. Nothing is in production, so regions are not chosen | **Open — confirm before publication** | Privacy policy §9 |
| P10 | **Region for managed execution.** The planned runner is a virtual machine in a US region (cheapest) or `europe-west1` | Customer API responses pass through the runner's memory. EU customers may require EU processing | **Open** (owner's decision in `infra/executor/DEPLOYMENT_PLAN.md` §8) | Privacy policy §9, §10 |
| P11 | **External AI inference** | No part of the hosted service uses it. The CLI's `parity propose --allow-external` sends a digest of the customer's API description from the customer's machine to a model provider with the customer's own key; we are not in that path | **Decided** (owner): only with explicit opt-in; never part of a verdict. Open: wording if a hosted assisted feature is ever added | Privacy policy §8; terms §9 |
| P12 | **Personal data in uploaded reports** given that redaction cannot recognise every secret or personal datum | We must not claim more than redaction does. Differences-only upload is the default for this reason | **Decided** (owner): differences-only default, limits disclosed. Open: whether the terms should forbid production personal data outright or only discourage it | Terms §9; privacy policy §6 |
| P13 | **Data subject requests** for data inside customer content | Process and response times | **Proposed**: refer to the customer, assist | Privacy policy §13 |
| P14 | **Breach notification** timelines to customers and authorities | GDPR Article 33 (72 hours to the authority; processor to controller "without undue delay"); US state laws | **Open** | Privacy policy §12 |
| P15 | **Privacy contact address** | The policy needs one. `security@x1991labs.com` exists and is verified; a privacy address does not exist yet (catch-all mail routing would deliver it) | **Open** | Privacy policy §1, §16 |

## 6. What changed from the previous list

The twelve earlier questions are L1–L13 above (question 3 became L3 with its options; question 4 became L4 and S1; question 9 is answered by the two new drafts; question 10 is L11). New: X1–X4, L10, L14, L15, and sections 2 to 5.

Not legal advice.
