import { broadcastDefaults } from "@axiom/settings";

const { idPattern, maxCoordPaths, maxCoordPayloadBytes } = broadcastDefaults;

const oidPattern = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const controlChars =
  /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

export interface WorktreeCoordStatus {
  role: "main" | "worktree";
  targetRef?: string;
  head?: string;
  baseCommit?: string;
  stage?: "working" | "ready_for_main" | "needs_sync" | "integrated";
  /** Main working tree dirty file paths ONLY (never file contents). */
  dirtyPaths?: string[];
  /** Worktree modified file paths ONLY (never file contents). */
  touchedPaths?: string[];
  summary?: string;
}

export type CoordSubscription =
  { kind: "main" } | { kind: "session"; conversationId: string };

export type SubscriptionDecision = "undecided" | "subscribed" | "declined";

export type WorktreeCoordPayload =
  | {
      kind: "ready_for_main";
      commit: string;
      baseCommit: string;
      targetRef: string;
      summary: string;
      changedPaths: string[];
      verification?: string;
      notes?: string;
    }
  | {
      kind: "integration_reply";
      deliveryId: string;
      status: "integrated" | "needs_changes" | "deferred";
      mainCommit?: string;
      feedback?: string;
    }
  | {
      kind: "main_advanced";
      targetRef: string;
      prevHead: string;
      newHead: string;
      summary: string;
      changedPaths: string[];
      sourceSessionId?: string;
    }
  | {
      kind: "notice";
      text: string;
      relatedPaths?: string[];
    };

export interface CoordInboxEntry {
  deliveryId: string;
  senderId: string;
  summary: string;
  payload: WorktreeCoordPayload;
  createdAt: number;
}

export interface CoordPeerSnapshot {
  conversationId: string;
  ownerId: string;
  availability: "ready" | "unavailable";
  revision?: number;
  status?: WorktreeCoordStatus | null;
}

export interface PathOverlapFinding {
  kind: "main_dirty_overlap" | "peer_path_overlap";
  peerId: string;
  peerRole: "main" | "worktree";
  paths: string[];
  peerSummary?: string;
}

export interface CoordinationAnalysis {
  subscribedPeers: CoordPeerSnapshot[];
  pathOverlaps: PathOverlapFinding[];
  pendingDeliveries: CoordInboxEntry[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function cleanLine(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxChars || controlChars.test(trimmed))
    return undefined;
  return trimmed;
}

function validOid(value: unknown): string | undefined {
  return typeof value === "string" && oidPattern.test(value)
    ? value
    : undefined;
}

export function normalizeCoordPath(raw: string): string | undefined {
  const trimmed = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
  if (!trimmed || trimmed.startsWith("/") || controlChars.test(trimmed))
    return undefined;
  const parts = trimmed.split("/");
  if (
    parts.some((seg) => !seg || seg === "." || seg === ".." || seg === ".git")
  )
    return undefined;
  return trimmed;
}

function validatePathList(
  value: unknown,
  maxItems: number = maxCoordPaths,
): string[] | undefined {
  if (!Array.isArray(value) || value.length > maxItems) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length > 512) return undefined;
    const normalized = normalizeCoordPath(item);
    if (!normalized) return undefined;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export function validateCoordStatus(
  value: unknown,
): WorktreeCoordStatus | undefined {
  if (!isObject(value)) return undefined;
  if (value.role !== "main" && value.role !== "worktree") return undefined;
  const result: WorktreeCoordStatus = { role: value.role };
  if (value.targetRef !== undefined) {
    const ref = cleanLine(value.targetRef, 256);
    if (!ref) return undefined;
    result.targetRef = ref;
  }
  if (value.head !== undefined) {
    const head = validOid(value.head);
    if (!head) return undefined;
    result.head = head;
  }
  if (value.baseCommit !== undefined) {
    const baseCommit = validOid(value.baseCommit);
    if (!baseCommit) return undefined;
    result.baseCommit = baseCommit;
  }
  if (value.stage !== undefined) {
    if (
      value.stage !== "working" &&
      value.stage !== "ready_for_main" &&
      value.stage !== "needs_sync" &&
      value.stage !== "integrated"
    )
      return undefined;
    result.stage = value.stage;
  }
  if (value.dirtyPaths !== undefined) {
    const dirtyPaths = validatePathList(value.dirtyPaths);
    if (!dirtyPaths) return undefined;
    result.dirtyPaths = dirtyPaths;
  }
  if (value.touchedPaths !== undefined) {
    const touchedPaths = validatePathList(value.touchedPaths);
    if (!touchedPaths) return undefined;
    result.touchedPaths = touchedPaths;
  }
  if (value.summary !== undefined) {
    const summary = cleanLine(value.summary, 240);
    if (!summary) return undefined;
    result.summary = summary;
  }
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > maxCoordPayloadBytes)
    return undefined;
  return result;
}

