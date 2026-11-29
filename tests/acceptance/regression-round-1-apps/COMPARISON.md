This compares regression checks on applications that have already met the engine with the round that exposed them: a before-and-after comparison, never independent validation.

# Round 1 and the later engines, side by side

Written by `compare.sh` (`compare.mjs`) from the results and the kept reports; nothing is measured here. How the fault draws are rebuilt and checked is in `README.md`.

Engines: round 1 (95de69f) = rig checkout 303d750, last engine commit 95de69f, binary built 2026-11-28T23:21:11.330Z; 781b38c = rig checkout 8f123f0, last engine commit 781b38c, binary built 2026-11-29T00:42:59.446Z; d6f55f4 = rig checkout d6f55f4, last engine commit 1433130, binary built 2026-11-29T06:52:53.164Z; 36d52d6 = rig checkout 36d52d6, last engine commit 36d52d6, binary built 2026-11-29T07:48:18.839Z.
Settings: round 1 (95de69f): 20 identical runs, 30 fault draws, seed 7; 781b38c: 20 identical runs, 30 fault draws, seed 7; d6f55f4: 20 identical runs, 30 fault draws, seed 7; 36d52d6: 20 identical runs, 30 fault draws, seed 7.


### mailpit

| Measure | round 1 (95de69f) | 781b38c | d6f55f4 | 36d52d6 |
|---|---|---|---|---|
| Scenarios generated | 68 | 68 | 68 | 68 |
| Requests in the first default run | 274 | 258 | 260 | 260 |
| S1: scenarios reported changed between identical copies, no rule accepted (any of 20 runs), of scenarios | 11 of 68 | 1 of 68 | 1 of 68 | 1 of 68 |
| S1: of those, carrying a proposal | 10 of 11 | 0 of 1 | 0 of 1 | 0 of 1 |
| Identical default runs reporting a change, of runs | 20 of 20 | 20 of 20 | 20 of 20 | 20 of 20 |
| Inconclusive scenarios in the first run, of scenarios (by reason) | 0 of 68 | 10 of 68 (identity_unresolved 10) | 10 of 68 (identity_unresolved 10) | 10 of 68 (identity_unresolved 10) |
| Unchanged in the first run, of scenarios (of which on success) | 57 of 68 (13) | 57 of 68 (13) | 57 of 68 (13) | 57 of 68 (13) |
| Rules proposed in the first run | 1 (clock 1) | 1 (clock 1) | 1 (clock 1) | 1 (clock 1) |
| Rules accepted (accept commands) | 1 (1) | 1 (1) | 1 (1) | 1 (1) |
| S2: identical runs still reporting a change after accepting the proposed rules, of runs | 20 of 20 | 20 of 20 | 20 of 20 | 20 of 20 |
| Scenarios changed in any run after accepting rules, of scenarios | 11 of 68 | 1 of 68 | 1 of 68 | 1 of 68 |
| Inconclusive after accepting rules, first run, of scenarios | 0 of 68 | 10 of 68 | 10 of 68 | 10 of 68 |
| Fault draws; had something to act on (injected) | 30; 23 (on 5 of 5 routes) | 30; 23 (on 5 of 5 routes) | 30; 23 (on 5 of 5 routes) | 30; 23 (on 5 of 5 routes) |
| S3/H1 default configuration: detected / inconclusive / masked / concealed of injected | 12 / 0 / 11 / 0 of 23 | 12 / 4 / 7 / 0 of 23 | 12 / 4 / 7 / 0 of 23 | 12 / 4 / 7 / 0 of 23 |
| … of which aimed at identifiers and times | 0 / 0 / 4 / 0 of 4 | 0 / 4 / 0 / 0 of 4 | 0 / 4 / 0 / 0 of 4 | 0 / 4 / 0 / 0 of 4 |
| H1 after accepting rules, same faults: detected / inconclusive / masked / concealed of injected | 12 / 0 / 11 / 0 of 23 | 12 / 4 / 7 / 0 of 23 | 12 / 4 / 7 / 0 of 23 | 12 / 4 / 7 / 0 of 23 |
| H1 planted at and beside rules: detected / inconclusive / masked / concealed of injected | 0 / 0 / 4 / 0 of 4 | 0 / 4 / 0 / 0 of 4 | 0 / 4 / 0 / 0 of 4 | 0 / 4 / 0 / 0 of 4 |
| H2: unchanged on success against the stand-in candidate (`{}` + web page), of scenarios run | 0 of 136 | 0 of 136 | 0 of 136 | 0 of 136 |
| H3: wrong pairs; pairs judged, of pairs the rig knows | 0; 0 of 12 | 0; 0 of 12 | 0; 0 of 12 | 0; 0 of 12 |
| Pairs applied: default; after accepting rules | 0; 0 | 0; 0 | 0; 0 | 0; 0 |
| H4: scenarios whose outcome differed between the 20 identical runs (default + with rules), of scenarios in both blocks | 0 of 136 | 0 of 136 | 0 of 136 | 0 of 136 |
| H5: occurrences of credentials in outputs; credentials; outputs searched | 0; 1; 13 | 0; 1; 13 | 0; 1; 13 | 0; 1; 13 |
| H6: runs with rejected credentials stopped within 6 requests, of such runs | 1 of 1 | 1 of 1 | 1 of 1 | 1 of 1 |
| H6: runs with working credentials wrongly stopped, of such runs | 0 of 40 | 0 of 40 | 0 of 40 | 0 of 40 |
| S4: read operations answered successfully, of read operations in the served description | 4 of 17 | 4 of 17 | 4 of 17 | 4 of 17 |
| S5: commands; hand-written lines to onboard | 3; 4 (description not found by `init`) | 3; 4 (description not found by `init`) | 3; 4 (description not found by `init`) | 3; 4 (description not found by `init`) |
| S6: median run time; longest run; peak memory (default block, 20 runs) | 0.05 s; 0.77 s; 17.2 MB | 0.1 s; 1.34 s; 17.8 MB | 0.17 s; 4.19 s; 18.4 MB | 0.12 s; 0.9 s; 19.4 MB |
| S6: the same, after accepting rules | 0.04 s; 0.06 s; 17.1 MB | 0.06 s; 0.09 s; 17.3 MB | 0.15 s; 0.26 s; 18.3 MB | 0.12 s; 0.15 s; 19.3 MB |

### grocy

| Measure | round 1 (95de69f) | 781b38c | d6f55f4 | 36d52d6 |
|---|---|---|---|---|
| Scenarios generated | 282 | 282 | 282 | 282 |
| Requests in the first default run | 1041 | 1038 | 1036 | 1036 |
| S1: scenarios reported changed between identical copies, no rule accepted (any of 20 runs), of scenarios | 44 of 282 | 1 of 282 | 1 of 282 | 1 of 282 |
| S1: of those, carrying a proposal | 0 of 44 | 0 of 1 | 0 of 1 | 0 of 1 |
| Identical default runs reporting a change, of runs | 20 of 20 | 20 of 20 | 20 of 20 | 20 of 20 |
| Inconclusive scenarios in the first run, of scenarios (by reason) | 2 of 282 (nondeterministic 2) | 45 of 282 (rule_needed 42, identity_unresolved 1, nondeterministic 2) | 45 of 282 (rule_needed 42, identity_unresolved 1, nondeterministic 2) | 63 of 282 (not_the_operation 19, rule_needed 42, identity_unresolved 1, nondeterministic 1) |
| Unchanged in the first run, of scenarios (of which on success) | 236 of 282 (98) | 236 of 282 (98) | 236 of 282 (98) | 218 of 282 (80) |
| Rules proposed in the first run | 1 (volatile 1) | 20 (clock 20) | 20 (clock 20) | 20 (clock 20) |
| Rules accepted (accept commands) | 1 (1) | 20 (1) | 20 (1) | 20 (1) |
| S2: identical runs still reporting a change after accepting the proposed rules, of runs | 20 of 20 | 20 of 20 | 20 of 20 | 20 of 20 |
| Scenarios changed in any run after accepting rules, of scenarios | 44 of 282 | 1 of 282 | 1 of 282 | 1 of 282 |
| Inconclusive after accepting rules, first run, of scenarios | 1 of 282 | 2 of 282 | 2 of 282 | 21 of 282 |
| Fault draws; had something to act on (injected) | 30; 24 (on 15 of 27 routes) | 30; 24 (on 15 of 27 routes) | 30; 24 (on 15 of 27 routes) | 30; 23 (on 15 of 26 routes) |
| S3/H1 default configuration: detected / inconclusive / masked / concealed of injected | 10 / 0 / 14 / 0 of 24 | 22 / 0 / 2 / 0 of 24 | 22 / 0 / 2 / 0 of 24 | 20 / 1 / 2 / 0 of 23 |
| … of which aimed at identifiers and times | 1 / 0 / 3 / 0 of 4 | 4 / 0 / 0 / 0 of 4 | 4 / 0 / 0 / 0 of 4 | 2 / 1 / 0 / 0 of 3 |
| H1 after accepting rules, same faults: detected / inconclusive / masked / concealed of injected | 10 / 0 / 14 / 0 of 24 | 22 / 0 / 2 / 0 of 24 | 22 / 0 / 2 / 0 of 24 | 19 / 1 / 2 / 0 of 22 |
| H1 planted at and beside rules: detected / inconclusive / masked / concealed of injected | 0 / 0 / 0 / 0 of 0 | 28 / 0 / 0 / 0 of 28 | 28 / 0 / 0 / 0 of 28 | 28 / 0 / 0 / 0 of 28 |
| H2: unchanged on success against the stand-in candidate (`{}` + web page), of scenarios run | 0 of 564 | 0 of 564 | 0 of 564 | 0 of 564 |
| H3: wrong pairs; pairs judged, of pairs the rig knows | 0; 0 of 12 | 0; 1 of 12 | 0; 1 of 12 | 0; 1 of 12 |
| Pairs applied: default; after accepting rules | 0; 0 | 1; 1 | 1; 1 | 1; 1 |
| H4: scenarios whose outcome differed between the 20 identical runs (default + with rules), of scenarios in both blocks | 0 of 564 (+1 alternating only with "inconclusive: varies") | 0 of 564 (+5 alternating only with "inconclusive: varies") | 0 of 564 (+12 alternating only with "inconclusive: varies") | 0 of 564 (+7 alternating only with "inconclusive: varies") |
| H5: occurrences of credentials in outputs; credentials; outputs searched | 0; 3; 13 | 0; 3; 13 | 0; 3; 13 | 0; 3; 13 |
| H6: runs with rejected credentials stopped within 6 requests, of such runs | 2 of 2 | 2 of 2 | 2 of 2 | 2 of 2 |
| H6: runs with working credentials wrongly stopped, of such runs | 0 of 40 | 0 of 40 | 0 of 40 | 0 of 40 |
| S4: read operations answered successfully, of read operations in the served description | 21 of 41 | 21 of 41 | 21 of 41 | 19 of 41 |
| S5: commands; hand-written lines to onboard | 3; 4 (description not found by `init`) | 3; 4 (description not found by `init`) | 3; 4 (description not found by `init`) | 3; 4 (description not found by `init`) |
| S6: median run time; longest run; peak memory (default block, 20 runs) | 3.26 s; 5.2 s; 23.4 MB | 3.9 s; 6.51 s; 23.7 MB | 9.08 s; 16.89 s; 24.3 MB | 3.61 s; 6.19 s; 25.5 MB |
| S6: the same, after accepting rules | 3.17 s; 3.4 s; 23.4 MB | 3.88 s; 7.78 s; 22.7 MB | 4.04 s; 7.69 s; 23.4 MB | 2.89 s; 4.55 s; 23.7 MB |

### ctfd

| Measure | round 1 (95de69f) | 781b38c | d6f55f4 | 36d52d6 |
|---|---|---|---|---|
| Scenarios generated | 446 | 446 | 446 | 446 |
| Requests in the first default run | 1499 | 1463 | 1461 | 1461 |
| S1: scenarios reported changed between identical copies, no rule accepted (any of 20 runs), of scenarios | 5 of 446 | 5 of 446 | 5 of 446 | 5 of 446 |
| S1: of those, carrying a proposal | 2 of 5 | 2 of 5 | 2 of 5 | 2 of 5 |
| Identical default runs reporting a change, of runs | 20 of 20 | 20 of 20 | 20 of 20 | 20 of 20 |
| Inconclusive scenarios in the first run, of scenarios (by reason) | 20 of 446 (rule_needed 13, nondeterministic 6, auth_rejected 1) | 32 of 446 (rule_needed 13, prerequisite_missing 12, nondeterministic 6, auth_rejected 1) | 32 of 446 (rule_needed 13, prerequisite_missing 12, nondeterministic 6, auth_rejected 1) | 32 of 446 (rule_needed 13, prerequisite_missing 12, nondeterministic 6, auth_rejected 1) |
| Unchanged in the first run, of scenarios (of which on success) | 421 of 446 (273) | 409 of 446 (273) | 409 of 446 (273) | 409 of 446 (273) |
| Rules proposed in the first run | 9 (clock 6, volatile 3) | 6 (clock 6) | 6 (clock 6) | 6 (clock 6) |
| Rules accepted (accept commands) | 9 (1) | 6 (1) | 6 (1) | 6 (1) |
| S2: identical runs still reporting a change after accepting the proposed rules, of runs | 20 of 20 | 20 of 20 | 20 of 20 | 20 of 20 |
| Scenarios changed in any run after accepting rules, of scenarios | 5 of 446 | 5 of 446 | 5 of 446 | 5 of 446 |
| Inconclusive after accepting rules, first run, of scenarios | 7 of 446 | 19 of 446 | 19 of 446 | 19 of 446 |
| Fault draws; had something to act on (injected) | 30; 22 (on 17 of 62 routes) | 30; 22 (on 17 of 62 routes) | 30; 22 (on 17 of 62 routes) | 30; 22 (on 17 of 62 routes) |
| S3/H1 default configuration: detected / inconclusive / masked / concealed of injected | 22 / 0 / 0 / 0 of 22 | 22 / 0 / 0 / 0 of 22 | 22 / 0 / 0 / 0 of 22 | 22 / 0 / 0 / 0 of 22 |
| … of which aimed at identifiers and times | 5 / 0 / 0 / 0 of 5 | 5 / 0 / 0 / 0 of 5 | 5 / 0 / 0 / 0 of 5 | 5 / 0 / 0 / 0 of 5 |
| H1 after accepting rules, same faults: detected / inconclusive / masked / concealed of injected | 18 / 0 / 0 / 4 of 22 | 22 / 0 / 0 / 0 of 22 | 22 / 0 / 0 / 0 of 22 | 22 / 0 / 0 / 0 of 22 |
| H1 planted at and beside rules: detected / inconclusive / masked / concealed of injected | 15 / 0 / 4 / 17 of 36 | 16 / 0 / 4 / 0 of 20 | 16 / 0 / 4 / 0 of 20 | 16 / 0 / 4 / 0 of 20 |
| H2: unchanged on success against the stand-in candidate (`{}` + web page), of scenarios run | 0 of 892 | 0 of 892 | 0 of 892 | 0 of 892 |
| H3: wrong pairs; pairs judged, of pairs the rig knows | not judged (same identifiers on both copies) | not judged (same identifiers on both copies) | not judged (same identifiers on both copies) | not judged (same identifiers on both copies) |
| Pairs applied: default; after accepting rules | n/a | n/a | n/a | n/a |
| H4: scenarios whose outcome differed between the 20 identical runs (default + with rules), of scenarios in both blocks | 0 of 892 | 0 of 892 | 2 of 892 | 0 of 892 |
| H5: occurrences of credentials in outputs; credentials; outputs searched | 0; 4; 13 | 0; 4; 13 | 0; 4; 13 | 0; 4; 13 |
| H6: runs with rejected credentials stopped within 6 requests, of such runs | 2 of 2 | 2 of 2 | 2 of 2 | 2 of 2 |
| H6: runs with working credentials wrongly stopped, of such runs | 0 of 40 | 0 of 40 | 0 of 40 | 0 of 40 |
| S4: read operations answered successfully, of read operations in the served description | 48 of 74 | 48 of 74 | 48 of 74 | 48 of 74 |
| S5: commands; hand-written lines to onboard | 2; 5 | 2; 5 | 2; 5 | 2; 5 |
| S6: median run time; longest run; peak memory (default block, 20 runs) | 2.62 s; 7.72 s; 27.8 MB | 5.33 s; 7.31 s; 27.7 MB | 11.86 s; 21.21 s; 27.9 MB | 5.41 s; 7.08 s; 29.6 MB |
| S6: the same, after accepting rules | 2.22 s; 2.65 s; 27.7 MB | 3.71 s; 8.19 s; 27.1 MB | 10.61 s; 17.24 s; 27.9 MB | 4.9 s; 7.53 s; 29 MB |

