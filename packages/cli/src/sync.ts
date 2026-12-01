/**
 * `oi sync`: bring a session's changes into the local working tree.
 *
 * The session diff is the sandbox checkout's net state against the commit the session started
 * from (`baseSha`), one patch per file. Rather than apply those patches straight onto the working
 * tree, sync rebuilds the session's tree locally and applies the difference with git's own
 * three-way machinery:
 *
 * 1. Start a temporary index at `baseSha` and apply each file's patch to it (`git apply --cached`).
 *    Files the diff carries without a patch (pure renames, mode changes, empty files) are written
 *    from their metadata; binary, oversized, submodule and unmerged files cannot be, and are
 *    reported as skipped. The result is committed as the session tree `S`, parented on `baseSha`.
 * 2. Diff from the last tree this checkout synced from the session (`refs/oi/sync/<session>`), or
 *    from `baseSha` the first time or with `--full`, to `S`. So a repeat sync applies only what
 *    the agent changed since the last one, and edits made locally in between are left alone.
 * 3. Apply that delta with `git apply --3way`: a hunk that does not apply cleanly is merged against
 *    its preimage, and a real conflict is left in the file with conflict markers and the path
 *    unmerged in the index, as `git merge` would, instead of being dropped. git applies all or
 *    nothing, so a patch it cannot use at all (for example a new file that already exists
 *    untracked) changes nothing.
 * 4. Record `S` at `refs/oi/sync/<session>` once the delta is applied, conflicts included.
 *
 * `git apply --3way` stages what it applies, so synced changes land in the index; conflicted
 * paths stay unmerged until resolved and added. It also needs each touched file's index entry to
 * match the working tree, which is why a dirty tree is refused; `--force` stages local edits to the
 * touched files first, so the merge treats them as "ours".
 */

import type { RepositoryPair } from "@open-inspect/shared/types/repositories";
import {
  sessionDiffStateSchema,
  type SessionDiffFile,
  type SessionDiffManifest,
  type SessionDiffRepository,
} from "@open-inspect/shared/types/session-diffs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Git, listRemoteRepositories } from "./git";
import type { Api } from "./follow";

export const SYNC_REF_PREFIX = "refs/oi/sync/";

/** Identity for the bookkeeping commits sync writes under `refs/oi/sync/`; never on a branch. */
const SYNC_COMMIT_IDENTITY = {
  GIT_AUTHOR_NAME: "oi sync",
  GIT_AUTHOR_EMAIL: "oi-sync@localhost",
  GIT_COMMITTER_NAME: "oi sync",
  GIT_COMMITTER_EMAIL: "oi-sync@localhost",
};

const EMPTY_TREE_ENTRY_MODE = "100644";

export class SyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncError";
  }
}

interface SkippedFile {
  path: string;
  reason: string;
}

interface SyncChange {
  /** git's name-status letter: A, M, D, R, T. */
  status: string;
  path: string;
  oldPath?: string;
}

export interface SyncReport {
  sessionId: string;
  repository: string;
  revisionId: string;
  capturedAt: number;
  baseSha: string;
  /** What the delta was taken from: the base commit, or the tree of the previous sync. */
  from: "base" | "previous-sync";
  dryRun: boolean;
  upToDate: boolean;
  changes: SyncChange[];
  conflicts: string[];
  skipped: SkippedFile[];
  /** Local edits `--force` staged so the merge could see them. */
  staged: string[];
}

export interface SyncOptions {
  sessionId: string;
  force: boolean;
  full: boolean;
  dryRun: boolean;
  /** Which of the session's repositories to sync, when not the one this checkout's remotes name. */
  repo?: RepositoryPair;
}

/** Read the session's diff manifest and sync it into the checkout at `root`. */
export async function syncSession(
  api: Api,
  root: string,
  options: SyncOptions
): Promise<SyncReport> {
  const raw = await api.get(`/sessions/${encodeURIComponent(options.sessionId)}/diff`);
  const parsed = sessionDiffStateSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SyncError(
      `the control plane returned a diff this version of oi cannot read: ${parsed.error.message}`
    );
  }
  const state = parsed.data;
  if (!state.current) {
    const why = state.unavailableReason ?? state.lastError?.message;
    throw new SyncError(
      why
        ? `the session has no diff to sync: ${why}`
        : "the session has not captured a diff yet; it captures one after each prompt"
    );
  }
  const manifest = state.current;
  return syncManifest(root, manifest, options, (fileId) =>
    api.getText(
      `/sessions/${encodeURIComponent(options.sessionId)}/diff/${encodeURIComponent(manifest.revisionId)}/files/${encodeURIComponent(fileId)}`
    )
  );
}

