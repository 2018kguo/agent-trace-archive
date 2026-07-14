# Agent Trace Archive

`agent-trace-archive` is a small, opt-in CLI that preserves Codex and Claude Code
session JSONL files for named repositories. It is designed for a team that wants
durable, longitudinal evidence of how engineers use coding agents without
silently collecting unrelated local history.

It is intentionally conservative:

- It archives only sessions whose recorded `cwd` is inside a repository selected
  during setup. A session without a matching working directory is ignored.
- Raw transcripts are compressed and stored as immutable SHA-256-addressed blobs.
  Metadata records the engineer, repository, provider, session ID, time range,
  and record count; it does not copy an absolute local path.
- The client stages locally first. Network outages leave an encrypted-by-filesystem
  local outbox that is retried by the next run, rather than losing a session.
- The shared service has no transcript viewer and no automatic Slack publishing.
  `report --format slack` produces aggregate, metadata-only text that a human or
  a separate bot can post after applying the team's retention and privacy policy.

This is an archive, not employee monitoring software. Get explicit engineering
consent, restrict access to the data, set a retention policy, and do not point it
at repositories or homes that the engineer has not approved.

## 1. Start the shared ingest service

On a small team-controlled VM or an internal Docker host, clone this repository,
copy `.env.example` to `.env`, replace the token with `openssl rand -hex 32`, and
start it:

```sh
docker compose up -d --build
curl http://127.0.0.1:8787/health
```

Put it behind the company VPN or an HTTPS reverse proxy before exposing it beyond
localhost. Back up the `trace-archive-data` Docker volume. The service accepts
only token-authenticated immutable uploads and provides a metadata aggregate at
`GET /v1/reports/summary`.

For a local smoke test, run this instead:

```sh
TRACE_ARCHIVE_TOKEN="$(openssl rand -hex 32)" \
  agent-trace-archive serve --root ./data --host 127.0.0.1
```

## 2. Install and enroll an engineer

The tool has no runtime dependencies beyond Node 20+. Once this repository is on
GitHub, the repeatable installation command is:

```sh
npm install --global github:2018kguo/agent-trace-archive
```

Each engineer enrolls only repositories they approve. Linked Git worktrees of
each enrolled repository are included under the same repository ID. This
archives once immediately, then installs a user-level schedule every six hours
(`launchd` on macOS, a user `systemd` timer on Linux):

```sh
export TRACE_ARCHIVE_TOKEN='the-shared-ingest-token'
agent-trace-archive init \
  --engineer 'jane@example.com' \
  --repo arca=/Users/jane/src/arca \
  --repo website=/Users/jane/src/website \
  --classify \
  --max-classification-chars 6000 \
  --max-classifications-per-run 25 \
  --endpoint 'https://traces.example.internal'
agent-trace-archive doctor
```

The initial command writes a mode-`0600` config at
`~/.agent-trace-archive/config.json`, including the ingest token so the scheduled
job does not depend on an interactive shell. Treat that file as a credential.
Use `--no-schedule` for a trial, `run` to sync on demand, and `unschedule` to
remove automation. Without `--endpoint`, `init` remains fully local and writes
the archive to `~/.agent-trace-archive/archive` (or `--destination`).

## 3. Export an aggregate to Slack

From an enrolled machine pointed at the shared service:

```sh
agent-trace-archive report --since 2026-07-01 --format slack
```

Example output contains counts by engineer, repository, and provider, but never
transcript text. Feed that output to an approved Slack workflow if desired.

For a portable, metadata-only single file (the recommended handoff), run:

```sh
agent-trace-archive export --out ./agent-trace-metadata.jsonl.gz
```

The gzip JSONL begins with an export manifest and then has one metadata record
per immutable snapshot. It is convenient to import into a data warehouse,
SQLite/DuckDB, or a notebook. A full raw-transcript bundle is intentionally a
separate opt-in command:

```sh
agent-trace-archive export --include-transcripts --out ./agent-traces.tar.gz
```

To post an export and its aggregate summary into an approved Slack channel, give
the command a channel ID (not a channel name). The bot needs the `files:write`
scope and membership in that channel:

```sh
export SLACK_BOT_TOKEN='xoxb-...'
agent-trace-archive slack-export --channel C01234567
```

That sends the metadata-only JSONL gzip. To deliberately send raw transcripts,
make the data-bearing choice explicit:

```sh
agent-trace-archive slack-export --channel C01234567 --include-transcripts
```

The raw option uploads the full `.tar.gz` session bundle. The Slack flow uses
Slack's current external-upload sequence.

## Operations

- `agent-trace-archive run` reads only changed source files. A session that is
  still being written becomes a new immutable snapshot on its next modification.
- Uploads are idempotent. A duplicate SHA-256 is acknowledged without replacing
  prior data, so multiple retries are safe.
- `agent-trace-archive doctor` checks local paths and the service health endpoint.
- The ingest service's default maximum compressed object size is 250 MiB. It keeps
  blobs under `objects/` and metadata under `metadata/`; back up both together.
- Change the shared token by rolling the service token, then re-running `init`
  for each enrolled engineer. Rotate it if a laptop is lost.
- `--classify` is explicitly opt-in. It sends at most 12,000 characters from
  user-message excerpts in each approved session to OpenRouter, then stores the
  model's short category, tags, and summary in metadata. It never sends tool
  output or assistant messages. The default is `deepseek/deepseek-v4-flash`;
  override with `--model` or limit further with `--max-classification-chars`.
  The client uses four concurrent classification requests by default; tune it
  with `--classification-concurrency` if the team's OpenRouter limits differ.
  To keep the scheduler short and predictable, it classifies at most 25 pending
  snapshots per run by default; control this with `--max-classifications-per-run`.
  Adjust an enrolled machine later with `agent-trace-archive classification-limit --max 25`.

## Supported sources

| Source | Default location | Repository association |
| --- | --- | --- |
| Codex | `~/.codex/sessions/**/*.jsonl` | `session_meta.payload.cwd` or `turn_context.payload.cwd` |
| Claude Code | `~/.claude/projects/**/*.jsonl` | first record with `cwd` |

Use `--codex-root` and `--claude-root` during `init` to support nonstandard home
directories. The source handling is deliberately isolated in `src/discovery.mjs`
so adding another agent is a small, auditable adapter rather than a broad rewrite.

## Development

```sh
npm test
node bin/agent-trace-archive.mjs help
```
