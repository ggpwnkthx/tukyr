/**
 * The client of the client library: the one function that starts every part
 * of the library for one device of one account, and the object that the
 * application uses.
 *
 * `createClient` opens the encrypted storage over the storage of the
 * application, loads the identity of the device, opens the contact book and
 * the connection tokens, and registers the device at the gateway. It then
 * builds every other part over the same storage object and the same outbox
 * object, and it opens the session.
 *
 * ## The order of the start
 *
 * The parts are built over a connection that does not exist yet, so that every
 * handler is registered before the first session opens:
 *
 * 1. the inbox and the outbox, which take the frames of the session;
 * 2. the conversations, which give the inbox its rule of a welcome and take
 *    the frames of the pending changes of a group;
 * 3. the timers, which replace `send` of the outbox and `write` of the
 *    storage;
 * 4. the first sweep of the timers, which deletes the messages whose timer
 *    ended while the application was stopped, before any event of
 *    `undelivered` goes to the application;
 * 5. the session.
 *
 * The function gives the client when the gateway accepted the first session,
 * so that the first `send` of the application meets an open session. A
 * session that does not open within 30 seconds of the clock gives
 * `unknown("The session did not open.")`.
 *
 * A step that gives no success closes every part that is open and gives the
 * result of that step.
 *
 * ## The timer of a text
 *
 * `send` opens the conversation with `conversations.open` at each call and
 * takes the identifier that it gives. It puts the timer of the conversation
 * into the content of the message: the newest change of the timer that is
 * still in the outgoing messages of the entry, and the timer of the entry when
 * there is none. `timers.set` returns when the gateway took the change, while
 * the entry gets the new value only with the own event of that change, a
 * moment later. A text that is sent right after a change, or while the device
 * has no session, goes out with the new value.
 *
 * ## The end
 *
 * `close` ends the timers and closes the connection: no timer of the runtime
 * runs any more and the socket is closed. The library tells the application
 * about a message that the timers deleted with an event of the kind `deleted`
 * through `emit`, which names the group and the message.
 *
 * This module is the only module of the library that an application imports:
 * it gives the types of its signatures back, so that an application names
 * them without importing another module.
 *
 * The module uses only interfaces that a browser and the Bun runtime both
 * have. It writes nothing to a log, and no failure names a token, a key, a
 * link or a text of a message.
 */

import type { Clock } from "../clock.ts";
import { success, unknown, type Outcome } from "../result.ts";
import { openConnection, type Connection } from "./connection.ts";
import { openContactBook, type ContactBook } from "./contacts.ts";
import type { Content } from "./content.ts";
import { openConversations, type Conversations, type Invitations } from "./conversations.ts";
import { openGroupBook, type GroupEntry } from "./groups.ts";
import { loadIdentity } from "./identity.ts";
import { openInbox, type ClientEvent } from "./inbox.ts";
import { openGroupEngine } from "./mls.ts";
import { openOutbox } from "./outbox.ts";
import { openSealedStore, type ClientStore } from "./store.ts";
import { openTimers, readTimerBody, type Timers } from "./timers.ts";
import { ensureDevice, openConnectionTokens, type PushDestination, type TokenSource } from "./token.ts";

// The types of the signatures of `Client` and `createClient`, so that an application imports this module alone.
export type { Clock } from "../clock.ts";
export type { Contact, ContactBook } from "./contacts.ts";
export type { Conversations, Invitations, MessageRequest } from "./conversations.ts";
export type { ClientEvent } from "./inbox.ts";
export type { ClientStore } from "./store.ts";
export type { Timers } from "./timers.ts";
export type { PushDestination, TokenSource } from "./token.ts";

