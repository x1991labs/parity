# Binary distribution licence: what is unresolved

`distribution/public/BINARY-LICENSE.md` is an engineer's draft. These points need the owner's decision or a lawyer before it is published. They are listed because each one changes the text, not as a formality.

| # | Question | Why it matters | Draft currently says |
|---|---|---|---|
| 1 | **Who is the licensor?** x1991 Labs is not incorporated (the corporate site must not present it as a company). | A licence granted by a name that is not a legal person is granted by the individual behind it, with personal liability. The copyright notice and the liability clause both depend on this. | "x1991 Labs", undefined |
| 2 | **Governing law and venue.** | Decides which consumer-protection rules apply and whether the liability cap holds. | Placeholder |
| 3 | **Liability cap for a free product.** "Amount paid in the last twelve months" is zero for free users. | Some jurisdictions (EU, UK, Germany in particular) do not allow excluding liability for gross negligence, intent, or injury, and may void a zero cap entirely. | Cap = amount paid; carve-out for non-excludable liability |
| 4 | **Consumers versus businesses.** | Warranty disclaimers that work between businesses are often invalid against consumers. A "for business or professional use only" clause would narrow the problem. | Silent |
| 5 | **Third-party notices.** The binary statically links about 155 Rust crates (MIT, Apache-2.0, BSD, ISC, Zlib, Unicode-3.0, and aws-lc with its OpenSSL-derived terms). | Distributing without their notices breaches those licences. Now generated per target by `scripts/release/third-party-notices.mjs` and placed in every archive; the script fails if a linked crate has no licence text. No copyleft licence (GPL, LGPL, MPL) is among them. **A lawyer should still confirm the file satisfies Apache-2.0 §4 and the aws-lc terms.** | `THIRD-PARTY-NOTICES.txt` in every archive |
| 6 | **Reverse-engineering clause** and the EU Software Directive (interoperability decompilation cannot be excluded). | The clause must not claim more than the law allows. | Carve-out present; wording unreviewed |
| 7 | **Export control and sanctions.** The binary contains cryptography (TLS). | US EAR and EU dual-use rules have mass-market/open-source exceptions; publishing from which country, by whom, matters. | Silent |
| 8 | **Trade mark.** May others say "uses Parity", redistribute via package managers (Homebrew core, Nix, distro packages)? | The redistribution ban as drafted forbids third-party packaging. That may or may not be what is wanted. | Redistribution forbidden; no trade-mark clause |
| 9 | **Relationship to paid terms.** Entitlements, trials and the hosted workspace need terms of service and a privacy policy that this licence points to. | "Governed by its own terms" refers to terms that are not written. | Pointer only |
| 10 | **Telemetry and data.** The CLI sends nothing unless `--upload` is used. | If that ever changes, the licence or a privacy notice must say so first. | Silent (accurate today) |
| 11 | **Changing the licence.** Which version applies to an already-downloaded binary? | Avoids disputes when terms change at release. | Silent |
| 12 | **MIT scope boundary.** The MIT `LICENSE` covers the wrapper, scripts and examples and carves out the binaries. | Confirm the carve-out wording is enough that nobody can argue the binaries are MIT because they sit in the same release. | Explicit paragraph in `LICENSE` |

Not legal advice.