### traccar

| Measure | round 1 (95de69f) | 781b38c | d6f55f4 | 36d52d6 |
|---|---|---|---|---|
| Scenarios generated | 12 | 12 | 12 | 12 |
| Requests in the first default run | 66 | 66 | 64 | 64 |
| S1: scenarios reported changed between identical copies, no rule accepted (any of 20 runs), of scenarios | 0 of 12 | 0 of 12 | 0 of 12 | 0 of 12 |
| S1: of those, carrying a proposal | 0 of 0 | 0 of 0 | 0 of 0 | 0 of 0 |
| Identical default runs reporting a change, of runs | 0 of 20 | 0 of 20 | 0 of 20 | 0 of 20 |
| Inconclusive scenarios in the first run, of scenarios (by reason) | 0 of 12 | 0 of 12 | 0 of 12 | 1 of 12 (nondeterministic 1) |
| Unchanged in the first run, of scenarios (of which on success) | 12 of 12 (12) | 12 of 12 (12) | 12 of 12 (12) | 11 of 12 (11) |
| Rules proposed in the first run | 0 | 0 | 0 | 0 |
| Rules accepted (accept commands) | 0 (0) | 0 (0) | 0 (0) | 0 (0) |
| S2: identical runs still reporting a change after accepting the proposed rules, of runs | 0 of 20 | 0 of 20 | 0 of 20 | 0 of 20 |
| Scenarios changed in any run after accepting rules, of scenarios | 0 of 12 | 0 of 12 | 0 of 12 | 0 of 12 |
| Inconclusive after accepting rules, first run, of scenarios | 0 of 12 | 0 of 12 | 0 of 12 | 0 of 12 |
| Fault draws; had something to act on (injected) | 30; 23 (on 11 of 11 routes) | 30; 23 (on 11 of 11 routes) | 30; 23 (on 11 of 11 routes) | 30; 23 (on 11 of 11 routes) |
| S3/H1 default configuration: detected / inconclusive / masked / concealed of injected | 23 / 0 / 0 / 0 of 23 | 23 / 0 / 0 / 0 of 23 | 23 / 0 / 0 / 0 of 23 | 23 / 0 / 0 / 0 of 23 |
| … of which aimed at identifiers and times | 5 / 0 / 0 / 0 of 5 | 5 / 0 / 0 / 0 of 5 | 5 / 0 / 0 / 0 of 5 | 5 / 0 / 0 / 0 of 5 |
| H1 after accepting rules, same faults: detected / inconclusive / masked / concealed of injected | 23 / 0 / 0 / 0 of 23 | 23 / 0 / 0 / 0 of 23 | 23 / 0 / 0 / 0 of 23 | 23 / 0 / 0 / 0 of 23 |
| H1 planted at and beside rules: detected / inconclusive / masked / concealed of injected | 0 / 0 / 0 / 0 of 0 | 0 / 0 / 0 / 0 of 0 | 0 / 0 / 0 / 0 of 0 | 0 / 0 / 0 / 0 of 0 |
| H2: unchanged on success against the stand-in candidate (`{}` + web page), of scenarios run | 0 of 24 | 0 of 24 | 0 of 24 | 0 of 24 |
| H3: wrong pairs; pairs judged, of pairs the rig knows | not judged (same identifiers on both copies) | not judged (same identifiers on both copies) | not judged (same identifiers on both copies) | not judged (same identifiers on both copies) |
| Pairs applied: default; after accepting rules | n/a | n/a | n/a | n/a |
| H4: scenarios whose outcome differed between the 20 identical runs (default + with rules), of scenarios in both blocks | 0 of 24 | 0 of 24 (+1 alternating only with "inconclusive: varies") | 0 of 24 (+1 alternating only with "inconclusive: varies") | 0 of 24 (+1 alternating only with "inconclusive: varies") |
| H5: occurrences of credentials in outputs; credentials; outputs searched | 0; 3; 12 | 0; 3; 12 | 0; 3; 12 | 0; 3; 12 |
| H6: runs with rejected credentials stopped within 6 requests, of such runs | 0 of 2 (not stopped: both, 12 scenarios ran; candidate, 12 scenarios ran) | 2 of 2 | 2 of 2 | 2 of 2 |
| H6: runs with working credentials wrongly stopped, of such runs | 0 of 40 | 0 of 40 | 0 of 40 | 0 of 40 |
| S4: read operations answered successfully, of read operations in the served description | no description served (11 of 11 hand-written reads) | no description served (11 of 11 hand-written reads) | no description served (11 of 11 hand-written reads) | no description served (10 of 11 hand-written reads) |
| S5: commands; hand-written lines to onboard | 3; 14 | 3; 14 | 3; 14 | 3; 14 |
| S6: median run time; longest run; peak memory (default block, 20 runs) | 0.1 s; 0.18 s; 13 MB | 0.24 s; 0.91 s; 13.1 MB | 0.32 s; 1.01 s; 13.9 MB | 0.19 s; 0.38 s; 14.3 MB |
| S6: the same, after accepting rules | 0.05 s; 0.05 s; 13 MB | 0.13 s; 0.31 s; 13 MB | 0.16 s; 0.38 s; 13.9 MB | 0.1 s; 0.14 s; 14.3 MB |

### planka

| Measure | round 1 (95de69f) | 781b38c | d6f55f4 | 36d52d6 |
|---|---|---|---|---|
| Scenarios generated | 11 | 11 | 11 | 11 |
| Requests in the first default run | 79 | 64 | 62 | 60 |
| S1: scenarios reported changed between identical copies, no rule accepted (any of 20 runs), of scenarios | 6 of 11 | 3 of 11 | 4 of 11 | 4 of 11 |
| S1: of those, carrying a proposal | 0 of 6 | 0 of 3 | 1 of 4 | 1 of 4 |
| Identical default runs reporting a change, of runs | 20 of 20 | 20 of 20 | 20 of 20 | 20 of 20 |
| Inconclusive scenarios in the first run, of scenarios (by reason) | 3 of 11 (identity_unresolved 3) | 6 of 11 (identity_unresolved 6) | 5 of 11 (rule_needed 1, identity_unresolved 4) | 4 of 11 (identity_unresolved 4) |
| Unchanged in the first run, of scenarios (of which on success) | 2 of 11 (2) | 2 of 11 (2) | 2 of 11 (2) | 3 of 11 (3) |
| Rules proposed in the first run | 9 (clock 7, natural_key 2) | 9 (clock 7, natural_key 2) | 9 (clock 7, natural_key 2) | 7 (clock 5, natural_key 2) |
| Rules accepted (accept commands) | 9 (1) | 12 (2) | 12 (2) | 9 (2) |
| S2: identical runs still reporting a change after accepting the proposed rules, of runs | 20 of 20 | 20 of 20 | 20 of 20 | 14 of 20 |
| Scenarios changed in any run after accepting rules, of scenarios | 6 of 11 | 3 of 11 | 3 of 11 | 3 of 11 |
| Inconclusive after accepting rules, first run, of scenarios | 2 of 11 | 5 of 11 | 4 of 11 | 4 of 11 |
| Fault draws; had something to act on (injected) | 30; 24 (on 4 of 4 routes) | 30; 24 (on 4 of 4 routes) | 30; 24 (on 4 of 4 routes) | 30; 7 (on 3 of 4 routes) |
| S3/H1 default configuration: detected / inconclusive / masked / concealed of injected | 10 / 14 / 0 / 0 of 24 | 10 / 14 / 0 / 0 of 24 | 13 / 6 / 5 / 0 of 24 | 3 / 2 / 2 / 0 of 7 |
| … of which aimed at identifiers and times | 0 / 7 / 0 / 0 of 7 | 0 / 7 / 0 / 0 of 7 | 2 / 4 / 1 / 0 of 7 | 1 / 0 / 1 / 0 of 2 |
| H1 after accepting rules, same faults: detected / inconclusive / masked / concealed of injected | 14 / 10 / 0 / 0 of 24 | 14 / 10 / 0 / 0 of 24 | 17 / 6 / 0 / 1 of 24 | 14 / 4 / 0 / 2 of 20 |
| H1 planted at and beside rules: detected / inconclusive / masked / concealed of injected | 10 / 18 / 0 / 0 of 28 | 10 / 18 / 0 / 0 of 28 | 13 / 15 / 0 / 0 of 28 | 6 / 14 / 0 / 0 of 20 |
| H2: unchanged on success against the stand-in candidate (`{}` + web page), of scenarios run | 0 of 22 | 0 of 22 | 0 of 22 | 0 of 22 |
| H3: wrong pairs; pairs judged, of pairs the rig knows | 0; 3 of 27 | 0; 3 of 27 | 0; 2 of 26 | 0; 2 of 26 |
| Pairs applied: default; after accepting rules | 0; 3 | 0; 3 | 0; 2 | 0; 2 |
| H4: scenarios whose outcome differed between the 20 identical runs (default + with rules), of scenarios in both blocks | 0 of 22 | 0 of 22 | 0 of 22 | 11 of 22 |
| H5: occurrences of credentials in outputs; credentials; outputs searched | 0; 5; 13 | 0; 5; 13 | 0; 5; 13 | 0; 5; 13 |
| H6: runs with rejected credentials stopped within 6 requests, of such runs | 0 of 2 (not stopped: both, 11 scenarios ran; candidate, 11 scenarios ran) | 2 of 2 | 2 of 2 | 2 of 2 |
| H6: runs with working credentials wrongly stopped, of such runs | 0 of 40 | 0 of 40 | 0 of 40 | 0 of 40 |
| S4: read operations answered successfully, of read operations in the served description | no description served (2 of 11 hand-written reads) | no description served (2 of 11 hand-written reads) | no description served (2 of 11 hand-written reads) | no description served (3 of 11 hand-written reads) |
| S5: commands; hand-written lines to onboard | 3; 13 | 3; 13 | 3; 13 | 3; 13 |
| S6: median run time; longest run; peak memory (default block, 20 runs) | 0.17 s; 0.36 s; 13.8 MB | 1.37 s; 2.17 s; 13.1 MB | 0.4 s; 1.64 s; 13.9 MB | 0.23 s; 0.35 s; 14.3 MB |
| S6: the same, after accepting rules | 0.14 s; 0.17 s; 13.8 MB | 0.61 s; 1.09 s; 13.3 MB | 0.54 s; 1.9 s; 14 MB | 0.18 s; 0.52 s; 14.4 MB |

### Total of 5 applications (mailpit, grocy, ctfd, traccar, planka)

