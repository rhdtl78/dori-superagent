import { MessengerError } from "./http.ts";

export type DeviceKeyId = string & { readonly deviceKeyId: unique symbol };
export const isDeviceKeyId = (id: unknown): id is DeviceKeyId =>
  typeof id === "string" && /^[A-Za-z0-9_-]{43}$/.test(id);

const line = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && !/[\p{Cc}\u2028\u2029]/u.test(value);
const nullable = (value: unknown): value is string | null => value === null || line(value);
const record = (row: unknown): row is Record<string, unknown> =>
  typeof row === "object" && row !== null && !Array.isArray(row);

// Unicode case folding can turn a single ligature into two hex digits.
export const normalizeFingerprint = (words: string): string => {
  const hex = words.replace(/[ \t\n\r\f\v-]/g, "");
  if (!/^[0-9A-Fa-f]{20}$/.test(hex))
    throw new MessengerError(
      "--fingerprint requires 20 ASCII hex digits, with optional ASCII whitespace or hyphens",
      400,
    );
  return hex.replace(/[a-f]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 32));
};

/** Return only public metadata, even if the hub adds fields to its key records. */
export const deviceKey = (row: unknown) => {
  if (record(row)) {
    const { keyId, device, fingerprint, label, status, createdAt, approvedAt, approvedBy, revokedAt, lastUsedAt } = row;
    if (
      isDeviceKeyId(keyId) &&
      line(device) &&
      line(fingerprint) &&
      /^(?:[A-F0-9]{4}-){4}[A-F0-9]{4}$/i.test(fingerprint) &&
      line(label) &&
      (status === "pending" || status === "active" || status === "revoked") &&
      line(createdAt) &&
      nullable(approvedAt) &&
      nullable(approvedBy) &&
      nullable(revokedAt) &&
      nullable(lastUsedAt)
    )
      return {
        keyId,
        device,
        fingerprint,
        label,
        status,
        createdAt,
        approvedAt,
        approvedBy,
        revokedAt,
        lastUsedAt,
      } as const;
  }
  throw new MessengerError("app: invalid device key", 200);
};

export type DeviceKey = ReturnType<typeof deviceKey>;

export const confirmedKey = (keys: readonly DeviceKey[], id: DeviceKeyId, fingerprint: string): DeviceKey => {
  const key = keys.find((k) => k.keyId === id);
  if (!key) throw new MessengerError("unknown device key; see dori app device ls", 404);
  if (key.status !== "pending") throw new MessengerError(`device key is ${key.status}, not pending`, 409);
  if (normalizeFingerprint(key.fingerprint) !== fingerprint)
    throw new MessengerError("device fingerprint mismatch; confirm it with the owner", 400);
  return key;
};

export const deviceError = (status: number): string => {
  switch (status) {
    case 404:
      return "not-found: unknown device key";
    case 409:
      return "key-state: check the device key status with dori app device ls";
    case 429:
      return "active-limit: this node already has two active keys";
    default:
      return "device request failed";
  }
};
