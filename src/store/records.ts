/**
 * The record store of the data directory.
 *
 * A record has a kind and an identifier, and it is one file below the data
 * directory. The value of a record is the text of its file, and the store
 * writes it as it is.
 *
 * ## The two sorts of file
 *
 * A file name holds at most 255 bytes, and the temporary file of a write adds
 * 41 bytes to the name of the record. An identifier whose file name is at
 * most 214 bytes is written where it always was, the file `<dir>/<kind>/<id>`,
 * so a data directory of today keeps working.
 *
 * An identifier whose file name is longer than that is written to the file
 * `<dir>/<kind>/~<hash>`, where `<hash>` is the SHA-256 of the identifier in
 * lower case hexadecimal. That name is 65 bytes whatever the length of the
 * identifier. The character `~` is in no file name of the first sort, because
 * every byte outside `[a-z0-9_-]` is escaped there, so the two sorts can
 * never name the same file.
 *
 * A file name cannot give a long identifier back, because a hash is one way.
 * The file of such a record therefore starts with one line that holds the
 * identifier as a JSON text, and the value follows after the newline. `list`
 * reads that line. `read` reads it too and gives the value only if the line
 * holds the identifier that was asked for, so two identifiers never share a
 * file and a record that was moved to the place of another identifier is not
 * read as the record of that identifier.
 *
 * A file whose name is longer than 214 bytes and that is not a hashed record
 * is no record: the store never wrote one, because the temporary file of such
 * a write cannot be created.
 *
 * A kind is a short constant. Its directory keeps the name of today, and a
 * kind whose file name is longer than 255 bytes is not stored.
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

/** The largest number of bytes of a file name. */
const FILE_NAME_BYTES = 255;

/**
 * The suffix that the name of the temporary file of a write adds to the name
 * of the record: a dot, a UUID and `.tmp`. Its name holds a `.`, which no
 * record name holds.
 */
function temporarySuffix(): string {
  return `.${crypto.randomUUID()}.tmp`;
}

/**
 * The largest number of bytes of the file name of an identifier that is
 * written in the place of today: a file name holds 255 bytes, and the
 * temporary file of the write needs the rest.
 */
const PLAIN_NAME_BYTES = FILE_NAME_BYTES - temporarySuffix().length;

/** A file name of a record of the first sort: plain characters and escape sequences. */
const RECORD_FILE_NAME = /^(?:[a-z0-9_-]|%[0-9A-F]{2})+$/;

/** A file name of a record of the second sort: `~` and the SHA-256 of the identifier in lower case hexadecimal. */
const HASHED_FILE_NAME = /^~[0-9a-f]{64}$/;

/** The place of the file of a record. */
interface Place {
  /** The path of the file. */
  path: string;
  /** The name of the file. */
  name: string;
  /** Whether the file name is the hashed name of an identifier that is too long for the first sort. */
  hashed: boolean;
}

