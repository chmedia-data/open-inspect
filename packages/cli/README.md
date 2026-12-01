# @open-inspect/cli (`oi`)

`oi` starts, follows, continues, and stops Open-Inspect sessions from the terminal, and pulls a
session's changes into your local checkout. It authenticates with a
[personal access token](../docs/content/docs/integrations/personal-access-tokens.mdx), the same way
the [MCP server](../mcp-server/README.md) does, and shares its control-plane client
(`@open-inspect/shared/control-plane-client`).

```bash
cd ~/src/widgets                      # a checkout of acme/widgets on branch feature/x
oi run "make the flaky retry test deterministic"
oi send <session> "now add a changelog entry"
oi sync <session>                      # apply the agent's changes here
```

## Setup

1. Issue a token in the web app under **Settings › Access tokens**. For everything `oi` does, grant
   `sessions.read`, `sessions.create`, `sessions.collaborate`, `sessions.lifecycle`, and
   `repositories.use` (or `environments.use`). `oi ls`, `oi follow`, `oi models`, and `oi sync` need
   only `sessions.read`. Without `memories.manage_own`, `oi run` starts sessions without your
   personal memory, and `oi send` is refused on a session that includes anyone's personal memory. A
   prompt sent with the token runs your personal MCP connections only when it also holds
   `mcp_connections.use`.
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

| Command                      | What it does                                                                            | Route(s)                                                     |
| ---------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `oi run <prompt>`            | Start a session on the current repository and branch, send the prompt, follow it        | `POST /sessions`, `POST /sessions/:id/prompt`, then follow   |
| `oi follow <session>`        | Stream the running prompt (or the latest) until it finishes                             | `GET /sessions/:id/events`, `GET /sessions/:id/messages`     |
| `oi send <session> <prompt>` | Continue a session with another prompt and follow it; it queues behind a running prompt | `POST /sessions/:id/prompt`, then follow                     |
| `oi stop <session>`          | Stop the running prompt; the session and its sandbox stay                               | `POST /sessions/:id/stop`                                    |
| `oi ls`                      | Recent sessions, newest first                                                           | `GET /sessions`                                              |
| `oi models`                  | Enabled models (`--all` for the whole catalog), their harnesses and reasoning efforts   | `GET /models`                                                |
| `oi sync <session>`          | Apply the session's changes to the local working tree                                   | `GET /sessions/:id/diff`, `GET /sessions/:id/diff/…/files/…` |

`<session>` is a session id or its web app link. A prompt of `-` is read from stdin. `oi --help`
lists every flag. Every command takes `--json`.

### `oi run`

The repository comes from the git remote of the current branch's upstream, else `origin`, else the
only remote; https, ssh and scp-style URLs are understood, and GitLab subgroup owners stay whole.
The branch is the upstream branch, else the current branch when the remote has it, else the
repository's default branch. The sandbox clones from the remote, so `oi run` tells you when local
commits are unpushed or the working tree is dirty: the session will not see those. Override with
`--repo owner/name` and `--branch name`; pick the agent with `--model`, `--harness` (`opencode`,
`claude`, `codex`), and `--reasoning`; name it with `--title`. `--detach` starts the session, prints
its id, and returns.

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

### Exit status

| Status | Meaning                                                                           |
| ------ | --------------------------------------------------------------------------------- |
| 0      | Success                                                                           |
| 1      | The prompt failed, a request was refused, or sync left conflicts or skipped files |
| 2      | Usage or configuration error                                                      |
| 3      | The control plane could not be reached (or timed out)                             |
| 130    | Detached from `follow` with Ctrl-C; the session was not stopped                   |

## Development

```bash
npm test -w @open-inspect/cli        # unit tests; the git and sync tests use temporary repositories
npm run typecheck -w @open-inspect/cli
npm run build -w @open-inspect/cli
```
