import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import {
  validateFlowAppend,
  type FlowSnapshot,
  type FlowStore,
} from "./state.ts";

/** Side effects and approvals survive rewinding the conversation transcript. */
export class FlowJournal implements FlowStore {
  private readonly latest = new Map<string, FlowSnapshot>();
  private validBytes = 0;
  private readonly filePath: string;
  private readonly assertWriter: () => void;

  constructor(filePath: string, assertWriter: () => void) {
    this.filePath = filePath;
    this.assertWriter = assertWriter;
    let fd: number;
    try {
      fd = openSync(
        filePath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      this.checkFile(fd);
      const contents = readFileSync(fd);
      // A process can stop during an append. A partial tail has no committed result.
      this.validBytes = contents.lastIndexOf(10) + 1;
      if (this.validBytes === 0) return;
      for (const line of contents
        .subarray(0, this.validBytes)
        .toString("utf8")
        .trimEnd()
        .split("\n")) {
        const snapshot = JSON.parse(line) as FlowSnapshot;
        validateFlowAppend(snapshot, this.latest.get(snapshot.id));
        this.latest.set(snapshot.id, snapshot);
      }
    } finally {
      closeSync(fd);
    }
  }

  get(id: string): FlowSnapshot | undefined {
    return structuredClone(this.latest.get(id));
  }

  list(): FlowSnapshot[] {
    return [...this.latest.values()].map((snapshot) =>
      structuredClone(snapshot),
    );
  }

  save(snapshot: FlowSnapshot): void {
    this.assertWriter();
    validateFlowAppend(snapshot, this.latest.get(snapshot.id));
    const record = JSON.stringify(snapshot) + "\n";
    const fd = openSync(
      this.filePath,
      constants.O_RDWR |
        constants.O_CREAT |
        constants.O_APPEND |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
    try {
      const size = this.checkFile(fd).size;
      if (size < this.validBytes)
        throw new Error("Flow journal changed. Reopen the session.");
      if (size > this.validBytes) {
        const tail = readFileSync(fd).subarray(this.validBytes);
        if (tail.includes(10))
          throw new Error("Flow journal changed. Reopen the session.");
        ftruncateSync(fd, this.validBytes);
      }
      try {
        writeFileSync(fd, record, "utf8");
        fsyncSync(fd);
      } catch (error) {
        ftruncateSync(fd, this.validBytes);
        fsyncSync(fd);
        throw error;
      }
      this.validBytes += Buffer.byteLength(record);
      this.latest.set(snapshot.id, JSON.parse(record) as FlowSnapshot);
    } finally {
      closeSync(fd);
    }
  }

  private checkFile(fd: number) {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      (typeof process.getuid === "function" && info.uid !== process.getuid())
    )
      throw new Error(
        "Flow journal must be an owned regular file without hard links.",
      );
    return info;
  }
}
