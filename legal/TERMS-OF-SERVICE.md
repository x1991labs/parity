> **DRAFT — not reviewed by a lawyer — not in force.** This is an engineer's draft prepared for legal review. It is not legal advice, it binds nobody, and it must not be published or linked from the product until a reviewed version is approved by the owner. Text in [square brackets] is an open choice or a fact to be confirmed. The intended contracting entity, x1991 Labs, Inc., is **pending incorporation**. Every open point is listed in `distribution/LEGAL-QUESTIONS.md`.
>
> **State of the product on 28 November 2026**, so that a reviewer can tell present from planned: the hosted workspace is built and is not open for sign-up; managed execution is specified and not built; billing runs in test mode only and nobody is charged. Sections describing things that do not exist yet are marked **[not yet available]**. They are drafted now so that the terms are reviewed before the feature is offered, and they must be checked against the feature as built before publication.

# Parity Terms of Service

Last updated: [date of publication]

## 1. Who these terms are between

These terms are an agreement between [x1991 Labs, Inc., a Delaware corporation — pending incorporation; legal name and address to be inserted] ("x1991 Labs", "we") and the person or organisation that uses the Service ("you").

If you use the Service for an organisation, you confirm that you may accept these terms on its behalf, and "you" means that organisation.

## 2. What these terms cover

"The Service" means:

- the **hosted workspace** at `parity.x1991labs.com`: storage of the reports you upload, run history, the comparison view, review and classification, notifications and the related API; and
- **managed execution** **[not yet available]**: comparisons that our systems run for you by sending requests to API environments you have verified you control.

These terms do not cover the Parity command-line program. It is licensed separately under the Parity binary distribution licence and runs on your own machines without an account.

## 3. Pre-release service

The Service is pre-release. Features may change or be withdrawn, and there may be defects, interruptions and data loss. We offer no service level and no uptime commitment at this stage. Keep your own copy of any report you need: the command-line program writes the complete report to your disk before anything is uploaded.

## 4. Accounts

- You sign in through our identity provider (Clerk). You must give accurate account information and keep your credentials and project tokens secret.
- You are responsible for what is done through your account, your organisation's workspace and your project tokens, until you tell us that one has been compromised.
- A workspace belongs to the organisation that created it. Its administrators decide who is a member and what members may do.
- [Minimum age: open. Proposed: the Service is for people who are at least 18, or the age of majority where they live.]

## 5. Plans and fees

The plans and what each includes are described at [pricing page]. On the date of this draft the intended plans are:

| Plan | Price | Status |
|---|---|---|
| Free | $0 | — |
| Pro | $9.99 per month, one user | Billing not live |
| Team | $19.99 per seat per month — **proposed, not final** | Billing not live |
| Managed execution usage | Charged separately, per second (section 7) | **[not yet available]**; rate provisional |

- **No live billing.** Until we announce that billing is live, nobody is charged and no payment details are collected.
- Subscription fees are charged in advance for each billing period and renew until cancelled. You can cancel at any time; cancellation takes effect at the end of the period already paid for. [Refunds of subscription fees: open — see section 8.]
- Prices exclude taxes. [Tax collection and invoicing details: open.]
- We may change prices for future billing periods on at least [30] days' notice. A change never applies to a period you have already paid for.
- **A lapsed or expired entitlement never turns a failed or unexecuted check into a successful one.** When a paid capability is unavailable, the Service says so; the check fails or is reported as neutral.
- **Trials.** The Free plan includes a time-limited trial of continuous CI integration [proposed: 14 days, no payment card required]. When it ends, the capability stops; you are not charged and are not moved to a paid plan automatically.

## 6. Managed execution: acceptable use **[not yet available]**

Managed execution makes our systems send HTTP requests to addresses you supply. These rules are conditions of using it.

1. **Only destinations you control.** You may direct managed execution only at hosts that your workspace has verified, by one of the verification methods the Service offers (a DNS record, or a token served at a well-known HTTP address on the host). Verification covers the exact host and port verified, belongs to one workspace, and expires; we re-check it and may withdraw it at any time.
2. **No third-party APIs.** You may not use managed execution to send requests to services operated by someone else, including public APIs, in this version of the Service — even where you are their customer.
3. **You must be authorised.** Passing verification is a technical check. You confirm that you are also legally entitled to test each destination and, where the environment belongs to your employer or client, that you have their permission.
4. **Test environments.** Requests that change state are off by default. You may enable them only for an environment you have marked as a disposable test environment. You are responsible for the effect of the requests your scenarios send.
5. **No circumvention.** You may not attempt to reach private networks, cloud metadata services, our own infrastructure or any address the Service refuses, or to evade a limit, a rate limit, a spending limit or verification.
6. **No load or security testing.** Managed execution is for comparing behaviour. You may not use it to generate load, to scan, or to probe for vulnerabilities.
7. **Credentials.** Credentials you give us for your environments are used only to make the requests of your runs. Give us credentials for test environments, with the least privilege that works.

