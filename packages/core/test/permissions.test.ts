import assert from "node:assert/strict";
import test from "node:test";
import {
  isPermissionMode,
  isWritablePermission,
  resolvePermissions,
  type PermissionMode,
} from "../src/index.ts";

test("session permissions resolve to immutable, backend-independent capabilities", () => {
  for (const permission of [
    "read-only",
    "read-write",
    "bypass-permissions",
  ] as const) {
    assert.equal(isPermissionMode(permission), true);
    const capabilities = resolvePermissions(permission);
    const bypass = permission === "bypass-permissions";
    assert.deepEqual(capabilities, {
      fileAccess: permission === "read-only" ? "read-only" : "read-write",
      bypassSandbox: bypass,
      autoApprove: bypass,
      bypassNetworkAllowlists: bypass,
    });
    assert.equal(isWritablePermission(permission), permission !== "read-only");
    assert.ok(Object.isFrozen(capabilities));
  }
});

test("invalid permissions cannot resolve to capabilities or inherit object properties", () => {
  for (const value of [
    undefined,
    null,
    true,
    1,
    {},
    ["read-write"],
    "",
    "bypass",
    "BYPASS-PERMISSIONS",
    "bypass-permissions ",
    "read_only",
    "__proto__",
    "constructor",
    "toString",
  ]) {
    assert.equal(isPermissionMode(value), false);
    assert.throws(
      () => resolvePermissions(value as PermissionMode),
      /Invalid permission/,
    );
  }
});