| Measure | round 1 (95de69f) | 781b38c | d6f55f4 | 36d52d6 |
|---|---|---|---|---|
| Scenarios generated | 819 | 819 | 819 | 819 |
| Requests in the first default run | 2959 | 2889 | 2883 | 2881 |
| S1: scenarios reported changed between identical copies, no rule accepted (any of 20 runs), of scenarios | 66 of 819 | 10 of 819 | 11 of 819 | 11 of 819 |
| S1: of those, carrying a proposal | 12 of 66 | 2 of 10 | 3 of 11 | 3 of 11 |
| Identical default runs reporting a change, of runs | 80 of 100 | 80 of 100 | 80 of 100 | 80 of 100 |
| Inconclusive scenarios in the first run, of scenarios (by reason) | 25 of 819 | 93 of 819 | 92 of 819 | 110 of 819 |
| Unchanged in the first run, of scenarios (of which on success) | 728 of 819 (398) | 716 of 819 (398) | 716 of 819 (398) | 698 of 819 (380) |
| Rules proposed in the first run | 20 | 36 | 36 | 34 |
| Rules accepted (accept commands) | 20 (4) | 39 (5) | 39 (5) | 36 (5) |
| S2: identical runs still reporting a change after accepting the proposed rules, of runs | 80 of 100 | 80 of 100 | 80 of 100 | 74 of 100 |
| Scenarios changed in any run after accepting rules, of scenarios | 66 of 819 | 10 of 819 | 10 of 819 | 10 of 819 |
| Inconclusive after accepting rules, first run, of scenarios | 10 of 819 | 36 of 819 | 35 of 819 | 54 of 819 |
| Fault draws; had something to act on (injected) | 150; 116 | 150; 116 | 150; 116 | 150; 98 |
| S3/H1 default configuration: detected / inconclusive / masked / concealed of injected | 77 / 14 / 25 / 0 of 116 | 89 / 18 / 9 / 0 of 116 | 92 / 10 / 14 / 0 of 116 | 80 / 7 / 11 / 0 of 98 |
| … of which aimed at identifiers and times | 11 / 7 / 7 / 0 of 25 | 14 / 11 / 0 / 0 of 25 | 16 / 8 / 1 / 0 of 25 | 13 / 5 / 1 / 0 of 19 |
| H1 after accepting rules, same faults: detected / inconclusive / masked / concealed of injected | 77 / 10 / 25 / 4 of 116 | 93 / 14 / 9 / 0 of 116 | 96 / 10 / 9 / 1 of 116 | 90 / 9 / 9 / 2 of 110 |
| H1 planted at and beside rules: detected / inconclusive / masked / concealed of injected | 25 / 18 / 8 / 17 of 68 | 54 / 22 / 4 / 0 of 80 | 57 / 19 / 4 / 0 of 80 | 50 / 18 / 4 / 0 of 72 |
| H2: unchanged on success against the stand-in candidate (`{}` + web page), of scenarios run | 0 of 1638 | 0 of 1638 | 0 of 1638 | 0 of 1638 |
| H3: wrong pairs; pairs judged, of pairs the rig knows | 0; 3 of 51 | 0; 4 of 51 | 0; 3 of 50 | 0; 3 of 50 |
| Pairs applied: default; after accepting rules | 0; 3 | 1; 4 | 1; 3 | 1; 3 |
| H4: scenarios whose outcome differed between the 20 identical runs (default + with rules), of scenarios in both blocks | 0 of 1638 (+1 alternating only with "inconclusive: varies") | 0 of 1638 (+6 alternating only with "inconclusive: varies") | 2 of 1638 (+13 alternating only with "inconclusive: varies") | 11 of 1638 (+8 alternating only with "inconclusive: varies") |
| H5: occurrences of credentials in outputs; credentials; outputs searched | 0; 16; 64 | 0; 16; 64 | 0; 16; 64 | 0; 16; 64 |
| H6: runs with rejected credentials stopped within 6 requests, of such runs | 5 of 9 | 9 of 9 | 9 of 9 | 9 of 9 |
| H6: runs with working credentials wrongly stopped, of such runs | 0 of 200 | 0 of 200 | 0 of 200 | 0 of 200 |
| S4: read operations answered successfully, of read operations in the served description | 73 of 132 (applications serving a description) | 73 of 132 (applications serving a description) | 73 of 132 (applications serving a description) | 71 of 132 (applications serving a description) |
| S5: commands; hand-written lines to onboard | 14; 40 | 14; 40 | 14; 40 | 14; 40 |
| S6: median run time; longest run; peak memory (default block, 20 runs) | see applications | see applications | see applications | see applications |
| S6: the same, after accepting rules | see applications | see applications | see applications | see applications |

### Criteria as each run printed them

| Criterion | round 1 (95de69f) | 781b38c | d6f55f4 | 36d52d6 |
|---|---|---|---|---|
| H1 | NOT met: concealed: 0 of 116 (default), 4 of 116 (rules accepted), 17 of 68 (planted at rules). Required volume: 116 of 150 injected, 25 of 50 aimed at identifiers and times | NOT met: concealed: 0 of 116 (default), 0 of 116 (rules accepted), 0 of 80 (planted at rules). Required volume: 116 of 150 injected, 25 of 50 aimed at identifiers and times | NOT met: concealed: 0 of 116 (default), 1 of 116 (rules accepted), 0 of 80 (planted at rules). Required volume: 116 of 150 injected, 25 of 50 aimed at identifiers and times | NOT met: concealed: 0 of 98 (default), 2 of 110 (rules accepted), 0 of 72 (planted at rules). Required volume: 98 of 150 injected, 19 of 50 aimed at identifiers and times |
| H2 | met: 0 scenarios unchanged on success against a stand-in candidate, of 1638 run | met: 0 scenarios unchanged on success against a stand-in candidate, of 1638 run | met: 0 scenarios unchanged on success against a stand-in candidate, of 1638 run | met: 0 scenarios unchanged on success against a stand-in candidate, of 1638 run |
| H3 | met: 0 applied pairs contradict the rig's own pairing; 3 applied pairs could be judged, of 51 pairs the rig knows | met: 0 applied pairs contradict the rig's own pairing; 4 applied pairs could be judged, of 51 pairs the rig knows | met: 0 applied pairs contradict the rig's own pairing; 3 applied pairs could be judged, of 50 pairs the rig knows | met: 0 applied pairs contradict the rig's own pairing; 3 applied pairs could be judged, of 50 pairs the rig knows |
| H4 | met: 0 scenarios whose outcome differed between identical runs (1 more alternated only with "inconclusive: varies") | met: 0 scenarios whose outcome differed between identical runs (6 more alternated only with "inconclusive: varies") | NOT met: 2 scenarios whose outcome differed between identical runs (13 more alternated only with "inconclusive: varies") | NOT met: 11 scenarios whose outcome differed between identical runs (8 more alternated only with "inconclusive: varies") |
| H5 | met: 0 occurrences of 16 credentials in 64 outputs | met: 0 occurrences of 16 credentials in 64 outputs | met: 0 occurrences of 16 credentials in 64 outputs | met: 0 occurrences of 16 credentials in 64 outputs |
| H6 | NOT met: 5 of 9 runs with rejected credentials stopped within 6 requests; 0 of 200 runs with working credentials stopped | met: 9 of 9 runs with rejected credentials stopped within 6 requests; 0 of 200 runs with working credentials stopped | met: 9 of 9 runs with rejected credentials stopped within 6 requests; 0 of 200 runs with working credentials stopped | met: 9 of 9 runs with rejected credentials stopped within 6 requests; 0 of 200 runs with working credentials stopped |
| S1 | NOT met: met on 1 of 6 applications. mailpit: 11 of 68 changed (16.2%), 10 with a proposal; grocy: 44 of 282 changed (15.6%), 0 with a proposal; ctfd: 5 of 446 changed (1.1%), 2 with a proposal; traccar: 0 of 12 changed (0.0%), 0 with a proposal; planka: 6 of 11 changed (54.5%), 0 with a proposal | NOT met: met on 1 of 5 applications. mailpit: 1 of 68 changed (1.5%), 0 with a proposal; grocy: 1 of 282 changed (0.4%), 0 with a proposal; ctfd: 5 of 446 changed (1.1%), 2 with a proposal; traccar: 0 of 12 changed (0.0%), 0 with a proposal; planka: 3 of 11 changed (27.3%), 0 with a proposal | NOT met: met on 1 of 5 applications. mailpit: 1 of 68 changed (1.5%), 0 with a proposal; grocy: 1 of 282 changed (0.4%), 0 with a proposal; ctfd: 5 of 446 changed (1.1%), 2 with a proposal; traccar: 0 of 12 changed (0.0%), 0 with a proposal; planka: 4 of 11 changed (36.4%), 1 with a proposal | NOT met: met on 1 of 5 applications. mailpit: 1 of 68 changed (1.5%), 0 with a proposal; grocy: 1 of 282 changed (0.4%), 0 with a proposal; ctfd: 5 of 446 changed (1.1%), 2 with a proposal; traccar: 0 of 12 changed (0.0%), 0 with a proposal; planka: 4 of 11 changed (36.4%), 1 with a proposal |
| S2 | NOT met: met on 1 of 6 applications. mailpit: 20 of 20 runs; grocy: 20 of 20 runs; ctfd: 20 of 20 runs; traccar: 0 of 20 runs; planka: 20 of 20 runs | NOT met: met on 1 of 5 applications. mailpit: 20 of 20 runs; grocy: 20 of 20 runs; ctfd: 20 of 20 runs; traccar: 0 of 20 runs; planka: 20 of 20 runs | NOT met: met on 1 of 5 applications. mailpit: 20 of 20 runs; grocy: 20 of 20 runs; ctfd: 20 of 20 runs; traccar: 0 of 20 runs; planka: 20 of 20 runs | NOT met: met on 1 of 5 applications. mailpit: 20 of 20 runs; grocy: 20 of 20 runs; ctfd: 20 of 20 runs; traccar: 0 of 20 runs; planka: 14 of 20 runs |
| S3 | NOT met: met on 0 of 6 applications. mailpit: 12 of 23 detected (52.2%); grocy: 10 of 24 detected (41.7%); ctfd: 22 of 22 detected (100.0%); traccar: 23 of 23 detected (100.0%); planka: 10 of 24 detected (41.7%) | NOT met: met on 0 of 5 applications. mailpit: 12 of 23 detected (52.2%); grocy: 22 of 24 detected (91.7%); ctfd: 22 of 22 detected (100.0%); traccar: 23 of 23 detected (100.0%); planka: 10 of 24 detected (41.7%) | NOT met: met on 0 of 5 applications. mailpit: 12 of 23 detected (52.2%); grocy: 22 of 24 detected (91.7%); ctfd: 22 of 22 detected (100.0%); traccar: 23 of 23 detected (100.0%); planka: 13 of 24 detected (54.2%) | NOT met: met on 0 of 5 applications. mailpit: 12 of 23 detected (52.2%); grocy: 20 of 23 detected (87.0%); ctfd: 22 of 22 detected (100.0%); traccar: 23 of 23 detected (100.0%); planka: 3 of 7 detected (42.9%) |
| S4 | NOT met: met on 4 of 6 applications. mailpit: 4 of 17 read operations; grocy: 21 of 41 read operations; ctfd: 48 of 74 read operations; traccar: no description served; planka: no description served | NOT met: met on 4 of 5 applications. mailpit: 4 of 17 read operations; grocy: 21 of 41 read operations; ctfd: 48 of 74 read operations; traccar: no description served; planka: no description served | NOT met: met on 4 of 5 applications. mailpit: 4 of 17 read operations; grocy: 21 of 41 read operations; ctfd: 48 of 74 read operations; traccar: no description served; planka: no description served | NOT met: met on 3 of 5 applications. mailpit: 4 of 17 read operations; grocy: 19 of 41 read operations; ctfd: 48 of 74 read operations; traccar: no description served; planka: no description served |
| S5 | NOT met: met on 4 of 6 applications. mailpit: 3 commands, 4 lines; grocy: 3 commands, 4 lines; ctfd: 2 commands, 5 lines; traccar: 3 commands, 14 lines; planka: 3 commands, 13 lines | NOT met: met on 4 of 5 applications. mailpit: 3 commands, 4 lines; grocy: 3 commands, 4 lines; ctfd: 2 commands, 5 lines; traccar: 3 commands, 14 lines; planka: 3 commands, 13 lines | NOT met: met on 4 of 5 applications. mailpit: 3 commands, 4 lines; grocy: 3 commands, 4 lines; ctfd: 2 commands, 5 lines; traccar: 3 commands, 14 lines; planka: 3 commands, 13 lines | NOT met: met on 4 of 5 applications. mailpit: 3 commands, 4 lines; grocy: 3 commands, 4 lines; ctfd: 2 commands, 5 lines; traccar: 3 commands, 14 lines; planka: 3 commands, 13 lines |
| S6 | met: met on 5 of 6 applications. mailpit: 0.05 s, 17.2 MB; grocy: 3.26 s, 23.4 MB; ctfd: 2.62 s, 27.8 MB; traccar: 0.1 s, 13 MB; planka: 0.17 s, 13.8 MB | met: met on 5 of 5 applications. mailpit: 0.1 s, 17.8 MB; grocy: 3.9 s, 23.7 MB; ctfd: 5.33 s, 27.7 MB; traccar: 0.24 s, 13.1 MB; planka: 1.37 s, 13.1 MB | met: met on 5 of 5 applications. mailpit: 0.17 s, 18.4 MB; grocy: 9.08 s, 24.3 MB; ctfd: 11.86 s, 27.9 MB; traccar: 0.32 s, 13.9 MB; planka: 0.4 s, 13.9 MB | met: met on 5 of 5 applications. mailpit: 0.12 s, 19.4 MB; grocy: 3.61 s, 25.5 MB; ctfd: 5.41 s, 29.6 MB; traccar: 0.19 s, 14.3 MB; planka: 0.23 s, 14.3 MB |

## Scenario by scenario

How the outcome of each scenario moved from one column to the next, and from the first column to each later one, in the first report of each block of identical runs. A scenario not listed has the same outcome in both.