/** The identifier and the value of a record of the second sort. */
interface HashedRecord {
  id: string;
  value: string;
}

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
      const place = await recordPlace(dir, kind, id);
      if (place === null) return invalidName();
      let text: string;
      try {
        text = await readFile(place.path, "utf8");
      } catch (error) {
        if (isMissing(error)) return notFound();
        return failure("unreadable", "The record cannot be read.");
      }
      if (!place.hashed) return success(text);
      // A file that holds the record of another identifier is no record of this one.
      const record = await hashedRecord(place.name, text);
      return record !== null && record.id === id ? success(record.value) : notFound();
    },

    async write(kind: string, id: string, value: string): Promise<Outcome<void>> {
      const place = await recordPlace(dir, kind, id);
      if (place === null) return invalidName();
      // The temporary file is a sibling of the record, so the rename stays on
      // one file system. Its name holds a `.`, which no record name holds.
      const temporary = `${place.path}${temporarySuffix()}`;
      // The file of a record of the second sort starts with the line of its identifier.
      const text = place.hashed ? `${JSON.stringify(id)}\n${value}` : value;
      try {
        await mkdir(join(dir, fileName(kind)), { recursive: true, mode: DIRECTORY_MODE });
        await writeFile(temporary, text, { encoding: "utf8", mode: FILE_MODE, flag: "wx" });
        await rename(temporary, place.path);
        return success(undefined);
      } catch {
        await removeQuietly(temporary);
        return failure("unwritable", "The record cannot be written.");
      }
    },

    async remove(kind: string, id: string): Promise<Outcome<void>> {
      const place = await recordPlace(dir, kind, id);
      if (place === null) return invalidName();
      try {
        // The removal of a record that does not exist succeeds.
        await rm(place.path, { force: true });
        return success(undefined);
      } catch {
        return failure("unremovable", "The record cannot be removed.");
      }
    },

    async list(kind: string): Promise<Outcome<string[]>> {
      if (kind === "") return invalidName();
      const kindDir = join(dir, fileName(kind));
      let entries;
      try {
        entries = await readdir(kindDir, { withFileTypes: true });
      } catch (error) {
        // A kind without a directory has no record.
        if (isMissing(error)) return success([]);
        return failure("unreadable", "The records of the kind cannot be listed.");
      }
      const ids: string[] = [];
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const id = recordId(entry.name);
        if (id !== null) {
          ids.push(id);
          continue;
        }
        if (!HASHED_FILE_NAME.test(entry.name)) continue;
        // The name of a record of the second sort does not tell its identifier: the first line of the file does.
        let text: string;
        try {
          text = await readFile(join(kindDir, entry.name), "utf8");
        } catch (error) {
          // A record that was removed after the listing is no record any more.
          if (isMissing(error)) continue;
          return failure("unreadable", "The records of the kind cannot be listed.");
        }
        const record = await hashedRecord(entry.name, text);
        if (record !== null) ids.push(record.id);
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

function notFound(): ReturnType<typeof failure> {
  return failure("not_found", "The record does not exist.");
}

/** The place of the file of a record, or `null` if the kind or the identifier is empty. */
async function recordPlace(dir: string, kind: string, id: string): Promise<Place | null> {
  if (kind === "" || id === "") return null;
  const kindDir = join(dir, fileName(kind));
  const name = fileName(id);
  if (name.length <= PLAIN_NAME_BYTES) return { path: join(kindDir, name), name, hashed: false };
  const hashed = await hashedName(id);
  return { path: join(kindDir, hashed), name: hashed, hashed: true };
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

/** The file name of an identifier whose own file name is too long: `~` and the SHA-256 of the identifier in lower case hexadecimal. */
async function hashedName(id: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id));
  return `~${Buffer.from(digest).toString("hex")}`;
}

/**
 * The identifier and the value of a record of the second sort, given the name
 * and the text of its file, or `null` if the file is not such a record. The
 * first line must hold an identifier whose file name is too long for the
 * first sort and whose hashed name is the name of the file. A file of another
 * identifier and a foreign file are no records of the kind.
 */
async function hashedRecord(name: string, text: string): Promise<HashedRecord | null> {
  const line = text.indexOf("\n");
  if (line < 0) return null;
  let id: unknown;
  try {
    id = JSON.parse(text.slice(0, line));
  } catch {
    return null;
  }
  if (typeof id !== "string" || fileName(id).length <= PLAIN_NAME_BYTES) return null;
  if ((await hashedName(id)) !== name) return null;
  return { id, value: text.slice(line + 1) };
}

/**
 * The identifier of a file name of the first sort, or `null` if the name is
 * not the name of a record. A file that is not a record, for example a
 * temporary file or a file whose name is too long for the first sort, is no
 * record of the kind.
 */
function recordId(name: string): string | null {
  if (name.length > PLAIN_NAME_BYTES || !RECORD_FILE_NAME.test(name)) return null;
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
