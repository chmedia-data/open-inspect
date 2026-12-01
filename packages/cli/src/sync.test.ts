import { readFileSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  sessionDiffManifestSchema,
  type SessionDiffFile,
  type SessionDiffManifest,
} from "@open-inspect/shared/types/session-diffs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Api } from "./follow";
import { FixtureRepo, isolateGit, Workspace } from "./git-fixture.test-support";
import { describeSync, SYNC_REF_PREFIX, syncManifest, syncSession, type SyncOptions } from "./sync";

const STATUS: Record<string, "added" | "modified" | "deleted" | "renamed" | "type_changed"> = {
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  T: "type_changed",
};

interface Capture {
  manifest: SessionDiffManifest;
  patches: Map<string, string>;
}

/**
 * Capture a sandbox checkout's diff against `baseSha` the way the sandbox runtime does
 * (packages/sandbox-runtime/src/sandbox_runtime/diff_collector.py): `--raw` for statuses and
 * modes, one full-context `--full-index` patch per file, `--no-index` against /dev/null for
 * untracked files, binary when numstat says `-`, metadata-only when a patch has no hunk.
 */
async function capture(
  sandbox: FixtureRepo,
  baseSha: string,
  revisionId: string
): Promise<Capture> {
  const git = sandbox.git;
  const patches = new Map<string, string>();
  const files: SessionDiffFile[] = [];
  let next = 0;

  const raw = (
    await git.run(["diff", "--raw", "-z", "--no-abbrev", "--find-renames", baseSha])
  ).stdout
    .split("\0")
    .filter(Boolean);
  for (let index = 0; index < raw.length;) {
    const [oldMode, newMode, , , status] = raw[index++].slice(1).split(" ");
    const letter = status[0];
    const oldPath = letter === "R" ? raw[index++] : undefined;
    const path = raw[index++];
    const pathspec = oldPath ? [oldPath, path] : [path];
    const numstat = (
      await git.run(["diff", "--numstat", "--find-renames", baseSha, "--", ...pathspec])
    ).stdout;
    const [added, deleted] = numstat.split("\t");
    const id = `f${next++}`;
    const modes =
      oldMode !== newMode
        ? {
            ...(oldMode === "000000" ? {} : { oldMode }),
            ...(newMode === "000000" ? {} : { newMode }),
          }
        : {};
    const base = { id, path, ...(oldPath ? { oldPath } : {}), status: STATUS[letter], ...modes };
    if (added === "-") {
      files.push({ ...base, additions: null, deletions: null, renderState: "binary" });
      continue;
    }
    const patch = (
      await git.run([
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--full-index",
        "--find-renames",
        "--unified=1000000",
        baseSha,
        "--",
        ...pathspec,
      ])
    ).stdout;
    const counts = { additions: Number(added), deletions: Number(deleted) };
    if (counts.additions === 0 && counts.deletions === 0 && !patch.includes("\n@@")) {
      files.push({ ...base, ...counts, renderState: "metadata_only" });
    } else {
      patches.set(id, patch);
      files.push({ ...base, ...counts, renderState: "renderable" });
    }
  }

  const untracked = (await git.run(["ls-files", "--others", "--exclude-standard", "-z"])).stdout
    .split("\0")
    .filter(Boolean);
  for (const path of untracked) {
    const id = `f${next++}`;
    const patch = (
      await git.run(
        [
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--no-index",
          "--full-index",
          "--unified=1000000",
          "--",
          "/dev/null",
          path,
        ],
        { allowExitCodes: [1] }
      )
    ).stdout;
    const lines = patch
      .split("\n")
      .filter((line) => line.startsWith("+") && !line.startsWith("+++")).length;
    patches.set(id, patch);
    files.push({
      id,
      path,
      status: "added",
      additions: lines,
      deletions: 0,
      renderState: "renderable",
    });
  }

  const manifest = sessionDiffManifestSchema.parse({
    version: 1,
    revisionId,
    triggerMessageId: "msg-1",
    capturedAt: Date.UTC(2026, 11, 1, 12),
    repositories: [
      {
        status: "ready",
        position: 0,
        repoOwner: "acme",
        repoName: "widgets",
        baseSha,
        headSha: await sandbox.head(),
        truncated: false,
        omittedFileCount: 0,
        files,
      },
    ],
  });
  return { manifest, patches };
}