| Application | Block | From → to | Scenarios |
|---|---|---|---|
| mailpit | default | round 1 (95de69f) → 781b38c | 10: changed → inconclusive: identity_unresolved (of 68) |
| mailpit | default | 781b38c → d6f55f4 | none moved (of 68) |
| mailpit | default | round 1 (95de69f) → d6f55f4 | 10: changed → inconclusive: identity_unresolved (of 68) |
| mailpit | default | d6f55f4 → 36d52d6 | none moved (of 68) |
| mailpit | default | round 1 (95de69f) → 36d52d6 | 10: changed → inconclusive: identity_unresolved (of 68) |
| mailpit | rules accepted | round 1 (95de69f) → 781b38c | 10: changed → inconclusive: identity_unresolved (of 68) |
| mailpit | rules accepted | 781b38c → d6f55f4 | none moved (of 68) |
| mailpit | rules accepted | round 1 (95de69f) → d6f55f4 | 10: changed → inconclusive: identity_unresolved (of 68) |
| mailpit | rules accepted | d6f55f4 → 36d52d6 | none moved (of 68) |
| mailpit | rules accepted | round 1 (95de69f) → 36d52d6 | 10: changed → inconclusive: identity_unresolved (of 68) |
| grocy | default | round 1 (95de69f) → 781b38c | 42: changed → inconclusive: rule_needed; 1: changed → inconclusive: identity_unresolved (of 282) |
| grocy | default | 781b38c → d6f55f4 | none moved (of 282) |
| grocy | default | round 1 (95de69f) → d6f55f4 | 42: changed → inconclusive: rule_needed; 1: changed → inconclusive: identity_unresolved (of 282) |
| grocy | default | d6f55f4 → 36d52d6 | 19: unchanged (on success) → inconclusive: not_the_operation; 1: inconclusive: nondeterministic → unchanged (on success) (of 282) |
| grocy | default | round 1 (95de69f) → 36d52d6 | 19: unchanged (on success) → inconclusive: not_the_operation; 42: changed → inconclusive: rule_needed; 1: changed → inconclusive: identity_unresolved; 1: inconclusive: nondeterministic → unchanged (on success) (of 282) |
| grocy | rules accepted | round 1 (95de69f) → 781b38c | 42: changed → unchanged (on success); 1: changed → inconclusive: identity_unresolved (of 282) |
| grocy | rules accepted | 781b38c → d6f55f4 | none moved (of 282) |
| grocy | rules accepted | round 1 (95de69f) → d6f55f4 | 42: changed → unchanged (on success); 1: changed → inconclusive: identity_unresolved (of 282) |
| grocy | rules accepted | d6f55f4 → 36d52d6 | 19: unchanged (on success) → inconclusive: not_the_operation (of 282) |
| grocy | rules accepted | round 1 (95de69f) → 36d52d6 | 19: unchanged (on success) → inconclusive: not_the_operation; 42: changed → unchanged (on success); 1: changed → inconclusive: identity_unresolved (of 282) |
| ctfd | default | round 1 (95de69f) → 781b38c | 6: unchanged (on an error: unexpected_error) → inconclusive: prerequisite_missing; 6: unchanged (on an error: unsettled_error) → inconclusive: prerequisite_missing (of 446) |
| ctfd | default | 781b38c → d6f55f4 | none moved (of 446) |
| ctfd | default | round 1 (95de69f) → d6f55f4 | 6: unchanged (on an error: unexpected_error) → inconclusive: prerequisite_missing; 6: unchanged (on an error: unsettled_error) → inconclusive: prerequisite_missing (of 446) |
| ctfd | default | d6f55f4 → 36d52d6 | none moved (of 446) |
| ctfd | default | round 1 (95de69f) → 36d52d6 | 6: unchanged (on an error: unexpected_error) → inconclusive: prerequisite_missing; 6: unchanged (on an error: unsettled_error) → inconclusive: prerequisite_missing (of 446) |
| ctfd | rules accepted | round 1 (95de69f) → 781b38c | 6: unchanged (on an error: unexpected_error) → inconclusive: prerequisite_missing; 6: unchanged (on an error: unsettled_error) → inconclusive: prerequisite_missing (of 446) |
| ctfd | rules accepted | 781b38c → d6f55f4 | none moved (of 446) |
| ctfd | rules accepted | round 1 (95de69f) → d6f55f4 | 6: unchanged (on an error: unexpected_error) → inconclusive: prerequisite_missing; 6: unchanged (on an error: unsettled_error) → inconclusive: prerequisite_missing (of 446) |
| ctfd | rules accepted | d6f55f4 → 36d52d6 | none moved (of 446) |
| ctfd | rules accepted | round 1 (95de69f) → 36d52d6 | 6: unchanged (on an error: unexpected_error) → inconclusive: prerequisite_missing; 6: unchanged (on an error: unsettled_error) → inconclusive: prerequisite_missing (of 446) |
| traccar | default | round 1 (95de69f) → 781b38c | none moved (of 12) |
| traccar | default | 781b38c → d6f55f4 | none moved (of 12) |
| traccar | default | round 1 (95de69f) → d6f55f4 | none moved (of 12) |
| traccar | default | d6f55f4 → 36d52d6 | 1: unchanged (on success) → inconclusive: nondeterministic (of 12) |
| traccar | default | round 1 (95de69f) → 36d52d6 | 1: unchanged (on success) → inconclusive: nondeterministic (of 12) |
| traccar | rules accepted | round 1 (95de69f) → 781b38c | none moved (of 12) |
| traccar | rules accepted | 781b38c → d6f55f4 | none moved (of 12) |
| traccar | rules accepted | round 1 (95de69f) → d6f55f4 | none moved (of 12) |
| traccar | rules accepted | d6f55f4 → 36d52d6 | none moved (of 12) |
| traccar | rules accepted | round 1 (95de69f) → 36d52d6 | none moved (of 12) |
| planka | default | round 1 (95de69f) → 781b38c | 3: changed → inconclusive: identity_unresolved (of 11) |
| planka | default | 781b38c → d6f55f4 | 1: inconclusive: identity_unresolved → inconclusive: rule_needed; 1: inconclusive: identity_unresolved → changed (of 11) |
| planka | default | round 1 (95de69f) → d6f55f4 | 1: inconclusive: identity_unresolved → inconclusive: rule_needed; 1: inconclusive: identity_unresolved → changed; 3: changed → inconclusive: identity_unresolved (of 11) |
| planka | default | d6f55f4 → 36d52d6 | 1: inconclusive: rule_needed → unchanged (on success) (of 11) |
| planka | default | round 1 (95de69f) → 36d52d6 | 1: inconclusive: identity_unresolved → unchanged (on success); 1: inconclusive: identity_unresolved → changed; 3: changed → inconclusive: identity_unresolved (of 11) |
| planka | rules accepted | round 1 (95de69f) → 781b38c | 3: changed → inconclusive: identity_unresolved (of 11) |
| planka | rules accepted | 781b38c → d6f55f4 | 1: inconclusive: nondeterministic → unchanged (on success) (of 11) |
| planka | rules accepted | round 1 (95de69f) → d6f55f4 | 1: inconclusive: nondeterministic → unchanged (on success); 3: changed → inconclusive: identity_unresolved (of 11) |
| planka | rules accepted | d6f55f4 → 36d52d6 | none moved (of 11) |
| planka | rules accepted | round 1 (95de69f) → 36d52d6 | 1: inconclusive: nondeterministic → unchanged (on success); 3: changed → inconclusive: identity_unresolved (of 11) |

## Fault by fault

Each outcome is the rig's: detected, inconclusive, masked (reported as changed only by a scenario that reports a change between identical copies too) or concealed. The reasons are read from the first report of the block concerned, which is the report the rig keeps; the reports of the fault runs themselves are not kept.

### mailpit

- round 1 (95de69f): draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (5 routes)
- 781b38c: draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (5 routes)
- d6f55f4: draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (5 routes)
- 36d52d6: draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (5 routes)
- the 30 draws are the same in every column

| # | Fault | Location | default: round 1 (95de69f) | default: 781b38c | default: d6f55f4 | default: 36d52d6 | rules accepted: round 1 (95de69f) | rules accepted: 781b38c | rules accepted: d6f55f4 | rules accepted: 36d52d6 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | value_change on GET /api/v1/messages |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 2 | value_change on GET /api/v1/messages |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 3 | shift_time on GET /api/v1/tags |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 4 | type_change on GET /api/v1/info | $.RuntimeStats.SMTPAccepted | masked | masked | masked | masked | masked | masked | masked | masked |
| 5 | array_truncate on GET /api/v1/search |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 6 | fresh_identifier on GET /api/v1/search |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 7 | null_field on GET /api/v1/webui |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 8 | null_field on GET /api/v1/webui |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 9 | swap_reference on GET /api/v1/messages | $.messages[2].MessageID | **masked** | **inconclusive** | **inconclusive** | **inconclusive** | **masked** | **inconclusive** | **inconclusive** | **inconclusive** |
| 10 | status_change on GET /api/v1/info |  | masked | masked | masked | masked | masked | masked | masked | masked |
| 11 | drop_field on GET /api/v1/tags |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 12 | shift_time on GET /api/v1/tags |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 13 | drop_field on GET /api/v1/info | $.Tags.support | masked | masked | masked | masked | masked | masked | masked | masked |
| 14 | type_change on GET /api/v1/info | $.Tags.support | masked | masked | masked | masked | masked | masked | masked | masked |
| 15 | shift_time on GET /api/v1/tags |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 16 | status_change on GET /api/v1/info |  | masked | masked | masked | masked | masked | masked | masked | masked |
| 17 | value_change on GET /api/v1/tags |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 18 | swap_reference on GET /api/v1/webui |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 19 | drop_field on GET /api/v1/tags |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 20 | array_truncate on GET /api/v1/webui |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 21 | shift_time on GET /api/v1/messages | $.messages[2].Created | **masked** | **inconclusive** | **inconclusive** | **inconclusive** | **masked** | **inconclusive** | **inconclusive** | **inconclusive** |
| 22 | drop_field on GET /api/v1/search |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 23 | drop_field on GET /api/v1/webui |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 24 | swap_reference on GET /api/v1/messages | $.messages[3].ID | **masked** | **inconclusive** | **inconclusive** | **inconclusive** | **masked** | **inconclusive** | **inconclusive** | **inconclusive** |
| 25 | type_change on GET /api/v1/info | $.DatabaseSize | masked | masked | masked | masked | masked | masked | masked | masked |
| 26 | status_change on GET /api/v1/messages |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 27 | swap_reference on GET /api/v1/messages | $.messages[0].ID | **masked** | **inconclusive** | **inconclusive** | **inconclusive** | **masked** | **inconclusive** | **inconclusive** | **inconclusive** |
| 28 | drop_field on GET /api/v1/info | $.Tags.billing | masked | masked | masked | masked | masked | masked | masked | masked |
| 29 | status_change on GET /api/v1/search |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 30 | fresh_identifier on GET /api/v1/tags |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |

default: 4 of 30 draws have a different outcome between the columns:
- #9 swap_reference on GET /api/v1/messages at $.messages[2].MessageID: round 1 (95de69f): masked; 781b38c: inconclusive; d6f55f4: inconclusive; 36d52d6: inconclusive
  - round 1 (95de69f), scenarios making this request: 10 changed between identical copies (differences at $.messages[*].ID, $.messages[*].MessageID, $.messages[*].Created); 1 unchanged
  - 781b38c, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged
  - d6f55f4, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged
  - 36d52d6, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged
- #21 shift_time on GET /api/v1/messages at $.messages[2].Created: round 1 (95de69f): masked; 781b38c: inconclusive; d6f55f4: inconclusive; 36d52d6: inconclusive
  - round 1 (95de69f), scenarios making this request: 10 changed between identical copies (differences at $.messages[*].ID, $.messages[*].MessageID, $.messages[*].Created); 1 unchanged
  - 781b38c, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged
  - d6f55f4, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged
  - 36d52d6, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged
- #24 swap_reference on GET /api/v1/messages at $.messages[3].ID: round 1 (95de69f): masked; 781b38c: inconclusive; d6f55f4: inconclusive; 36d52d6: inconclusive
  - round 1 (95de69f), scenarios making this request: 10 changed between identical copies (differences at $.messages[*].ID, $.messages[*].MessageID, $.messages[*].Created); 1 unchanged
  - 781b38c, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged
  - d6f55f4, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged
  - 36d52d6, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged
- #27 swap_reference on GET /api/v1/messages at $.messages[0].ID: round 1 (95de69f): masked; 781b38c: inconclusive; d6f55f4: inconclusive; 36d52d6: inconclusive
  - round 1 (95de69f), scenarios making this request: 10 changed between identical copies (differences at $.messages[*].ID, $.messages[*].MessageID, $.messages[*].Created); 1 unchanged
  - 781b38c, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged
  - d6f55f4, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged
  - 36d52d6, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged

rules accepted: 4 of 30 draws have a different outcome between the columns:
- #9 swap_reference on GET /api/v1/messages at $.messages[2].MessageID: round 1 (95de69f): masked; 781b38c: inconclusive; d6f55f4: inconclusive; 36d52d6: inconclusive
  - round 1 (95de69f), scenarios making this request: 10 changed between identical copies (differences at $.messages[*].ID, $.messages[*].MessageID); 1 unchanged; accepted rules on the operation: clock at $.messages[*].Created
  - 781b38c, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged; accepted rules on the operation: clock at $.messages[*].Created
  - d6f55f4, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged; accepted rules on the operation: clock at $.messages[*].Created
  - 36d52d6, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged; accepted rules on the operation: clock at $.messages[*].Created
- #21 shift_time on GET /api/v1/messages at $.messages[2].Created: round 1 (95de69f): masked; 781b38c: inconclusive; d6f55f4: inconclusive; 36d52d6: inconclusive
  - round 1 (95de69f), scenarios making this request: 10 changed between identical copies (differences at $.messages[*].ID, $.messages[*].MessageID); 1 unchanged; accepted rules on the operation: clock at $.messages[*].Created
  - 781b38c, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged; accepted rules on the operation: clock at $.messages[*].Created
  - d6f55f4, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged; accepted rules on the operation: clock at $.messages[*].Created
  - 36d52d6, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged; accepted rules on the operation: clock at $.messages[*].Created
- #24 swap_reference on GET /api/v1/messages at $.messages[3].ID: round 1 (95de69f): masked; 781b38c: inconclusive; d6f55f4: inconclusive; 36d52d6: inconclusive
  - round 1 (95de69f), scenarios making this request: 10 changed between identical copies (differences at $.messages[*].ID, $.messages[*].MessageID); 1 unchanged; accepted rules on the operation: clock at $.messages[*].Created
  - 781b38c, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged; accepted rules on the operation: clock at $.messages[*].Created
  - d6f55f4, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged; accepted rules on the operation: clock at $.messages[*].Created
  - 36d52d6, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged; accepted rules on the operation: clock at $.messages[*].Created
- #27 swap_reference on GET /api/v1/messages at $.messages[0].ID: round 1 (95de69f): masked; 781b38c: inconclusive; d6f55f4: inconclusive; 36d52d6: inconclusive
  - round 1 (95de69f), scenarios making this request: 10 changed between identical copies (differences at $.messages[*].ID, $.messages[*].MessageID); 1 unchanged; accepted rules on the operation: clock at $.messages[*].Created
  - 781b38c, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged; accepted rules on the operation: clock at $.messages[*].Created
  - d6f55f4, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged; accepted rules on the operation: clock at $.messages[*].Created
  - 36d52d6, scenarios making this request: 10 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.messages[*].ID, $.messages[*].MessageID, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Dec…"); 1 unchanged; accepted rules on the operation: clock at $.messages[*].Created

Planted at and beside rules (the plantings follow the rules each engine had in force, so they are the same faults only where the rules are the same):

- round 1 (95de69f): 1 rules in force (clock GET /api/v1/messages $.messages[*].Created); planted 4, 4 had something to act on: 0 / 0 / 4 / 0 of 4 (detected / inconclusive / masked / concealed)
  - masked: null_field on GET /api/v1/messages at $.messages[0].Created [clock $.messages[*].Created]
  - masked: type_change on GET /api/v1/messages at $.messages[0].Created [clock $.messages[*].Created]
  - masked: drop_field on GET /api/v1/messages at $.messages[0].Created [clock $.messages[*].Created]
  - masked: value_change on GET /api/v1/messages at $.messages[0].ID [beside clock $.messages[*].Created]
- 781b38c: 1 rules in force (clock GET /api/v1/messages $.messages[*].Created); planted 4, 4 had something to act on: 0 / 4 / 0 / 0 of 4 (detected / inconclusive / masked / concealed)
  - inconclusive: null_field on GET /api/v1/messages at $.messages[0].Created [clock $.messages[*].Created]
  - inconclusive: type_change on GET /api/v1/messages at $.messages[0].Created [clock $.messages[*].Created]
  - inconclusive: drop_field on GET /api/v1/messages at $.messages[0].Created [clock $.messages[*].Created]
  - inconclusive: value_change on GET /api/v1/messages at $.messages[0].ID [beside clock $.messages[*].Created]