function sameRepository(a: RepositoryPair, b: RepositoryPair): boolean {
  return (
    a.repoOwner.toLowerCase() === b.repoOwner.toLowerCase() &&
    a.repoName.toLowerCase() === b.repoName.toLowerCase()
  );
}

function fullName(repository: RepositoryPair): string {
  return `${repository.repoOwner}/${repository.repoName}`;
}

/** The manifest repository to sync into this checkout, and the remote that names it, if any. */
async function selectRepository(
  root: string,
  manifest: SessionDiffManifest,
  requested: RepositoryPair | undefined
): Promise<{ repository: SessionDiffRepository; remote: string | null }> {
  const remotes = await listRemoteRepositories(root);
  const remoteFor = (repository: RepositoryPair) =>
    remotes.find((entry) => sameRepository(entry.repository, repository))?.remote ?? null;

  if (requested) {
    const repository = manifest.repositories.find((entry) => sameRepository(entry, requested));
    if (!repository) {
      throw new SyncError(
        `the session did not work on ${fullName(requested)}; it has ${manifest.repositories.map(fullName).join(", ")}`
      );
    }
    return { repository, remote: remoteFor(repository) };
  }
  const matches = manifest.repositories.filter((entry) => remoteFor(entry) !== null);
  if (matches.length === 1) return { repository: matches[0], remote: remoteFor(matches[0]) };
  const names = manifest.repositories.map(fullName).join(", ");
  if (matches.length === 0) {
    throw new SyncError(
      `no remote of this checkout is ${names}; run oi sync from a checkout of it, or pass --repo to apply it here anyway`
    );
  }
  throw new SyncError(
    `this checkout matches several of the session's repositories (${names}); pass --repo`
  );
}

/** Paths that differ between the index and HEAD or the working tree, untracked files aside. */
async function dirtyPaths(git: Git): Promise<string[]> {
  const { stdout } = await git.run(["status", "--porcelain=v1", "-z", "--untracked-files=no"]);
  const entries = stdout.split("\0").filter(Boolean);
  const paths: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    paths.push(entry.slice(3));
    // A rename or copy record is followed by its source path.
    if (entry[0] === "R" || entry[0] === "C") index += 1;
  }
  return paths;
}

async function ensureCommit(git: Git, sha: string, remote: string | null): Promise<void> {
  const present = async () => (await git.read(["cat-file", "-e", `${sha}^{commit}`])) !== null;
  if (await present()) return;
  if (remote) {
    await git.run(["fetch", "--no-tags", "--quiet", remote, sha], { allowExitCodes: [1, 128] });
    if (await present()) return;
  }
  throw new SyncError(
    `the session started from ${sha.slice(0, 12)}, which this checkout does not have` +
      (remote ? ` and could not fetch from ${remote}` : "") +
      "; fetch it, then retry"
  );
}

interface SessionTree {
  commit: string;
  tree: string;
  skipped: SkippedFile[];
}

/** Why a file the manifest lists cannot be rebuilt locally, or null when it can. */
function unsyncableReason(file: SessionDiffFile): string | null {
  if (file.status === "submodule") return "submodule change";
  if (file.status === "unmerged") return "unmerged in the sandbox";
  if (file.renderState === "binary")
    return "binary file; the session diff carries no content for it";
  if (file.renderState === "too_large") return "too large for the session diff";
  return null;
}

