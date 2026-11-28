# Managed-execution executor on Google Cloud: deployment plan

Status: **plan for approval, 28 November 2026. Nothing has been purchased, provisioned or deployed.**
The owner approved the direction (a dedicated Rust execution server outside Cloudflare, $10 a
month to start, on GCP) and reserved approval of the specific configuration. This is that
configuration, with one alternative and the open questions. Cloudflare stays the control plane.

Prices were read on 28 November 2026 (Google's free-tier page directly; network prices through a
search summary of Google's pricing page). **Confirm every figure in Google's pricing calculator
before approving**; the ones I could not read first-hand are marked †.

> **Changed since this plan was written (28 November 2026).** The executor is now implemented
> locally (`crates/parity-executor`) and takes its work by **outbound polling**: it opens every
> connection to the control plane and listens on nothing. The Cloudflare Tunnel in the diagram
> below, the Access application and the DNS record of question 4 in §8 are therefore not needed.
> Credentials are opened by the supervisor and passed to the run process, not decrypted in it,
> and the job carries the tenant id. [`ARCHITECTURE.md`](./ARCHITECTURE.md) has the design, the
> evidence, and the full list of differences and open decisions (its §7). The firewall and the
> service unit in this directory are designs that have **not been run on a real host**.
> Everything else here, including "nothing has been provisioned", still stands.

## 1. What is being deployed

One small Linux virtual machine that does exactly one thing: receive a signed comparison job from
the Cloudflare control plane, run the existing Parity engine against the two authorised
environments, stream progress back, and return the report. It holds no customer data at rest, has
no database, and accepts no connection from the internet.

```
Browser → Workspace Worker (auth, tenancy, limits, host verification, queue, results)
               │  signed job: plan, limits, authorised hosts, credentials sealed to the executor
               ▼
          Cloudflare Tunnel  ←── outbound connection made by the VM; no inbound port is open
               ▼
   ┌──────────────── VM (GCP, dedicated project) ────────────────┐
   │ cloudflared (own user)      talks only to Cloudflare          │
   │ parity-executor (own user)  verifies the job, starts one      │
   │     child process per run ──▶ engine + pinned resolver ──────────▶ baseline / candidate
   │ nftables, per user          denies private, metadata, internal │   (public addresses only,
   └──────────────────────────────────────────────────────────────┘    from one static address)
```

## 2. Recommended configuration (A): one Compute Engine VM

| Item | Choice | Monthly cost |
|---|---|---|
| Project | A new GCP project used for nothing else, with its own billing budget | — |
| Machine | `e2-micro` (2 shared vCPU, 1 GB), Container-Optimized OS, in `us-central1` | $0 inside the free tier ("1 non-preemptible e2-micro VM instance per month" in us-west1, us-central1 or us-east1); about $6–7† in any other region |
| Disk | 10 GB standard persistent disk | $0 (30 GB-months are free) |
| Address | One reserved regional static external IPv4, attached | about $3.65† ($0.005 an hour in use) |
| IPv6 | Dual-stack subnet with an external IPv6 address | Price not confirmed† |
| Outbound traffic | Requests are small; responses are inbound and free | 1 GB a month free; then about $0.12 a GB† on the premium tier |
| Image registry | Artifact Registry, one image of about 20 MB | $0 (0.5 GB free†) |
| Logs | Cloud Logging, metadata only | $0 (well inside the free allowance†) |
| Tunnel | Cloudflare Tunnel with an Access service token | $0 |
| **Total** | | **about $4 a month in a free-tier US region; about $10–11 in Europe** |

Why a VM rather than a serverless container: three of the owner's requirements are enforced
below our own code only on a machine we control. The firewall can be bound to the executor's
user, so even a bug in the executor cannot reach the metadata service or a private range; the
egress address is one static IPv4 (and IPv6) that customers can allow-list; and there is no
shared platform proxy between our validated address and the connection.

The region is a real decision, not a detail: a free-tier region is in the United States, and
customer API responses pass through the executor's memory there. If any early customer needs
processing to stay in the EU, use `europe-west1` and accept about $10–11.

## 3. Alternative (B): Cloud Run

| | A. VM | B. Cloud Run, second generation |
|---|---|---|
| Per-run isolation | A child process per run, limits by cgroup; our responsibility | One container instance per request with concurrency 1; the platform's responsibility. Stronger |
| Patching | Container-Optimized OS updates itself; still a machine to watch | None |
| Host-level egress deny | nftables per user, plus VPC egress rules | VPC egress rules only (with Direct VPC egress). The metadata service cannot be firewalled from inside the instance |
| Static egress address | The VM's own | Needs Cloud NAT and a reserved address: about $1 + $3.65† a month, plus $0.045 a GiB† processed |
| IPv6 egress | Yes | **Not confirmed** |
| Idle cost | The address, about $3.65† | The NAT and address, about $4.65†; compute scales to zero |
| Maximum run length | Ours to set | 60 minutes per request† |

B is the better choice if per-run isolation by the platform matters more than host-level egress
control. It depends on two things I have not verified: IPv6 egress through Cloud NAT from Cloud
Run, and that VPC egress rules apply to all of its outbound traffic. If the owner prefers B,
those two are tested first.

## 4. How each requirement is met

| Requirement | Mechanism | Where it is enforced |
|---|---|---|
| **Destination authorisation** | The control plane verifies that the workspace controls each host (DNS TXT or well-known token) and puts the host list in the job. The job is signed with the control plane's Ed25519 key; the executor holds only the public key and refuses a job whose signature, expiry or run id does not check. A request to a host that is not in the signed list is refused before any DNS lookup | Control plane, then executor |
| **Connection-time IP validation** | The engine's HTTP client is given our own resolver. For every request and every redirect hop it resolves the name, drops every address in the deny-list below, and hands the client only the addresses that remain; the client connects to those addresses and no others, using the original name for TLS. A name that resolves only to denied addresses fails. URL hosts that are IP literals are refused. No proxy settings are read from the environment | Executor code |
| **Restricted outbound networking** | nftables rules matched on the executor's user: allow TCP 443 (and 80 or another port only where the job says the host was verified with it) to public addresses; drop everything in the deny-list, including the metadata address, whatever the code asked for. The same ranges are denied again by VPC egress firewall rules. `cloudflared` runs as a different user allowed to reach only Cloudflare | Host and network, independently of the code |
| **Credential isolation** | Credentials travel inside the job, sealed to the executor's public key by the Worker, so the tunnel and its logs carry ciphertext. They are decrypted in the child process of that run, registered with the redactor, never written to disk, and gone when the process exits. The VM's service account has no roles, so a token from the metadata service opens nothing | Worker, executor |
| **Per-run resource limits** | Each run is a child process in its own cgroup: memory ceiling, CPU quota, a wall-clock deadline, a request budget, a response-size cap, bounded concurrency. Limits come from the signed job and are capped again by the executor's own maximums. At most two runs at once on this machine; the control plane queues the rest | Executor, kernel |
| **Cancellation** | The control plane sends a signed cancel for a run id. The executor signals the child, which stops sending, runs teardown for anything it created, and returns a partial report marked cancelled; after a grace period it is killed. A dropped control connection cancels too | Executor |
| **Tenant separation** | One process per run, no shared connection pool, cache or temporary directory between runs; nothing persisted. The executor never learns which workspace a run belongs to beyond an opaque run id | Executor |

Deny-list, in code, in nftables and in the VPC rules: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`,
`127.0.0.0/8`, `169.254.0.0/16` (the metadata service is here), `172.16.0.0/12`, `192.0.0.0/24`,
`192.0.2.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`,
`224.0.0.0/4`, `240.0.0.0/4`; `::/128`, `::1/128`, `::ffff:0:0/96`, `64:ff9b::/96`,
`64:ff9b:1::/48`, `2001:db8::/32`, `2002::/16`, `fc00::/7` (includes `fd00:ec2::254`),
`fe80::/10`, `ff00::/8`; the VM's own subnet and the project's VPC ranges; Parity's own and
Cloudflare's addresses.

## 5. What has to be built

| Piece | Size | Notes |
|---|---|---|
| `parity-executor` binary | New crate, small | A job server around the existing engine. The engine is unchanged, so local, CI and cloud results are the same by construction |
| Pinned resolver and deny-list | Small, heavily tested | The security core; unit tests for every range and for rebinding between lookups |
| Job format, signing, sealing | Small | Ed25519 signatures, X25519 sealed credentials; keys generated on the owner's side |
| Control-plane side | Medium | Queue consumer, Workflow step that calls the executor, progress relay to the Durable Object |
| Image and host configuration | Small | One container image, a startup script for nftables and users, kept in this directory |

## 6. Gates before a single customer destination is reachable

These repeat §12 of `MANAGED_EXECUTION.md` for this machine. Each has a recorded result or the
executor stays internal.

1. From the deployed VM, with the code-level check disabled in a test build: every range in the
   deny-list is unreachable (firewall alone). With the firewall disabled in a test: every range is
   refused (code alone). Both layers must hold independently.
2. A name that answers a public address to the first lookup and a private one to the next never
   produces a connection to the second, on first requests and on redirects, over IPv4 and IPv6.
3. The metadata service is unreachable from the executor's user by address and by name.
4. A job with a bad signature, an expired one, a replayed one, and one naming an unlisted host are
   each refused.
5. A run that exceeds each limit is stopped and says which; two concurrent runs cannot see each
   other's memory, files or credentials.
6. Cancel stops new requests within one request and returns a partial report.
7. The egress address is the reserved one across restarts and a week of use.
8. A traced run shows no credential in any log line, on the VM or in Cloudflare.

## 7. Spending safeguards

- A billing budget on the project at $10 with alerts at 50%, 90% and 100%. A budget alert does
  not stop spending; the cap is structural: one fixed-size VM, no autoscaling, no managed
  services that bill per use.
- The executor's own limits bound outbound traffic: a request budget per run, a run budget per
  workspace per day, a global daily budget, and a switch in the control plane that stops new runs.

## 8. What I need approved before provisioning

1. **Configuration A or B.**
2. **Region**: `us-central1` (about $4 a month, data processed in the US) or `europe-west1`
   (about $10–11).
3. **A new GCP project and billing account link**, and who owns them.
4. **Cloudflare Tunnel and an Access application** for the executor's hostname (a DNS record on
   `x1991labs.com`; DNS changes need your say-so).
5. **Who generates and holds** the job-signing key and the executor's sealing key.

Nothing is created until these are answered.