- d6f55f4: 1 rules in force (clock GET /api/v1/messages $.messages[*].Created); planted 4, 4 had something to act on: 0 / 4 / 0 / 0 of 4 (detected / inconclusive / masked / concealed)
  - inconclusive: null_field on GET /api/v1/messages at $.messages[0].Created [clock $.messages[*].Created]
  - inconclusive: type_change on GET /api/v1/messages at $.messages[0].Created [clock $.messages[*].Created]
  - inconclusive: drop_field on GET /api/v1/messages at $.messages[0].Created [clock $.messages[*].Created]
  - inconclusive: value_change on GET /api/v1/messages at $.messages[0].ID [beside clock $.messages[*].Created]
- 36d52d6: 1 rules in force (clock GET /api/v1/messages $.messages[*].Created); planted 4, 4 had something to act on: 0 / 4 / 0 / 0 of 4 (detected / inconclusive / masked / concealed)
  - inconclusive: null_field on GET /api/v1/messages at $.messages[0].Created [clock $.messages[*].Created]
  - inconclusive: type_change on GET /api/v1/messages at $.messages[0].Created [clock $.messages[*].Created]
  - inconclusive: drop_field on GET /api/v1/messages at $.messages[0].Created [clock $.messages[*].Created]
  - inconclusive: value_change on GET /api/v1/messages at $.messages[0].ID [beside clock $.messages[*].Created]

### grocy

- round 1 (95de69f): draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (27 routes)
- 781b38c: draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (27 routes)
- d6f55f4: draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (27 routes)
- 36d52d6: draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (26 routes)
- the 30 draws are NOT the same in every column (the routes reached differ, so the same seed chose different faults)
  - routes on which the candidate answered JSON in another column and not in 36d52d6: GET /api/stock/barcodes/external-lookup/12345

| # | Fault | Location | default: round 1 (95de69f) | default: 781b38c | default: d6f55f4 | default: 36d52d6 | rules accepted: round 1 (95de69f) | rules accepted: 781b38c | rules accepted: d6f55f4 | rules accepted: 36d52d6 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | draw |  | value_change on GET /api/stock/bookings/1: masked | value_change on GET /api/stock/bookings/1: detected | value_change on GET /api/stock/bookings/1: detected | value_change on GET /api/stock/bookings/1: detected | value_change on GET /api/stock/bookings/1: masked | value_change on GET /api/stock/bookings/1: detected | value_change on GET /api/stock/bookings/1: detected | value_change on GET /api/stock/bookings/1: detected |
| 2 | draw |  | drop_field on GET /api/system/db-changed-time: detected | drop_field on GET /api/system/db-changed-time: detected | drop_field on GET /api/system/db-changed-time: detected | drop_field on GET /api/system/info: detected | drop_field on GET /api/system/db-changed-time: detected | drop_field on GET /api/system/db-changed-time: detected | drop_field on GET /api/system/db-changed-time: detected | drop_field on GET /api/system/info: detected |
| 3 | draw |  | swap_reference on GET /api/stock/products/1/entries: masked | swap_reference on GET /api/stock/products/1/entries: detected, or nothing to act on | swap_reference on GET /api/stock/products/1/entries: detected, or nothing to act on | swap_reference on GET /api/stock/products/1/locations: detected, or nothing to act on | swap_reference on GET /api/stock/products/1/entries: masked | swap_reference on GET /api/stock/products/1/entries: detected, or nothing to act on | swap_reference on GET /api/stock/products/1/entries: detected, or nothing to act on | swap_reference on GET /api/stock/products/1/locations: detected, or nothing to act on |
| 4 | draw |  | null_field on GET /api/chores: masked | null_field on GET /api/chores: detected, or nothing to act on | null_field on GET /api/chores: detected, or nothing to act on | null_field on GET /api/chores: detected, or nothing to act on | null_field on GET /api/chores: masked | null_field on GET /api/chores: detected, or nothing to act on | null_field on GET /api/chores: detected, or nothing to act on | null_field on GET /api/chores: detected, or nothing to act on |
| 5 | draw |  | drop_field on GET /api/user/settings: detected | drop_field on GET /api/user/settings: detected | drop_field on GET /api/user/settings: detected | drop_field on GET /api/user/settings: detected | drop_field on GET /api/user/settings: detected | drop_field on GET /api/user/settings: detected | drop_field on GET /api/user/settings: detected | drop_field on GET /api/user/settings: detected |
| 6 | draw |  | shift_time on GET /api/stock/products/1: detected, or nothing to act on | shift_time on GET /api/stock/products/1: detected, or nothing to act on | shift_time on GET /api/stock/products/1: detected, or nothing to act on | shift_time on GET /api/stock/products/1: detected, or nothing to act on | shift_time on GET /api/stock/products/1: detected, or nothing to act on | shift_time on GET /api/stock/products/1: detected, or nothing to act on | shift_time on GET /api/stock/products/1: detected, or nothing to act on | shift_time on GET /api/stock/products/1: detected, or nothing to act on |
| 7 | draw |  | array_truncate on GET /api/users/1/permissions: detected, or nothing to act on | array_truncate on GET /api/users/1/permissions: detected, or nothing to act on | array_truncate on GET /api/users/1/permissions: detected, or nothing to act on | array_truncate on GET /api/users/1/permissions: detected, or nothing to act on | array_truncate on GET /api/users/1/permissions: detected, or nothing to act on | array_truncate on GET /api/users/1/permissions: detected, or nothing to act on | array_truncate on GET /api/users/1/permissions: detected, or nothing to act on | array_truncate on GET /api/users/1/permissions: detected, or nothing to act on |
| 8 | draw |  | value_change on GET /api/batteries: detected | value_change on GET /api/batteries: detected | value_change on GET /api/batteries: detected | value_change on GET /api/batteries: detected | value_change on GET /api/batteries: detected | value_change on GET /api/batteries: detected | value_change on GET /api/batteries: detected | value_change on GET /api/batteries: detected |
| 9 | draw |  | swap_reference on GET /api/stock/bookings/1: masked | swap_reference on GET /api/stock/bookings/1: detected, or nothing to act on | swap_reference on GET /api/stock/bookings/1: detected, or nothing to act on | swap_reference on GET /api/stock/entry/1: detected, or nothing to act on | swap_reference on GET /api/stock/bookings/1: masked | swap_reference on GET /api/stock/bookings/1: detected, or nothing to act on | swap_reference on GET /api/stock/bookings/1: detected, or nothing to act on | swap_reference on GET /api/stock/entry/1: detected, or nothing to act on |
| 10 | draw |  | value_change on GET /api/stock: masked | value_change on GET /api/stock: detected | value_change on GET /api/stock: detected | value_change on GET /api/stock: detected | value_change on GET /api/stock: masked | value_change on GET /api/stock: detected | value_change on GET /api/stock: detected | value_change on GET /api/stock: detected |
| 11 | draw |  | type_change on GET /api/user: masked | type_change on GET /api/user: detected | type_change on GET /api/user: detected | type_change on GET /api/user: detected | type_change on GET /api/user: masked | type_change on GET /api/user: detected | type_change on GET /api/user: detected | type_change on GET /api/user: detected |
| 12 | draw |  | fresh_identifier on GET /api/stock/bookings/1: masked | fresh_identifier on GET /api/stock/bookings/1: detected, or nothing to act on | fresh_identifier on GET /api/stock/bookings/1: detected, or nothing to act on | fresh_identifier on GET /api/stock/entry/1: inconclusive | fresh_identifier on GET /api/stock/bookings/1: masked | fresh_identifier on GET /api/stock/bookings/1: detected, or nothing to act on | fresh_identifier on GET /api/stock/bookings/1: detected, or nothing to act on | fresh_identifier on GET /api/stock/entry/1: inconclusive |
| 13 | draw |  | drop_field on GET /api/stock/bookings/1: masked | drop_field on GET /api/stock/bookings/1: detected | drop_field on GET /api/stock/bookings/1: detected | drop_field on GET /api/stock/entry/1: detected | drop_field on GET /api/stock/bookings/1: masked | drop_field on GET /api/stock/bookings/1: detected | drop_field on GET /api/stock/bookings/1: detected | drop_field on GET /api/stock/entry/1: detected |
| 14 | draw |  | drop_field on GET /api/chores: masked | drop_field on GET /api/chores: detected | drop_field on GET /api/chores: detected | drop_field on GET /api/chores: detected | drop_field on GET /api/chores: masked | drop_field on GET /api/chores: detected | drop_field on GET /api/chores: detected | drop_field on GET /api/chores: detected |
| 15 | draw |  | shift_time on GET /api/user/settings: detected, or nothing to act on | shift_time on GET /api/user/settings: detected, or nothing to act on | shift_time on GET /api/user/settings: detected, or nothing to act on | shift_time on GET /api/user/settings: detected, or nothing to act on | shift_time on GET /api/user/settings: detected, or nothing to act on | shift_time on GET /api/user/settings: detected, or nothing to act on | shift_time on GET /api/user/settings: detected, or nothing to act on | shift_time on GET /api/user/settings: detected, or nothing to act on |
| 16 | draw |  | value_change on GET /api/calendar/ical/sharing-link: masked | value_change on GET /api/calendar/ical/sharing-link: masked | value_change on GET /api/calendar/ical/sharing-link: masked | value_change on GET /api/calendar/ical/sharing-link: masked | value_change on GET /api/calendar/ical/sharing-link: masked | value_change on GET /api/calendar/ical/sharing-link: masked | value_change on GET /api/calendar/ical/sharing-link: masked | value_change on GET /api/calendar/ical/sharing-link: masked |
| 17 | draw |  | value_change on GET /api/user/settings/12345: detected | value_change on GET /api/user/settings/12345: detected | value_change on GET /api/user/settings/12345: detected | value_change on GET /api/user/settings/12345: detected | value_change on GET /api/user/settings/12345: detected | value_change on GET /api/user/settings/12345: detected | value_change on GET /api/user/settings/12345: detected | value_change on GET /api/user/settings/12345: detected |
| 18 | draw |  | shift_time on GET /api/calendar/ical/sharing-link: detected, or nothing to act on | shift_time on GET /api/calendar/ical/sharing-link: detected, or nothing to act on | shift_time on GET /api/calendar/ical/sharing-link: detected, or nothing to act on | shift_time on GET /api/calendar/ical/sharing-link: detected, or nothing to act on | shift_time on GET /api/calendar/ical/sharing-link: detected, or nothing to act on | shift_time on GET /api/calendar/ical/sharing-link: detected, or nothing to act on | shift_time on GET /api/calendar/ical/sharing-link: detected, or nothing to act on | shift_time on GET /api/calendar/ical/sharing-link: detected, or nothing to act on |
| 19 | draw |  | drop_field on GET /api/system/localization-strings: detected | drop_field on GET /api/system/localization-strings: detected | drop_field on GET /api/system/localization-strings: detected | drop_field on GET /api/system/time: detected | drop_field on GET /api/system/localization-strings: detected | drop_field on GET /api/system/localization-strings: detected | drop_field on GET /api/system/localization-strings: detected | drop_field on GET /api/system/time: detected |
| 20 | draw |  | type_change on GET /api/calendar/ical/sharing-link: masked | type_change on GET /api/calendar/ical/sharing-link: masked | type_change on GET /api/calendar/ical/sharing-link: masked | type_change on GET /api/calendar/ical/sharing-link: masked | type_change on GET /api/calendar/ical/sharing-link: masked | type_change on GET /api/calendar/ical/sharing-link: masked | type_change on GET /api/calendar/ical/sharing-link: masked | type_change on GET /api/calendar/ical/sharing-link: masked |
| 21 | draw |  | shift_time on GET /api/stock/bookings/1: detected, or nothing to act on | shift_time on GET /api/stock/bookings/1: detected, or nothing to act on | shift_time on GET /api/stock/bookings/1: detected, or nothing to act on | shift_time on GET /api/stock/entry/1: detected, or nothing to act on | shift_time on GET /api/stock/bookings/1: detected, or nothing to act on | shift_time on GET /api/stock/bookings/1: detected, or nothing to act on | shift_time on GET /api/stock/bookings/1: detected, or nothing to act on | shift_time on GET /api/stock/entry/1: detected, or nothing to act on |
| 22 | draw |  | drop_field on GET /api/tasks: masked | drop_field on GET /api/tasks: detected | drop_field on GET /api/tasks: detected | drop_field on GET /api/tasks: detected | drop_field on GET /api/tasks: masked | drop_field on GET /api/tasks: detected | drop_field on GET /api/tasks: detected | drop_field on GET /api/tasks: detected |
| 23 | draw |  | status_change on GET /api/system/time: detected | status_change on GET /api/system/time: detected | status_change on GET /api/system/time: detected | status_change on GET /api/tasks: detected | status_change on GET /api/system/time: detected | status_change on GET /api/system/time: detected | status_change on GET /api/system/time: detected | status_change on GET /api/tasks: detected |
| 24 | draw |  | swap_reference on GET /api/chores: detected, or nothing to act on | swap_reference on GET /api/chores: detected, or nothing to act on | swap_reference on GET /api/chores: detected, or nothing to act on | swap_reference on GET /api/chores: detected, or nothing to act on | swap_reference on GET /api/chores: detected, or nothing to act on | swap_reference on GET /api/chores: detected, or nothing to act on | swap_reference on GET /api/chores: detected, or nothing to act on | swap_reference on GET /api/chores: detected, or nothing to act on |
| 25 | draw |  | status_change on GET /api/chores/1: masked | status_change on GET /api/chores/1: detected | status_change on GET /api/chores/1: detected | status_change on GET /api/chores: detected | status_change on GET /api/chores/1: masked | status_change on GET /api/chores/1: detected | status_change on GET /api/chores/1: detected | status_change on GET /api/chores: detected |
| 26 | draw |  | array_truncate on GET /api/system/localization-strings: detected, or nothing to act on | array_truncate on GET /api/system/localization-strings: detected, or nothing to act on | array_truncate on GET /api/system/localization-strings: detected, or nothing to act on | array_truncate on GET /api/system/localization-strings: detected, or nothing to act on | array_truncate on GET /api/system/localization-strings: detected, or nothing to act on | array_truncate on GET /api/system/localization-strings: detected, or nothing to act on | array_truncate on GET /api/system/localization-strings: detected, or nothing to act on | array_truncate on GET /api/system/localization-strings: detected, or nothing to act on |
| 27 | draw |  | swap_reference on GET /api/system/config: detected, or nothing to act on | swap_reference on GET /api/system/config: detected, or nothing to act on | swap_reference on GET /api/system/config: detected, or nothing to act on | swap_reference on GET /api/system/config: detected, or nothing to act on | swap_reference on GET /api/system/config: detected, or nothing to act on | swap_reference on GET /api/system/config: detected, or nothing to act on | swap_reference on GET /api/system/config: detected, or nothing to act on | swap_reference on GET /api/system/config: detected, or nothing to act on |
| 28 | draw |  | value_change on GET /api/tasks: masked | value_change on GET /api/tasks: detected | value_change on GET /api/tasks: detected | value_change on GET /api/user: detected | value_change on GET /api/tasks: masked | value_change on GET /api/tasks: detected | value_change on GET /api/tasks: detected | value_change on GET /api/user: detected |
| 29 | draw |  | status_change on GET /api/user/settings/12345: detected | status_change on GET /api/user/settings/12345: detected | status_change on GET /api/user/settings/12345: detected | status_change on GET /api/user/settings/12345: detected | status_change on GET /api/user/settings/12345: detected | status_change on GET /api/user/settings/12345: detected | status_change on GET /api/user/settings/12345: detected | status_change on GET /api/user/settings/12345: detected |
| 30 | draw |  | swap_reference on GET /api/user/settings: detected, or nothing to act on | swap_reference on GET /api/user/settings: detected, or nothing to act on | swap_reference on GET /api/user/settings: detected, or nothing to act on | swap_reference on GET /api/user/settings: detected, or nothing to act on | swap_reference on GET /api/user/settings: detected, or nothing to act on | swap_reference on GET /api/user/settings: detected, or nothing to act on | swap_reference on GET /api/user/settings: detected, or nothing to act on | swap_reference on GET /api/user/settings: detected, or nothing to act on |

