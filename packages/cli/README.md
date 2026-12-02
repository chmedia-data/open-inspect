# @open-inspect/cli (`oi`)

`oi` starts, follows, continues, and stops Open-Inspect sessions from the terminal, reads what a
session did (its prompts, timeline, and diff), pulls a session's changes into your local checkout,
and lists and manages automations, managed skills, and MCP servers. It authenticates with a
[personal access token](../docs/content/docs/integrations/personal-access-tokens.mdx), the same way
the [MCP server](../mcp-server/README.md) does, and shares its control-plane client
(`@open-inspect/shared/control-plane-client`) and its multi-request operations
(`@open-inspect/shared/control-plane-operations`). Every MCP tool has an `oi` command; see
[Parity with the MCP server](#parity-with-the-mcp-server).

```bash
cd ~/src/widgets                      # a checkout of acme/widgets on branch feature/x
oi run "make the flaky retry test deterministic"
oi send <session> "now add a changelog entry"
oi show <session>                      # its prompts, their status, and the final answer
oi diff <session>                      # what it changed; oi diff <session> <path> for a patch
oi sync <session>                      # apply the agent's changes here
```

## Setup

1. Issue a token in the web app under **Settings › Access tokens**. For the session commands, grant
   `sessions.read`, `sessions.create`, `sessions.collaborate`, `sessions.lifecycle`, and
   `repositories.use` (or `environments.use`). `oi ls`, `oi show`, `oi events`, `oi diff`,
   `oi follow`, `oi models`, and `oi sync` need only `sessions.read`. Without `memories.manage_own`,
   `oi run` starts sessions without your personal memory, and `oi send` is refused on a session that
   includes anyone's personal memory. A prompt sent with the token runs your personal MCP
   connections only when it also holds `mcp_connections.use`. The automation, skill, and MCP server
   commands need the grants listed under [Parity with the MCP server](#parity-with-the-mcp-server).

2. Build it:

   ```bash
   npm run build -w @open-inspect/shared
   npm run build -w @open-inspect/cli
   ```

   and put it on your `PATH`, for example `ln -s "$PWD/packages/cli/dist/index.js" ~/.local/bin/oi`.

3. Configure it:

   | Variable                         | Meaning                                                                                                                                                                            |
   | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `OPEN_INSPECT_CONTROL_PLANE_URL` | Control plane base URL. Must be `https://`, or `http://` on a loopback host. `--url` overrides it.                                                                                 |
   | `OPEN_INSPECT_TOKEN`             | The token (`oi_pat_…`).                                                                                                                                                            |
   | `OPEN_INSPECT_TOKEN_FILE`        | A file holding the token, used when `OPEN_INSPECT_TOKEN` is unset. Defaults to `~/.config/open-inspect/token` (`$XDG_CONFIG_HOME` is honored). `oi` warns when others can read it. |
   | `OPEN_INSPECT_WEB_URL`           | Optional. The web app's origin, so `oi` prints links to sessions.                                                                                                                  |

   `oi` never prints the token, and refuses a URL that would send it in cleartext. On the pilot, the
   control plane is `http://localhost:8787` through the SSM port forward; when the tunnel is down,
   every command says it cannot reach the control plane and exits with status 3.

## Commands

| Command                           | What it does                                                                            | Route(s)                                                                            |
| --------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `oi run <prompt>`                 | Start a session on the current repository and branch, send the prompt, follow it        | `POST /sessions`, `POST /sessions/:id/prompt`, then follow                          |
| `oi new [prompt]`                 | Start a session, optionally with a first prompt, print its id, and return               | `POST /sessions`, `POST /sessions/:id/prompt`                                       |
| `oi follow <session>`             | Stream the running prompt (or the latest) until it finishes                             | `GET /sessions/:id/events`, `GET /sessions/:id/messages`                            |
| `oi send <session> <prompt>`      | Continue a session with another prompt and follow it; it queues behind a running prompt | `POST /sessions/:id/prompt`, then follow                                            |
| `oi stop <session>`               | Stop the running prompt; the session and its sandbox stay                               | `POST /sessions/:id/stop`                                                           |
| `oi ls`                           | Recent sessions, newest first                                                           | `GET /sessions`                                                                     |
| `oi show <session>`               | The session's prompts with their status and error, and the latest prompt's final answer | `GET /sessions/:id/messages`, `GET /sessions/:id/events`                            |
| `oi events <session>`             | One page of the session's event timeline                                                | `GET /sessions/:id/events`                                                          |
| `oi diff <session> [path]`        | The files the session changed, or one file's patch; never applies anything              | `GET /sessions/:id/diff`, `GET /sessions/:id/diff/…/files/…`                        |
| `oi sync <session>`               | Apply the session's changes to the local working tree                                   | `GET /sessions/:id/diff`, `GET /sessions/:id/diff/…/files/…`                        |
| `oi models`                       | Enabled models (`--all` for the whole catalog), their harnesses and reasoning efforts   | `GET /models`                                                                       |
| `oi mcp-servers`                  | MCP servers, their scope, and your connection status for personal ones                  | `GET /mcp-servers`, `GET /mcp-connections/status`                                   |
| `oi automations ls`               | Automations with their trigger and last firing                                          | `GET /automations`                                                                  |
| `oi automations create`           | Create an automation; it is enabled at once                                             | `POST /automations`                                                                 |
| `oi automations trigger <id>`     | Run an automation now, outside its schedule                                             | `POST /automations/:id/trigger`                                                     |
| `oi automations invocations <id>` | Recent firings, newest first, each with the runs it launched                            | `GET /automations/:id/invocations`                                                  |
| `oi automations runs <id> [run]`  | The runs of recent firings, or one run                                                  | `GET /automations/:id/invocations`, `GET /automations/:id/runs/:runId`              |
| `oi skills ls`                    | Managed skills, alphabetically, with where each was imported from                       | `GET /skills`                                                                       |
| `oi skills import <owner/name>`   | Create a skill from a SKILL.md in a repository                                          | `POST /skills/import/preview`, `POST /skills/import`                                |
| `oi skills update <skill>`        | Re-import a skill from the repository it came from                                      | `GET /skills/:id`, `POST /skills/:id/reimport/preview`, `POST /skills/:id/reimport` |

`<session>` is a session id or its web app link. A prompt of `-` is read from stdin. `oi --help`
lists every flag. Every command takes `--json`, which prints what the route returned (for `oi show`,
with the final answer added; for `oi automations runs` without a run id, the runs of the invocations
read).

### `oi run` and `oi new`

The repository comes from the git remote of the current branch's upstream, else `origin`, else the
only remote; https, ssh and scp-style URLs are understood, and GitLab subgroup owners stay whole.
The branch is the upstream branch, else the current branch when the remote has it, else the
repository's default branch. The sandbox clones from the remote, so `oi run` tells you when local
commits are unpushed or the working tree is dirty: the session will not see those. Override with
`--repo owner/name` and `--branch name`, or start from an environment with `--environment env_…`
instead of a repository; pick the agent with `--model`, `--harness` (`opencode`, `claude`, `codex`),
and `--reasoning`; name it with `--title`; set who sees it with `--visibility` (`team`, `workspace`,
`private`). The sandbox runs every enabled MCP server in scope unless you pick them with
`--mcp <server id>` (repeatable; ids from `oi mcp-servers`) or none with `--no-mcp`. `--detach`
starts the session, prints its id, and returns.

`oi new` takes the same options, but the prompt is optional and it never follows: it creates the
session, sends the prompt when there is one, prints the session id, and returns. It is the
`create_session` MCP tool.

### `oi follow`

Prints the agent's text as it arrives, one line per tool call (`* bash npm test`), failures in place
(`! bash failed: …`), pushes and artifacts such as pull requests, and a final line with the outcome,
duration, and cost. It exits 0 when the prompt completed and 1 when it failed. Ctrl-C detaches: the
session keeps running, and `oi follow <session>` picks it up again (exit status 130).
`--message <id>` follows a specific prompt; `--interval` sets the poll interval in seconds.

`follow` polls; it does not stream. The web app streams over the session WebSocket, but the socket
needs a token from `POST /sessions/:id/ws-token`, which does not accept personal access tokens. The
events and messages routes do. Each poll reads the newest page of events and stops paging as soon as
it reaches events it has already seen, so a quiet session costs one request per poll. Text parts are
stored cumulatively and tool calls are updated in place, so `oi` prints only what each poll added.
With `--json`, it prints one JSON line per new or changed event, then a result line.

### `oi sync`

Applies the session's diff to the working tree of a checkout of the same repository.

- It syncs the whole diff against the session's base commit the first time, and after that only what
  changed since the previous sync from this checkout. It records what it synced at
  `refs/oi/sync/<session>` (a commit on top of the base, never on a branch). `--full` re-applies the
  whole diff against the base instead.
- It rebuilds the session's tree from the base commit and each file's patch, then applies the
  difference with `git apply --3way`. A change that conflicts with yours is left in the file with
  conflict markers and the path unmerged, as after `git merge`; it is reported, never dropped, and
  `oi sync` exits 1. If git cannot apply the changes at all (for example a new file would overwrite
  an untracked one), nothing changes.
- It refuses a working tree with uncommitted changes. `--force` stages your edits to the files the
  session touched, so the three-way merge keeps them as "ours".
- `git apply --3way` stages what it applies: review with `git diff --cached`.
- Binary files, files too large for the session diff, submodule changes, and files beyond the diff's
  file limit carry no content in the diff and are listed as skipped; `oi sync` then exits 1. Pure
  renames, mode changes, and empty files are applied from their metadata.
- The session's base commit must exist locally; `oi sync` fetches it from the matching remote when
  it is missing.
- The diff is the one the session captured last, after its latest prompt; `oi sync` prints when it
  was captured. `--dry-run` lists what would change without touching anything.

### `oi show`, `oi events`, `oi diff`

These only read.

- `oi show <session>` lists the session's prompts oldest first, each with its status (`pending`,
  `processing`, `completed`, `failed`), and its `errorMessage` when it failed, then the final answer
  to the latest prompt that has started: the agent's last text part, read from that prompt's `token`
  events. `--no-answer` skips that read. `--limit` (at most 100) and `--cursor` page through older
  prompts.
- `oi events <session>` prints one page of the timeline, oldest first, one line per event; the route
  pages newest first, so `--cursor` (printed when there is more) reaches further back. `--limit`
  defaults to 100 and is at most 200. `--type` and `--message` filter by event type and prompt.
- `oi diff <session>` lists the latest captured diff: its revision, and per repository the changed
  files with status letter (`A`, `M`, `D`, `R`, `T`, `U`, `S`), line counts, and whether a file has
  no patch (binary, too large, metadata only). `oi diff <session> <path>` prints that file's patch
  (matched by its path, or its old path for a rename); `--repo` picks the repository when the
  session changed the path in several. `--revision <id> --file-id <id>` reads a patch by its ids, as
  the `get_session_diff_file` MCP tool does. Nothing is applied; `oi sync` does that.

### `oi mcp-servers`

Lists every MCP server with its id, type, whether it is enabled, its auth mode, its repository
scope, and for personal (`user_oauth`) servers your connection status. `--repo owner/name` lists
only the servers in scope for that repository. Without `mcp_connections.use` on the token the status
is `unknown`, and `oi` says so. The ids are what `--mcp` takes.

### `oi automations`

- `ls` lists automations: id, enabled or paused, trigger, last firing, name. Filter with `--search`
  (a non-blank name fragment), `--repo owner/name` (or `--owner` and `--repo-name` separately), and
  page with `--limit` (at most 100) and `--cursor`.
- `create` creates an automation, enabled at once, so a schedule starts firing at its next cron
  occurrence: give it the schedule it should keep. `--name` and `--instructions` (`-` reads stdin)
  are required. `--trigger` defaults to `schedule`; a schedule takes `--cron` and `--tz` (default
  UTC, which is rarely the hour you mean), the event triggers take `--event` and optionally
  `--trigger-config <json>`. A `sentry` trigger needs Sentry's client secret: `--sentry-secret-file`
  reads it from a file (or `-` for stdin), never from the command line. Targets are
  `--repo owner/name[@branch]` and `--environment env_…` (both repeatable). `--team`, `--model`,
  `--harness`, `--reasoning`, and `--mcp` (repeatable) work as for `oi run`. A webhook trigger's key
  is printed once; the control plane keeps only its hash.
- `trigger <id>` runs an automation now, as an extra run outside its schedule. It fails with 409
  while a run of the automation is active, and the run uses no permission the token lacks.
- `invocations <id>` lists recent firings, newest first, each with its child runs (one per target)
  or why it was skipped. `--limit` is at most 100.
- `runs <id>` lists the runs of those firings; `runs <id> <run>` reads one run, with its status,
  failure reason, and the session it ran in (`oi show` or `oi events` on that session shows what it
  did).

### `oi skills`

- `ls` lists managed skills alphabetically: id, name, enabled, revision, where it is assigned, and
  the repository it was imported from (`editor` for one written in the web app).
- `import <owner/name>` creates a skill from a `SKILL.md`: `--ref` (default branch otherwise),
  `--path` for its directory, `--name` to override the name in its frontmatter. It previews the
  source and confirms the import against the previewed digests in one step, so a source that moved
  in between is refused rather than stored unreviewed. A skill is stored unassigned unless you give
  `--global`, `--for-repo owner/name`, or `--for-env env_…` (repeatable); an unassigned skill loads
  in no session. A name that is taken is refused before anything is written; re-import that skill
  with `update`.
- `update <skill>` re-imports a skill from the repository and directory it was imported from; only
  `--ref` may move. It pins the write to the revision it read, so a concurrent edit fails it rather
  than being lost, and says whether a revision was added.

### Refusals

Every command acts as the token's owner, narrowed to the token's grant. When the control plane
refuses with `403 permission_required`, `oi` prints the permission the token was not granted. When a
route refuses without naming one, `oi` names what that command needs. Either way it exits 1 and
never prints the token.

### Parity with the MCP server

Each MCP tool has a command doing the same requests, with the same page caps and argument checks and
the same grant:

| MCP tool                      | `oi` command                                          | Grant the token needs                                                                                               |
| ----------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `create_session`              | `oi new` (or `oi run`, which also follows)            | `sessions.create`, plus `repositories.use` or `environments.use`, and `sessions.collaborate` when a prompt is given |
| `send_prompt`                 | `oi send`                                             | `sessions.collaborate`                                                                                              |
| `stop_session`                | `oi stop`                                             | `sessions.lifecycle`                                                                                                |
| `list_sessions`               | `oi ls`                                               | `sessions.read`                                                                                                     |
| `get_session_messages`        | `oi show`                                             | `sessions.read`                                                                                                     |
| `get_session_events`          | `oi events`                                           | `sessions.read`                                                                                                     |
| `get_session_diff`            | `oi diff <session>`                                   | `sessions.read`                                                                                                     |
| `get_session_diff_file`       | `oi diff <session> <path>`, or `--revision --file-id` | `sessions.read`                                                                                                     |
| `list_models`                 | `oi models --all`                                     | `sessions.read`                                                                                                     |
| `list_mcp_servers`            | `oi mcp-servers`                                      | `mcp_servers.read`, plus `mcp_connections.use` for personal connection status                                       |
| `list_automations`            | `oi automations ls`                                   | `automations.read`                                                                                                  |
| `create_automation`           | `oi automations create`                               | `automations.create` and `sessions.create`, plus `repositories.use` or `environments.use` for its targets           |
| `trigger_automation`          | `oi automations trigger`                              | `automations.trigger.own` (or `.any`), plus `sessions.create`, and `repositories.use` or `environments.use`         |
| `list_automation_invocations` | `oi automations invocations`                          | `automations.read`                                                                                                  |
| `get_automation_run`          | `oi automations runs <id> <run>`                      | `automations.read`                                                                                                  |
| `list_skills`                 | `oi skills ls`                                        | `skills.read`                                                                                                       |
| `import_skill_from_git`       | `oi skills import`                                    | `skills.read` and `skills.manage`                                                                                   |
| `update_skill_from_git`       | `oi skills update`                                    | `skills.read` and `skills.manage`                                                                                   |

Environments have no listing route that accepts a token, so neither offers one; pass an environment
id you have from the web app.

### Exit status

| Status | Meaning                                                                                                                 |
| ------ | ----------------------------------------------------------------------------------------------------------------------- |
| 0      | Success                                                                                                                 |
| 1      | A request was refused or failed, the prompt failed, a path was not in the diff, or sync left conflicts or skipped files |
| 2      | Usage or configuration error                                                                                            |
| 3      | The control plane could not be reached (or timed out)                                                                   |
| 130    | Detached from `follow` with Ctrl-C; the session was not stopped                                                         |

## Development

```bash
npm test -w @open-inspect/cli        # unit tests; the git and sync tests use temporary repositories
npm run typecheck -w @open-inspect/cli
npm run build -w @open-inspect/cli
```
