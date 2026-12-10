const generatedIdBytes = 16;
const maxIdChars = 80;
const inboxKeyHex = "[a-f0-9]{64}";
const deliveryIdSuffixChars = 24;

/** Protocol versions, limits, and identifier validation for local broadcast. */
export const broadcastDefaults = {
  /** Version used by local socket messages and discovery records. */
  protocolVersion: 1,
  /** Version used by durable inbox records. */
  inboxRecordVersion: 1,
  topic: "session_status",
  worktreeCoordTopic: "worktree_coord",
  maxFrameBytes: 8192,
  maxCoordFrameBytes: 32 * 1024,
  maxCoordPayloadBytes: 16 * 1024,
  maxCoordPaths: 256,
  subscriptionApprovalTimeoutMs: 35_000,
  requestTimeoutMs: 750,
  refreshTimeoutMs: 1500,
  peerBatchSize: 8,
  maxConnections: 32,
  maxSocketPathBytes: 100,
  maxBroadcastTextBytes: 1024,
  maxInboxRecordBytes: 256 * 1024,
  inboxPageSize: 20,
  /** Durable inbox messages and acknowledgements expire after 7 days. */
  inboxRetentionMs: 7 * 24 * 60 * 60 * 1000,
  generatedIdBytes,
  maxIdChars,
  deliveryIdSuffixChars,
  ownerPattern: new RegExp(`^[a-f0-9]{${generatedIdBytes * 2}}$`),
  idPattern: new RegExp(`^[a-zA-Z0-9_-]{1,${maxIdChars}}$`),
  inboxKeyPattern: new RegExp(`^${inboxKeyHex}$`),
  deliveryIdPattern: new RegExp(
    `^(${inboxKeyHex})\\.[a-f0-9]{${deliveryIdSuffixChars}}$`,
  ),
} as const;
