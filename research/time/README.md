# Expiry and its time reference

Two installations return an expiry one second later than a control in every read. One uses a
clock that is one second ahead and keeps the same lifetime. The other keeps the same clock and
extends the lifetime by one second. The hypothesis is that their expiry traces remain identical
at every sampled instant, and that an issue time from the same clock distinguishes them.

Run `node --test research/time/reference.test.mjs`. The experiment uses six fixed ticks across
one hour in local, in-process fixtures. The first check compares complete request paths, statuses
and JSON bodies. The second compares elapsed lifetimes after adding the corresponding issue
time. Each control and each candidate has six observations in both checks.

A policy that tolerates the first candidate solely because the observed values differ by one
second also tolerates the lifetime regression on this trace. A policy that treats a common shift
as a behavioural change reports both. An issue-time relationship makes the lifetime testable.
Using it in a comparison would require evidence that both values refer to the same issuance and
clock. This experiment measures what the observations can establish independently of the current
comparison engine.