We may refuse, stop or cancel any run, and suspend managed execution for a workspace, where we reasonably believe these rules are being broken or that a run endangers a third party or the Service. Where we can, we will tell you why.

## 7. Managed execution: usage charges **[not yet available]**

1. **Unit.** Managed execution is charged per **runner-second**: one second during which a runner executes one of your runs. [Exact start and end of the metered interval, rounding and any minimum per run: open — LEGAL-QUESTIONS B2. Proposed: from the moment the runner starts executing your run to the moment it finishes, including preparing and tearing down state that your configuration asks for; rounded up to a whole second per run; no minimum.]
2. **Rate.** [Provisional reference rate: $0.00005 per runner-second, which is $0.18 per runner-hour. This rate has not been benchmarked against our costs and is **not final**.] The rate in force is shown in the Service before you start a run.
3. **Not charged.** We do not charge for time a run spends queued or waiting for capacity. We do not charge for a run, or the part of a run, that fails because of an infrastructure failure attributable to us (section 8).
4. **Charged.** Time during which the runner is executing your run is charged even if the result is an error caused by your environment (for example, your API is unreachable, slow or rejects the credentials), if you cancel the run after it has started, or if the run stops because it reached a limit you set.
5. **Spending limits.** You can set a hard spending limit for your workspace. Before a run starts, we reserve its maximum possible cost against the limit; a run that cannot be reserved in full does not start. A run in progress is stopped when it reaches its reservation. A hard limit means we do not charge usage above it for the period it covers. [Whether a default limit applies to new workspaces: open — proposed: yes.]
6. **Visibility.** The cost of each run is shown with the run. Usage for the current period is shown in the workspace.
7. **Invoicing.** Usage is totalled per calendar month and invoiced once, in arrears, together with any subscription fee [timing and consolidation with the subscription: open — B4].
8. **Promotional credits.** We may grant compute credits. Credits are applied to usage before any charge, have no cash value, cannot be transferred or refunded, and expire on the date stated when they are granted.
9. **Disputes.** Tell us within [60] days of an invoice if you believe usage on it is wrong. Our metering records are the basis for charges; we will share the records for the runs in question.

## 8. Refunds and credits for failures

- **Failures attributable to us.** If a managed run fails, or cannot complete, because of a failure of our infrastructure — for example a runner crash, a control-plane fault or an outage of our own systems — the affected runner-seconds are not charged. If they were already invoiced, we credit or refund them. [Definition of "attributable to us", how it is determined, and whether detection is automatic or on request: open — B5.]
- **Not attributable to us.** Failures caused by your environments, your configuration, your credentials, the network between a public runner and your environment that is outside our control, or a limit you set.
- **Subscription fees.** [Open — B6. Options: no refunds for partial periods except where the law requires; pro-rata refund on request within N days; a statutory withdrawal period for consumers where it applies.]
- Nothing in this section limits a refund or remedy that the law gives you and that cannot be excluded.

## 9. Your content

- "Your content" is what you or your systems send to the Service: uploaded reports and what they contain (scenario names, request and response data, differences), scenario definitions, review notes, and — for managed execution — the addresses and credentials of your environments.
- You keep all rights in your content. You give us permission to host, process, transmit and display it only as needed to provide the Service to you, to keep it secure, and to meet legal obligations.
- **What is uploaded.** By default an upload from the command-line program carries the differences found and not the request and response bodies. You can choose to upload everything, or less. Reports are redacted on your machine before upload and again when we receive them.
- **Limits of redaction.** Redaction works from field names, known secret values and recognisable credential formats. It cannot recognise every secret or every item of personal data. You are responsible for what your test environments contain and for what you choose to upload. Use test data, not production personal data.
- You must not upload content that you have no right to share, or that is unlawful.
- We do not use your content to train machine-learning models. No part of the Service sends your content to an external AI provider. [If an assisted feature is ever added to the Service, it will be off unless you switch it on, and these terms and the privacy policy will be updated first.]
- **Deletion and retention.** Runs are deleted when they pass the retention period of your plan and project. When an organisation is deleted, its projects, tokens, runs and reviews are deleted after a short grace period. Details are in the Privacy Policy.

