import type { RewindHistoryEntry } from "@axiom/harness";
import { terminalDefaults } from "@axiom/settings";

/** Select a user message from the current session; returning null leaves it untouched. */
export async function selectRewindPoint(
  history: readonly RewindHistoryEntry[],
  question: (prompt: string) => Promise<string>,
  print: (line: string) => void = console.log,
): Promise<number | null> {
  if (history.length === 0) {
    print("No user messages to rewind.");
    return null;
  }

  const pageSize = terminalDefaults.pickerPageSize;
  const pageCount = Math.ceil(history.length / pageSize);
  let page = pageCount - 1;
  while (true) {
    const first = page * pageSize;
    const shown = history.slice(first, first + pageSize);
    print(
      `\nRewind history ${first + 1}-${first + shown.length} of ${history.length} (page ${page + 1}/${pageCount})`,
    );
    for (const entry of shown) {
      print(`  ${entry.number}. You: ${entry.preview}`);
      print(`     Axiom: ${entry.responsePreview ?? "[no reply recorded]"}`);
    }
    print(
      "Choose a number to rewind before that message. File edits are not undone.",
    );

    let choice: string;
    try {
      choice = (await question("Number, p=older, n=newer, Enter/q=cancel: "))
        .trim()
        .toLowerCase();
    } catch {
      return null;
    }
    if (!choice || choice === "q") return null;
    if (choice === "p" && page > 0) {
      page--;
      continue;
    }
    if (choice === "n" && page < pageCount - 1) {
      page++;
      continue;
    }
    if (/^\d+$/.test(choice)) {
      const number = Number(choice);
      if (number >= 1 && number <= history.length) return number;
    }
    print("Invalid selection.");
  }
}