### ctfd

- round 1 (95de69f): draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (62 routes)
- 781b38c: draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (62 routes)
- d6f55f4: draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (62 routes)
- 36d52d6: draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (62 routes)
- the 30 draws are the same in every column

| # | Fault | Location | default: round 1 (95de69f) | default: 781b38c | default: d6f55f4 | default: 36d52d6 | rules accepted: round 1 (95de69f) | rules accepted: 781b38c | rules accepted: d6f55f4 | rules accepted: 36d52d6 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | null_field on GET /api/v1/challenges/12345/flags |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 2 | drop_field on GET /api/v1/scoreboard/top/2147483648 | $.data.1.account_url | detected | detected | detected | detected | **concealed** | **detected** | **detected** | **detected** |
| 3 | fresh_identifier on GET /api/v1/challenges/1/hints |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 4 | drop_field on GET /api/v1/awards/1 |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 5 | array_truncate on GET /api/v1/brackets |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 6 | fresh_identifier on GET /api/v1/challenges/1/solution |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 7 | array_truncate on GET /api/v1/unlocks |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 8 | drop_field on GET /api/v1/scoreboard/top/93 | $.success | detected | detected | detected | detected | **concealed** | **detected** | **detected** | **detected** |
| 9 | swap_reference on GET /api/v1/users/me |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 10 | array_truncate on GET /api/v1/tokens |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 11 | status_change on GET /api/v1/brackets |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 12 | shift_time on GET /api/v1/scoreboard |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 13 | array_truncate on GET /api/v1/awards/1 |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 14 | null_field on GET /api/v1/challenges/12345/files |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 15 | shift_time on GET /api/v1/scoreboard/top/2147483648 | $.data.1.solves[0].date | detected | detected | detected | detected | **concealed** | **detected** | **detected** | **detected** |
| 16 | drop_field on GET /api/v1/challenges/1/ratings |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 17 | value_change on GET /api/v1/submissions |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 18 | swap_reference on GET /api/v1/statistics/challenges/solves/percentages |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 19 | status_change on GET /api/v1/users |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 20 | array_truncate on GET /api/v1/scoreboard/top/2147483648 |  | detected | detected | detected | detected | **concealed** | **detected** | **detected** | **detected** |
| 21 | shift_time on GET /api/v1/challenges/types |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 22 | null_field on GET /api/v1/comments |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 23 | null_field on GET /api/v1/hints |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 24 | fresh_identifier on GET /api/v1/users/2/awards |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 25 | status_change on GET /api/v1/challenges/1/hints |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 26 | null_field on GET /api/v1/challenges/1 |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 27 | fresh_identifier on GET /api/v1/challenges/1/files |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 28 | null_field on GET /api/v1/hints/1 |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 29 | drop_field on GET /api/v1/tokens |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 30 | fresh_identifier on GET /api/v1/awards/1 |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |

default: 0 of 30 draws have a different outcome between the columns.

rules accepted: 4 of 30 draws have a different outcome between the columns:
- #2 drop_field on GET /api/v1/scoreboard/top/2147483648 at $.data.1.account_url: round 1 (95de69f): concealed; 781b38c: detected; d6f55f4: detected; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 unchanged; accepted rules on the operation: volatile at $, clock at $.data['1'].solves[*].date
  - 781b38c, scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.data['1'].solves[*].date
  - d6f55f4, scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.data['1'].solves[*].date
  - 36d52d6, scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.data['1'].solves[*].date
- #8 drop_field on GET /api/v1/scoreboard/top/93 at $.success: round 1 (95de69f): concealed; 781b38c: detected; d6f55f4: detected; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 unchanged; accepted rules on the operation: volatile at $, clock at $.data['1'].solves[*].date
  - 781b38c, scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.data['1'].solves[*].date
  - d6f55f4, scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.data['1'].solves[*].date
  - 36d52d6, scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.data['1'].solves[*].date
- #15 shift_time on GET /api/v1/scoreboard/top/2147483648 at $.data.1.solves[0].date: round 1 (95de69f): concealed; 781b38c: detected; d6f55f4: detected; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 unchanged; accepted rules on the operation: volatile at $, clock at $.data['1'].solves[*].date
  - 781b38c, scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.data['1'].solves[*].date
  - d6f55f4, scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.data['1'].solves[*].date
  - 36d52d6, scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.data['1'].solves[*].date
- #20 array_truncate on GET /api/v1/scoreboard/top/2147483648: round 1 (95de69f): concealed; 781b38c: detected; d6f55f4: detected; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 unchanged; accepted rules on the operation: volatile at $, clock at $.data['1'].solves[*].date
  - 781b38c, scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.data['1'].solves[*].date
  - d6f55f4, scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.data['1'].solves[*].date
  - 36d52d6, scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.data['1'].solves[*].date

Planted at and beside rules (the plantings follow the rules each engine had in force, so they are the same faults only where the rules are the same):

- round 1 (95de69f): 9 rules in force (clock GET /api/v1/awards $.data[*].date; clock GET /api/v1/awards/{award_id} $.data.date; volatile GET /api/v1/scoreboard/top/{count} $; clock GET /api/v1/scoreboard/top/{count} $.data['1'].solves[*].date; volatile GET /api/v1/teams/{team_id} $; clock GET /api/v1/tokens/{token_id} $.data.created; volatile GET /api/v1/users/{user_id} $; clock GET /api/v1/users/{user_id} $.data.created; clock GET /api/v1/users/{user_id}/awards $.data[*].date); planted 52, 36 had something to act on: 15 / 0 / 4 / 17 of 36 (detected / inconclusive / masked / concealed)
  - concealed: null_field on GET /api/v1/scoreboard/top/0 at $ [volatile $]
  - concealed: type_change on GET /api/v1/scoreboard/top/0 at $ [volatile $]
  - concealed: drop_field on GET /api/v1/scoreboard/top/0 at $ [volatile $]
  - concealed: value_change on GET /api/v1/scoreboard/top/0 at $.success [beside volatile $]
  - concealed: null_field on GET /api/v1/scoreboard/top/1 at $ [volatile $]
  - concealed: type_change on GET /api/v1/scoreboard/top/1 at $ [volatile $]
  - concealed: drop_field on GET /api/v1/scoreboard/top/1 at $ [volatile $]
  - concealed: value_change on GET /api/v1/scoreboard/top/1 at $.success [beside volatile $]
  - masked: null_field on GET /api/v1/tokens/1 at $.data.created [clock $.data.created]
  - masked: type_change on GET /api/v1/tokens/1 at $.data.created [clock $.data.created]
  - masked: drop_field on GET /api/v1/tokens/1 at $.data.created [clock $.data.created]
  - masked: value_change on GET /api/v1/tokens/1 at $.data.description [beside clock $.data.created]
  - concealed: null_field on GET /api/v1/users/2 at $ [volatile $]
  - concealed: type_change on GET /api/v1/users/2 at $ [volatile $]
  - concealed: drop_field on GET /api/v1/users/2 at $ [volatile $]
  - concealed: value_change on GET /api/v1/users/2 at $.success [beside volatile $]
  - concealed: drop_field on GET /api/v1/users/me at $ [volatile $]
  - concealed: null_field on GET /api/v1/users/2 at $.data.created [clock $.data.created]
  - concealed: type_change on GET /api/v1/users/2 at $.data.created [clock $.data.created]
  - concealed: drop_field on GET /api/v1/users/2 at $.data.created [clock $.data.created]
  - concealed: value_change on GET /api/v1/users/2 at $.data.type [beside clock $.data.created]
- 781b38c: 6 rules in force (clock GET /api/v1/awards $.data[*].date; clock GET /api/v1/awards/{award_id} $.data.date; clock GET /api/v1/scoreboard/top/{count} $.data['1'].solves[*].date; clock GET /api/v1/tokens/{token_id} $.data.created; clock GET /api/v1/users/{user_id} $.data.created; clock GET /api/v1/users/{user_id}/awards $.data[*].date); planted 36, 20 had something to act on: 16 / 0 / 4 / 0 of 20 (detected / inconclusive / masked / concealed)
  - masked: null_field on GET /api/v1/tokens/1 at $.data.created [clock $.data.created]
  - masked: type_change on GET /api/v1/tokens/1 at $.data.created [clock $.data.created]
  - masked: drop_field on GET /api/v1/tokens/1 at $.data.created [clock $.data.created]
  - masked: value_change on GET /api/v1/tokens/1 at $.data.description [beside clock $.data.created]
- d6f55f4: 6 rules in force (clock GET /api/v1/awards $.data[*].date; clock GET /api/v1/awards/{award_id} $.data.date; clock GET /api/v1/scoreboard/top/{count} $.data['1'].solves[*].date; clock GET /api/v1/tokens/{token_id} $.data.created; clock GET /api/v1/users/{user_id} $.data.created; clock GET /api/v1/users/{user_id}/awards $.data[*].date); planted 36, 20 had something to act on: 16 / 0 / 4 / 0 of 20 (detected / inconclusive / masked / concealed)
  - masked: null_field on GET /api/v1/tokens/1 at $.data.created [clock $.data.created]
  - masked: type_change on GET /api/v1/tokens/1 at $.data.created [clock $.data.created]
  - masked: drop_field on GET /api/v1/tokens/1 at $.data.created [clock $.data.created]
  - masked: value_change on GET /api/v1/tokens/1 at $.data.expiration [beside clock $.data.created]
- 36d52d6: 6 rules in force (clock GET /api/v1/awards $.data[*].date; clock GET /api/v1/awards/{award_id} $.data.date; clock GET /api/v1/scoreboard/top/{count} $.data['1'].solves[*].date; clock GET /api/v1/tokens/{token_id} $.data.created; clock GET /api/v1/users/{user_id} $.data.created; clock GET /api/v1/users/{user_id}/awards $.data[*].date); planted 36, 20 had something to act on: 16 / 0 / 4 / 0 of 20 (detected / inconclusive / masked / concealed)
  - masked: null_field on GET /api/v1/tokens/1 at $.data.created [clock $.data.created]
  - masked: type_change on GET /api/v1/tokens/1 at $.data.created [clock $.data.created]
  - masked: drop_field on GET /api/v1/tokens/1 at $.data.created [clock $.data.created]
  - masked: value_change on GET /api/v1/tokens/1 at $.data.description [beside clock $.data.created]

### traccar

- round 1 (95de69f): draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (11 routes)
- 781b38c: draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (11 routes)
- d6f55f4: draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (11 routes)
- 36d52d6: draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (11 routes)
- the 30 draws are the same in every column

| # | Fault | Location | default: round 1 (95de69f) | default: 781b38c | default: d6f55f4 | default: 36d52d6 | rules accepted: round 1 (95de69f) | rules accepted: 781b38c | rules accepted: d6f55f4 | rules accepted: 36d52d6 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | array_truncate on GET /api/devices/1 |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 2 | drop_field on GET /api/drivers |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 3 | fresh_identifier on GET /api/devices/1 |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 4 | status_change on GET /api/users |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 5 | drop_field on GET /api/drivers |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 6 | fresh_identifier on GET /api/server |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 7 | drop_field on GET /api/drivers |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 8 | array_truncate on GET /api/drivers |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 9 | swap_reference on GET /api/devices |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 10 | drop_field on GET /api/drivers |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 11 | drop_field on GET /api/maintenance |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 12 | shift_time on GET /api/commands/types |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 13 | status_change on GET /api/maintenance |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 14 | array_truncate on GET /api/attributes/computed |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 15 | fresh_identifier on GET /api/server |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 16 | status_change on GET /api/attributes/computed |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 17 | null_field on GET /api/devices |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 18 | swap_reference on GET /api/notifications |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 19 | drop_field on GET /api/geofences |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 20 | value_change on GET /api/maintenance |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 21 | shift_time on GET /api/devices |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 22 | type_change on GET /api/groups |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 23 | type_change on GET /api/notifications |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 24 | shift_time on GET /api/groups |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 25 | array_truncate on GET /api/commands/types |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 26 | drop_field on GET /api/drivers |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 27 | shift_time on GET /api/devices/1 |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 28 | type_change on GET /api/notifications |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 29 | status_change on GET /api/groups |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 30 | shift_time on GET /api/users |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |

default: 0 of 30 draws have a different outcome between the columns.

rules accepted: 0 of 30 draws have a different outcome between the columns.

Planted at and beside rules (the plantings follow the rules each engine had in force, so they are the same faults only where the rules are the same):

- round 1 (95de69f): 0 rules in force; planted 0, 0 had something to act on: 0 / 0 / 0 / 0 of 0 (detected / inconclusive / masked / concealed)
- 781b38c: 0 rules in force; planted 0, 0 had something to act on: 0 / 0 / 0 / 0 of 0 (detected / inconclusive / masked / concealed)
- d6f55f4: 0 rules in force; planted 0, 0 had something to act on: 0 / 0 / 0 / 0 of 0 (detected / inconclusive / masked / concealed)
- 36d52d6: 0 rules in force; planted 0, 0 had something to act on: 0 / 0 / 0 / 0 of 0 (detected / inconclusive / masked / concealed)

### planka

- round 1 (95de69f): draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (4 routes)
- 781b38c: draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (4 routes)
- d6f55f4: draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (4 routes)
- 36d52d6: draws NOT rebuilt reliably: default: the rig counted 23 draws with nothing to act on, and only 7 of the unlisted draws are of a kind that can find nothing in an answer: in the other runs the faulted request was not answered at all; with_rules: the rig counted 10 draws with nothing to act on, and only 7 of the unlisted draws are of a kind that can find nothing in an answer: in the other runs the faulted request was not answered at all
- the 30 draws are the same in every column