/** Rebuild the session's tree on top of `baseSha` in a throwaway index. */
async function buildSessionTree(
  git: Git,
  repository: Extract<SessionDiffRepository, { status: "ready" }>,
  sessionId: string,
  revisionId: string,
  fetchPatch: (fileId: string) => Promise<string>
): Promise<SessionTree> {
  const scratch = mkdtempSync(join(tmpdir(), "oi-sync-"));
  const env = { GIT_INDEX_FILE: join(scratch, "index") };
  const skipped: SkippedFile[] = [];
  try {
    await git.run(["read-tree", repository.baseSha], { env });
    for (const file of repository.files) {
      const reason = unsyncableReason(file);
      if (reason) {
        skipped.push({ path: file.path, reason });
        continue;
      }
      if (file.renderState === "renderable") {
        const patch = await fetchPatch(file.id);
        const applied = await git.run(["apply", "--cached", "--whitespace=nowarn", "-"], {
          env,
          input: patch.endsWith("\n") ? patch : `${patch}\n`,
          allowExitCodes: [1, 128],
        });
        if (applied.code !== 0) {
          skipped.push({
            path: file.path,
            reason: `its patch does not apply to the base commit: ${applied.stderr.trim().split("\n", 1)[0]}`,
          });
        }
        continue;
      }
      await writeMetadataOnlyChange(git, env, repository.baseSha, file, skipped);
    }
    if (repository.truncated && repository.omittedFileCount > 0) {
      skipped.push({
        path: `(${repository.omittedFileCount} more files)`,
        reason: "left out of the session diff, which lists at most a fixed number of files",
      });
    }
    const tree = (await git.run(["write-tree"], { env })).stdout.trim();
    const commit = (
      await git.run(
        ["commit-tree", tree, "-p", repository.baseSha, "-m", `oi sync ${sessionId} ${revisionId}`],
        { env: SYNC_COMMIT_IDENTITY }
      )
    ).stdout.trim();
    return { commit, tree, skipped };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A change the diff lists without a patch: a pure rename, a mode change, a deleted or added empty
 * file. Written into the temporary index from the base tree and the manifest's metadata.
 */
async function writeMetadataOnlyChange(
  git: Git,
  env: Record<string, string>,
  baseSha: string,
  file: SessionDiffFile,
  skipped: SkippedFile[]
): Promise<void> {
  const baseEntry = async (path: string) => {
    const line = (await git.run(["ls-tree", baseSha, "--", path])).stdout.trim();
    const match = /^(\d+) blob ([0-9a-f]+)\t/.exec(line);
    return match ? { mode: match[1], sha: match[2] } : null;
  };
  const indexInfo: string[] = [];
  const remove = (path: string) => indexInfo.push(`0 ${"0".repeat(40)}\t${path}`);

  if (file.status === "deleted") {
    remove(file.path);
  } else if (file.status === "added") {
    const sha = (await git.run(["hash-object", "-w", "--stdin"], { input: "" })).stdout.trim();
    indexInfo.push(`${file.newMode ?? EMPTY_TREE_ENTRY_MODE} ${sha}\t${file.path}`);
  } else {
    const source = await baseEntry(file.oldPath ?? file.path);
    if (!source) {
      skipped.push({
        path: file.path,
        reason: "listed without a patch, and absent from the base commit",
      });
      return;
    }
    if (file.oldPath && file.oldPath !== file.path) remove(file.oldPath);
    indexInfo.push(`${file.newMode ?? source.mode} ${source.sha}\t${file.path}`);
  }
  await git.run(["update-index", "--index-info"], { env, input: `${indexInfo.join("\n")}\n` });
}

function parseNameStatus(output: string): SyncChange[] {
  const fields = output.split("\0").filter(Boolean);
  const changes: SyncChange[] = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    const letter = status[0];
    if (letter === "R" || letter === "C") {
      const oldPath = fields[index++];
      const path = fields[index++];
      changes.push({ status: letter, path, oldPath });
    } else {
      changes.push({ status: letter, path: fields[index++] });
    }
  }
  return changes;
}

/** Sync an already-read manifest; `fetchPatch` returns one file's patch by its id. */
export async function syncManifest(
  root: string,
  manifest: SessionDiffManifest,
  options: SyncOptions,
  fetchPatch: (fileId: string) => Promise<string>
): Promise<SyncReport> {
  const git = new Git(root);
  const { repository, remote } = await selectRepository(root, manifest, options.repo);
  if (repository.status !== "ready") {
    throw new SyncError(
      `the session's diff for ${fullName(repository)} is unavailable: ${repository.error}`
    );
  }

  const dirty = await dirtyPaths(git);
  if (dirty.length > 0 && !options.force && !options.dryRun) {
    const shown =
      dirty.slice(0, 10).join(", ") + (dirty.length > 10 ? `, and ${dirty.length - 10} more` : "");
    throw new SyncError(
      `the working tree has uncommitted changes (${shown}); commit or stash them, or pass --force to merge into them`
    );
  }

  await ensureCommit(git, repository.baseSha, remote);
  const session = await buildSessionTree(
    git,
    repository,
    options.sessionId,
    manifest.revisionId,
    fetchPatch
  );

  const ref = `${SYNC_REF_PREFIX}${options.sessionId}`;
  const previous = options.full
    ? null
    : await git.read(["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
  const previousParent = previous
    ? await git.read(["rev-parse", "--verify", "-q", `${previous}^1`])
    : null;
  // A previous sync from a different base cannot be diffed against meaningfully; start over.
  const from = previous && previousParent === repository.baseSha ? previous : repository.baseSha;

  const report: SyncReport = {
    sessionId: options.sessionId,
    repository: fullName(repository),
    revisionId: manifest.revisionId,
    capturedAt: manifest.capturedAt,
    baseSha: repository.baseSha,
    from: from === repository.baseSha ? "base" : "previous-sync",
    dryRun: options.dryRun,
    upToDate: false,
    changes: [],
    conflicts: [],
    skipped: session.skipped,
    staged: [],
  };

  report.changes = parseNameStatus(
    (await git.run(["diff-tree", "-r", "-z", "--name-status", "-M", from, session.commit])).stdout
  );
  if (report.changes.length === 0) {
    report.upToDate = true;
    if (!options.dryRun) await git.run(["update-ref", ref, session.commit]);
    return report;
  }
  if (options.dryRun) return report;

  const touched = new Set(
    report.changes.flatMap((change) => [change.path, change.oldPath ?? change.path])
  );
  const toStage = dirty.filter((path) => touched.has(path));
  if (toStage.length > 0) {
    await git.run(["add", "-A", "--", ...toStage]);
    report.staged = toStage;
  }

  const delta = (
    await git.run(["diff-tree", "-p", "--binary", "--full-index", "-M", from, session.commit])
  ).stdout;
  const applied = await git.run(["apply", "--3way", "--whitespace=nowarn", "-"], {
    input: delta,
    allowExitCodes: [1],
  });
  const unmerged = (await git.run(["diff", "--name-only", "-z", "--diff-filter=U"])).stdout
    .split("\0")
    .filter(Boolean);
  if (applied.code !== 0 && unmerged.length === 0) {
    throw new SyncError(
      `git could not apply the session's changes, so nothing was changed:\n${applied.stderr.trim()}`
    );
  }
  report.conflicts = unmerged;
  await git.run(["update-ref", ref, session.commit]);
  return report;
}

/** Human-readable summary of a sync. */
export function describeSync(report: SyncReport): string {
  const lines: string[] = [];
  const captured = new Date(report.capturedAt).toISOString().replace(".000Z", "Z");
  const source =
    report.from === "base"
      ? `the whole session diff against ${report.baseSha.slice(0, 12)}`
      : "changes since the last sync";
  lines.push(
    `${report.repository}: ${report.dryRun ? "would apply" : "applied"} ${source} (diff captured ${captured})`
  );
  if (report.upToDate) {
    lines.push("already up to date");
  } else {
    for (const change of report.changes) {
      const conflicted = report.conflicts.includes(change.path) ? "  CONFLICT" : "";
      const path = change.oldPath ? `${change.oldPath} -> ${change.path}` : change.path;
      lines.push(`  ${change.status} ${path}${conflicted}`);
    }
  }
  if (report.staged.length > 0) {
    lines.push(
      `staged your local edits to ${report.staged.length} touched file(s) so the merge could keep them`
    );
  }
  for (const file of report.skipped) lines.push(`  skipped ${file.path}: ${file.reason}`);
  if (report.conflicts.length > 0) {
    lines.push(
      `${report.conflicts.length} file(s) conflict; resolve the markers, then git add them. Other changes are staged.`
    );
  } else if (!report.dryRun && !report.upToDate) {
    lines.push("changes are staged; review with git diff --cached");
  }
  return lines.join("\n");
}
