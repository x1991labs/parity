# Measuring human onboarding

Status: **protocol only. No person has been timed.** Every onboarding figure in `REMEDIATION.md`
is a count of commands and lines, or the wall-clock time of the tool, measured by a script that
already knew what to type. Neither is the time a person needs.

The target is a meaningful first comparison within 60 to 120 seconds, for a supported API, with
two suitable environments already running. This is how to find out whether that is true.

## Who

Someone who has not seen Parity, its documentation or this repository, and who has an HTTP/JSON
API of their own with two versions they can run. Not a colleague who has watched it being built.
One person is an anecdote; record each one separately and do not average fewer than five.

## What they are given

- The public installation page and nothing else. No private repository access.
- No help while the clock runs. Questions are written down and answered afterwards.

## What is timed

Screen recording with a visible clock, from the moment they open the installation page. Four
moments, each a timestamp:

| Mark | Moment |
|---|---|
| T0 | Installation page opened |
| T1 | `parity --version` prints a version |
| T2 | First `parity compare` finishes, whatever it says |
| T3 | First run they call useful: at least one scenario unchanged on a successful response, or one changed that they recognise as a real difference between their versions |

Report T1−T0 (installation), T2−T1 (first result) and T3−T1 (first meaningful result)
separately. **T3−T1 is the number the target is about.** The tool's own run time is read from the
report (`run.duration_ms`) and reported next to it, so that waiting for the tool and working out
what to type are not confused.

## What is written down

- Operating system, how Parity was installed, and every warning the system showed.
- The kind of API: framework, how it is described (OpenAPI, Swagger 2, nothing), how it
  authenticates, whether identifiers are generated per environment.
- Every command typed, including the wrong ones.
- Every file edited by hand, and the number of lines.
- Every point at which they stopped to read documentation, and which page.
- Every message from the tool that they misread or could not act on.
- Whether the first run reported changes between two versions they believe are identical, and
  what those were.
- Whether they reached T3 at all. Not reaching it is a result.

## What it does not show

Whether the comparison was right. That is what the held-out evaluation measures. A person can be
onboarded quickly onto a tool that then misleads them.