| # | Fault | Location | default: round 1 (95de69f) | default: 781b38c | default: d6f55f4 | default: 36d52d6 | rules accepted: round 1 (95de69f) | rules accepted: 781b38c | rules accepted: d6f55f4 | rules accepted: 36d52d6 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | drop_field on GET /api/projects | $.items[0].name | inconclusive | inconclusive | inconclusive | inconclusive | **inconclusive** | **inconclusive** | **inconclusive** | **detected** |
| 2 | value_change on GET /api/config |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 3 | swap_reference on GET /api/projects | $.included.projectManagers[0].projectId | **inconclusive** | **inconclusive** | **inconclusive** | **detected** | **inconclusive** | **inconclusive** | **inconclusive** | **detected** |
| 4 | status_change on GET /api/users/me |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 5 | status_change on GET /api/users |  | **detected** | **detected** | **masked** | **detected** | **detected** | **detected** | **detected** | **concealed** |
| 6 | swap_reference on GET /api/config |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 7 | status_change on GET /api/users/me |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 8 | null_field on GET /api/config |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 9 | shift_time on GET /api/users/me | $.item.createdAt | **inconclusive** | **inconclusive** | **detected** | **detected** | **inconclusive** | **inconclusive** | **detected** | **detected** |
| 10 | value_change on GET /api/users/me | $.item.language | **inconclusive** | **inconclusive** | **detected** | **detected** | detected | detected | detected | detected |
| 11 | null_field on GET /api/config |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 12 | shift_time on GET /api/users/me | $.item.createdAt | **inconclusive** | **inconclusive** | **detected** | **detected** | **inconclusive** | **inconclusive** | **detected** | **detected** |
| 13 | array_truncate on GET /api/users |  | **detected** | **detected** | **masked** | **detected** | detected | detected | detected | detected |
| 14 | status_change on GET /api/users |  | **detected** | **detected** | **masked** | **detected** | detected | detected | detected | detected |
| 15 | swap_reference on GET /api/config |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 16 | array_truncate on GET /api/config |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 17 | value_change on GET /api/users/me | $.item.deletedAt | **inconclusive** | **inconclusive** | **detected** | **detected** | detected | detected | detected | detected |
| 18 | swap_reference on GET /api/projects | $.included.boards[1].id | **inconclusive** | **inconclusive** | **inconclusive** | **detected** | inconclusive | inconclusive | inconclusive | inconclusive |
| 19 | status_change on GET /api/projects |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 20 | status_change on GET /api/config |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 21 | swap_reference on GET /api/projects | $.included.boardMemberships[0].id | **inconclusive** | **inconclusive** | **inconclusive** | **detected** | inconclusive | inconclusive | inconclusive | inconclusive |
| 22 | drop_field on GET /api/users/me | $.item.email | **inconclusive** | **inconclusive** | **detected** | **detected** | detected | detected | detected | detected |
| 23 | value_change on GET /api/users/me | $.item.isRoleLocked | **inconclusive** | **inconclusive** | **detected** | **detected** | detected | detected | detected | detected |
| 24 | swap_reference on GET /api/projects | $.included.boardMemberships[1].userId | **inconclusive** | **inconclusive** | **inconclusive** | **detected** | inconclusive | inconclusive | inconclusive | inconclusive |
| 25 | type_change on GET /api/config |  | detected | detected | detected | detected | detected | detected | detected | detected |
| 26 | value_change on GET /api/users | $.items[0].name | **inconclusive** | **inconclusive** | **masked** | **masked** | **inconclusive** | **inconclusive** | **detected** | **detected** |
| 27 | shift_time on GET /api/config |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 28 | array_truncate on GET /api/users/me |  | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on | detected, or nothing to act on |
| 29 | drop_field on GET /api/projects | $.items[0].name | inconclusive | inconclusive | inconclusive | inconclusive | inconclusive | inconclusive | inconclusive | inconclusive |
| 30 | fresh_identifier on GET /api/users | $.items[1].id | **inconclusive** | **inconclusive** | **masked** | **masked** | **inconclusive** | **inconclusive** | **concealed** | **concealed** |

default: 15 of 30 draws have a different outcome between the columns:
- #3 swap_reference on GET /api/projects at $.included.projectManagers[0].projectId: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: inconclusive; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships[*].boardId, $.included.boardMemberships[*].id, $.included.boardMemberships[*].userId, $.included.boards[*].id, $.included…")
  - 781b38c, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships[*].boardId, $.included.boardMemberships[*].id, $.included.boardMemberships[*].userId, $.included.boards[*].id, $.included…")
  - d6f55f4, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships[*].boardId, $.included.boardMemberships[*].id, $.included.boards[*].id, $.included.boards[*].projectId, $.included.projec…")
  - 36d52d6, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships[*].boardId, $.included.boardMemberships[*].id, $.included.boards[*].id, $.included.boards[*].projectId, $.included.projec…")
- #5 status_change on GET /api/users: round 1 (95de69f): detected; 781b38c: detected; d6f55f4: masked; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.items[*].id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the res…")
  - 781b38c, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.items[*].id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the res…")
  - d6f55f4, scenarios making this request: 1 changed between identical copies (differences at $.items[*].createdAt, $.items[*].id)
  - 36d52d6, scenarios making this request: 1 changed between identical copies (differences at $.items[*].id, $.items[*].createdAt)
- #9 shift_time on GET /api/users/me at $.item.createdAt: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: detected; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.item.id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the resourc…")
  - 781b38c, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.item.id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the resourc…")
  - d6f55f4, scenarios making this request: 1 inconclusive:rule_needed ("The two answers differ at $.item.createdAt, in a way that two environments differ without any difference in their code (a secret, a clock, a recorded time). Nothing on record says how to compare those…")
  - 36d52d6, scenarios making this request: 1 unchanged
- #10 value_change on GET /api/users/me at $.item.language: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: detected; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.item.id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the resourc…")
  - 781b38c, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.item.id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the resourc…")
  - d6f55f4, scenarios making this request: 1 inconclusive:rule_needed ("The two answers differ at $.item.createdAt, in a way that two environments differ without any difference in their code (a secret, a clock, a recorded time). Nothing on record says how to compare those…")
  - 36d52d6, scenarios making this request: 1 unchanged
- #12 shift_time on GET /api/users/me at $.item.createdAt: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: detected; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.item.id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the resourc…")
  - 781b38c, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.item.id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the resourc…")
  - d6f55f4, scenarios making this request: 1 inconclusive:rule_needed ("The two answers differ at $.item.createdAt, in a way that two environments differ without any difference in their code (a secret, a clock, a recorded time). Nothing on record says how to compare those…")
  - 36d52d6, scenarios making this request: 1 unchanged
- #13 array_truncate on GET /api/users: round 1 (95de69f): detected; 781b38c: detected; d6f55f4: masked; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.items[*].id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the res…")
  - 781b38c, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.items[*].id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the res…")
  - d6f55f4, scenarios making this request: 1 changed between identical copies (differences at $.items[*].createdAt, $.items[*].id)
  - 36d52d6, scenarios making this request: 1 changed between identical copies (differences at $.items[*].id, $.items[*].createdAt)
- #14 status_change on GET /api/users: round 1 (95de69f): detected; 781b38c: detected; d6f55f4: masked; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.items[*].id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the res…")
  - 781b38c, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.items[*].id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the res…")
  - d6f55f4, scenarios making this request: 1 changed between identical copies (differences at $.items[*].createdAt, $.items[*].id)
  - 36d52d6, scenarios making this request: 1 changed between identical copies (differences at $.items[*].id, $.items[*].createdAt)
- #17 value_change on GET /api/users/me at $.item.deletedAt: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: detected; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.item.id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the resourc…")
  - 781b38c, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.item.id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the resourc…")
  - d6f55f4, scenarios making this request: 1 inconclusive:rule_needed ("The two answers differ at $.item.createdAt, in a way that two environments differ without any difference in their code (a secret, a clock, a recorded time). Nothing on record says how to compare those…")
  - 36d52d6, scenarios making this request: 1 unchanged
- #18 swap_reference on GET /api/projects at $.included.boards[1].id: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: inconclusive; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships[*].boardId, $.included.boardMemberships[*].id, $.included.boardMemberships[*].userId, $.included.boards[*].id, $.included…")
  - 781b38c, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships[*].boardId, $.included.boardMemberships[*].id, $.included.boardMemberships[*].userId, $.included.boards[*].id, $.included…")
  - d6f55f4, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships[*].boardId, $.included.boardMemberships[*].id, $.included.boards[*].id, $.included.boards[*].projectId, $.included.projec…")
  - 36d52d6, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships[*].boardId, $.included.boardMemberships[*].id, $.included.boards[*].id, $.included.boards[*].projectId, $.included.projec…")
- #21 swap_reference on GET /api/projects at $.included.boardMemberships[0].id: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: inconclusive; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships[*].boardId, $.included.boardMemberships[*].id, $.included.boardMemberships[*].userId, $.included.boards[*].id, $.included…")
  - 781b38c, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships[*].boardId, $.included.boardMemberships[*].id, $.included.boardMemberships[*].userId, $.included.boards[*].id, $.included…")
  - d6f55f4, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships[*].boardId, $.included.boardMemberships[*].id, $.included.boards[*].id, $.included.boards[*].projectId, $.included.projec…")
  - 36d52d6, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships[*].boardId, $.included.boardMemberships[*].id, $.included.boards[*].id, $.included.boards[*].projectId, $.included.projec…")
- #22 drop_field on GET /api/users/me at $.item.email: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: detected; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.item.id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the resourc…")
  - 781b38c, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.item.id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the resourc…")
  - d6f55f4, scenarios making this request: 1 inconclusive:rule_needed ("The two answers differ at $.item.createdAt, in a way that two environments differ without any difference in their code (a secret, a clock, a recorded time). Nothing on record says how to compare those…")
  - 36d52d6, scenarios making this request: 1 unchanged
- #23 value_change on GET /api/users/me at $.item.isRoleLocked: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: detected; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.item.id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the resourc…")
  - 781b38c, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.item.id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the resourc…")
  - d6f55f4, scenarios making this request: 1 inconclusive:rule_needed ("The two answers differ at $.item.createdAt, in a way that two environments differ without any difference in their code (a secret, a clock, a recorded time). Nothing on record says how to compare those…")
  - 36d52d6, scenarios making this request: 1 unchanged
- #24 swap_reference on GET /api/projects at $.included.boardMemberships[1].userId: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: inconclusive; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships[*].boardId, $.included.boardMemberships[*].id, $.included.boardMemberships[*].userId, $.included.boards[*].id, $.included…")
  - 781b38c, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships[*].boardId, $.included.boardMemberships[*].id, $.included.boardMemberships[*].userId, $.included.boards[*].id, $.included…")
  - d6f55f4, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships[*].boardId, $.included.boardMemberships[*].id, $.included.boards[*].id, $.included.boards[*].projectId, $.included.projec…")
  - 36d52d6, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships[*].boardId, $.included.boardMemberships[*].id, $.included.boards[*].id, $.included.boards[*].projectId, $.included.projec…")
- #26 value_change on GET /api/users at $.items[0].name: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: masked; 36d52d6: masked
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.items[*].id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the res…")
  - 781b38c, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.items[*].id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the res…")
  - d6f55f4, scenarios making this request: 1 changed between identical copies (differences at $.items[*].createdAt, $.items[*].id)
  - 36d52d6, scenarios making this request: 1 changed between identical copies (differences at $.items[*].id, $.items[*].createdAt)
- #30 fresh_identifier on GET /api/users at $.items[1].id: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: masked; 36d52d6: masked
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.items[*].id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the res…")
  - 781b38c, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.items[*].id, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the res…")
  - d6f55f4, scenarios making this request: 1 changed between identical copies (differences at $.items[*].createdAt, $.items[*].id)
  - 36d52d6, scenarios making this request: 1 changed between identical copies (differences at $.items[*].id, $.items[*].createdAt)

rules accepted: 7 of 30 draws have a different outcome between the columns:
- #1 drop_field on GET /api/projects at $.items[0].name: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: inconclusive; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships, $.included.boards, $.included.projectManagers[*].id, and nothing establishes whether they name the same resources, so th…"); accepted rules on the operation: natural_key at the resources listed, clock at $.included.boardMemberships[*].createdAt, clock at $.included.boards[*].createdAt, clock at $.included.projectManagers[*].createdAt, clock at $.included.users[*].createdAt, clock at $.items[*].createdAt
  - 781b38c, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships, $.included.boards, $.included.projectManagers[*].id, and nothing establishes whether they name the same resources, so th…"); accepted rules on the operation: natural_key at the resources listed, clock at $.included.boardMemberships[*].createdAt, clock at $.included.boards[*].createdAt, clock at $.included.projectManagers[*].createdAt, clock at $.included.users[*].createdAt, clock at $.items[*].createdAt
  - d6f55f4, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships, $.included.boards, $.included.projectManagers[*].id, and nothing establishes whether they name the same resources, so th…"); accepted rules on the operation: natural_key at the resources listed, clock at $.included.boardMemberships[*].createdAt, clock at $.included.boards[*].createdAt, clock at $.included.projectManagers[*].createdAt, clock at $.included.users[*].createdAt, clock at $.items[*].createdAt
  - 36d52d6, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships, $.included.boards, $.included.projectManagers[*].id, and nothing establishes whether they name the same resources, so th…"); accepted rules on the operation: natural_key at the resources listed, clock at $.included.boardMemberships[*].createdAt, clock at $.included.boards[*].createdAt, clock at $.included.projectManagers[*].createdAt, clock at $.items[*].createdAt