## 10. Personal data

The Privacy Policy describes how we handle personal data. Where we process personal data on your behalf as a processor or service provider, [a data processing agreement applies — to be drafted; LEGAL-QUESTIONS P2].

## 11. Rules for using the Service

You may not:

- break the law, or infringe or violate anyone's rights, using the Service;
- access another customer's data, or probe, scan or test the Service's security without our written permission (to report a vulnerability, write to `security@x1991labs.com`);
- interfere with the Service, overload it, or get around its quotas, rate limits or technical restrictions;
- resell the Service or offer it to third parties as your own service;
- reverse engineer the Service, except to the extent that applicable law gives you that right and it cannot be excluded by contract.

## 12. Our rights in the Service

We and our licensors own the Service, its software and its documentation. These terms give you a right to use the Service while they are in force and nothing more. If you send suggestions, we may use them without obligation to you.

## 13. Third-party services

The Service runs on infrastructure and services provided by others, listed in the Privacy Policy. Your use of your own third-party services (for example your CI provider) is governed by their terms.

## 14. Suspension and termination

- You may stop using the Service and delete your workspace at any time.
- We may suspend or end your access if you materially breach these terms, if payment is overdue [after notice — period open], or if we must do so to comply with the law or to protect the Service or others. Where it is reasonable to do so, we will give notice and a chance to fix the problem first.
- We may discontinue the Service or a feature. For a paid feature we will give at least [30] days' notice and refund any fee paid in advance for the period after it ends.
- When the agreement ends, your right to use the Service ends, usage already incurred remains payable, and we delete your content as described in the Privacy Policy. [Export of data before deletion: open.]

## 15. Warranty

To the extent the law that applies to you allows, the Service is provided "as is" and "as available", without warranties of any kind, express or implied, including merchantability, fitness for a particular purpose and non-infringement.

In particular: Parity compares the scenarios it is given. A run that reports no differences does not show that two versions of an API are equivalent, and the Service is not a substitute for your own testing and review.

Some laws give you rights that a contract cannot remove, including statutory warranties or guarantees for consumers. Nothing in these terms limits those rights. These terms do not assume that every user is a business, and they do not rely on describing the Service as being for professional use to set consumer rights aside. [Whether to offer the Service to consumers at all, and on what terms: open — L4.]

## 16. Limitation of liability

To the extent the law that applies to you allows:

- neither party is liable to the other for indirect, incidental, special or consequential damages, or for loss of profit, revenue or business; and
- our total liability arising from the Service in any twelve-month period is limited to **[CAP — NOT DECIDED. Not zero. The options and the problem with each are in LEGAL-QUESTIONS, question L3. A cap of "fees paid" alone is zero for a Free workspace and is therefore not proposed without a floor.]**

Nothing in these terms excludes or limits liability that cannot be excluded or limited under the law that applies to you. Depending on that law, this includes liability for death or personal injury caused by negligence, for fraud or fraudulent misrepresentation, for intent or gross negligence, and under mandatory consumer-protection rules. Nothing in this section limits your obligation to pay fees that are due.

## 17. Your responsibility for misuse

[Open — whether to include an indemnity, and its scope. Proposed for business customers only: you will cover our reasonable costs arising from a third-party claim caused by your use of managed execution against a destination you were not entitled to test, or by content you had no right to upload. Not proposed for consumers.]

## 18. Changes to these terms

We may change these terms. For a change that materially reduces your rights we will give at least [30] days' notice by email or in the Service. If you do not agree, you may stop using the Service before the change takes effect and [receive a refund of fees paid in advance for the remaining period — open].

## 19. Governing law and disputes

[Proposed, not final: these terms are governed by the laws of the State of Delaware, United States, without regard to its conflict-of-law rules. Venue: to be decided.]

This choice does not deprive you of the protection of mandatory provisions of the law of the country where you live, where those provisions apply to you, or of any right to bring proceedings in your local courts that such law gives you. [Arbitration, class-action waiver: not proposed; open.]

## 20. General

- These terms, the Privacy Policy, the plan description at [pricing page] and any data processing agreement are the whole agreement about the Service.
- If part of these terms is unenforceable, the rest stays in force.
- You may not transfer this agreement without our consent; we may transfer it to a successor to the business, on notice to you.
- Neither party is liable for a failure caused by events outside its reasonable control.
- [Export control and sanctions: open.]

## 21. Contact

[Legal entity name and postal address — to be inserted after incorporation.]
General: [contact address to be confirmed]. Security: `security@x1991labs.com`.
