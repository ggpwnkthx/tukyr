/**
 * The queue of the pending events.
 *
 * One pending event is one record of the `RecordStore` with the kind
 * `pending-event`. The record is a JSON object with the keys `account` and
 * `deviceId` that name the device of the event.
 *
 * `removePendingEventsOfDevice` is the only function that removes the pending
 * events of a device.
 */

import { success, unknown, type Outcome } from "../result.ts";
import type { RecordStore } from "../store/records.ts";

/** The kind of the record of a pending event in the record store. */
const RECORD_KIND = "pending-event";

/**
 * Removes every pending event of a device and gives the number of removed
 * records.
 *
 * A record of the kind that cannot be read, or that is not a pending event,
 * makes the result `unknown`: the function cannot tell whether the record
 * belongs to the device.
 */
export async function removePendingEventsOfDevice(
  records: RecordStore,
  account: string,
  deviceId: string,
): Promise<Outcome<number>> {
  const ids = await records.list(RECORD_KIND);
  if (!ids.ok) return ids;

  let removed = 0;
  for (const id of ids.value) {
    const read = await records.read(RECORD_KIND, id);
    if (!read.ok) {
      // Another call removed the record after the list.
      if (read.kind === "failure" && read.reason === "not_found") continue;
      return unknown("A record of the kind pending-event cannot be read.");
    }
    const event = parsePendingEvent(read.value);
    if (event === null) return unknown("A record of the kind pending-event is not a pending event.");
    if (event.account !== account || event.deviceId !== deviceId) continue;
    const outcome = await records.remove(RECORD_KIND, id);
    if (!outcome.ok) return outcome;
    removed += 1;
  }
  return success(removed);
}

/** The account and the device of a pending event. */
interface PendingEventDevice {
  account: string;
  deviceId: string;
}

function parsePendingEvent(value: string): PendingEventDevice | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const { account, deviceId } = parsed as Record<string, unknown>;
  if (typeof account !== "string" || typeof deviceId !== "string") return null;
  return { account, deviceId };
}
