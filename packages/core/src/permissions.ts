/** Session permission is distinct from the access mode understood by filesystem backends. */
export type FileAccessMode = "read-only" | "read-write";
export type PermissionMode = FileAccessMode | "bypass-permissions";

export interface PermissionCapabilities {
  readonly fileAccess: FileAccessMode;
  readonly bypassSandbox: boolean;
  readonly autoApprove: boolean;
  readonly bypassNetworkAllowlists: boolean;
}

const capabilities = {
  "read-only": Object.freeze({
    fileAccess: "read-only",
    bypassSandbox: false,
    autoApprove: false,
    bypassNetworkAllowlists: false,
  }),
  "read-write": Object.freeze({
    fileAccess: "read-write",
    bypassSandbox: false,
    autoApprove: false,
    bypassNetworkAllowlists: false,
  }),
  "bypass-permissions": Object.freeze({
    fileAccess: "read-write",
    bypassSandbox: true,
    autoApprove: true,
    bypassNetworkAllowlists: true,
  }),
} satisfies Record<PermissionMode, PermissionCapabilities>;

export const permissionModes = Object.freeze(Object.keys(capabilities));

/** Accept only known permission names at storage and transport boundaries. */
export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && Object.hasOwn(capabilities, value);
}

export function resolvePermissions(
  permission: PermissionMode,
): PermissionCapabilities {
  if (!isPermissionMode(permission)) throw new TypeError("Invalid permission.");
  return capabilities[permission];
}

export function isWritablePermission(permission: PermissionMode): boolean {
  return resolvePermissions(permission).fileAccess === "read-write";
}

// Each level grants every capability of the levels before it.
const ascending: readonly PermissionMode[] = [
  "read-only",
  "read-write",
  "bypass-permissions",
];

/** Negative when `a` grants less than `b`, zero when equal. */
export function comparePermissions(a: PermissionMode, b: PermissionMode) {
  resolvePermissions(a);
  resolvePermissions(b);
  return ascending.indexOf(a) - ascending.indexOf(b);
}

/** The permission that grants no more than either input. */
export function lowerPermission(
  a: PermissionMode,
  b: PermissionMode,
): PermissionMode {
  return comparePermissions(a, b) <= 0 ? a : b;
}