export function validateCoordPayload(
  value: unknown,
): WorktreeCoordPayload | undefined {
  if (!isObject(value) || typeof value.kind !== "string") return undefined;
  let validated: WorktreeCoordPayload | undefined;
  switch (value.kind) {
    case "ready_for_main": {
      const commit = validOid(value.commit);
      const baseCommit = validOid(value.baseCommit);
      const targetRef = cleanLine(value.targetRef, 256);
      const summary = cleanLine(value.summary, 300);
      const changedPaths = validatePathList(value.changedPaths);
      if (!commit || !baseCommit || !targetRef || !summary || !changedPaths)
        return undefined;
      const verification =
        value.verification === undefined
          ? undefined
          : cleanLine(value.verification, 300);
      if (value.verification !== undefined && !verification) return undefined;
      const notes =
        value.notes === undefined ? undefined : cleanLine(value.notes, 400);
      if (value.notes !== undefined && !notes) return undefined;
      validated = {
        kind: "ready_for_main",
        commit,
        baseCommit,
        targetRef,
        summary,
        changedPaths,
        ...(verification ? { verification } : {}),
        ...(notes ? { notes } : {}),
      };
      break;
    }
    case "integration_reply": {
      const deliveryId = cleanLine(value.deliveryId, 128);
      if (
        !deliveryId ||
        (value.status !== "integrated" &&
          value.status !== "needs_changes" &&
          value.status !== "deferred")
      )
        return undefined;
      const mainCommit =
        value.mainCommit === undefined ? undefined : validOid(value.mainCommit);
      if (value.mainCommit !== undefined && !mainCommit) return undefined;
      const feedback =
        value.feedback === undefined
          ? undefined
          : cleanLine(value.feedback, 500);
      if (value.feedback !== undefined && !feedback) return undefined;
      validated = {
        kind: "integration_reply",
        deliveryId,
        status: value.status,
        ...(mainCommit ? { mainCommit } : {}),
        ...(feedback ? { feedback } : {}),
      };
      break;
    }
    case "main_advanced": {
      const targetRef = cleanLine(value.targetRef, 256);
      const prevHead = validOid(value.prevHead);
      const newHead = validOid(value.newHead);
      const summary = cleanLine(value.summary, 300);
      const changedPaths = validatePathList(value.changedPaths);
      if (!targetRef || !prevHead || !newHead || !summary || !changedPaths)
        return undefined;
      const sourceSessionId =
        value.sourceSessionId === undefined
          ? undefined
          : typeof value.sourceSessionId === "string" &&
              idPattern.test(value.sourceSessionId)
            ? value.sourceSessionId
            : null;
      if (sourceSessionId === null) return undefined;
      validated = {
        kind: "main_advanced",
        targetRef,
        prevHead,
        newHead,
        summary,
        changedPaths,
        ...(sourceSessionId ? { sourceSessionId } : {}),
      };
      break;
    }
    case "notice": {
      const text = cleanLine(value.text, 500);
      if (!text) return undefined;
      const relatedPaths =
        value.relatedPaths === undefined
          ? undefined
          : validatePathList(value.relatedPaths, 64);
      if (value.relatedPaths !== undefined && !relatedPaths) return undefined;
      validated = {
        kind: "notice",
        text,
        ...(relatedPaths?.length ? { relatedPaths } : {}),
      };
      break;
    }
    default:
      return undefined;
  }
  if (
    Buffer.byteLength(JSON.stringify(validated), "utf8") > maxCoordPayloadBytes
  )
    return undefined;
  return validated;
}

export function formatSubscriptionKey(sub: CoordSubscription): string {
  return sub.kind === "main" ? "main" : `session:${sub.conversationId}`;
}

export function parseSubscriptionArg(
  raw: string,
): CoordSubscription | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed === "main") return { kind: "main" };
  const sessionId = trimmed.startsWith("session:")
    ? trimmed.slice("session:".length)
    : trimmed;
  return idPattern.test(sessionId)
    ? { kind: "session", conversationId: sessionId }
    : undefined;
}

export function isPeerSubscribed(
  subscriptions: readonly CoordSubscription[],
  peer: CoordPeerSnapshot,
): boolean {
  for (const sub of subscriptions) {
    if (sub.kind === "main" && peer.status?.role === "main") return true;
    if (sub.kind === "session" && sub.conversationId === peer.conversationId)
      return true;
  }
  return false;
}

export function isPeerDeclined(
  declinedTargets: ReadonlySet<string> | undefined,
  peer: CoordPeerSnapshot,
): boolean {
  if (!declinedTargets?.size) return false;
  if (declinedTargets.has(`session:${peer.conversationId}`)) return true;
  if (peer.status?.role === "main" && declinedTargets.has("main")) return true;
  return false;
}

