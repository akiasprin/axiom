import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import { atomicReplaceJson, readSafeJson } from "./protocol.ts";

export interface PairedDeviceRecord {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: string;
  lastSeenAt: string;
}

export interface PublicDeviceInfo {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}

export const BRIDGE_PAIRING_CODE = "123456";
const COOKIE_NAME = "axiom_bridge_token";
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 2 * 60 * 1000;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export class BridgeAuth {
  private readonly devicesFile: string;
  private devices: PairedDeviceRecord[] = [];
  private failedAttempts = new Map<
    string,
    { count: number; lockedUntil: number }
  >();

  constructor(devicesFile: string) {
    this.devicesFile = devicesFile;
    this.load();
  }

  private load(): void {
    if (!existsSync(this.devicesFile)) {
      this.devices = [];
      return;
    }
    const raw = readSafeJson(this.devicesFile);
    if (!Array.isArray(raw)) {
      this.devices = [];
      return;
    }
    this.devices = raw.filter(
      (item): item is PairedDeviceRecord =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as PairedDeviceRecord).id === "string" &&
        typeof (item as PairedDeviceRecord).name === "string" &&
        typeof (item as PairedDeviceRecord).tokenHash === "string",
    );
  }

  private save(): void {
    atomicReplaceJson(this.devicesFile, this.devices);
    try {
      chmodSync(this.devicesFile, 0o600);
    } catch {
      // Best-effort permission lock.
    }
  }

  exchangePairingCode(
    rawCode: string,
    deviceName: string,
    clientKey: string,
  ):
    | { ok: true; device: PairedDeviceRecord; token: string; cookie: string }
    | { ok: false; status: number; error: string } {
    const now = Date.now();
    const record = this.failedAttempts.get(clientKey);
    if (record && record.lockedUntil > now) {
      const waitSec = Math.ceil((record.lockedUntil - now) / 1000);
      return {
        ok: false,
        status: 429,
        error: `Too many failed attempts. Retry in ${waitSec}s.`,
      };
    }

    const cleanCode = rawCode.replace(/\s+/g, "");
    if (cleanCode !== BRIDGE_PAIRING_CODE) {
      const nextCount = (record?.count ?? 0) + 1;
      const lockedUntil =
        nextCount >= MAX_FAILED_ATTEMPTS ? now + LOCKOUT_MS : 0;
      this.failedAttempts.set(clientKey, { count: nextCount, lockedUntil });
      return {
        ok: false,
        status: lockedUntil ? 429 : 401,
        error: lockedUntil
          ? "Pairing locked due to repeated failures."
          : "Incorrect pairing password.",
      };
    }

    this.failedAttempts.delete(clientKey);

    const token = randomBytes(32).toString("hex");
    const iso = new Date(now).toISOString();
    const safeName = (deviceName.trim() || "LAN Browser").slice(0, 80);
    const device: PairedDeviceRecord = {
      id: `dev_${randomBytes(6).toString("hex")}`,
      name: safeName,
      tokenHash: sha256Hex(token),
      createdAt: iso,
      lastSeenAt: iso,
    };
    this.devices.push(device);
    this.save();
    return {
      ok: true,
      device,
      token,
      cookie: `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`,
    };
  }

  authenticateCookie(
    cookieHeader: string | undefined,
  ): PairedDeviceRecord | null {
    if (!cookieHeader) return null;
    const token = parseCookie(cookieHeader, COOKIE_NAME);
    if (!token || token.length < 32) return null;
    const hash = sha256Hex(token);
    const match = this.devices.find((d) => safeHexEqual(d.tokenHash, hash));
    if (!match) return null;
    const now = new Date().toISOString();
    if (Date.parse(now) - Date.parse(match.lastSeenAt) > 60_000) {
      match.lastSeenAt = now;
      this.save();
    }
    return match;
  }

  listDevices(currentDeviceId?: string): PublicDeviceInfo[] {
    return this.devices.map((d) => ({
      id: d.id,
      name: d.name,
      createdAt: d.createdAt,
      lastSeenAt: d.lastSeenAt,
      current: d.id === currentDeviceId,
    }));
  }

  revokeDevice(deviceId: string): boolean {
    const before = this.devices.length;
    this.devices = this.devices.filter((d) => d.id !== deviceId);
    if (this.devices.length === before) return false;
    this.save();
    return true;
  }

  clearCookieHeader(): string {
    return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
  }
}

function parseCookie(header: string, name: string): string | undefined {
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return undefined;
}
