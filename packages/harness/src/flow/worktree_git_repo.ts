import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  basePrefixes,
  branchPrefix,
  checkStorage,
  contains,
  getGitObjectFormat,
  getGitObjectType,
  git,
  isOidForFormat,
  physicalDestination,
  privateFile,
  requireDirectory,
  resolveGitDirs,
  resolveLinkedWorktreeAdmin,
  verifyGitDirLayout,
  type ObjectFormat,
} from "./worktree_git_base.ts";

/** Low-level local Git repository validation, ref resolution, and linked worktree primitives. */
export class WorktreeGitRepo {
  protected readonly repositoryRoot: string;
  protected readonly gitDir: string;
  protected readonly commonDir: string;
  protected readonly storageRoot: string;
  protected readonly format: ObjectFormat;
  private readonly mountedIdentity: string;

  constructor(
    repositoryRoot: string,
    storageRoot: string,
    mode: "create" | "open" = "create",
  ) {
    for (const dir of [repositoryRoot, storageRoot]) {
      if (!path.isAbsolute(dir) || /[\x00-\x1f\x7f]/.test(dir))
        throw new Error(
          "Worktree Flow requires absolute repository and storage paths without control characters.",
        );
    }
    this.repositoryRoot = realpathSync.native(repositoryRoot);
    const { gitDir, commonDir } = this.resolveSourceGitDirs();
    this.gitDir = gitDir;
    this.commonDir = commonDir;
    this.checkSourceLayout();
    this.mountedIdentity = this.sourceIdentity();
    this.format = getGitObjectFormat(this.repositoryRoot, this.gitDir);
    this.storageRoot = physicalDestination(path.normalize(storageRoot));
    if (
      contains(this.repositoryRoot, this.storageRoot) ||
      contains(this.storageRoot, this.repositoryRoot)
    )
      throw new Error(
        "Worktree Flow storage must be separate from the approved repository.",
      );
    const record = path.join(this.storageRoot, "repository");
    if (mode === "open") {
      this.checkStorage();
      return;
    }
    mkdirSync(this.storageRoot, { recursive: true, mode: 0o700 });
    requireDirectory(this.storageRoot);
    this.publishRecord(record, JSON.stringify([this.repositoryRoot]));
  }

  /** Return true when a direct or symbolic ref already exists at ref. */
  hasRef(ref: string): boolean {
    if (!this.validRef(ref, [branchPrefix])) return false;
    if (
      this.original(["symbolic-ref", "--no-recurse", "-q", ref], [1]).status ===
      0
    )
      return true;
    return this.refValue(this.gitDir, ref) !== undefined;
  }

  /** Return the full local branch ref at the approved root, or undefined for detached HEAD. */
  currentBranch(): string | undefined {
    const result = this.original(["symbolic-ref", "-q", "HEAD"], [1]);
    const ref = result.stdout.trim();
    return result.status === 0 && this.validRef(ref, [branchPrefix])
      ? ref
      : undefined;
  }

  /** Resolve an offered full base ref, HEAD, or a full commit ID, peeling tags for refs. */
  resolveBase(ref: string): string | undefined {
    if (this.isOid(ref)) return this.resolveCommit(ref);
    if (ref !== "HEAD" && !this.validRef(ref, basePrefixes)) return undefined;
    const oid = ref === "HEAD" ? ref : this.refValue(this.gitDir, ref);
    if (!oid) return undefined;
    const result = this.original(
      [
        "rev-parse",
        "--verify",
        "--quiet",
        "--end-of-options",
        `${oid}^{commit}`,
      ],
      [1],
    );
    const commit = result.stdout.trim();
    return result.status === 0 && this.isOid(commit) ? commit : undefined;
  }

  /** Resolve a full object ID only when it directly identifies a commit in the approved repository. */
  resolveCommit(commit: string): string | undefined {
    return this.isOid(commit) &&
      this.objectType(this.gitDir, commit) === "commit"
      ? commit
      : undefined;
  }

  protected resolveSourceGitDirs(): { gitDir: string; commonDir: string } {
    return resolveGitDirs(this.repositoryRoot);
  }

  protected checkSourceLayout(): void {
    const resolved = this.resolveSourceGitDirs();
    if (
      resolved.gitDir !== this.gitDir ||
      resolved.commonDir !== this.commonDir
    )
      throw new Error(
        "The approved repository Git directory changed. Reopen the Worktree Flow with the correct repository.",
      );
    verifyGitDirLayout(this.gitDir, this.commonDir);
  }

  private sourceIdentity(): string {
    const local = [this.repositoryRoot];
    for (const dir of new Set([this.gitDir, this.commonDir])) {
      const { dev, ino } = lstatSync(dir, { bigint: true });
      local.push(String(dev), String(ino));
    }
    return JSON.stringify(local);
  }