const LINES = (values: string[]) => `${values.join("\n")}\n`;
const FIVE = ["one", "two", "three", "four", "five"];

describe("sync", () => {
  let restore: () => void;
  let workspace: Workspace;
  let upstream: FixtureRepo;
  let sandbox: FixtureRepo;
  let local: FixtureRepo;
  let baseSha: string;

  beforeAll(() => {
    restore = isolateGit();
  });
  afterAll(() => restore());

  beforeEach(async () => {
    workspace = new Workspace();
    upstream = await FixtureRepo.init(workspace.path("upstream"));
    upstream.write("a.txt", LINES(FIVE));
    upstream.write("b.txt", LINES(["b"]));
    upstream.write("gone.txt", LINES(["delete me"]));
    upstream.write("old-name.txt", LINES(["moving", "house"]));
    upstream.write("run.sh", LINES(["echo hi"]), 0o644);
    upstream.write("empty-gone", "");
    baseSha = await upstream.commitAll("base");
    sandbox = await FixtureRepo.clone(upstream.root, workspace.path("sandbox"));
    local = await FixtureRepo.clone(upstream.root, workspace.path("local"));
    await local.git.run(["remote", "set-url", "origin", "git@github.com:acme/widgets.git"]);
  });
  afterEach(() => workspace.remove());

  function read(repo: FixtureRepo, path: string): string {
    return readFileSync(join(repo.root, path), "utf8");
  }

  async function run(captured: Capture, options: Partial<SyncOptions> = {}) {
    return syncManifest(
      local.root,
      captured.manifest,
      { sessionId: "sess-1", force: false, full: false, dryRun: false, ...options },
      async (fileId) => {
        const patch = captured.patches.get(fileId);
        if (patch === undefined) throw new Error(`no patch for ${fileId}`);
        return patch;
      }
    );
  }

  it("applies every kind of change the diff carries and skips what it cannot", async () => {
    sandbox.write("a.txt", LINES(["one", "TWO", "three", "four", "five"]));
    sandbox.write("new/file.ts", "export const x = 1;\n");
    await sandbox.git.run(["rm", "-q", "gone.txt"]);
    await sandbox.git.run(["mv", "old-name.txt", "new-name.txt"]);
    sandbox.write("run.sh", LINES(["echo hi"]), 0o755);
    sandbox.write("logo.bin", Buffer.from([0, 1, 2, 3, 0, 255]));
    // An added empty file has no hunk, so the diff lists it without a patch.
    sandbox.write("blank-new", "");
    await sandbox.git.run(["add", "blank-new"]);
    // Some of it committed in the sandbox, some left in the working tree: the diff is the net state.
    await sandbox.git.run(["commit", "-q", "-m", "agent work", "--", "a.txt", "gone.txt"]);

    const captured = await capture(sandbox, baseSha, "rev-1");
    const report = await run(captured);

    expect(report).toMatchObject({ from: "base", upToDate: false, conflicts: [], staged: [] });
    expect(report.skipped).toEqual([{ path: "logo.bin", reason: expect.stringMatching(/binary/) }]);
    expect(report.changes).toHaveLength(6);
    expect(report.changes).toEqual(
      expect.arrayContaining([
        { status: "M", path: "a.txt" },
        { status: "A", path: "new/file.ts" },
        { status: "D", path: "gone.txt" },
        { status: "R", path: "new-name.txt", oldPath: "old-name.txt" },
        { status: "M", path: "run.sh" },
        { status: "A", path: "blank-new" },
      ])
    );
    expect(read(local, "a.txt")).toBe(read(sandbox, "a.txt"));
    expect(read(local, "new/file.ts")).toBe("export const x = 1;\n");
    expect(read(local, "new-name.txt")).toBe(LINES(["moving", "house"]));
    expect(read(local, "blank-new")).toBe("");
    expect(existsSync(join(local.root, "gone.txt"))).toBe(false);
    expect(existsSync(join(local.root, "old-name.txt"))).toBe(false);
    expect(statSync(join(local.root, "run.sh")).mode & 0o111).not.toBe(0);
    // Applied through the index: staged, nothing left unstaged.
    expect((await local.git.run(["diff", "--name-only"])).stdout).toBe("");
    expect(await local.git.read(["rev-parse", `${SYNC_REF_PREFIX}sess-1^1`])).toBe(baseSha);
    expect(describeSync(report)).toMatch(/applied the whole session diff against/);
  });

  it("refuses a dirty working tree unless forced, then merges local edits in", async () => {
    sandbox.write("a.txt", LINES(["one", "TWO", "three", "four", "five"]));
    const captured = await capture(sandbox, baseSha, "rev-1");

    local.write("a.txt", LINES(["one", "two", "three", "four", "FIVE (mine)"]));
    await expect(run(captured)).rejects.toThrow(/uncommitted changes \(a\.txt\).*--force/);
    expect(read(local, "a.txt")).toBe(LINES(["one", "two", "three", "four", "FIVE (mine)"]));

    const report = await run(captured, { force: true });
    expect(report).toMatchObject({ conflicts: [], staged: ["a.txt"] });
    expect(read(local, "a.txt")).toBe(LINES(["one", "TWO", "three", "four", "FIVE (mine)"]));
  });

  it("reports a conflict with markers instead of dropping either side", async () => {
    sandbox.write("a.txt", LINES(["one", "TWO from agent", "three", "four", "five"]));
    sandbox.write("c.txt", LINES(["clean"]));
    const captured = await capture(sandbox, baseSha, "rev-1");

    local.write("a.txt", LINES(["one", "two from me", "three", "four", "five"]));
    await local.commitAll("my change");

    const report = await run(captured);
    expect(report.conflicts).toEqual(["a.txt"]);
    const merged = read(local, "a.txt");
    expect(merged).toContain("<<<<<<<");
    expect(merged).toContain("two from me");
    expect(merged).toContain("TWO from agent");
    // The non-conflicting file still arrived, and the conflict is unmerged like after git merge.
    expect(read(local, "c.txt")).toBe(LINES(["clean"]));
    expect((await local.git.run(["ls-files", "-u"])).stdout).toMatch(/a\.txt/);
    expect(describeSync(report)).toMatch(/a\.txt {2}CONFLICT/);
  });

  it("applies only what changed since the last sync, keeping local edits to synced files", async () => {
    sandbox.write("a.txt", LINES(["one", "TWO", "three", "four", "five"]));
    sandbox.write("new.txt", LINES(["first"]));
    await run(await capture(sandbox, baseSha, "rev-1"));
    await local.commitAll("take the agent's first pass");

    // The user edits a synced file and the agent keeps working on both.
    local.write("a.txt", LINES(["one", "TWO", "three", "four", "five", "six (mine)"]));
    await local.commitAll("my follow-up");
    sandbox.write("a.txt", LINES(["ONE", "TWO", "three", "four", "five"]));
    sandbox.write("new.txt", LINES(["first", "second"]));
    const second = await capture(sandbox, baseSha, "rev-2");

    const report = await run(second);
    expect(report).toMatchObject({ from: "previous-sync", conflicts: [] });
    expect(report.changes).toEqual([
      { status: "M", path: "a.txt" },
      { status: "M", path: "new.txt" },
    ]);
    expect(read(local, "a.txt")).toBe(LINES(["ONE", "TWO", "three", "four", "five", "six (mine)"]));
    expect(read(local, "new.txt")).toBe(LINES(["first", "second"]));
    await local.commitAll("second pass");

    const again = await run(second);
    expect(again.upToDate).toBe(true);
    expect(describeSync(again)).toMatch(/already up to date/);

    // --full re-applies the whole diff against the base; what is already here merges as identical.
    const full = await run(second, { full: true });
    expect(full).toMatchObject({ from: "base", conflicts: [] });
    expect(read(local, "a.txt")).toBe(LINES(["ONE", "TWO", "three", "four", "five", "six (mine)"]));
    expect(read(local, "new.txt")).toBe(LINES(["first", "second"]));
  });

  it("deletes an empty file, which the diff lists without a patch", async () => {
    await sandbox.git.run(["rm", "-q", "empty-gone"]);
    const report = await run(await capture(sandbox, baseSha, "rev-1"));
    expect(report.changes).toEqual([{ status: "D", path: "empty-gone" }]);
    expect(existsSync(join(local.root, "empty-gone"))).toBe(false);
  });

  it("changes nothing when git cannot apply the delta at all, such as over an untracked file", async () => {
    sandbox.write("a.txt", LINES(["one", "TWO", "three", "four", "five"]));
    sandbox.write("new.txt", LINES(["from the agent"]));
    const captured = await capture(sandbox, baseSha, "rev-1");
    local.write("new.txt", LINES(["mine, untracked"]));

    await expect(run(captured)).rejects.toThrow(/nothing was changed[\s\S]*new\.txt/);
    expect(read(local, "a.txt")).toBe(LINES(FIVE));
    expect(read(local, "new.txt")).toBe(LINES(["mine, untracked"]));
    expect(
      await local.git.read(["rev-parse", "--verify", "-q", `${SYNC_REF_PREFIX}sess-1`])
    ).toBeNull();
  });

  it("changes nothing on a dry run", async () => {
    sandbox.write("a.txt", LINES(["one", "TWO", "three", "four", "five"]));
    const report = await run(await capture(sandbox, baseSha, "rev-1"), { dryRun: true });
    expect(report.changes).toEqual([{ status: "M", path: "a.txt" }]);
    expect(await local.status()).toBe("");
    expect(
      await local.git.read(["rev-parse", "--verify", "-q", `${SYNC_REF_PREFIX}sess-1`])
    ).toBeNull();
    expect(describeSync(report)).toMatch(/would apply/);
  });

  it("refuses to sync into a checkout of a different repository unless told which", async () => {
    sandbox.write("a.txt", LINES(["one", "TWO", "three", "four", "five"]));
    const captured = await capture(sandbox, baseSha, "rev-1");
    await local.git.run(["remote", "set-url", "origin", "https://github.com/acme/other.git"]);

    await expect(run(captured)).rejects.toThrow(/no remote of this checkout is acme\/widgets/);
    const report = await run(captured, { repo: { repoOwner: "Acme", repoName: "Widgets" } });
    expect(report.changes).toEqual([{ status: "M", path: "a.txt" }]);
    await expect(run(captured, { repo: { repoOwner: "acme", repoName: "nope" } })).rejects.toThrow(
      /did not work on acme\/nope/
    );
  });

  it("says how to recover when the base commit is missing and cannot be fetched", async () => {
    upstream.write("b.txt", LINES(["b", "newer"]));
    const newerBase = await upstream.commitAll("newer base");
    await sandbox.git.run(["pull", "-q", "--ff-only"]);
    sandbox.write("b.txt", LINES(["b", "newer", "agent"]));
    const captured = await capture(sandbox, newerBase, "rev-1");

    // The fetch from origin (an ssh URL) fails at once instead of reaching the network.
    const saved = process.env.GIT_SSH_COMMAND;
    process.env.GIT_SSH_COMMAND = "false";
    try {
      await expect(run(captured)).rejects.toThrow(
        new RegExp(
          `started from ${newerBase.slice(0, 12)}, which this checkout does not have and could not fetch from origin`
        )
      );
    } finally {
      if (saved === undefined) delete process.env.GIT_SSH_COMMAND;
      else process.env.GIT_SSH_COMMAND = saved;
    }
    expect(await local.status()).toBe("");
  });

  it("reads the manifest and patches through the session diff routes", async () => {
    sandbox.write("a.txt", LINES(["one", "TWO", "three", "four", "five"]));
    const captured = await capture(sandbox, baseSha, "rev-1");
    const requests: string[] = [];
    const api: Api = {
      get: async (path) => {
        requests.push(path);
        return { version: 1, current: captured.manifest, lastError: null, unavailableReason: null };
      },
      getText: async (path) => {
        requests.push(path);
        return captured.patches.get(path.split("/").at(-1) ?? "") ?? "";
      },
      post: async () => {
        throw new Error("unexpected POST");
      },
    };
    const report = await syncSession(api, local.root, {
      sessionId: "sess-1",
      force: false,
      full: false,
      dryRun: false,
    });
    expect(report.changes).toEqual([{ status: "M", path: "a.txt" }]);
    expect(requests).toEqual(["/sessions/sess-1/diff", "/sessions/sess-1/diff/rev-1/files/f0"]);

    const empty: Api = {
      ...api,
      get: async () => ({
        version: 1,
        current: null,
        lastError: null,
        unavailableReason: "no sandbox",
      }),
    };
    await expect(
      syncSession(empty, local.root, {
        sessionId: "sess-1",
        force: false,
        full: false,
        dryRun: false,
      })
    ).rejects.toThrow(/has no diff to sync: no sandbox/);
  });
});
