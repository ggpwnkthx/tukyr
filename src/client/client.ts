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
 * 3. the chats, which give the inbox its rule of a chat;
 * 4. the timers, which replace `send` of the outbox and `write` of the
 *    storage;
 * 5. the first sweep of the timers, which deletes the messages whose timer
 *    ended while the application was stopped, before any event of
 *    `undelivered` goes to the application;
 * 6. the session.
 *
 * The first start of a device, which is the start of a device that the
 * gateway never registered, gives the client when the gateway accepted the
 * first session, so that the first `send` of the application meets an open
 * session. A session that does not open within 30 seconds of the clock gives
 * `unknown("The session did not open.")`.
 *
 * A step that gives no success closes every part that is open and gives the
 * result of that step.
 *
 * ## The start of a device that was registered before
 *
 * The encrypted storage holds a mark for each account and device whose
 * registration at the gateway succeeded: `registered/<account>/<deviceId>`.
 * A start that finds the mark does not wait for the gateway: it gives the
 * client when the first sweep is over, and the two things that the first
 * start waits for go on in the background.
 *
 * - The registration of the device runs again, so that a new push destination
 *   reaches the gateway. An answer that is not known and a limit of the
 *   gateway are tried again with the delays of the session: 1 second, then
 *   twice as long after each further attempt, up to 60 seconds. The
 *   registration is over when it succeeded or when the gateway refused it
 *   for good. A refusal for good is told to the application with an event of
 *   the kind `registration_refused`, which names no account, no device and
 *   no answer of the gateway, and the registration is not tried again.
 * - The session connects again after each fault with its own delays. A close
 *   with code 4403 ends it for good only after the registration is over,
 *   because a gateway that holds no device yet closes the session of a
 *   device that is being registered with that code.
 *
 * A `send` at such a start meets no open session: the text of a conversation
 * that exists is stored and `unknown("The session is not open.")` is given,
 * and the text goes out with the first session. A mark that cannot be stored
 * changes nothing but the next start, which registers the device as the
 * first start does.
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
 * `close` ends the client. It ends the registration that runs in the
 * background, the chats, the timers and the inbox, then the conversations and
 * the outbox, and at last the connection and the connection tokens. No timer of
 * the runtime runs any more, no request of the library and no exchange of a
 * token is under way, and the socket is closed. The order lets no part start
 * a message, a request or a commit after the part that carries it is closed.
 *
 * Each call of `send`, of `open` and of the outbox that is open settles with
 * `unknown` at once, a later call gives `unknown` or a failure and starts
 * nothing, and no event reaches `emit` and no handler of the outbox is called
 * after `close`. What is stored stays stored as it is: the next start sends
 * a message that was waiting again, one time. A second `close` does nothing.
 *
 * ## The events of the application
 *
 * The library tells the application through `emit`. An event of a message
 * has the kind of its content, `undecryptable` or `invalid_content`. Beside
 * them there are these events:
 *
 * | Kind | Meaning |
 * | --- | --- |
 * | `deleted` | The timers deleted a message. The event names the group and the message. |
 * | `registration_refused` | The gateway refused the registration of the device for good. |
 * | `chat_request` | Another account added the device to a chat. The `sender` is that account, and the `groupId` is the chat. |
 * | `chat_state` | The state of a chat changed: an admin sent it, or a commit was applied. The `content` is a content of the kind `chat_state` whose body holds `groupId`, `name`, `admins`, `postPolicy`, `members` and `accepted`. |
 * | `chat_broken` | A commit or a welcome of a chat was refused. The `reason` is the reason of the refusal. |
 * | `chat_tree` | The ratchet tree of a welcome of a chat did not fit it. |
 *
 * A message of a chat that the person did not accept yet is stored and waits:
 * it reaches the application when the person accepts the chat.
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
import { openConnection, retryDelay, type Connection } from "./connection.ts";
import { openChats, type Chats } from "./chats.ts";
import { openContactBook, type ContactBook } from "./contacts.ts";
import type { Content } from "./content.ts";
import { openConversations, type Conversations, type Invitations } from "./conversations.ts";
import { openGroupBook } from "./groups.ts";
import type { Identity } from "./identity.ts";
import { loadIdentity } from "./identity.ts";
import { openInbox, type ClientEvent } from "./inbox.ts";
import { openGroupEngine } from "./mls.ts";
import { openOutbox } from "./outbox.ts";
import { openSealedStore, type ClientStore } from "./store.ts";
import { openTimers, timerOf, type Timers } from "./timers.ts";
import { closeConnectionTokens, ensureDevice, openConnectionTokens, type PushDestination, type TokenSource } from "./token.ts";

