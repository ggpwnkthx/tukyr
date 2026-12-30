/**
 * The store of the devices.
 *
 * One device is one record of the `RecordStore` with the kind `device` and
 * the identifier `<account>/<deviceId>`. The record holds the account, the
 * device identifier, the platform, the kind, the token and the key packages.
 *
 * The device token is a secret. The store seals it with the data key before
 * it writes the record, and it opens the sealed token for a read. A device
 * without a token keeps `null`, and no call of `byToken` finds it.
 */

import { failure, success, type Outcome } from "../result.ts";
import type { RecordStore } from "./records.ts";

export interface DeviceRecord {
  account: string;
  deviceId: string;
  platform: string;
  kind: string;
  token: string | null;
  keyPackages: string[];
}

export interface DeviceStore {
  save(record: DeviceRecord): Promise<Outcome<void>>;
  read(key: string): Promise<Outcome<DeviceRecord>>;
  remove(key: string): Promise<Outcome<void>>;
  list(account: string): Promise<Outcome<DeviceRecord[]>>;
  byToken(token: string): Promise<Outcome<DeviceRecord[]>>;
}

/** The kind of the record of a device in the record store. */
const RECORD_KIND = "device";

/** The bytes of the initialization vector of a sealed token. */
const IV_BYTES = 12;

/** The bytes of the authentication tag of a sealed token. */
const TAG_BYTES = 16;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The record of a device as it is written: the token is sealed, or `null`. */
interface StoredDevice {
  account: string;
  deviceId: string;
  platform: string;
  kind: string;
  token: string | null;
  keyPackages: string[];
}

/**
 * Opens the store of the devices over a record store.
 *
 * The data key must be an AES-GCM key that can encrypt and decrypt.
 */
export async function openDeviceStore(records: RecordStore, dataKey: CryptoKey): Promise<Outcome<DeviceStore>> {
  if (!isSealingKey(dataKey)) {
    return failure("key", "The data key cannot seal a device token.");
  }

  const store: DeviceStore = {
    async save(record: DeviceRecord): Promise<Outcome<void>> {
      if (!isDeviceName(record.account) || !isDeviceName(record.deviceId)) {
        return failure("invalid", "The account and the device identifier of a device must not be empty and must not hold the character /.");
      }
      const key = deviceKey(record.account, record.deviceId);
      let token: string | null = null;
      if (record.token !== null) {
        const sealed = await sealToken(dataKey, key, record.token);
        if (!sealed.ok) return sealed;
        token = sealed.value;
      }
      const stored: StoredDevice = {
        account: record.account,
        deviceId: record.deviceId,
        platform: record.platform,
        kind: record.kind,
        token,
        keyPackages: [...record.keyPackages],
      };
      return records.write(RECORD_KIND, key, JSON.stringify(stored));
    },

    async read(key: string): Promise<Outcome<DeviceRecord>> {
      return loadDevice(records, dataKey, key);
    },

    async remove(key: string): Promise<Outcome<void>> {
      return records.remove(RECORD_KIND, key);
    },

    async list(account: string): Promise<Outcome<DeviceRecord[]>> {
      const keys = await records.list(RECORD_KIND);
      if (!keys.ok) return keys;
      const devices: DeviceRecord[] = [];
      for (const key of keys.value) {
        // The key of a device of the account starts with the account.
        if (!key.startsWith(`${account}/`)) continue;
        const device = await loadDevice(records, dataKey, key);
        if (!device.ok) return device;
        if (device.value.account === account) devices.push(device.value);
      }
      return success(devices);
    },

    async byToken(token: string): Promise<Outcome<DeviceRecord[]>> {
      // A missing token matches no device.
      if (token === "") return success([]);
      const keys = await records.list(RECORD_KIND);
      if (!keys.ok) return keys;
      const devices: DeviceRecord[] = [];
      for (const key of keys.value) {
        const device = await loadDevice(records, dataKey, key);
        if (!device.ok) return device;
        if (device.value.token === token) devices.push(device.value);
      }
      return success(devices);
    },
  };
  return success(store);
}

/** The key of a device: the account, the character `/` and the device identifier. */
function deviceKey(account: string, deviceId: string): string {
  return `${account}/${deviceId}`;
}

function isDeviceName(value: string): boolean {
  return value !== "" && !value.includes("/");
}

function isSealingKey(dataKey: CryptoKey): boolean {
  return (
    dataKey.algorithm.name === "AES-GCM" &&
    dataKey.usages.includes("encrypt") &&
    dataKey.usages.includes("decrypt")
  );
}

/**
 * Reads the record of a device and opens its token.
 *
 * The record must be a device record whose account and device identifier give
 * the key of the record.
 */
async function loadDevice(records: RecordStore, dataKey: CryptoKey, key: string): Promise<Outcome<DeviceRecord>> {
  const read = await records.read(RECORD_KIND, key);
  if (!read.ok) return read;
  const stored = parseStoredDevice(read.value);
  if (stored === null || deviceKey(stored.account, stored.deviceId) !== key) {
    return failure("corrupt", "A device record of the data directory is not a device record.");
  }
  if (stored.token === null) return success({ ...stored, token: null });
  const token = await openToken(dataKey, key, stored.token);
  if (!token.ok) return token;
  return success({ ...stored, token: token.value });
}

/** Seals a token with the data key. The sealed token is the base64url of the vector and the cipher text. */
async function sealToken(dataKey: CryptoKey, key: string, token: string): Promise<Outcome<string>> {
  try {
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const cipher = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: tokenContext(key) },
      dataKey,
      new TextEncoder().encode(token),
    );
    const bytes = new Uint8Array(IV_BYTES + cipher.byteLength);
    bytes.set(iv, 0);
    bytes.set(new Uint8Array(cipher), IV_BYTES);
    return success(Buffer.from(bytes).toString("base64url"));
  } catch {
    return failure("key", "The data key cannot seal the device token.");
  }
}

/** Opens a sealed token with the data key. */
async function openToken(dataKey: CryptoKey, key: string, sealed: string): Promise<Outcome<string>> {
  const unreadable = failure("unreadable", "The device token cannot be opened.");
  if (!BASE64URL.test(sealed)) return unreadable;
  const bytes = Buffer.from(sealed, "base64url");
  if (bytes.length < IV_BYTES + TAG_BYTES) return unreadable;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.subarray(0, IV_BYTES), additionalData: tokenContext(key) },
      dataKey,
      bytes.subarray(IV_BYTES),
    );
    return success(new TextDecoder().decode(plain));
  } catch {
    return unreadable;
  }
}

/**
 * The data that binds a sealed token to the record of its device: a sealed
 * token opens only in the record for which it was sealed.
 */
function tokenContext(key: string) {
  return new TextEncoder().encode(`device:${key}`);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry: unknown) => typeof entry === "string");
}

function parseStoredDevice(value: string): StoredDevice | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const { account, deviceId, platform, kind, token, keyPackages } = parsed as Record<string, unknown>;
  if (typeof account !== "string" || typeof deviceId !== "string") return null;
  if (typeof platform !== "string" || typeof kind !== "string") return null;
  if (token !== null && typeof token !== "string") return null;
  if (!isStringArray(keyPackages)) return null;
  return { account, deviceId, platform, kind, token, keyPackages: [...keyPackages] };
}
