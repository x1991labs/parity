---
title: Installation
description: How the Parity CLI is distributed, how to verify it, and the environment variables it reads.
section: Get started
order: 2
---

# Installation

Parity is pre-release (v0.1.0) and proprietary. **The CLI is not distributed publicly yet**: there is no download, package or install script. The CLI will be free to use when it is released.

| | Status |
|---|---|
| Prebuilt binaries for Linux (x86-64 and arm64, glibc and static), macOS (Apple silicon and Intel) and Windows (x86-64), with a signed list of SHA-256 checksums | Built and rehearsed; not published. Planned for the first public release |
| Install scripts (`sh` and PowerShell) that verify the signature before installing | Written and rehearsed; not published |
| Homebrew | A formula is prepared and was rehearsed on macOS and Linux; the tap is not public |
| npm or other package managers | Not planned yet |

Until then, the [interactive demo](https://parity.x1991labs.com/demo) shows real reports without installing anything. The rest of this page describes the CLI as it works today.

## Verify

```bash
parity --version
```

```text
parity 0.1.0
```

`parity --help` lists the commands:

| Command | What it does |
|---|---|
| `parity init` | Creates `parity.yaml`, finding the API description on disk or from the running baseline. Never prompts. |
| `parity import` | Turns a HAR recording, cURL commands, a Postman collection or an API description into scenario files. |
| `parity validate` | Checks the configuration and scenario sources without sending requests. |
| `parity compare` | Compares the baseline and candidate environments. |
| `parity report` | Renders an existing report as terminal output, Markdown, JUnit, HTML or JSON. |
| `parity upload` | Sends a report to a hosted workspace. Optional. |

Every command accepts `--color auto|always|never`, `--no-color` and `-q, --quiet`.

## Start a project

In the repository of the API you want to test:

```bash
parity init
```

```text
  + ./openapi.json
  + ./parity.yaml
  + ./tests/parity/example.yaml.txt

  Found the OpenAPI description at http://localhost:8080/openapi.json (14 operations).

  Next:
    1. Start both versions of your API (http://localhost:8080 and http://localhost:8081).
    2. parity compare    compare their behaviour
```

`init` looks for an OpenAPI or Swagger document in the usual places on disk (`openapi.yaml`, `openapi.json`, `api/openapi.yaml`, `docs/openapi.yaml`, `spec/openapi.yaml`, `swagger.yaml` and a few more). If there is none, it [asks the running baseline](./importing.md#finding-the-description) for one. With no description at all it says how to start from a recording, cURL commands or a Postman collection instead. The workflow it writes is a template (`.yaml.txt`), not a scenario, so nothing fails on a first run. It refuses to overwrite an existing `parity.yaml` unless you pass `--force`.

| Flag | Default | Meaning |
|---|---|---|
| `--baseline <URL>` | `http://localhost:8080` | Baseline URL written to the configuration |
| `--candidate <URL>` | `http://localhost:8081` | Candidate URL written to the configuration |
| `--openapi <FILE>` | auto-detected | OpenAPI document to generate scenarios from |
| `--dir <DIR>` | `.` | Directory to initialise |
| `--no-discover` | off | Do not ask the baseline for its description |
| `--bearer-env <NAME>` | none | Environment variable holding a bearer token. Used to ask for the description and written to the configuration as `${NAME}`, never as its value |
| `--header-env <HEADER=NAME>` | none | The same for a credential sent in another header |
| `--force` | off | Overwrite existing files |

## Update and uninstall

The CLI is a single binary. Updating means replacing it; uninstalling means deleting it. Reports record the version of the tool that produced them in `run.tool.version`.

Parity keeps no global state. The only files it writes are the ones you ask for: by default `.parity/report.json` next to your configuration.

## Environment variables

Flags take precedence over environment variables, which take precedence over `parity.yaml`.

| Variable | Equivalent flag | Meaning |
|---|---|---|
| `PARITY_CONFIG` | `--config` | Path to the configuration file (default `parity.yaml` in the working directory) |
| `PARITY_BASELINE_URL` | `--baseline` | Baseline environment URL |
| `PARITY_CANDIDATE_URL` | `--candidate` | Candidate environment URL |
| `PARITY_BASELINE_REVISION` | `--baseline-revision` | Revision (commit SHA, tag) deployed as the baseline |
| `PARITY_CANDIDATE_REVISION` | `--candidate-revision` | Revision deployed as the candidate |
| `PARITY_PULL_REQUEST` | `--pull-request` | Pull request number recorded in the report |
| `PARITY_API_URL` | `--api-url` | Hosted workspace URL for uploads (default `https://parity.x1991labs.com`) |
| `PARITY_TOKEN` | — | Project token for `--upload` and `parity upload`. Read from the environment only, never from a flag or the configuration |
| `CI` | `--ci` | Any truthy value switches `compare` to non-interactive output |
| `NO_COLOR` | `--no-color` | Disables colour |

Any other variable can be referenced from `parity.yaml` as `${NAME}`; see [Configuration](./configuration.md#environment-interpolation).

In GitHub Actions the CLI also reads `GITHUB_REPOSITORY`, `GITHUB_REF`, `GITHUB_HEAD_REF`, `GITHUB_SERVER_URL` and `GITHUB_RUN_ID` to record where a run came from, and `GITHUB_ACTIONS` to decide whether to print annotations.
