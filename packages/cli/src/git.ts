/**
 * The local checkout: running git, and reading which repository and branch it is.
 */

import { spawn } from "node:child_process";
import {
  parseRepositoryFullName,
  type RepositoryPair,
} from "@open-inspect/shared/types/repositories";

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface GitOptions {
  input?: string;
  env?: Record<string, string>;
  /** Exit codes that are answers rather than failures, such as 1 from `rev-parse --verify -q`. */
  allowExitCodes?: readonly number[];
}

export class GitError extends Error {
  constructor(
    message: string,
    readonly result: GitResult
  ) {
    super(message);
    this.name = "GitError";
  }
}

/** Git bound to one working directory. */
export class Git {
  constructor(readonly cwd: string) {}

  /** Run git and return its output; a non-zero exit not listed in `allowExitCodes` throws. */
  async run(args: readonly string[], options: GitOptions = {}): Promise<GitResult> {
    const result = await new Promise<GitResult>((resolve, reject) => {
      const child = spawn("git", args, {
        cwd: this.cwd,
        // Pinned so output is parseable whatever the user's locale or pager settings.
        env: { ...process.env, LC_ALL: "C", GIT_PAGER: "cat", ...options.env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.on("error", reject);
      child.on("close", (code) =>
        resolve({
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
          code: code ?? 1,
        })
      );
      child.stdin.end(options.input ?? "");
    });
    if (result.code !== 0 && !options.allowExitCodes?.includes(result.code)) {
      throw new GitError(
        `git ${args.join(" ")} failed (exit ${result.code}): ${result.stderr.trim()}`,
        result
      );
    }
    return result;
  }

  /** Trimmed stdout, or null when git exits non-zero (a missing ref, no upstream, no repo). */
  async read(args: readonly string[]): Promise<string | null> {
    const result = await this.run(args, { allowExitCodes: [1, 128] });
    return result.code === 0 ? result.stdout.trim() : null;
  }
}

export interface RemoteRepository extends RepositoryPair {
  host: string;
}

/**
 * The repository a git remote URL names. Accepts the forms git does for a hosted repository:
 * `https://host/owner/name(.git)`, `ssh://[user@]host[:port]/owner/name(.git)`, and the scp-like
 * `[user@]host:owner/name(.git)`. The owner keeps any nested namespace (GitLab subgroups), since
 * only the name is a single segment. Local paths and `file://` URLs name no hosted repository.
 */
export function parseRemoteUrl(url: string): RemoteRepository | null {
  const trimmed = url.trim();
  let host: string;
  let path: string;

  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed);
  if (scheme) {
    const protocol = scheme[1].toLowerCase();
    if (!["https", "http", "ssh", "git", "git+ssh", "ssh+git"].includes(protocol)) return null;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    host = parsed.hostname;
    path = decodeURIComponent(parsed.pathname);
  } else {
    // scp-like syntax: no scheme, a colon before the first slash.
    const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(trimmed);
    if (!scp) return null;
    host = scp[1];
    path = scp[2];
  }

  const fullName = path
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  const repository = parseRepositoryFullName(fullName);
  if (!host || !repository) return null;
  return { host, ...repository };
}

export interface LocalCheckout {
  root: string;
  /** The remote the repository was read from. */
  remote: string;
  repository: RemoteRepository;
  /** The branch a session should start from, or null for the repository's default branch. */
  branch: string | null;
  /** Why `branch` is not simply the current branch, or what the session will not see. */
  notes: string[];
}

/** The working tree's top level, or null outside a repository. */
export async function findRepositoryRoot(cwd: string): Promise<string | null> {
  return new Git(cwd).read(["rev-parse", "--show-toplevel"]);
}

/**
 * The repository and branch a session started from this checkout should use.
 *
 * The remote is the current branch's upstream remote, else `origin`, else the only remote. The
 * branch is the upstream branch when one is set, else the current branch when the remote has it;
 * otherwise null, so the session starts from the default branch rather than failing to clone a
 * branch that exists only here. Local commits and uncommitted edits never reach the sandbox, so
 * they are reported in `notes`.
 */
export async function detectCheckout(cwd: string): Promise<LocalCheckout | null> {
  const root = await findRepositoryRoot(cwd);
  if (!root) return null;
  const git = new Git(root);

  const current = await git.read(["symbolic-ref", "--short", "-q", "HEAD"]);
  const upstream = current
    ? await git.read(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"])
    : null;
  const remotes = ((await git.read(["remote"])) ?? "").split("\n").filter(Boolean);

  let remote: string | undefined;
  let upstreamBranch: string | null = null;
  if (upstream) {
    // `<remote>/<branch>`; a remote name may not contain `/`, a branch may.
    const match = remotes.find((name) => upstream.startsWith(`${name}/`));
    if (match) {
      remote = match;
      upstreamBranch = upstream.slice(match.length + 1);
    }
  }
  remote ??= remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : undefined;
  if (!remote) return null;

  const url = await git.read(["remote", "get-url", remote]);
  const repository = url ? parseRemoteUrl(url) : null;
  if (!repository) return null;

  const notes: string[] = [];
  let branch: string | null = upstreamBranch;
  if (!branch && current) {
    const onRemote = await git.read([
      "rev-parse",
      "--verify",
      "-q",
      `refs/remotes/${remote}/${current}`,
    ]);
    if (onRemote) {
      branch = current;
    } else {
      notes.push(
        `branch ${current} is not on ${remote}; the session starts from the default branch (push it, or pass --branch)`
      );
    }
  }
  if (!current) notes.push("HEAD is detached; the session starts from the default branch");

  if (branch) {
    const ahead = await git.read(["rev-list", "--count", `refs/remotes/${remote}/${branch}..HEAD`]);
    if (ahead && ahead !== "0") {
      notes.push(`${ahead} local commit(s) not pushed to ${remote}/${branch} are not included`);
    }
  }
  const dirty = await git.read(["status", "--porcelain", "--untracked-files=no"]);
  if (dirty) notes.push("uncommitted changes in this checkout are not included");

  return { root, remote, repository, branch, notes };
}

/** Every remote of the checkout with the repository it names, skipping ones that name none. */
export async function listRemoteRepositories(
  root: string
): Promise<Array<{ remote: string; repository: RemoteRepository }>> {
  const git = new Git(root);
  const remotes = ((await git.read(["remote"])) ?? "").split("\n").filter(Boolean);
  const result: Array<{ remote: string; repository: RemoteRepository }> = [];
  for (const remote of remotes) {
    const url = await git.read(["remote", "get-url", remote]);
    const repository = url ? parseRemoteUrl(url) : null;
    if (repository) result.push({ remote, repository });
  }
  return result;
}
