# Acceptance round 1: the applications

Written on 28 November 2026, **before any of these applications was started** and before any
of them was run through Parity by anyone. `ENGINE_QUALITY.md` §4 is the protocol.

What was done to choose them: recalled from general knowledge of the projects, and each image
tag was looked up in its registry (`docker manifest inspect`, `docker buildx imagetools
inspect`) to confirm that a `linux/arm64` image exists and to record its size and digest.
No container was started and no image was pulled. Everything under "expected" below is
therefore a belief, to be confirmed or corrected when the target is prepared; corrections are
recorded at the bottom of this file and never by editing the selection.

Not eligible, because the engine's developers have seen them (nor forks or close relatives):
Directus, PostgREST, httpbin in any implementation, Gitea/Forgejo/Gogs, json-server, Vikunja,
Meilisearch, Mealie, Gotify, Homebox, Swagger Petstore.

## The rules, and how the six meet them

| Rule | Met by |
|---|---|
| Six different web frameworks | gorilla/mux · Slim 4 · Express · Flask-RESTX · Jersey (JAX-RS) on Jetty · Sails.js |
| At least four languages | Go, PHP, TypeScript/JavaScript (two), Python, Java: five |
| At least two generate their own identifiers per installation | Mailpit (random message identifiers), Planka (identifiers drawn from the installation's clock and sequence). CTFd and Grocy also issue per-installation tokens |
| At least one serves no API description | Planka 1.x. (Traccar is not known to serve one either; to be confirmed) |
| At least one compared with writes | Unleash |
| At least one needs a sign-in step to obtain a token | Planka (`POST /api/access-tokens`), Traccar (`POST /api/session/token`), CTFd (session, then `POST /api/v1/tokens`) |
| Independent open-source applications, HTTP/JSON API, arm64 image, self-contained or one database | All six; Unleash and Planka each use one PostgreSQL container |

## The six

Image references are the multi-architecture index digests seen on 28 November 2026. Sizes are
the compressed `linux/arm64` layers.

### 1. Mailpit

- **Project:** axllent/mailpit, an email testing server with a web interface and REST API.
- **Image:** `axllent/mailpit:latest` = `axllent/mailpit@sha256:23a2ef85bc50853ab3093645d1d64679afd8887e89da5e48a88940c172591a4e` (14 MB).
- **Language / framework:** Go, gorilla/mux.
- **Describes its API:** expected Swagger 2 served by the application under `/api/v1/` (`swagger.json`).
- **Authenticates:** HTTP Basic, the same account on both copies (`MP_UI_AUTH`).
- **Identifiers:** every stored message gets a random identifier from the installation.
- **Seeding:** messages sent through its own `POST /api/v1/send`, tagged; messages refer to tags.
- **Compared:** **read-only.** The description contains "delete all messages" and "send a message"; the first of 20 identical runs would empty or grow the mailbox the other 19 depend on.
- **Why:** small, widely deployed, described, per-installation identifiers with a natural key (subject) the rig knows, timestamps of arrival that differ between copies.

### 2. Grocy

- **Project:** grocy/grocy, household and groceries management. Container by LinuxServer.io.
- **Image:** `lscr.io/linuxserver/grocy:latest` = `lscr.io/linuxserver/grocy@sha256:ef5ea5094aa2ed32df74528c4bdd94713679038c97add02045d881550c2a59a8` (87 MB).
- **Language / framework:** PHP, Slim 4. SQLite inside the container.
- **Describes its API:** expected OpenAPI 3 at `/api/openapi/specification`.
- **Authenticates:** an API key in the header `GROCY-API-KEY`, created per installation.
- **Identifiers:** numeric, from the database.
- **Seeding:** locations, quantity units, product groups and products that refer to them, through the generic `/api/objects/{entity}` routes.
- **Compared:** **read-only.** The write routes include consuming stock, undoing bookings and removing users; reads are what a new user would compare first.
- **Why:** a credential in a header that is neither bearer nor basic; a description with generic routes whose path parameter is an entity name; many resources that refer to each other.

### 3. Unleash

- **Project:** Unleash/unleash, feature-flag management.
- **Image:** `unleashorg/unleash-server:latest` = `unleashorg/unleash-server@sha256:025cd8b003a70cceb88427ca393c377ca6503a210d95fdee54d21610d51f7ed0` (96 MB). One `postgres:17-alpine` container (`postgres@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73`, already on this machine) with one database per copy.
- **Language / framework:** TypeScript on Node, Express.
- **Describes its API:** expected OpenAPI 3 at `/docs/openapi.json`.
- **Authenticates:** an admin API token set at start-up (`INIT_ADMIN_API_TOKENS`), sent in `Authorization`; the same token on both copies.
- **Identifiers:** names chosen by the user (flags, projects, tags) and numeric identifiers.
- **Seeding:** a project, tag types and tags, feature flags in the project with strategies and tags.
- **Compared:** **with writes**, exactly as `parity init` leaves it. The write operations have typed request bodies and create named resources, which is the case writes are meant to cover; both copies start from the same state.
- **Why:** the application with writes; a large typed description; resources addressed by name; an event log that records every write with a time.

### 4. CTFd

- **Project:** CTFd/CTFd, a capture-the-flag competition platform.
- **Image:** `ctfd/ctfd:latest` = `ctfd/ctfd@sha256:84aff1e50b6a6f931b5da90c6f5b7c623ba4583217a9b00e9d4c1b7c53b9739f` (178 MB). SQLite inside the container.
- **Language / framework:** Python, Flask with Flask-RESTX.
- **Describes its API:** expected Swagger 2 at `/api/v1/swagger.json`.
- **Authenticates:** `Authorization: Token ctfd_…`. The token is obtained by signing in (a session) and asking for one (`POST /api/v1/tokens`); each installation issues its own.
- **Identifiers:** numeric.
- **Seeding:** challenges, with flags, hints and tags that refer to them, and users.
- **Compared:** **read-only.** Writes include removing users and resetting configuration.
- **Why:** sign-in to obtain a token; a credential with a scheme of its own; a first-run setup the rig has to complete; routes that answer differently to administrators and to the public.

### 5. Traccar

- **Project:** traccar/traccar, a GPS tracking server.
- **Image:** `traccar/traccar:latest` = `traccar/traccar@sha256:b32d9346adf46df7c33c58577e17ad60f6feadd1f3cd87c876041f6c79317ef1` (224 MB). Embedded H2 database.
- **Language / framework:** Java, Jersey (JAX-RS) on Jetty.
- **Describes its API:** not known. The project publishes an OpenAPI file in its repository; whether the server serves it is to be found out. If it serves none, the reference is omitted and the target is a list of curl commands.
- **Authenticates:** the first registered user is the administrator; a bearer token is obtained with `POST /api/session/token` after signing in. Each installation issues its own.
- **Identifiers:** numeric.
- **Seeding:** groups, devices in groups, geofences, drivers.
- **Compared:** **read-only** (writes include removing the only user and changing server settings).
- **Why:** the Java application; sign-in to obtain a token; a public route (`/api/server`) next to protected ones.

### 6. Planka

- **Project:** plankanban/planka, a kanban board.
- **Image:** `ghcr.io/plankanban/planka:1.26.3` = `ghcr.io/plankanban/planka@sha256:e469d724985db3f560ef0aa2218d54536212459bf8ecbdbc9fd995fc3cbe29db` (about 130 MB). The 1.x line is pinned because it is the line known to serve no description. One `postgres:17-alpine` container with one database per copy.
- **Language / framework:** JavaScript on Node, Sails.js.
- **Describes its API:** it does not.
- **Authenticates:** `POST /api/access-tokens` with a user name and password returns a bearer token; each installation issues its own.
- **Identifiers:** large numbers, as strings, generated by each installation from its clock and a sequence; they differ between the two copies for every resource.
- **Seeding:** a project, a board, lists, labels, and at least five cards in lists.
- **Compared:** the 8 to 12 requests a user would already have as curl commands. **Read-only**; there is no generation to restrict.
- **Why:** the application with no description; per-installation identifiers in every address and every reference; sign-in to obtain a token.

## The reserve list, in order

An application that cannot be made to run is replaced by the first entry of this list that
keeps every rule above true (an entry that would break a rule, for example by repeating a
framework, is passed over and that is recorded too). Replacements are recorded at the bottom
of this file.

| # | Application | Image (digest seen 28 November 2026) | Language / framework | Description | Authentication | Why it is here |
|---|---|---|---|---|---|---|
| R1 | Linkding (bookmarks) | `sissbruecker/linkding:latest-alpine` = `@sha256:04e67acd04f1f1b3edd1bdd36fcf0dd5efaf8cdd99444e14be92c608575fa87a` (51 MB) | Python, Django REST Framework | None expected | `Authorization: Token …`, created with the application's own command | A second application without a description; simple writes |
| R2 | Shlink (short links) | `shlinkio/shlink:stable` = `@sha256:248d38c8d7fdba90d9e0c3c7ea9e73ef73ec9f54f7f46faf8f369153cc889aab` (111 MB) | PHP, Mezzio | None expected | `X-Api-Key`, set at start-up | Short codes generated per installation; no description |
| R3 | Flipt 1.x (feature flags) | `flipt/flipt:v1.59.0` = `@sha256:f55635e76ca9e070346acf5529762ac5f402c8afa9cbd589319d739c30f27a43` (37 MB) | Go, chi with gRPC-gateway | Not known | Static bearer token | UUIDs generated per installation for variants, rules and constraints |
| R4 | Pi-hole 6 | `pihole/pihole:latest` = `@sha256:66c798d79a95c2691f280329c3611dba1746117c61c9f331907ca35a06a52778` (43 MB) | C, CivetWeb | Served by the application, expected under `/api/docs` | Sign-in returns a session identifier | Sign-in; a sixth language |

## What is not allowed after this file is committed

- No application is swapped except by the reserve rule above.
- `parity`, and anything under `crates/`, is not run against any of these applications while
  the targets are prepared. Preparation uses `curl`/`fetch` and the applications' own tools.

## Corrections and replacements

Recorded on 28 November 2026, after the six were started and prepared by hand (`curl`, and
`scripts/eval/verify-targets.mjs`, which does not run Parity). The selection above is as it
was committed (`59f5472`); nothing in it was edited.

**No application was replaced.** All six ran at the first attempt; the reserve list is unused.
None of the four reserve images was pulled or started.

What was found, against what was expected:

| Application | Version found | Expected | Found |
|---|---|---|---|
| Mailpit | image as pinned | Swagger 2 under `/api/v1/` | `/api/v1/swagger.json`, 26 operations. It is behind the same HTTP Basic sign-in as the API (401 without). `/livez` and `/readyz` are public |
| Grocy | 4.7.1 | OpenAPI 3 at `/api/openapi/specification` | OpenAPI 3.1, 87 operations, **behind the API key** (401 without). The key is created by signing in to the web interface as the built-in account. Stock entries and bookings carry identifiers the installation makes up (`stock_id`, `transaction_id`), so Grocy also counts under "own identifiers" |
| Unleash | image as pinned | OpenAPI 3 at `/docs/openapi.json`; a project to seed | OpenAPI 3.0.3, 219 operations, public. The open-source edition cannot create projects, so everything is seeded in the built-in `default` project. Strategies get an identifier from the installation. The token is accepted with and without `Bearer` |
| CTFd | 3.8.9 | Swagger 2 at `/api/v1/swagger.json`; `Authorization: Token …` | As expected, 137 operations, public. **The token is only looked at when the request also carries `Content-Type: application/json`**; without it protected routes answer 302 to the sign-in page. That costs two more hand-written lines. `/api/v1/users`, `/scoreboard` and `/notifications` are public |
| Traccar | 6.17.0 | Not known whether a description is served | **None is served** (`/api/openapi.yaml`, `/api/openapi.json`, `/openapi.json`, `/api/swagger.json`: 404). The target is twelve curl commands. With Planka that makes two applications without a description and four with one |
| Planka | 1.26.3 | No description | None (`/api-docs` and `/api/docs` answer with the web application's page). Identifiers differ between the copies for every resource, as expected |

The six rules still hold with these facts: six frameworks, five languages; own identifiers in
Mailpit, Planka, Grocy (stock) and Unleash (strategies); no description in Traccar and Planka;
writes in Unleash; sign-in for a token in CTFd, Traccar and Planka.

**Parity was not run against any of the ten applications, by hand or through the harness.**
