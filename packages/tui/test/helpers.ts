import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { Terminal } from "@earendil-works/pi-tui";

export class FakeTerminal implements Terminal {
  columns: number;
  rows: number;
  kittyProtocolActive = false;
  stopped = 0;
  output = "";
  private onInput: ((data: string) => void) | undefined;

  constructor(columns = 80, rows = 24) {
    this.columns = columns;
    this.rows = rows;
  }

  start(onInput: (data: string) => void, _onResize: () => void): void {
    this.onInput = onInput;
  }
  send(data: string): void {
    this.onInput?.(data);
  }
  async waitFor(expected: RegExp): Promise<void> {
    for (let i = 0; i < 100 && !expected.test(this.output); i++)
      await delay(10);
    assert.match(this.output, expected);
  }
  stop(): void {
    this.stopped++;
  }
  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.output += data;
  }
  moveBy(_lines: number): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(_title: string): void {}
  setProgress(_active: boolean): void {}
  setProgramStatus(
    _status: Parameters<Terminal["setProgramStatus"]>[0],
  ): void {}
}
