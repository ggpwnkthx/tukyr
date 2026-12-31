/**
 * The idempotency keys of the publish requests.
 *
 * A sender can repeat a message after a network error, and the idempotency
 * key of the message makes the repeated message give the same message. The
 * gateway keeps each key of a sender for one hour.
 *
 * ## The record of a key
 *
 * One key is one record of the `RecordStore` with the kind
 * `idempotency-key`. The identifier of the record is the sender and the key,
 * each written with `encodeURIComponent` and separated by a `/`, so that no
 * pair of names can name the record of another pair. The record is a JSON
 * object with the keys `sender`, `key`, `digest`, `messageId`, `sequence` and
 * `at`: the digest is the SHA-256 of the text of the application message, and
 * the record holds no copy of the message. `find` checks the record against
 * the pair it was asked for.
 *
 * The `sender` is the member that sends the message: `service:<account>` for
 * a service and `<account>/<deviceId>` for a client device. Two members that
 * choose the same key do not meet: a key belongs to one sender.
 *
 * ## The lifetime of a key
 *
 * `at` is the time of the first use of the key, in seconds. A key is out of
 * its lifetime that many seconds after that time: `keyExpired` tells it, with
 * the `lifetimeSeconds` of its caller. That lifetime is the setting
 * `IDEMPOTENCY_KEY_LIFETIME_SECONDS` of the configuration, which defaults to
 * the hour of MSG-19. `find` gives the record whatever its age, because
 * the store holds no clock, and a caller compares `at` with the time of the
 * clock of the gateway. A sender that repeats a key after its lifetime gets
 * a new message, and `save` writes the record of the new first use over the
 * old one. `sweep` removes the records whose lifetime is over and gives the
 * number of the records it removed.
 *
 * ## The deviation from the card M2-S2-T07
 *
 * The card gives `save` five parameters. This module takes a sixth parameter
 * at the end, `sequence`, the sequence number of the first message: the
 * record of a message is gone once its last pending event is gone, and the
 * answer to a repeated key keeps the sequence number of the first message.
 * The record still holds no text of a message.
 */

import { DEFAULT_IDEMPOTENCY_KEY_LIFETIME_SECONDS } from "../config.ts";
import { failure, success, type Failure, type Outcome } from "../result.ts";
import type { RecordStore } from "../store/records.ts";

export interface IdempotencyStore {
  find(sender: string, key: string): Promise<Outcome<string>>;
  save(sender: string, key: string, digest: string, messageId: string, at: number, sequence: number): Promise<Outcome<void>>;
  sweep(now: number): Promise<Outcome<number>>;
}

/** The kind of the record of an idempotency key in the record store. */
const RECORD_KIND = "idempotency-key";

/** The seconds a key is kept after its first use: one hour. */
export const IDEMPOTENCY_KEY_LIFETIME_SECONDS = DEFAULT_IDEMPOTENCY_KEY_LIFETIME_SECONDS;

/** One idempotency key, as its record holds it. */
export interface IdempotencyRecord {
  sender: string;
  key: string;
  digest: string;
  messageId: string;
  sequence: number;
  at: number;
}

/** The identifier of the record of an idempotency key. */
function recordId(sender: string, key: string): string {
  return `${encodeURIComponent(sender)}/${encodeURIComponent(key)}`;
}

/** The idempotency record of the text of a record, or `null` if the text is not such a record. */
export function parseIdempotencyRecord(value: string): IdempotencyRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const { sender, key, digest, messageId, sequence, at } = parsed as Record<string, unknown>;
  if (typeof sender !== "string" || typeof key !== "string" || typeof digest !== "string" || typeof messageId !== "string") {
    return null;
  }
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence)) return null;
  if (typeof at !== "number" || !Number.isSafeInteger(at)) return null;
  if (sender === "" || key === "" || digest === "" || messageId === "") return null;
  return { sender, key, digest, messageId, sequence, at };
}

/**
 * Tells whether the lifetime of a key whose first use was at `at` is over at
 * the time `now`.
 *
 * The lifetime is `lifetimeSeconds`, which is one hour when the caller passes
 * none.
 */
export function keyExpired(at: number, now: number, lifetimeSeconds: number = IDEMPOTENCY_KEY_LIFETIME_SECONDS): boolean {
  return now - at >= lifetimeSeconds;
}

/**
 * The digest of an application message: the base64url text of the SHA-256
 * hash of the text of the message.
 */
export async function messageDigest(message: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(message));
  return Buffer.from(digest).toString("base64url");
}

function invalidNames(): Failure {
  return failure("invalid", "The sender and the key of an idempotency key must not be empty.");
}

function invalidSequence(): Failure {
  return failure("invalid", "The sequence number of an idempotency key must be a whole number.");
}

function corrupt(): Failure {
  return failure("corrupt", "An idempotency-key record of the data directory is not an idempotency-key record.");
}

/**
 * Opens the store of the idempotency keys over a record store.
 *
 * `find` gives the text of the record of a key, the JSON object of an
 * `IdempotencyRecord` that `parseIdempotencyRecord` reads, and the failure
 * `not_found` if the sender has no record of the key. `save` writes the
 * record of a key before it answers, so a restart of the gateway keeps it;
 * the sequence number of the message must be a whole number.
 * `sweep` removes the keys whose lifetime is over; a record of the kind that
 * is not a record of the key of its identifier stops the sweep, which removes
 * nothing more.
 *
 * The lifetime of a key is `lifetimeSeconds`: the setting
 * `IDEMPOTENCY_KEY_LIFETIME_SECONDS` of the configuration, which defaults to
 * one hour. A caller that checks the age of a key with `keyExpired` passes
 * the same number.
 */
export function openIdempotencyStore(
  records: RecordStore,
  lifetimeSeconds: number = IDEMPOTENCY_KEY_LIFETIME_SECONDS,
): IdempotencyStore {
  return {
    async find(sender: string, key: string): Promise<Outcome<string>> {
      if (sender === "" || key === "") return invalidNames();
      const read = await records.read(RECORD_KIND, recordId(sender, key));
      if (!read.ok) {
        if (read.kind === "failure" && read.reason === "not_found") {
          return failure("not_found", "The sender has no record of this idempotency key.");
        }
        return read;
      }
      const record = parseIdempotencyRecord(read.value);
      if (record === null || record.sender !== sender || record.key !== key) return corrupt();
      return success(read.value);
    },

    async save(
      sender: string,
      key: string,
      digest: string,
      messageId: string,
      at: number,
      sequence: number,
    ): Promise<Outcome<void>> {
      if (sender === "" || key === "") return invalidNames();
      if (!Number.isSafeInteger(sequence)) return invalidSequence();
      const record: IdempotencyRecord = { sender, key, digest, messageId, sequence, at };
      return records.write(RECORD_KIND, recordId(sender, key), JSON.stringify(record));
    },

    async sweep(now: number): Promise<Outcome<number>> {
      const ids = await records.list(RECORD_KIND);
      if (!ids.ok) return ids;
      let removed = 0;
      for (const id of ids.value) {
        const read = await records.read(RECORD_KIND, id);
        if (!read.ok) {
          // A key that another request removed after the list is no key.
          if (read.kind === "failure" && read.reason === "not_found") continue;
          return read;
        }
        const record = parseIdempotencyRecord(read.value);
        if (record === null || recordId(record.sender, record.key) !== id) return corrupt();
        if (!keyExpired(record.at, now, lifetimeSeconds)) continue;
        const gone = await records.remove(RECORD_KIND, id);
        if (!gone.ok) return gone;
        removed += 1;
      }
      return success(removed);
    },
  };
}
