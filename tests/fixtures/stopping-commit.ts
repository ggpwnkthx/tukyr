/**
 * The handler of a `commit` frame over the records of a data directory, whose
 * record store stops for ever at the nth write or removal.
 *
 * The handler runs in a worker: a handler that never ends holds the turn of
 * its group and the marking of its key packages in the module that runs it,
 * as a process that was killed holds nothing. A test gives the frame to this
 * worker while no gateway listens, and starts a new gateway over the same
 * data directory.
 *
 * The worker answers with one message: `stopped` with the kind and the
 * identifier of the record of the write or removal that never settles, `done`
 * with the number of writes and removals of the commit when nothing stopped
 * it, or `failed`.
 */

import { openChatStore } from "../../src/chats/chats.ts";
import { commitHandler } from "../../src/groups/commits.ts";
import { openEventLog } from "../../src/groups/events.ts";
import { openGroupStore } from "../../src/groups/groups.ts";
import { openKeyPackagePool } from "../../src/groups/keypackages.ts";
import { openGrantStore } from "../../src/messaging/grants.ts";
import type { Outcome } from "../../src/result.ts";
import type { Session } from "../../src/session/handshake.ts";
import { openDeviceStore } from "../../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../../src/store/records.ts";
import { TEST_DATA_KEY } from "./env.ts";

/** The commit that the worker handles. */
export interface StopJob {
  /** The temporary directory of the gateway: its data directory is `data` in it. */
  dir: string;
  /** The number of the write or removal that never settles, counted from the first one of the commit. */
  stopAt: number;
  frame: object;
  /** The account and the device of the session that sends the commit. */
  account: string;
  member: string;
}

/** What the worker answers. */
export type StopReport =
  | { state: "stopped"; kind: string; id: string; count: number }
  | { state: "done"; count: number; answer: object }
  | { state: "failed"; reason: string };

/** The value of a result that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error("The store of the worker cannot be opened.");
  return outcome.value;
}

const worker = globalThis as unknown as {
  onmessage: ((event: { data: StopJob }) => void) | null;
  postMessage(message: StopReport): void;
};

worker.onmessage = (event: { data: StopJob }): void => {
  void run(event.data).catch((error: unknown) => {
    worker.postMessage({ state: "failed", reason: error instanceof Error ? error.message : String(error) });
  });
};

/** Handles the commit of the job with a record store that stops for ever at the write or removal of its number. */
async function run(job: StopJob): Promise<void> {
  const dataKey = await crypto.subtle.importKey("raw", new Uint8Array(Buffer.from(TEST_DATA_KEY, "base64url")), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const inner = value(await openRecordStore(`${job.dir}/data`, dataKey));
  let count = 0;

  /** Counts a write or a removal, and gives a promise that never settles when it is the one that stops the handler. */
  const stop = (kind: string, id: string): Promise<Outcome<void>> | null => {
    count += 1;
    if (count !== job.stopAt) return null;
    worker.postMessage({ state: "stopped", kind, id, count });
    return new Promise<Outcome<void>>(() => undefined);
  };
  const records: RecordStore = {
    read: (kind, id) => inner.read(kind, id),
    list: (kind) => inner.list(kind),
    async write(kind, id, value): Promise<Outcome<void>> {
      return (await stop(kind, id)) ?? inner.write(kind, id, value);
    },
    async remove(kind, id): Promise<Outcome<void>> {
      return (await stop(kind, id)) ?? inner.remove(kind, id);
    },
  };

  const devices = value(await openDeviceStore(records, dataKey));
  const handler = commitHandler(openGroupStore(records), openKeyPackagePool(records), openEventLog(records), records, {
    chats: openChatStore(records),
    grants: openGrantStore(records),
    devices,
  });
  const session: Session = {
    id: `worker-${job.member}`,
    state: "open",
    account: job.account,
    member: job.member,
    send: () => undefined,
    close: () => undefined,
  };
  const answer = await handler(session, job.frame);
  if (!answer.ok) throw new Error("The commit was refused.");
  worker.postMessage({ state: "done", count, answer: answer.value });
}