/** The client library of one device of one account. */
export interface Client {
  /** Creates an invite at the gateway and gives the link of the invite. */
  invite(): Promise<Outcome<string>>;
  /** Redeems an invite link: stores the link and sends the acceptance. */
  redeem(link: string): Promise<Outcome<void>>;
  /** Sends a text to an account in the conversation with it, and gives the identifier of the message. */
  send(account: string, text: string): Promise<Outcome<string>>;
  /** The conversations, the message requests and the blocks of the device. */
  conversations: Conversations & Invitations;
  /** The disappearing messages of the device. */
  timers: Timers;
  /** The contacts of the device. */
  contacts: ContactBook;
  /** Ends the timers and closes the session. */
  close(): void;
}

/** The kind of the content of a text. */
const TEXT = "text";

/** The kind of the content that changes the timer of a conversation. */
const TIMER = "timer";

/** The kind of the event that tells the application that the timers deleted a message. */
const DELETED = "deleted";

/** The seconds of the clock within which the first session must be open. */
const SESSION_SECONDS = 30;

/** The milliseconds between two looks at the clock while the first session is waited for. */
const TICK_MILLISECONDS = 100;

const MESSAGES = {
  closed: "The session closed before the answer.",
  no_session: "The session did not open.",
} as const;

/** A frame that a part gave to the connection before the session existed. */
interface WaitingFrame {
  frame: object;
  resolve(outcome: Outcome<object>): void;
}

/** The connection over which the parts of a client are built before the session exists. */
interface PendingConnection extends Connection {
  /** Gives the connection of the session to the parts: it registers their handlers and sends the frames that they gave it. */
  attach(connection: Connection): void;
}

/**
 * Starts the client library of one device of one account.
 *
 * The steps are those of the header of this module. The client is given when
 * the gateway accepted the first session; a step that gives no success closes
 * every part that is open and gives the result of that step.
 */
export async function createClient(options: {
  source: TokenSource;
  store: ClientStore;
  storageKey: CryptoKey;
  account: string;
  deviceId: string;
  push: PushDestination | null;
  clock: Clock;
  emit: (event: ClientEvent) => void;
}): Promise<Outcome<Client>> {
  const { source, account, deviceId, push, clock, emit } = options;

  const store = openSealedStore(options.store, options.storageKey);
  const loaded = await loadIdentity(store, account, deviceId);
  if (!loaded.ok) return loaded;
  const identity = loaded.value;
  const contacts = openContactBook(store);
  const tokens = openConnectionTokens(source, identity, clock);
  const registered = await ensureDevice(source, identity, push, clock);
  if (!registered.ok) return registered;

  const engine = openGroupEngine(identity, contacts, store);
  const groups = openGroupBook(store);
  const pending = pendingConnection();
  const inbox = openInbox(pending, identity, engine, groups, store, emit);
  const outbox = openOutbox(pending, tokens, identity, engine, groups, contacts, store, clock);
  const conversations = openConversations(pending, tokens, identity, engine, groups, contacts, inbox, outbox, store);
  const timers = openTimers(outbox, groups, store, clock, (messageId: string) => {
    emit(deletedEvent(messageId));
  });

  let connection: Connection = pending;
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    timers.close();
    connection.close();
  };

  // No event of the first session reaches the application before the messages that ended while it was stopped are gone.
  const swept = await timers.sweep();
  if (!swept.ok) {
    close();
    return swept;
  }

  connection = openConnection(tokens, identity, clock, (url: string) => new WebSocket(url));
  // The handler of the first session is registered before the handlers of the parts: it waits for none of them.
  const opened = firstSession(connection, clock);
  pending.attach(connection);
  const session = await opened;
  if (!session.ok) {
    close();
    return session;
  }

  const client: Client = {
    invite: () => conversations.invite(),
    redeem: (link: string) => conversations.redeem(link),

    async send(target: string, text: string): Promise<Outcome<string>> {
      const conversation = await conversations.open(target);
      if (!conversation.ok) return conversation;
      const found = await groups.read(conversation.value);
      if (!found.ok) return found;
      const content: Content = {
        version: 1,
        kind: TEXT,
        id: crypto.randomUUID(),
        timer: timerOf(found.value),
        sentAt: clock.now(),
        body: { text },
      };
      return outbox.send(conversation.value, content);
    },

    conversations,
    timers,
    contacts,
    close,
  };
  return success(client);
}