  protected checkSource(): void {
    this.checkSourceLayout();
    if (this.sourceIdentity() !== this.mountedIdentity)
      throw new Error(
        "The approved repository Git directory changed. Reopen the Worktree Flow with the correct repository.",
      );
  }

  protected original(args: string[], allowedStatus?: number[]) {
    this.checkSource();
    return git(args, {
      cwd: this.repositoryRoot,
      gitDir: this.gitDir,
      allowedStatus,
    });
  }

  protected originalWorkTree(args: string[], allowedStatus?: number[]) {
    this.checkSource();
    return git(args, {
      cwd: this.repositoryRoot,
      gitDir: this.gitDir,
      workTree: this.repositoryRoot,
      allowedStatus,
    });
  }

  protected checkStorage(): void {
    checkStorage(this.storageRoot, this.repositoryRoot);
  }

  protected checkoutPath(): string {
    return path.join(this.storageRoot, "checkout");
  }

  /** Resolve and validate the linked worktree admin directory inside the main repo's .git/worktrees/. */
  protected resolveCheckoutAdmin(checkout: string): string {
    return resolveLinkedWorktreeAdmin({
      checkout,
      commonDir: this.commonDir,
    });
  }

  protected checkCheckout(checkout: string, base: string): string {
    this.requireOid(base);
    this.checkStorage();
    this.checkSource();
    if (checkout !== this.checkoutPath())
      throw new Error(
        "Worktree Flow checkout path does not belong to this instance.",
      );
    requireDirectory(checkout);
    const admin = this.resolveCheckoutAdmin(checkout);
    if (!this.resolveCommit(base))
      throw new Error(
        `Worktree Flow base commit ${base} is no longer available in the repository.`,
      );
    const headRaw = privateFile(path.join(admin, "HEAD")).trim();
    if (!headRaw)
      throw new Error("Worktree Flow checkout HEAD is missing or invalid.");
    return admin;
  }

  /** Return the full local branch ref checked out in this worktree, or undefined if detached. */
  checkoutBranch(checkout: string): string | undefined {
    try {
      const admin = this.resolveCheckoutAdmin(checkout);
      const headRaw = privateFile(path.join(admin, "HEAD")).trim();
      if (!headRaw.startsWith("ref: ")) return undefined;
      const ref = headRaw.slice("ref: ".length).trim();
      return this.validRef(ref, [branchPrefix]) ? ref : undefined;
    } catch {
      return undefined;
    }
  }

  protected publishRecord(destination: string, content: string): void {
    const tmp = mkdtempSync(path.join(this.storageRoot, "record-"));
    try {
      const file = path.join(tmp, "data");
      writeFileSync(file, content, { mode: 0o600 });
      try {
        linkSync(file, destination);
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "EEXIST" ||
          privateFile(destination) !== content
        )
          throw error;
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  protected worktreeEntries(): { path: string; branch?: string }[] {
    const tokens = this.original([
      "worktree",
      "list",
      "--porcelain",
      "-z",
    ]).stdout.split("\0");
    const entries: { path: string; branch?: string }[] = [];
    let current: { path: string; branch?: string } | undefined;
    for (const token of tokens) {
      if (!token) {
        if (current) entries.push(current);
        current = undefined;
        continue;
      }
      if (token.startsWith("worktree ")) {
        if (current) entries.push(current);
        current = { path: token.slice("worktree ".length) };
      } else if (current && token.startsWith("branch ")) {
        current.branch = token.slice("branch ".length);
      }
    }
    if (current) entries.push(current);
    return entries;
  }

  protected validRef(ref: string, prefixes: string[]): boolean {
    return (
      prefixes.some((prefix) => ref.startsWith(prefix)) &&
      !/[\x00-\x1f\x7f]/.test(ref) &&
      git(["check-ref-format", ref], {
        cwd: this.repositoryRoot,
        allowedStatus: [1],
      }).status === 0
    );
  }

  protected isOid(value: string): boolean {
    return isOidForFormat(value, this.format);
  }

  protected requireOid(value: string): string {
    if (!this.isOid(value))
      throw new Error(
        "Worktree Flow requires a full hexadecimal Git object ID.",
      );
    return value;
  }

  protected refValue(repo: string, ref: string): string | undefined {
    const result = git(["show-ref", "--verify", "--hash", ref], {
      cwd: this.repositoryRoot,
      gitDir: repo,
      allowedStatus: [128],
    });
    const value = result.stdout.trim();
    return result.status === 0 && this.isOid(value) ? value : undefined;
  }

  protected objectType(repo: string, oid: string): string | undefined {
    return getGitObjectType(this.repositoryRoot, repo, oid, this.format);
  }
}
