/**
 * The record store of the data directory.
 *
 * A record has a kind and an identifier, and it is one file below the data
 * directory: the file `<dir>/<kind>/<id>`. The value of a record is the text
 * of its file, and the store writes it as it is.
 *
 * A write goes to a temporary file that is renamed over the record, so a
 * reader sees the old value or the new value and never a part of a value.
 *
 * The store keeps no secret of its own. A value that holds a secret is sealed
 * before it reaches the store: the device store seals the device token with
 * the data key. `openRecordStore` takes the data key because the signature of
 * the store has it, and the store does not use it.
 */

import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { failure, success, type Outcome } from "../result.ts";

export interface RecordStore {
  read(kind: string, id: string): Promise<Outcome<string>>;
  write(kind: string, id: string, value: string): Promise<Outcome<void>>;
  remove(kind: string, id: string): Promise<Outcome<void>>;
  list(kind: string): Promise<Outcome<string[]>>;
}

/** The mode of the data directory and of the directories of the kinds. */
const DIRECTORY_MODE = 0o700;

/** The mode of the file of a record. */
const FILE_MODE = 0o600;

/**
 * The characters that a file name holds as they are.
 *
 * They are lower case letters, digits, `_` and `-`. Every other byte of a kind
 * or of an identifier is written as `%` and two upper case hexadecimal digits.
 * A file name then holds no `/` and no `.`, so no kind and no identifier can
 * name a file outside its directory, and two names that differ only in the
 * case of a letter stay two files on a file system that ignores the case.
 */
const PLAIN_CHARACTER = /[a-z0-9_-]/;

/** A file name of a record: plain characters and escape sequences. */
const RECORD_FILE_NAME = /^(?:[a-z0-9_-]|%[0-9A-F]{2})+$/;

/**
 * Opens the record store of a data directory and creates the directory.
 *
 * The data key is the key of the data directory. The store writes every value
 * as it is and does not seal it.
 */
export async function openRecordStore(dir: string, dataKey: CryptoKey): Promise<Outcome<RecordStore>> {
  void dataKey;

  try {
    await mkdir(dir, { recursive: true, mode: DIRECTORY_MODE });
  } catch {
    return failure("unreadable", "The data directory cannot be created.");
  }

  const store: RecordStore = {
    async read(kind: string, id: string): Promise<Outcome<string>> {
      const path = recordPath(dir, kind, id);
      if (path === null) return invalidName();
      try {
        return success(await readFile(path, "utf8"));
      } catch (error) {
        if (isMissing(error)) return failure("not_found", "The record does not exist.");
        return failure("unreadable", "The record cannot be read.");
      }
    },

    async write(kind: string, id: string, value: string): Promise<Outcome<void>> {
      const path = recordPath(dir, kind, id);
      if (path === null) return invalidName();
      // The temporary file is a sibling of the record, so the rename stays on
      // one file system. Its name holds a `.`, which no record name holds.
      const temporary = `${path}.${crypto.randomUUID()}.tmp`;
      try {
        await mkdir(join(dir, fileName(kind)), { recursive: true, mode: DIRECTORY_MODE });
        await writeFile(temporary, value, { encoding: "utf8", mode: FILE_MODE, flag: "wx" });
        await rename(temporary, path);
        return success(undefined);
      } catch {
        await removeQuietly(temporary);
        return failure("unwritable", "The record cannot be written.");
      }
    },

    async remove(kind: string, id: string): Promise<Outcome<void>> {
      const path = recordPath(dir, kind, id);
      if (path === null) return invalidName();
      try {
        // The removal of a record that does not exist succeeds.
        await rm(path, { force: true });
        return success(undefined);
      } catch {
        return failure("unremovable", "The record cannot be removed.");
      }
    },

    async list(kind: string): Promise<Outcome<string[]>> {
      if (kind === "") return invalidName();
      let entries;
      try {
        entries = await readdir(join(dir, fileName(kind)), { withFileTypes: true });
      } catch (error) {
        // A kind without a directory has no record.
        if (isMissing(error)) return success([]);
        return failure("unreadable", "The records of the kind cannot be listed.");
      }
      const ids: string[] = [];
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const id = recordId(entry.name);
        if (id !== null) ids.push(id);
      }
      ids.sort();
      return success(ids);
    },
  };
  return success(store);
}

function invalidName(): ReturnType<typeof failure> {
  return failure("invalid", "The kind and the identifier of a record must not be empty.");
}

/** The path of the file of a record, or `null` if the kind or the identifier is empty. */
function recordPath(dir: string, kind: string, id: string): string | null {
  if (kind === "" || id === "") return null;
  return join(dir, fileName(kind), fileName(id));
}

/** The file name of a kind or of an identifier. */
function fileName(value: string): string {
  let name = "";
  for (const byte of new TextEncoder().encode(value)) {
    const character = String.fromCharCode(byte);
    name += PLAIN_CHARACTER.test(character) ? character : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return name;
}

/**
 * The identifier of a file name, or `null` if the name is not the name of a
 * record. A file that is not a record, for example a temporary file, is no
 * record of the kind.
 */
function recordId(name: string): string | null {
  if (!RECORD_FILE_NAME.test(name)) return null;
  let id: string;
  try {
    id = decodeURIComponent(name);
  } catch {
    return null;
  }
  return fileName(id) === name ? id : null;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function removeQuietly(path: string): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch {
    // The temporary file stays, and `list` does not name it.
  }
}