// The types of the signatures of `Client` and `createClient`, so that an application imports this module alone.
export type { Clock } from "../clock.ts";
export type { ChatMembers, Chats } from "./chats.ts";
export type { ChatState } from "./chatstate.ts";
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
  /** The chats of the device. */
  chats: Chats;
  /** The disappearing messages of the device. */
  timers: Timers;
  /** The contacts of the device. */
  contacts: ContactBook;
  /** Ends every part of the client: no timer of the runtime runs, no request is under way, the session is closed and nothing reaches the application any more. */
  close(): void;
}

/** The kind of the content of a text. */
const TEXT = "text";

/** The kind of the event that tells the application that the timers deleted a message. */
const DELETED = "deleted";

/** The kind of the event that tells the application that the gateway refused the registration of the device for good. */
const REFUSED = "registration_refused";

/** The prefix of the name under which the encrypted storage holds the mark of a device that the gateway registered. */
const REGISTERED_PREFIX = "registered/";

/** The value of the mark of a device that the gateway registered. */
const MARK = "1";

/** The reason of a refusal of the gateway that passes: the registration is tried again after the delay. */
const RATE_LIMITED = "rate_limited";

/** The seconds of the clock within which the first session must be open. */
const SESSION_SECONDS = 30;

/** The milliseconds between two looks at the clock while the first session is waited for. */
const TICK_MILLISECONDS = 100;

const MESSAGES = {
  no_session: "The session did not open.",
  not_open: "The session is not open.",
} as const;

/** The connection over which the parts of a client are built before the session exists. */
interface PendingConnection extends Connection {
  /** Gives the connection of the session to the parts: it registers their handlers. */
  attach(connection: Connection): void;
}

/** The registration of a device that the gateway registered before, which runs in the background. */
interface Registration {
  /** Whether the registration is over: it succeeded, or the gateway refused it for good. */
  settled(): boolean;
  /** Ends the registration: no attempt leaves after it. */
  stop(): void;
}

/**
 * Starts the client library of one device of one account.
 *
 * The steps are those of the header of this module. The first start of a
 * device gives the client when the gateway accepted the first session, and
 * the start of a device that was registered before gives it when the first
 * sweep is over. A step that gives no success closes every part that is open
 * and gives the result of that step.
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
  const { source, account, deviceId, push, clock } = options;
  let closed = false;
  // Nothing reaches the application after `close`.
  const emit = (event: ClientEvent): void => {
    if (!closed) options.emit(event);
  };

  const store = openSealedStore(options.store, options.storageKey);
  const loaded = await loadIdentity(store, account, deviceId);
  if (!loaded.ok) return loaded;
  const identity = loaded.value;
  const contacts = openContactBook(store);
  const tokens = openConnectionTokens(source, identity, clock);

  const marked = await store.read(registeredKey(account, deviceId));
  if (!marked.ok) return marked;
  const known = marked.value === MARK;
  if (!known) {
    const registered = await ensureDevice(source, identity, push, clock);
    if (!registered.ok) return registered;
    // A mark that cannot be stored costs the next start its start without the network, and nothing else.
    await store.write(registeredKey(account, deviceId), MARK);
  }

  const engine = openGroupEngine(identity, contacts, store);
  const groups = openGroupBook(store);
  const pending = pendingConnection();
  const inbox = openInbox(pending, identity, engine, groups, store, clock, emit);
  const outbox = openOutbox(pending, tokens, identity, engine, groups, contacts, store, clock);
  const conversations = openConversations(pending, tokens, identity, engine, groups, contacts, inbox, outbox, store);
  const chats = openChats(tokens, contacts, inbox, outbox, conversations, store, { connection: pending, identity, engine, groups, clock });
  const timers = openTimers(outbox, groups, store, clock, (messageId: string) => {
    emit(deletedEvent(messageId));
  });

  let connection: Connection = pending;
  let registration: Registration | null = null;
  const close = (): void => {
    if (closed) return;
    closed = true;
    // Nothing reaches the application from here on: no part below starts a message, a request or a commit after
    // the part that carries it is closed, and the last two leave no frame and no exchange of a token behind.
    registration?.stop();
    chats.close();
    timers.close();
    inbox.close();
    conversations.close();
    outbox.close();
    connection.close();
    closeConnectionTokens(tokens);
  };

  // No event of the first session reaches the application before the messages that ended while it was stopped are gone.
  const swept = await timers.sweep();
  if (!swept.ok) {
    close();
    return swept;
  }

  if (known) {
    // The device was registered before: the registration and the session go on in the background.
    const again = registerAgain(source, identity, push, clock, emit);
    registration = again;
    connection = openConnection(tokens, identity, clock, (url: string) => new WebSocket(url), () => again.settled());
    pending.attach(connection);
  } else {
    connection = openConnection(tokens, identity, clock, (url: string) => new WebSocket(url));
    // The handler of the first session is registered before the handlers of the parts: it waits for none of them.
    const opened = firstSession(connection, clock);
    pending.attach(connection);
    const session = await opened;
    if (!session.ok) {
      close();
      return session;
    }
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
    chats,
    timers,
    contacts,
    close,
  };
  return success(client);
}

/** The name under which the encrypted storage holds the mark of a device that the gateway registered. */
function registeredKey(account: string, deviceId: string): string {
  return `${REGISTERED_PREFIX}${encodeURIComponent(account)}/${encodeURIComponent(deviceId)}`;
}

