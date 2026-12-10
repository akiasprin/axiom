import type { UserInputQuestion } from "@axiom/core";

export type FlowValue =
  string | number | boolean | null | FlowValue[] | { [key: string]: FlowValue };

export type FlowData = Record<string, FlowValue>;

export interface FlowTransition {
  event: string;
  data?: FlowData;
  detail?: string;
}

export interface FlowQuestion {
  question: UserInputQuestion;
  /** Issued option ID to event and the data bound to that choice. */
  options: Readonly<Record<string, FlowTransition>>;
  /** Custom text goes to the state's browse transition under this data key. */
  searchKey?: string;
}

export interface FlowSnapshot {
  id: string;
  definition: string;
  version: number;
  digest: string;
  revision: number;
  state: string;
  data: FlowData;
  updatedAt: string;
  lastEvent?: string;
  detail?: string;
  pending?:
    | { kind: "question"; prompt: FlowQuestion }
    | { kind: "action"; operationId: string };
}

export interface FlowStore {
  get(id: string): FlowSnapshot | undefined;
  list(): FlowSnapshot[];
  /** Compare and append. A new instance starts at revision 1. */
  save(snapshot: FlowSnapshot): void;
}

export function flowRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Copy at the journal boundary so handlers and observers cannot mutate saved evidence. */
export function copyFlowData(data: unknown): FlowData {
  if (!flowRecord(data)) throw new Error("Flow data must be an object.");
  const encoded = JSON.stringify(data, (_, value) => {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      Number.isFinite(value) ||
      Array.isArray(value) ||
      (flowRecord(value) &&
        (Object.getPrototypeOf(value) === Object.prototype ||
          Object.getPrototypeOf(value) === null))
    )
      return value;
    throw new Error("Flow data must consist of JSON values.");
  });
  return JSON.parse(encoded) as FlowData;
}

export function flowValueAt(data: FlowData, binding: string): FlowValue {
  let value: FlowValue = data;
  for (const key of binding.split(".")) {
    if (!flowRecord(value) || !Object.hasOwn(value, key))
      throw new Error(`Flow input '${binding}' is missing.`);
    value = value[key] as FlowValue;
  }
  return value;
}

export function validateFlowAppend(
  next: FlowSnapshot,
  previous?: FlowSnapshot,
): void {
  if (
    typeof next.id !== "string" ||
    !next.id ||
    typeof next.definition !== "string" ||
    !next.definition ||
    !Number.isSafeInteger(next.version) ||
    next.version < 1 ||
    typeof next.digest !== "string" ||
    !/^[a-f0-9]{64}$/.test(next.digest) ||
    typeof next.state !== "string" ||
    !next.state ||
    !flowRecord(next.data) ||
    next.revision !== (previous?.revision ?? 0) + 1 ||
    (previous !== undefined &&
      (next.definition !== previous.definition ||
        next.version !== previous.version ||
        next.digest !== previous.digest))
  )
    throw new Error("Invalid or stale Flow journal revision.");
}
