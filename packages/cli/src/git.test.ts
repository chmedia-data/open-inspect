import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { detectCheckout, parseRemoteUrl } from "./git";
import { FixtureRepo, isolateGit, Workspace } from "./git-fixture.test-support";

describe("parseRemoteUrl", () => {
  it.each([
    ["https://github.com/acme/widgets.git", "github.com", "acme", "widgets"],
    ["https://github.com/acme/widgets", "github.com", "acme", "widgets"],
    ["https://x-access-token:secret@github.com/acme/widgets.git/", "github.com", "acme", "widgets"],
    ["git@github.com:acme/widgets.git", "github.com", "acme", "widgets"],
    ["github.com:acme/widgets", "github.com", "acme", "widgets"],
    ["ssh://git@github.com/acme/widgets.git", "github.com", "acme", "widgets"],
    ["ssh://git@github.com:2222/acme/widgets", "github.com", "acme", "widgets"],
    ["git@gitlab.com:group/sub/widgets.git", "gitlab.com", "group/sub", "widgets"],
    ["https://gitlab.com/group/sub/widgets.git", "gitlab.com", "group/sub", "widgets"],
  ])("reads %s", (url, host, repoOwner, repoName) => {
    expect(parseRemoteUrl(url)).toEqual({ host, repoOwner, repoName });
  });

  it.each([
    "/srv/git/widgets.git",
    "../widgets",
    "file:///srv/git/acme/widgets.git",
    "https://github.com/widgets",
    "",
  ])("names no hosted repository for %s", (url) => {
    expect(parseRemoteUrl(url)).toBeNull();
  });
});

describe("detectCheckout", () => {
  let restore: () => void;
  let workspace: Workspace;

  beforeAll(() => {
    restore = isolateGit();
  });
  afterAll(() => restore());
  beforeEach(() => {
    workspace = new Workspace();
  });
  afterEach(() => workspace.remove());

  async function upstreamAndClone() {
    const upstream = await FixtureRepo.init(workspace.path("upstream"));
    upstream.write("README.md", "hi\n");
    await upstream.commitAll("init");
    await upstream.git.run(["branch", "feature/x"]);
    const local = await FixtureRepo.clone(upstream.root, workspace.path("local"));
    // The clone's origin is a local path; point it at a hosted URL, keeping the fetched refs.
    await local.git.run(["remote", "set-url", "origin", "git@github.com:acme/widgets.git"]);
    return local;
  }

  it("uses the upstream branch and reports unpushed commits and uncommitted edits", async () => {
    const local = await upstreamAndClone();
    local.write("a.txt", "a\n");
    await local.commitAll("local work");
    local.write("README.md", "edited\n");

    const checkout = await detectCheckout(workspace.path("local", "."));
    expect(checkout).toMatchObject({
      remote: "origin",
      repository: { host: "github.com", repoOwner: "acme", repoName: "widgets" },
      branch: "main",
    });
    expect(checkout?.notes).toEqual([
      "1 local commit(s) not pushed to origin/main are not included",
      "uncommitted changes in this checkout are not included",
    ]);
  });

  it("uses a branch without upstream when the remote has it, and none when it does not", async () => {
    const local = await upstreamAndClone();
    await local.git.run(["checkout", "-q", "--no-track", "-b", "feature/x", "origin/feature/x"]);
    expect(await detectCheckout(local.root)).toMatchObject({ branch: "feature/x", notes: [] });

    await local.git.run(["checkout", "-q", "-b", "only-here"]);
    const checkout = await detectCheckout(local.root);
    expect(checkout?.branch).toBeNull();
    expect(checkout?.notes[0]).toMatch(
      /only-here is not on origin; the session starts from the default branch/
    );
  });

  it("prefers the upstream's remote over origin when there are several", async () => {
    const local = await upstreamAndClone();
    await local.git.run(["remote", "add", "fork", "https://github.com/me/widgets.git"]);
    await local.git.run(["update-ref", "refs/remotes/fork/main", "HEAD"]);
    await local.git.run(["branch", "--set-upstream-to=fork/main"]);
    expect(await detectCheckout(local.root)).toMatchObject({
      remote: "fork",
      repository: { repoOwner: "me", repoName: "widgets" },
      branch: "main",
    });
  });

  it("returns null outside a repository or without a hosted remote", async () => {
    expect(await detectCheckout(workspace.dir)).toBeNull();
    const bare = await FixtureRepo.init(workspace.path("bare"));
    bare.write("x", "x");
    await bare.commitAll("x");
    expect(await detectCheckout(bare.root)).toBeNull();
  });
});