/**
 * The timer that a text of a conversation goes out with.
 *
 * A change of the timer is a message of the kind `timer`, and the entry of
 * the group gets the new value only with the own event of that message. The
 * newest change that is still in the outgoing messages of the entry is
 * therefore the timer of the conversation, and the timer of the entry is it
 * only when the entry holds no such message.
 */
function timerOf(entry: GroupEntry | null): number | null {
  if (entry === null) return null;
  for (let index = entry.outgoing.length - 1; index >= 0; index -= 1) {
    const content = entry.outgoing[index]?.content;
    if (content === undefined || content.kind !== TIMER) continue;
    const seconds = readTimerBody(content.body);
    // A body that names no timer that is valid changes nothing, like the event of that message.
    if (seconds !== undefined) return seconds;
  }
  return entry.timer;
}

/** The event that tells the application that the timers deleted a message. */
function deletedEvent(messageId: string): ClientEvent {
  const slash = messageId.indexOf("/");
  return {
    kind: DELETED,
    groupId: slash > 0 ? messageId.slice(0, slash) : "",
    messageId,
    sender: null,
    content: null,
    missing: 0,
  };
}

/**
 * Waits for the first session of a connection.
 *
 * The handler is called after each `authenticated` frame of a new session. A
 * session that is not open after 30 seconds of the clock gives
 * `unknown("The session did not open.")`. The look at the clock ends with the
 * wait.
 */
function firstSession(connection: Connection, clock: Clock): Promise<Outcome<void>> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setInterval> | null = null;
    let finished = false;
    const deadline = clock.now() + SESSION_SECONDS;
    const finish = (outcome: Outcome<void>): void => {
      if (finished) return;
      finished = true;
      if (timer !== null) clearInterval(timer);
      resolve(outcome);
    };
    timer = setInterval(() => {
      if (clock.now() >= deadline) finish(unknown(MESSAGES.no_session));
    }, TICK_MILLISECONDS);
    connection.onOpen(() => {
      finish(success(undefined));
      return Promise.resolve();
    });
  });
}

/**
 * A connection that keeps what the parts register and give it until the
 * connection of the session exists.
 *
 * The handlers of the frames and of an open session are registered on the
 * connection of the session when it exists, before its first frame can
 * arrive. A frame that a part gave before that time is sent then, and its
 * answer goes to that part.
 */
function pendingConnection(): PendingConnection {
  const handlers = new Map<string, (frame: object) => Promise<void>>();
  const openHandlers: (() => Promise<void>)[] = [];
  const waiting: WaitingFrame[] = [];
  let connection: Connection | null = null;
  let closed = false;

  return {
    onFrame(type: string, handler: (frame: object) => Promise<void>): void {
      handlers.set(type, handler);
    },

    onOpen(handler: () => Promise<void>): void {
      openHandlers.push(handler);
    },

    send(frame: object): Promise<Outcome<object>> {
      if (closed) return Promise.resolve(unknown(MESSAGES.closed));
      if (connection !== null) return connection.send(frame);
      return new Promise((resolve) => {
        waiting.push({ frame, resolve });
      });
    },

    attach(real: Connection): void {
      connection = real;
      for (const [type, handler] of handlers) real.onFrame(type, handler);
      for (const handler of openHandlers) real.onOpen(handler);
      for (const item of waiting.splice(0)) {
        real.send(item.frame).then(item.resolve, () => item.resolve(unknown(MESSAGES.closed)));
      }
    },

    close(): void {
      closed = true;
      connection?.close();
      for (const item of waiting.splice(0)) item.resolve(unknown(MESSAGES.closed));
    },
  };
}