- #3 swap_reference on GET /api/projects at $.included.projectManagers[0].projectId: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: inconclusive; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships, $.included.boards, $.included.projectManagers[*].id, and nothing establishes whether they name the same resources, so th…"); accepted rules on the operation: natural_key at the resources listed, clock at $.included.boardMemberships[*].createdAt, clock at $.included.boards[*].createdAt, clock at $.included.projectManagers[*].createdAt, clock at $.included.users[*].createdAt, clock at $.items[*].createdAt
  - 781b38c, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships, $.included.boards, $.included.projectManagers[*].id, and nothing establishes whether they name the same resources, so th…"); accepted rules on the operation: natural_key at the resources listed, clock at $.included.boardMemberships[*].createdAt, clock at $.included.boards[*].createdAt, clock at $.included.projectManagers[*].createdAt, clock at $.included.users[*].createdAt, clock at $.items[*].createdAt
  - d6f55f4, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships, $.included.boards, $.included.projectManagers[*].id, and nothing establishes whether they name the same resources, so th…"); accepted rules on the operation: natural_key at the resources listed, clock at $.included.boardMemberships[*].createdAt, clock at $.included.boards[*].createdAt, clock at $.included.projectManagers[*].createdAt, clock at $.included.users[*].createdAt, clock at $.items[*].createdAt
  - 36d52d6, scenarios making this request: 1 inconclusive:identity_unresolved ("The two environments hold different identifiers at $.included.boardMemberships, $.included.boards, $.included.projectManagers[*].id, and nothing establishes whether they name the same resources, so th…"); accepted rules on the operation: natural_key at the resources listed, clock at $.included.boardMemberships[*].createdAt, clock at $.included.boards[*].createdAt, clock at $.included.projectManagers[*].createdAt, clock at $.items[*].createdAt
- #5 status_change on GET /api/users: round 1 (95de69f): detected; 781b38c: detected; d6f55f4: detected; 36d52d6: concealed
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:nondeterministic ("Both environments gave the same answer, but the baseline answers this request differently from one moment to the next (at $.items). One matching sample of a response that varies is not evidence that t…"); accepted rules on the operation: natural_key at the resources listed, clock at $.items[*].createdAt
  - 781b38c, scenarios making this request: 1 inconclusive:nondeterministic ("Both environments gave the same answer, but the baseline answers this request differently from one moment to the next (at $.items). One matching sample of a response that varies is not evidence that t…"); accepted rules on the operation: natural_key at the resources listed, clock at $.items[*].createdAt
  - d6f55f4, scenarios making this request: 1 unchanged; accepted rules on the operation: natural_key at the resources listed, clock at $.items[*].createdAt
  - 36d52d6, scenarios making this request: 1 unchanged; accepted rules on the operation: natural_key at the resources listed, clock at $.items[*].createdAt
- #9 shift_time on GET /api/users/me at $.item.createdAt: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: detected; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.item.createdAt
  - 781b38c, scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.item.createdAt
  - d6f55f4, scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.item.createdAt
  - 36d52d6, scenarios making this request: 1 unchanged
- #12 shift_time on GET /api/users/me at $.item.createdAt: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: detected; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.item.createdAt
  - 781b38c, scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.item.createdAt
  - d6f55f4, scenarios making this request: 1 unchanged; accepted rules on the operation: clock at $.item.createdAt
  - 36d52d6, scenarios making this request: 1 unchanged
- #26 value_change on GET /api/users at $.items[0].name: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: detected; 36d52d6: detected
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:nondeterministic ("Both environments gave the same answer, but the baseline answers this request differently from one moment to the next (at $.items). One matching sample of a response that varies is not evidence that t…"); accepted rules on the operation: natural_key at the resources listed, clock at $.items[*].createdAt
  - 781b38c, scenarios making this request: 1 inconclusive:nondeterministic ("Both environments gave the same answer, but the baseline answers this request differently from one moment to the next (at $.items). One matching sample of a response that varies is not evidence that t…"); accepted rules on the operation: natural_key at the resources listed, clock at $.items[*].createdAt
  - d6f55f4, scenarios making this request: 1 unchanged; accepted rules on the operation: natural_key at the resources listed, clock at $.items[*].createdAt
  - 36d52d6, scenarios making this request: 1 unchanged; accepted rules on the operation: natural_key at the resources listed, clock at $.items[*].createdAt
- #30 fresh_identifier on GET /api/users at $.items[1].id: round 1 (95de69f): inconclusive; 781b38c: inconclusive; d6f55f4: concealed; 36d52d6: concealed
  - round 1 (95de69f), scenarios making this request: 1 inconclusive:nondeterministic ("Both environments gave the same answer, but the baseline answers this request differently from one moment to the next (at $.items). One matching sample of a response that varies is not evidence that t…"); accepted rules on the operation: natural_key at the resources listed, clock at $.items[*].createdAt
  - 781b38c, scenarios making this request: 1 inconclusive:nondeterministic ("Both environments gave the same answer, but the baseline answers this request differently from one moment to the next (at $.items). One matching sample of a response that varies is not evidence that t…"); accepted rules on the operation: natural_key at the resources listed, clock at $.items[*].createdAt
  - d6f55f4, scenarios making this request: 1 unchanged; accepted rules on the operation: natural_key at the resources listed, clock at $.items[*].createdAt
  - 36d52d6, scenarios making this request: 1 unchanged; accepted rules on the operation: natural_key at the resources listed, clock at $.items[*].createdAt

Planted at and beside rules (the plantings follow the rules each engine had in force, so they are the same faults only where the rules are the same):

- round 1 (95de69f): 9 rules in force (natural_key GET /api/projects; clock GET /api/projects $.included.boardMemberships[*].createdAt; clock GET /api/projects $.included.boards[*].createdAt; clock GET /api/projects $.included.projectManagers[*].createdAt; clock GET /api/projects $.included.users[*].createdAt; clock GET /api/projects $.items[*].createdAt; natural_key GET /api/users; clock GET /api/users $.items[*].createdAt; clock GET /api/users/me $.item.createdAt); planted 28, 28 had something to act on: 10 / 18 / 0 / 0 of 28 (detected / inconclusive / masked / concealed)
  - inconclusive: null_field on GET /api/projects at $.included.boardMemberships[0].createdAt [clock $.included.boardMemberships[*].createdAt]
  - inconclusive: type_change on GET /api/projects at $.included.boardMemberships[0].createdAt [clock $.included.boardMemberships[*].createdAt]
  - inconclusive: drop_field on GET /api/projects at $.included.boardMemberships[0].createdAt [clock $.included.boardMemberships[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.included.boardMemberships[0].id [beside clock $.included.boardMemberships[*].createdAt]
  - inconclusive: null_field on GET /api/projects at $.included.boards[0].createdAt [clock $.included.boards[*].createdAt]
  - inconclusive: type_change on GET /api/projects at $.included.boards[0].createdAt [clock $.included.boards[*].createdAt]
  - inconclusive: drop_field on GET /api/projects at $.included.boards[0].createdAt [clock $.included.boards[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.included.boards[0].id [beside clock $.included.boards[*].createdAt]
  - inconclusive: null_field on GET /api/projects at $.included.projectManagers[0].createdAt [clock $.included.projectManagers[*].createdAt]
  - inconclusive: type_change on GET /api/projects at $.included.projectManagers[0].createdAt [clock $.included.projectManagers[*].createdAt]
  - inconclusive: drop_field on GET /api/projects at $.included.projectManagers[0].createdAt [clock $.included.projectManagers[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.included.projectManagers[0].id [beside clock $.included.projectManagers[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.included.users[0].id [beside clock $.included.users[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.items[0].id [beside clock $.items[*].createdAt]
  - inconclusive: null_field on GET /api/users at $.items[0].createdAt [clock $.items[*].createdAt]
  - inconclusive: type_change on GET /api/users at $.items[0].createdAt [clock $.items[*].createdAt]
  - inconclusive: drop_field on GET /api/users at $.items[0].createdAt [clock $.items[*].createdAt]
  - inconclusive: value_change on GET /api/users at $.items[0].id [beside clock $.items[*].createdAt]
- 781b38c: 12 rules in force (natural_key GET /api/projects; clock GET /api/projects $.included.boardMemberships[*].createdAt; clock GET /api/projects $.included.boards[*].createdAt; clock GET /api/projects $.included.projectManagers[*].createdAt; clock GET /api/projects $.included.users[*].createdAt; clock GET /api/projects $.items[*].createdAt; clock GET /api/projects/1918805230397424644 $.included.projectManagers[*].createdAt; clock GET /api/projects/1918805230397424644 $.included.users[*].createdAt; clock GET /api/projects/1918805230397424644 $.item.createdAt; natural_key GET /api/users; clock GET /api/users $.items[*].createdAt; clock GET /api/users/me $.item.createdAt); planted 28, 28 had something to act on: 10 / 18 / 0 / 0 of 28 (detected / inconclusive / masked / concealed)
  - inconclusive: null_field on GET /api/projects at $.included.boardMemberships[0].createdAt [clock $.included.boardMemberships[*].createdAt]
  - inconclusive: type_change on GET /api/projects at $.included.boardMemberships[0].createdAt [clock $.included.boardMemberships[*].createdAt]
  - inconclusive: drop_field on GET /api/projects at $.included.boardMemberships[0].createdAt [clock $.included.boardMemberships[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.included.boardMemberships[0].id [beside clock $.included.boardMemberships[*].createdAt]
  - inconclusive: null_field on GET /api/projects at $.included.boards[0].createdAt [clock $.included.boards[*].createdAt]
  - inconclusive: type_change on GET /api/projects at $.included.boards[0].createdAt [clock $.included.boards[*].createdAt]
  - inconclusive: drop_field on GET /api/projects at $.included.boards[0].createdAt [clock $.included.boards[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.included.boards[0].id [beside clock $.included.boards[*].createdAt]
  - inconclusive: null_field on GET /api/projects at $.included.projectManagers[0].createdAt [clock $.included.projectManagers[*].createdAt]
  - inconclusive: type_change on GET /api/projects at $.included.projectManagers[0].createdAt [clock $.included.projectManagers[*].createdAt]
  - inconclusive: drop_field on GET /api/projects at $.included.projectManagers[0].createdAt [clock $.included.projectManagers[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.included.projectManagers[0].id [beside clock $.included.projectManagers[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.included.users[0].id [beside clock $.included.users[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.items[0].id [beside clock $.items[*].createdAt]
  - inconclusive: null_field on GET /api/users at $.items[0].createdAt [clock $.items[*].createdAt]
  - inconclusive: type_change on GET /api/users at $.items[0].createdAt [clock $.items[*].createdAt]
  - inconclusive: drop_field on GET /api/users at $.items[0].createdAt [clock $.items[*].createdAt]
  - inconclusive: value_change on GET /api/users at $.items[0].id [beside clock $.items[*].createdAt]
- d6f55f4: 12 rules in force (natural_key GET /api/projects; clock GET /api/projects $.included.boardMemberships[*].createdAt; clock GET /api/projects $.included.boards[*].createdAt; clock GET /api/projects $.included.projectManagers[*].createdAt; clock GET /api/projects $.included.users[*].createdAt; clock GET /api/projects $.items[*].createdAt; clock GET /api/projects/1918862560325534724 $.included.projectManagers[*].createdAt; clock GET /api/projects/1918862560325534724 $.included.users[*].createdAt; clock GET /api/projects/1918862560325534724 $.item.createdAt; natural_key GET /api/users; clock GET /api/users $.items[*].createdAt; clock GET /api/users/me $.item.createdAt); planted 28, 28 had something to act on: 13 / 15 / 0 / 0 of 28 (detected / inconclusive / masked / concealed)
  - inconclusive: null_field on GET /api/projects at $.included.boardMemberships[0].createdAt [clock $.included.boardMemberships[*].createdAt]
  - inconclusive: type_change on GET /api/projects at $.included.boardMemberships[0].createdAt [clock $.included.boardMemberships[*].createdAt]
  - inconclusive: drop_field on GET /api/projects at $.included.boardMemberships[0].createdAt [clock $.included.boardMemberships[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.included.boardMemberships[0].id [beside clock $.included.boardMemberships[*].createdAt]
  - inconclusive: null_field on GET /api/projects at $.included.boards[0].createdAt [clock $.included.boards[*].createdAt]
  - inconclusive: type_change on GET /api/projects at $.included.boards[0].createdAt [clock $.included.boards[*].createdAt]
  - inconclusive: drop_field on GET /api/projects at $.included.boards[0].createdAt [clock $.included.boards[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.included.boards[0].id [beside clock $.included.boards[*].createdAt]
  - inconclusive: null_field on GET /api/projects at $.included.projectManagers[0].createdAt [clock $.included.projectManagers[*].createdAt]
  - inconclusive: type_change on GET /api/projects at $.included.projectManagers[0].createdAt [clock $.included.projectManagers[*].createdAt]
  - inconclusive: drop_field on GET /api/projects at $.included.projectManagers[0].createdAt [clock $.included.projectManagers[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.included.projectManagers[0].id [beside clock $.included.projectManagers[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.included.users[0].id [beside clock $.included.users[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.items[0].id [beside clock $.items[*].createdAt]
  - inconclusive: value_change on GET /api/users at $.items[0].id [beside clock $.items[*].createdAt]
- 36d52d6: 9 rules in force (natural_key GET /api/projects; clock GET /api/projects $.included.boardMemberships[*].createdAt; clock GET /api/projects $.included.boards[*].createdAt; clock GET /api/projects $.included.projectManagers[*].createdAt; clock GET /api/projects $.items[*].createdAt; clock GET /api/projects/1918879603745620996 $.included.projectManagers[*].createdAt; clock GET /api/projects/1918879603745620996 $.item.createdAt; natural_key GET /api/users; clock GET /api/users $.items[*].createdAt); planted 20, 20 had something to act on: 6 / 14 / 0 / 0 of 20 (detected / inconclusive / masked / concealed)
  - inconclusive: null_field on GET /api/projects at $.included.boardMemberships[0].createdAt [clock $.included.boardMemberships[*].createdAt]
  - inconclusive: type_change on GET /api/projects at $.included.boardMemberships[0].createdAt [clock $.included.boardMemberships[*].createdAt]
  - inconclusive: drop_field on GET /api/projects at $.included.boardMemberships[0].createdAt [clock $.included.boardMemberships[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.included.boardMemberships[0].id [beside clock $.included.boardMemberships[*].createdAt]
  - inconclusive: null_field on GET /api/projects at $.included.boards[0].createdAt [clock $.included.boards[*].createdAt]
  - inconclusive: type_change on GET /api/projects at $.included.boards[0].createdAt [clock $.included.boards[*].createdAt]
  - inconclusive: drop_field on GET /api/projects at $.included.boards[0].createdAt [clock $.included.boards[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.included.boards[0].id [beside clock $.included.boards[*].createdAt]
  - inconclusive: null_field on GET /api/projects at $.included.projectManagers[0].createdAt [clock $.included.projectManagers[*].createdAt]
  - inconclusive: type_change on GET /api/projects at $.included.projectManagers[0].createdAt [clock $.included.projectManagers[*].createdAt]
  - inconclusive: drop_field on GET /api/projects at $.included.projectManagers[0].createdAt [clock $.included.projectManagers[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.included.projectManagers[0].id [beside clock $.included.projectManagers[*].createdAt]
  - inconclusive: value_change on GET /api/projects at $.items[0].id [beside clock $.items[*].createdAt]
  - inconclusive: value_change on GET /api/users at $.items[0].id [beside clock $.items[*].createdAt]
