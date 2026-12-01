/**
 * Throwaway git repositories for tests, isolated from the developer's own git configuration
 * (signing, hooks, default branch), which would otherwise change what the tests see.
 */

import { mkdtempSync, rmSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Git } from "./git";

const ISOLATED_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

/** Apply the isolated git environment to this process; returns a function that restores it. */
export function isolateGit(): () => void {
  const saved = Object.fromEntries(Object.keys(ISOLATED_ENV).map((key) => [key, process.env[key]]));
  Object.assign(process.env, ISOLATED_ENV);
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

export class Workspace {
  readonly dir = mkdtempSync(join(tmpdir(), "oi-test-"));

  path(...parts: string[]): string {
    return join(this.dir, ...parts);
  }

  remove(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export class FixtureRepo {
  readonly git: Git;

  constructor(readonly root: string) {
    this.git = new Git(root);
  }

  static async init(root: string): Promise<FixtureRepo> {
    mkdirSync(root, { recursive: true });
    await new Git(root).run(["init", "-q", "-b", "main"]);
    return new FixtureRepo(root);
  }

  static async clone(source: string, root: string): Promise<FixtureRepo> {
    await new Git(dirname(root)).run(["clone", "-q", source, root]);
    return new FixtureRepo(root);
  }

  write(path: string, content: string | Buffer, mode?: number): void {
    const full = join(this.root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    if (mode !== undefined) chmodSync(full, mode);
  }

  async commitAll(message: string): Promise<string> {
    await this.git.run(["add", "-A"]);
    await this.git.run(["commit", "-q", "-m", message]);
    return this.head();
  }

  async head(): Promise<string> {
    return (await this.git.run(["rev-parse", "HEAD"])).stdout.trim();
  }

  async status(): Promise<string> {
    return (await this.git.run(["status", "--porcelain"])).stdout;
  }
}