/**
 * Analyze subscribed peers and pending deliveries while completely suppressing
 * declined (muted) targets. Path overlap checks use path names only.
 */
export function analyzeCoordination(params: {
  selfStatus: WorktreeCoordStatus;
  subscriptions: readonly CoordSubscription[];
  declinedTargets?: ReadonlySet<string>;
  peers: readonly CoordPeerSnapshot[];
  pendingDeliveries: readonly CoordInboxEntry[];
}): CoordinationAnalysis {
  const {
    selfStatus,
    subscriptions,
    declinedTargets,
    peers,
    pendingDeliveries,
  } = params;
  const subscribedPeers: CoordPeerSnapshot[] = [];
  const pathOverlaps: PathOverlapFinding[] = [];
  const selfTouched = new Set(
    selfStatus.role === "main"
      ? (selfStatus.dirtyPaths ?? [])
      : (selfStatus.touchedPaths ?? []),
  );

  const peerRoleById = new Map<string, "main" | "worktree">();
  for (const peer of peers) {
    if (peer.status?.role)
      peerRoleById.set(peer.conversationId, peer.status.role);
  }

  for (const peer of peers) {
    if (isPeerDeclined(declinedTargets, peer)) continue;
    if (!isPeerSubscribed(subscriptions, peer)) continue;
    subscribedPeers.push(peer);
    const status = peer.status;
    if (!status || !selfTouched.size) continue;

    if (status.role === "main" && status.dirtyPaths?.length) {
      const overlap = status.dirtyPaths.filter((p) => selfTouched.has(p));
      if (overlap.length) {
        pathOverlaps.push({
          kind: "main_dirty_overlap",
          peerId: peer.conversationId,
          peerRole: "main",
          paths: overlap,
          peerSummary: status.summary,
        });
      }
    } else if (status.role === "worktree" && status.touchedPaths?.length) {
      const overlap = status.touchedPaths.filter((p) => selfTouched.has(p));
      if (overlap.length) {
        pathOverlaps.push({
          kind: "peer_path_overlap",
          peerId: peer.conversationId,
          peerRole: "worktree",
          paths: overlap,
          peerSummary: status.summary,
        });
      }
    }
  }

  const visibleDeliveries = pendingDeliveries.filter((entry) => {
    if (!declinedTargets?.size) return true;
    if (declinedTargets.has(`session:${entry.senderId}`)) return false;
    const senderIsMain =
      peerRoleById.get(entry.senderId) === "main" ||
      entry.payload.kind === "main_advanced" ||
      entry.payload.kind === "integration_reply";
    if (senderIsMain && declinedTargets.has("main")) return false;
    return true;
  });

  return {
    subscribedPeers,
    pathOverlaps,
    pendingDeliveries: visibleDeliveries,
  };
}

/** Format a compact, strictly bounded prompt section only when relevant notices/overlaps exist. */
export function formatCoordinationPromptBlock(
  analysis: CoordinationAnalysis,
  options: { maxChars?: number } = {},
): string {
  const maxChars = options.maxChars ?? 2400;
  const lines: string[] = [];

  if (analysis.pathOverlaps.length) {
    lines.push(
      "Active path overlaps (path names only; never assume dirty file contents):",
    );
    for (const overlap of analysis.pathOverlaps.slice(0, 6)) {
      lines.push(
        `- [${overlap.kind}] ${overlap.peerRole} ${overlap.peerId}: ${overlap.paths.slice(0, 8).join(", ")}`,
      );
    }
  }

  if (analysis.pendingDeliveries.length) {
    lines.push(
      `Pending worktree notifications (${analysis.pendingDeliveries.length}):`,
    );
    for (const entry of analysis.pendingDeliveries.slice(0, 6)) {
      lines.push(
        `- [${entry.payload.kind}] from ${entry.senderId} (delivery ${entry.deliveryId}): ${entry.summary}`,
      );
    }
  }

  if (analysis.subscribedPeers.length) {
    lines.push("Subscribed peers:");
    for (const peer of analysis.subscribedPeers.slice(0, 6)) {
      if (peer.availability !== "ready" || !peer.status) {
        lines.push(`- ${peer.conversationId}: unavailable`);
        continue;
      }
      const st = peer.status;
      const parts = [
        `${st.role} ${peer.conversationId}`,
        st.stage ? `stage=${st.stage}` : undefined,
        st.head ? `head=${st.head.slice(0, 10)}` : undefined,
        st.summary ? `summary="${st.summary}"` : undefined,
      ].filter(Boolean);
      lines.push(`- ${parts.join(" · ")}`);
    }
  }

  if (!lines.length) return "";
  const body = lines.join("\n");
  return body.length <= maxChars ? body : `${body.slice(0, maxChars - 1)}…`;
}