/**
 * Registers a device again that the gateway registered before, in the background.
 *
 * The first attempt leaves at once. An answer that is not known and a limit of
 * the gateway are tried again with the delays of the session. The registration
 * is over when it succeeded, or when the gateway refused it for good: the
 * application is told with an event of the kind `registration_refused`.
 *
 * `stop` ends the registration: no attempt leaves after it, and the requests
 * of the attempt that is under way are ended with its signal.
 */
function registerAgain(
  source: TokenSource,
  identity: Identity,
  push: PushDestination | null,
  clock: Clock,
  emit: (event: ClientEvent) => void,
): Registration {
  let over = false;
  let running = false;
  let failures = 0;
  let nextAt = 0;
  const ending = new AbortController();
  const timer = setInterval(tick, TICK_MILLISECONDS);

  function finish(): void {
    over = true;
    clearInterval(timer);
    ending.abort();
  }

  function wait(): void {
    failures += 1;
    nextAt = clock.now() + retryDelay(failures);
  }

  function tick(): void {
    if (over || running || clock.now() < nextAt) return;
    running = true;
    void ensureDevice(source, identity, push, clock, ending.signal).then(
      (outcome) => {
        running = false;
        if (over) return;
        if (outcome.ok) {
          finish();
          return;
        }
        if (outcome.kind === "failure" && outcome.reason !== RATE_LIMITED) {
          finish();
          emit({ kind: REFUSED, groupId: "", messageId: null, sender: null, content: null, missing: 0 });
          return;
        }
        wait();
      },
      () => {
        running = false;
        if (!over) wait();
      },
    );
  }

  tick();
  return {
    settled: () => over,
    stop: finish,
  };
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
 * A connection that keeps what the parts register until the connection of the
 * session exists.
 *
 * The handlers of the frames and of an open session are registered on the
 * connection of the session when it exists, before its first frame can
 * arrive. A frame that a part sends before that time, or after `close`, meets
 * no session: it gets `unknown("The session is not open.")` at once, as a
 * frame that is sent while no session is open.
 */
function pendingConnection(): PendingConnection {
  const handlers = new Map<string, (frame: object) => Promise<void>>();
  const openHandlers: (() => Promise<void>)[] = [];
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
      if (closed || connection === null) return Promise.resolve(unknown(MESSAGES.not_open));
      return connection.send(frame);
    },

    attach(real: Connection): void {
      connection = real;
      for (const [type, handler] of handlers) real.onFrame(type, handler);
      for (const handler of openHandlers) real.onOpen(handler);
    },

    close(): void {
      closed = true;
      connection?.close();
    },
  };
}
