/**
 * The group engine of the client library over the protocol package `ts-mls`.
 *
 * This module is the only module that imports the package. It holds each use
 * of it: the key packages, the groups, the commits and the application
 * messages of the Messaging Layer Security protocol (RFC 9420) with the
 * cipher suite 1, which is the suite of the gateway. Another package can
 * replace `ts-mls` without a change of another file. The entry file of
 * `ts-mls` imports the package `@noble/hashes`, which is why the library
 * depends on it; the cipher suite of the library does not use it.
 *
 * ## The credential of a leaf
 *
 * The credential of each leaf is a basic credential whose identity is the
 * device certificate of the leaf: the bytes of the text of the certificate
 * (see `identity.ts`). The package checks the signature of each leaf, of each
 * key package and of each message, and it asks the authentication service of
 * this module about each credential before a leaf enters a group. That
 * service is the check of a member:
 *
 * - a credential that is no basic credential is refused, and so is one whose
 *   identity is no valid device certificate,
 * - a leaf whose signature key is not the signature key of its certificate is
 *   refused,
 * - a leaf whose certificate names the account of this device is accepted
 *   only with exactly the certificate of this device and the signature key of
 *   this device. The contact book knows no account of its own, so this rule
 *   stands before the check of a contact,
 * - a leaf whose certificate names another account passes `checkMember` of
 *   `contacts.ts`: the account is a contact, and the identity key of the
 *   certificate is the pinned key of that contact. A connection token is no
 *   certificate, so a token that the gateway signed is no evidence, and no
 *   key is pinned on first use,
 * - a leaf that replaces the credential of a leaf keeps the account of that
 *   leaf. No device changes its account inside a group.
 *
 * The test service of the package, which accepts each credential, is not used
 * anywhere.
 *
 * ## What leaves this module
 *
 * - `GroupState.bytes` is the encoded state of the package, in base64url. Its
 *   `groupId`, `epoch`, `accounts` and `leaves` are read from those bytes
 *   again at each call: a state whose members are not the members of its
 *   bytes is refused. `accounts` and `leaves` stand in the order of the
 *   leaves of the tree, and `leaves` holds the device identifier of each leaf,
 *   which is the name under which the gateway knows a leaf.
 * - Each key that the package reports as used is overwritten, and the state
 *   keeps no key of an earlier epoch. The private part of a key package is
 *   stored before `keyPackage` gives the public part. `join` keeps it, so
 *   that a join whose state was not stored can be repeated, and `joined`
 *   removes it once the caller stored that state.
 * - The sender of a message and the accounts of a commit are the accounts of
 *   the checked certificates of the leaves that the package decoded. No
 *   account comes from a payload, a frame or the gateway.
 *
 * ## The lifetime of a key package
 *
 * The lifetime of a key package is 90 days: it begins one day before the
 * moment of its creation and ends 90 days after it. That moment is the time
 * of the process, which the package reads for a lifetime as well.
 *
 * `change` refuses a key package whose lifetime does not hold at that time,
 * with the failure `key_package`. The package itself checks the lifetime of
 * the key packages of a commit against the current time for the committer
 * alone (`validateLifetime` of `ts-mls`, which `createCommit` reaches with
 * `sentByClient`), and that is `change`. It does not check the lifetime of
 * the key packages of a commit that is received, because
 * `validateLifetimeOnReceive` stays off. `join` does not check the lifetime
 * of the key package of a welcome.
 *
 * ## The rules of a group
 *
 * - A group changes only by a commit that comes from a member leaf of the
 *   group and that holds no other proposal than adds and removes. An external
 *   commit, a proposal outside a commit and a proposal of another kind are
 *   refused before `CommitRule` is called.
 * - `CommitRule` is called before a commit is applied, with the accounts of
 *   the committer, of the added leaves and of the removed leaves. The package
 *   checks the signature of the commit with the signature key of the leaf of
 *   the committer before it calls the rule, so the account of the committer
 *   that the rule sees is the account of a member of the group. A leaf that
 *   a commit removes and adds again, with the device identifier, the account
 *   and the identity key of the leaf that it removes, is replaced: its
 *   account is in neither list, and the leaf and its account are in
 *   `replaced` of the result. A device identifier is chosen by its owner, so
 *   an added leaf with the identifier of a removed leaf and with another
 *   account or another identity key is an addition and a removal. The package
 *   applies the removals of a commit before its additions, so the new leaf
 *   takes the place of the old one.
 * - After a commit, each leaf of the new tree is either the leaf that stood at
 *   its place before the commit or a leaf that the authentication service
 *   accepted during the commit.
 *
 * ## The welcome of a chat
 *
 * A commit of a chat carries no ratchet tree in its welcome: the tree of a chat
 * with 100 accounts can be larger than one frame, and the new member reads it
 * from the gateway. The welcome of a chat is marked with an extension of its
 * group info, which is signed by the committer and encrypted for the new member,
 * so the gateway can neither add nor remove that mark. The extension holds the
 * state of the chat, its name, its admins and its post policy, which the new
 * member could not read from a message that comes after the welcome. The
 * welcome is part of the frame of the commit, whose limit is 64 KiB: a state
 * of more than 32 KiB is refused before the commit, and 32 KiB are at most 43
 * KiB of the frame in base64url. `readWelcome` tells whether a welcome is
 * marked and names the epoch of its group.
 *
 * `joinChat` joins a marked welcome with the tree beside it. The package checks
 * the tree against the hash of the welcome; a tree that does not fit gives the
 * failure `tree`. The leaves are read before the contact book knows them: the
 * account whose commit made the welcome is the account of the leaf that signed
 * the group info, and it must be a contact whose key is the pinned key. Every
 * other account that is no contact is given to `introduce`, which pins its key
 * as `introduced`, and each leaf is checked against the contact book after that.
 * The state of the chat is the state that this account signed; a welcome
 * without a state that is valid gives the failure `chat_state`.
 *
 * `process` takes the same step for a commit: a leaf that a commit adds and
 * whose account is no contact is given to `introduce` after the rule allowed
 * the commit. The leaf of the committer is always checked against the contact
 * book, so a commit of an account that is no contact is refused.
 *
 * ## The failures
 *
 * Besides the failures of `checkMember` (`certificate`, `leaf_key`,
 * `unknown_member`, `changed_key`) and of the storage, the module gives these
 * failures:
 *
 * | Reason | Meaning |
 * | --- | --- |
 * | `other_account` | The certificate of a taken key package names another account than the requested one. |
 * | `commit_refused` | `CommitRule` gave `false`, the commit does not come from a member leaf, it holds a proposal that the library does not make, or the package does not apply it. |
 * | `tree` | The ratchet tree beside a welcome is no tree of that welcome. |
 * | `decrypt` | A payload does not decrypt, is no message of the group, or holds no text. |
 * | `key_package` | An entry of `add` is no JSON with an `account` and an `mls` member that holds a key package in its one form, or the lifetime of that key package does not hold. |
 * | `proposal` | The payload is a proposal outside a commit. |
 * | `unknown_leaf` | An entry of `remove` names no leaf of the group. |
 * | `removed` | The device is no longer a member of the group. |
 * | `group_id` | The group identifier is empty, too long or no text that its bytes give back. |
 * | `state` | The stored state is no state of this engine. |
 * | `invalid_change` | The package refuses the change: a leaf removes itself, or a key package is already in the group. |
 * | `chat_state` | The welcome of a chat holds no state of the chat, or a state that is not valid. |
 * | `too_large` | The state of a chat is too large for the frame of a commit that adds a device. |
 *
 * An error of the package itself in an operation that makes something is an
 * `unknown` result with a fixed cause.
 *
 * The module uses the Web Crypto API and the text codecs of a browser, and it
 * imports no module of Bun or of Node. It writes nothing to a log, and no
 * failure names a key, a certificate, a token or a text of a message.
 */

import {
  ciphersuites,
  clientStateDecoder,
  clientStateEncoder,
  contentTypes,
  createApplicationMessage,
  createCommit,
  createGroup,
  decode,
  defaultCredentialTypes,
  defaultKeyPackageEqualityConfig,
  defaultKeyRetentionConfig,
  defaultLifetimeConfig,
  defaultPaddingConfig,
  defaultProposalTypes,
  encode,
  generateKeyPackageWithKey,
  getCiphersuiteImpl,
  getOwnLeafNode,
  isDefaultProposal,
  joinGroup,
  keyPackageDecoder,
  keyPackageEncoder,
  leafNodeSources,
  makeCustomExtension,
  makeKeyPackageRef,
  mlsMessageDecoder,
  mlsMessageEncoder,
  nodeTypes,
  privateKeyPackageDecoder,
  privateKeyPackageEncoder,
  processMessage,
  protocolVersions,
  senderTypes,
  UsageError,
  ValidationError,
  wireformats,
  zeroOutUint8Array,
  type AuthenticationResult,
  type AuthenticationService,
  type CiphersuiteImpl,
  type ClientConfig,
  type ClientState,
  type Credential,
  type CredentialBasic,
  type CredentialBatchItem,
  type Decoder,
  type Hash,
  type IncomingMessageCallback,
  type KeyPackage,
  type LeafNode,
  type Lifetime,
  type MlsContext,
  type MlsFramedMessage,
  type MlsKeyPackage,
  type MlsMessage,
  type MlsWelcomeMessage,
  type Node,
  type PrivateKeyPackage,
  type ProcessMessageResult,
  type Proposal,
  type ProposalWithSender,
  type RatchetTree,
} from "ts-mls";
import { failure, success, unknown, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { ChatState } from "./chatstate.ts";
import { checkMember, type ContactBook } from "./contacts.ts";
import { readCertificate, type Identity } from "./identity.ts";
import { fromBase64Url, toBase64Url } from "./keys.ts";
import type { SealedStore } from "./store.ts";

/** The state of one group on one device. */
export interface GroupState {
  /** The identifier of the group, as the text that the caller gave to `create`. */
  groupId: string;
  /** The epoch of the group. */
  epoch: number;
  /** The encoded state of the protocol package, in base64url. */
  bytes: string;
  /** The accounts of the leaves, in the order of the leaves. */
  accounts: string[];
  /** The device identifier of each leaf, in the order of the leaves. */
  leaves: string[];
}

/** A leaf that a commit removes and adds again: the device identifier of the leaf and the account of its certificate. */
export interface ReplacedLeaf {
  leaf: string;
  account: string;
}

/** The rule that decides whether a commit is applied. */
export type CommitRule = (change: { committer: string; added: string[]; removed: string[]; replaced: ReplacedLeaf[] }) => boolean;

/** The result of a payload that the group processed. */
export interface Processed {
  /** The state after the payload, which the caller stores in place of the state it gave. */
  state: GroupState;
  /** The text of an application message, or `null` for a commit. */
  content: string | null;
  /** The account of the checked certificate of the leaf that signed the payload. */
  sender: string;
  /** The leaves that a commit removes and adds again, with their accounts. It is empty for a message. */
  replaced: ReplacedLeaf[];
}

/** The part of the engine that makes key packages, groups and commits. */
export interface GroupEngine {
  /**
   * Makes a key package, stores its private part and gives its public part.
   *
   * The value is the body of `POST /v1/services/{service}/key-packages`
   * without the credential of its leaf and without its signature, with its
   * members in the order of the gateway: `id`, `device_id`,
   * `protocol_version`, `cipher_suite`, `leaf` and `mls`. The caller adds
   * `leaf.credential`, a connection token that is bound to the signature key
   * of the leaf, and then the `signature` of the JSON text of that body.
   */
  keyPackage(): Promise<Outcome<object>>;
  /** Creates a group in which the device is the only member. */
  create(groupId: string): Promise<Outcome<GroupState>>;
  /**
   * Makes one commit that adds and removes leaves.
   *
   * Each entry of `add` is the JSON of a taken key package with the requested
   * `account` and its member `mls`. Each entry of `remove` is the device
   * identifier of a leaf of the group. The `tree` is the ratchet tree of the
   * new state; with `treeInWelcome` the welcome holds it too, and `join` then
   * gets `null` for the tree. With `chat` the welcome is marked as the welcome
   * of a chat, which `readWelcome` reads, and it holds the state of the chat,
   * which `joinChat` gives back. A state that is too large for a frame is
   * refused before the commit.
   */
  change(
    state: GroupState,
    add: string[],
    remove: string[],
    treeInWelcome: boolean,
    chat?: ChatState | null,
  ): Promise<Outcome<{ state: GroupState; commit: string; welcome: string | null; tree: string }>>;
}

/** A member that a welcome or a commit brings into a group and that the contact book does not know yet. */
export interface NewMember {
  /** The account of the certificate of its leaf. */
  account: string;
  /** The identity key of the certificate of its leaf. */
  identityKey: string;
}

/** The step that pins the identity keys of the members that a welcome or a commit brings into a group. */
export type Introducer = (members: NewMember[]) => Promise<Outcome<void>>;

/** What a welcome tells about its group. */
export interface WelcomeRead {
  /** Whether the commit that made the welcome marks its group as a chat. */
  chat: boolean;
  /** The epoch of the group after that commit. */
  epoch: number;
}

/** The part of the engine that joins a group and exchanges messages in it. */
export interface GroupCrypto {
  /**
   * Joins a group with a welcome for one of the stored key packages of the
   * device. The key package stays stored until `joined`.
   */
  join(welcome: string, tree: string | null): Promise<Outcome<GroupState>>;
  /** Reads whether a welcome is the welcome of a chat and the epoch of its group. */
  readWelcome(welcome: string): Promise<Outcome<WelcomeRead>>;
  /**
   * Joins the welcome of a chat with the ratchet tree beside it, names the account whose commit made the welcome and gives the state of the chat that this account signed.
   *
   * The key package stays stored until `joined`.
   */
  joinChat(
    welcome: string,
    tree: string,
    introduce: Introducer,
  ): Promise<Outcome<{ state: GroupState; committer: string; chat: ChatState }>>;
  /**
   * Removes the stored key package that a welcome names, after the caller
   * stored the state that `join` gave for that welcome.
   *
   * A second call, and a call for a welcome that names no stored key
   * package, are successes.
   */
  joined(welcome: string): Promise<Outcome<void>>;
  /** Encrypts a text and gives the advanced state, which the caller stores before it sends the message. */
  encrypt(state: GroupState, content: string): Promise<Outcome<{ state: GroupState; message: string }>>;
  /**
   * Processes one payload of the group: an application message or a commit.
   *
   * With `introduce`, a leaf that a commit adds and whose account is no contact is given to that step after the rule allowed the commit.
   */
  process(state: GroupState, payload: string, rule: CommitRule, introduce?: Introducer): Promise<Outcome<Processed>>;
}

/** The name of the cipher suite 1 of RFC 9420, which is the suite of the gateway. */
const CIPHER_SUITE = "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519";

/** The prefix of the name under which the encrypted storage holds the private part of a key package. */
const STORAGE_PREFIX = "mls/key-package/";

/** The protocol version and the cipher suite of a key package, as the gateway names them. */
const PROTOCOL_VERSION = "mls10";
const CIPHER_SUITE_TEXT = "0x0001";

/** The number of random bytes of the identifier of a key package. */
const ID_BYTES = 16;

/** The number of credentials that the authentication service checks in one batch. */
const BATCH_SIZE = 32;

/** The largest number of bytes of the identifier of a group. */
const GROUP_ID_MAX_BYTES = 255;

/** The number of seconds of one day, and of the 90 days of the lifetime of a key package. */
const DAY_SECONDS = 86400;
const LIFETIME_SECONDS = 90 * DAY_SECONDS;

/** The largest number of characters of a payload that the engine decodes. */
const PAYLOAD_MAX_CHARACTERS = 4 * 1024 * 1024;

/**
 * The configuration of the package for the library.
 *
 * No key of an earlier epoch is kept. The generations of the current epoch
 * that a message skipped are kept, so that a message that arrives after a
 * message that did not decrypt still decrypts.
 */
const CLIENT_CONFIG: ClientConfig = {
  keyRetentionConfig: { ...defaultKeyRetentionConfig, retainKeysForEpochs: 0 },
  lifetimeConfig: defaultLifetimeConfig,
  keyPackageEqualityConfig: defaultKeyPackageEqualityConfig,
  paddingConfig: defaultPaddingConfig,
};

/** The capabilities of each leaf of the library: the version, the cipher suite and the basic credential, and nothing else. */
const CAPABILITIES = {
  versions: [protocolVersions.mls10],
  ciphersuites: [ciphersuites.MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519],
  extensions: [],
  proposals: [],
  credentials: [defaultCredentialTypes.basic],
};

/** The type of the extension of a group info that marks the welcome of a chat. It is no type of RFC 9420. */
const CHAT_EXTENSION = 0x7c4a;

/**
 * The largest number of bytes of the state of a chat in the group info of a welcome.
 *
 * The frame of a commit is at most 64 KiB long, and the welcome is part of it in base64url: 32 KiB of state are at most 43 KiB of the frame, which leaves more than 20 KiB for the commit itself and for the devices that it adds.
 */
const CHAT_STATE_MAX_BYTES = 32 * 1024;

const MESSAGES = {
  other_account: "The key package belongs to another account.",
  tree: "The ratchet tree does not fit the welcome message.",
  commit_refused: "The commit breaks a rule of the group.",
  decrypt: "The message does not decrypt.",
  key_package: "The key package has no protocol part.",
  proposal: "The proposal is not part of a commit.",
  unknown_leaf: "The leaf is not a member of the group.",
  removed: "The device is no longer a member of the group.",
  group_id: "The group identifier is not valid.",
  state: "The stored state of the group is not valid.",
  invalid_change: "The group cannot be changed in this way.",
  chat_state: "The welcome of the chat holds no state of the chat.",
  too_large: "The state of the chat is too large.",
  certificate: "The device certificate is not valid.",
  leaf_key: "The certificate names another signature key.",
  own_keys: "The signature key of the device cannot be read.",
  suite: "The protocol package could not start its cipher suite.",
  create: "The protocol package could not create the group.",
  change: "The protocol package could not make the commit.",
  encrypt: "The protocol package could not encrypt the message.",
  key_package_make: "The protocol package could not make the key package.",
} as const;

/** The text that the authentication service gives to the package when it refuses a credential. */
const REFUSED = "refused";

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

/** The signature key pair of the device, as the package uses it. */
interface OwnKeys {
  /** The public key: the 32 bytes of the Ed25519 public key. */
  publicKey: Uint8Array;
  /** The private key in its PKCS#8 form, which the package signs with. */
  signKey: Uint8Array;
  /** The public key as the device certificate names it. */
  signatureKey: string;
  /** The text of the device certificate, which the credential of each leaf of the device holds. */
  certificate: string;
}

/** What the engine needs for one operation: the cipher suite and the keys of the device. */
interface Ready {
  cipherSuite: CiphersuiteImpl;
  own: OwnKeys;
}

/** A leaf whose certificate was read. */
interface Leaf {
  /** The text of the device certificate, which is the identity of the credential. */
  certificate: string;
  /** The signature key of the leaf, as the device certificate names it. */
  signatureKey: string;
  /** The account of the certificate. */
  account: string;
  /** The device identifier of the certificate. */
  deviceId: string;
  /** The identity key of the certificate, which the contact book pins for the account. */
  identityKey: string;
}

/** A leaf of a tree: the node of the package and what its certificate says. */
interface Member {
  node: LeafNode;
  leaf: Leaf;
}

/** The two parts of a key package as the encrypted storage holds them. */
interface StoredKeyPackage {
  keyPackage: KeyPackage;
  privateKeys: PrivateKeyPackage;
}

/** A state of the package whose members were read. */
interface Opened {
  client: ClientState;
  /** The leaves of the tree by their leaf index. */
  members: Map<number, Member>;
}

/** The cipher suite of the package, which every engine of the library shares. */
let suite: Promise<CiphersuiteImpl> | null = null;

/**
 * Opens the group engine of one client device.
 *
 * The engine reads the time of the process only for the lifetime of a key
 * package. It takes no turn on the storage. A
 * caller must not hold the turn of the storage while it calls an operation
 * that checks a member: `checkMember` takes that turn for each credential.
 */
export function openGroupEngine(identity: Identity, book: ContactBook, store: SealedStore): GroupEngine & GroupCrypto {
  let own: Promise<Outcome<OwnKeys>> | null = null;

  function ownKeys(): Promise<Outcome<OwnKeys>> {
    own ??= readOwnKeys(identity);
    return own;
  }

  async function ready(): Promise<Outcome<Ready>> {
    const [cipherSuite, keys] = await Promise.all([cipherSuiteOf(), ownKeys()]);
    if (!cipherSuite.ok) return cipherSuite;
    if (!keys.ok) return keys;
    return success({ cipherSuite: cipherSuite.value, own: keys.value });
  }

  /** The check of the members of one operation, which the package calls through the context of the operation. */
  function memberCheck(current: Ready, mode: CheckMode = "strict"): MemberCheck {
    return new MemberCheck(identity, book, current.own, mode);
  }

  function contextOf(current: Ready, check: MemberCheck): MlsContext {
    return { cipherSuite: current.cipherSuite, authService: check, clientConfig: CLIENT_CONFIG };
  }

  async function keyPackage(): Promise<Outcome<object>> {
    const current = await ready();
    if (!current.ok) return current;
    const { cipherSuite, own: keys } = current.value;
    let made: { publicPackage: KeyPackage; privatePackage: PrivateKeyPackage };
    try {
      made = await generateKeyPackageWithKey({
        credential: ownCredential(identity),
        capabilities: CAPABILITIES,
        extensions: [],
        lifetime: keyPackageLifetime(),
        signatureKeyPair: { publicKey: keys.publicKey, signKey: keys.signKey },
        cipherSuite,
      });
    } catch {
      return unknown(MESSAGES.key_package_make);
    }
    const id = toBase64Url(crypto.getRandomValues(new Uint8Array(ID_BYTES)));
    const record = JSON.stringify({
      keyPackage: toBase64Url(encode(keyPackageEncoder, made.publicPackage)),
      privateKeys: toBase64Url(encode(privateKeyPackageEncoder, made.privatePackage)),
    });
    const written = await store.write(`${STORAGE_PREFIX}${id}`, record);
    if (!written.ok) {
      zeroOutUint8Array(made.privatePackage.initPrivateKey);
      zeroOutUint8Array(made.privatePackage.hpkePrivateKey);
      return written;
    }
    const message: MlsKeyPackage = {
      wireformat: wireformats.mls_key_package,
      keyPackage: made.publicPackage,
      version: protocolVersions.mls10,
    };
    return success({
      id,
      device_id: identity.deviceId,
      protocol_version: PROTOCOL_VERSION,
      cipher_suite: CIPHER_SUITE_TEXT,
      leaf: { signature_key: keys.signatureKey },
      mls: toBase64Url(encode(mlsMessageEncoder, message)),
    });
  }

  async function create(groupId: string): Promise<Outcome<GroupState>> {
    const current = await ready();
    if (!current.ok) return current;
    const id = groupIdBytes(groupId);
    if (id === null) return refused("group_id");
    const { cipherSuite, own: keys } = current.value;
    const check = memberCheck(current.value);
    let made: { publicPackage: KeyPackage; privatePackage: PrivateKeyPackage };
    try {
      made = await generateKeyPackageWithKey({
        credential: ownCredential(identity),
        capabilities: CAPABILITIES,
        extensions: [],
        lifetime: keyPackageLifetime(),
        signatureKeyPair: { publicKey: keys.publicKey, signKey: keys.signKey },
        cipherSuite,
      });
    } catch {
      return unknown(MESSAGES.key_package_make);
    }
    // The key of the group is the leaf key of the key package, which no
    // welcome uses: its init key is overwritten at once.
    zeroOutUint8Array(made.privatePackage.initPrivateKey);
    let client: ClientState;
    try {
      client = await createGroup({
        context: contextOf(current.value, check),
        groupId: id,
        keyPackage: made.publicPackage,
        privateKeyPackage: made.privatePackage,
      });
    } catch {
      return check.failure ?? unknown(MESSAGES.create);
    }
    return sealState(client, groupId);
  }

  async function change(
    state: GroupState,
    add: string[],
    remove: string[],
    treeInWelcome: boolean,
    chat: ChatState | null = null,
  ): Promise<Outcome<{ state: GroupState; commit: string; welcome: string | null; tree: string }>> {
    const current = await ready();
    if (!current.ok) return current;
    const opened = await openState(state, current.value.own);
    if (!opened.ok) return opened;
    const { client, members } = opened.value;
    if (client.groupActiveState.kind === "removedFromGroup") return refused("removed");
    // A state that no frame can carry is refused before a key package is read and before the commit is made.
    const marked = chat === null ? null : chatStateData(chat);
    if (marked === null && chat !== null) return refused("too_large");

    const check = memberCheck(current.value);
    const now = BigInt(Math.floor(Date.now() / 1000));
    const proposals: Proposal[] = [];
    for (const entry of add) {
      const taken = readTaken(entry);
      if (!taken.ok) return taken;
      const leafNode = taken.value.keyPackage.leafNode;
      const leaf = await readLeaf(leafNode.credential, leafNode.signaturePublicKey);
      if (!leaf.ok) return leaf;
      // A key package is added only while its lifetime holds. The package checks this for the committer as well.
      if (leafNode.lifetime.notBefore > now || leafNode.lifetime.notAfter < now) return refused("key_package");
      if (leaf.value.account !== taken.value.account) return refused("other_account");
      const accepted = await check.accept(leaf.value);
      if (!accepted.ok) return accepted;
      proposals.push({ proposalType: defaultProposalTypes.add, add: { keyPackage: taken.value.keyPackage } });
    }
    const removed = new Set<number>();
    for (const name of remove) {
      const indexes = [...members].filter(([, member]) => member.leaf.deviceId === name).map(([index]) => index);
      if (indexes.length === 0) return refused("unknown_leaf");
      for (const index of indexes) removed.add(index);
    }
    for (const index of removed) {
      proposals.push({ proposalType: defaultProposalTypes.remove, remove: { removed: index } });
    }

    let made: Awaited<ReturnType<typeof createCommit>>;
    try {
      made = await createCommit({
        context: contextOf(current.value, check),
        state: client,
        extraProposals: proposals,
        ratchetTreeExtension: treeInWelcome,
        groupInfoExtensions: marked === null ? [] : [makeCustomExtension({ extensionType: CHAT_EXTENSION, extensionData: marked })],
      });
    } catch (error) {
      // The service of this module refuses a credential, and the package
      // refuses a change that its rules do not allow.
      if (check.failure !== null) return check.failure;
      if (error instanceof ValidationError || error instanceof UsageError) return refused("invalid_change");
      return unknown(MESSAGES.change);
    }
    for (const key of made.consumed) zeroOutUint8Array(key);
    const sealed = await sealState(made.newState, state.groupId);
    if (!sealed.ok) return sealed;
    const tree = encodeTree(made.newState.ratchetTree);
    if (tree === null) return refused("state");
    return success({
      state: sealed.value,
      commit: toBase64Url(encode(mlsMessageEncoder, made.commit)),
      welcome: made.welcome === undefined ? null : toBase64Url(encode(mlsMessageEncoder, made.welcome)),
      tree,
    });
  }

  async function join(welcome: string, tree: string | null): Promise<Outcome<GroupState>> {
    const current = await ready();
    if (!current.ok) return current;
    const { cipherSuite } = current.value;
    const message = welcomeOf(welcome);
    if (!message.ok) return message;
    let ratchetTree: RatchetTree | undefined;
    if (tree !== null) {
      const read = decodeTree(tree);
      if (read === null) return refused("decrypt");
      ratchetTree = read;
    }

    // A welcome names the key package that it is for. Only that key package opens it.
    const records = await keyPackagesOf(message.value, cipherSuite.hash);
    if (!records.ok) return records;
    const check = memberCheck(current.value);
    for (const { record } of records.value) {
      let client: ClientState;
      try {
        client = await joinGroup({
          context: contextOf(current.value, check),
          welcome: message.value.welcome,
          keyPackage: record.keyPackage,
          privateKeys: record.privateKeys,
          ratchetTree,
        });
      } catch {
        return check.failure ?? refused("decrypt");
      }
      // The key package stays stored until the caller stored this state and called `joined`.
      const groupId = groupIdText(client.groupContext.groupId);
      if (groupId === null) return refused("state");
      return sealState(client, groupId);
    }
    return refused("decrypt");
  }

  async function readWelcome(welcome: string): Promise<Outcome<WelcomeRead>> {
    const current = await ready();
    if (!current.ok) return current;
    const message = welcomeOf(welcome);
    if (!message.ok) return message;
    const records = await keyPackagesOf(message.value, current.value.cipherSuite.hash);
    if (!records.ok) return records;
    for (const { record } of records.value) {
      const info = await groupInfoOf(message.value, record, current.value.cipherSuite);
      if (info !== null) return success({ chat: info.data !== null, epoch: info.epoch });
    }
    return refused("decrypt");
  }

  async function joinChat(
    welcome: string,
    tree: string,
    introduce: Introducer,
  ): Promise<Outcome<{ state: GroupState; committer: string; chat: ChatState }>> {
    const current = await ready();
    if (!current.ok) return current;
    const { cipherSuite } = current.value;
    const message = welcomeOf(welcome);
    if (!message.ok) return message;
    const read = decodeTree(tree);
    if (read === null) return refused("tree");
    const records = await keyPackagesOf(message.value, cipherSuite.hash);
    if (!records.ok) return records;
    for (const { record } of records.value) {
      // The package checks the tree against the welcome and the signature of the group info, and the leaves are read
      // without the contact book: a leaf that enters the group is a leaf whose certificate is valid.
      const check = memberCheck(current.value, "discover");
      let client: ClientState;
      try {
        client = await joinGroup({
          context: contextOf(current.value, check),
          welcome: message.value.welcome,
          keyPackage: record.keyPackage,
          privateKeys: record.privateKeys,
          ratchetTree: read,
        });
      } catch {
        // A leaf whose certificate is not valid is a failure of a member. Anything else is a tree that does not fit the welcome.
        return check.failure ?? refused("tree");
      }
      const groupId = groupIdText(client.groupContext.groupId);
      if (groupId === null) return refused("state");

      const info = await groupInfoOf(message.value, record, cipherSuite);
      if (info === null) return refused("decrypt");
      if (info.data === null) return refused("chat_state");
      const node = client.ratchetTree[info.signer * 2];
      if (node === undefined || node.nodeType !== nodeTypes.leaf) return refused("decrypt");
      // The package checked the signature of the group info with the key of this leaf, and the library checks it again.
      if (!(await signedBy(info, node.leaf.signaturePublicKey, cipherSuite))) return refused("decrypt");
      const committer = check.accepted(node.leaf);
      if (committer === null) return refused("certificate");
      const checked = await checkMember(book, committer.certificate, committer.signatureKey);
      if (!checked.ok) return checked;

      const members = await newMembers(check.unchecked.filter((leaf) => leaf.account !== identity.account && leaf.account !== committer.account));
      if (!members.ok) return members;
      if (members.value.length > 0) {
        const pinned = await introduce(members.value);
        if (!pinned.ok) return pinned;
      }
      for (const leaf of check.unchecked) {
        if (leaf.account === identity.account) continue;
        const contact = await checkMember(book, leaf.certificate, leaf.signatureKey);
        if (!contact.ok) return contact;
      }
      // The state of the chat is the state that the account whose commit made the welcome signed.
      const marked = readChatState(info.data, groupId);
      if (marked === null) return refused("chat_state");
      const sealed = await sealState(client, groupId);
      if (!sealed.ok) return sealed;
      return success({ state: sealed.value, committer: committer.account, chat: marked });
    }
    return refused("decrypt");
  }

  async function joined(welcome: string): Promise<Outcome<void>> {
    const current = await ready();
    if (!current.ok) return current;
    const message = welcomeOf(welcome);
    // A welcome that no stored key package answers leaves nothing to remove.
    if (!message.ok) return success(undefined);
    const records = await keyPackagesOf(message.value, current.value.cipherSuite.hash);
    if (!records.ok) return records;
    for (const { name, record } of records.value) {
      const gone = await store.remove(name);
      if (!gone.ok) return gone;
      // The init key of the key package is used up; its leaf key stands in the state that the caller stored.
      zeroOutUint8Array(record.privateKeys.initPrivateKey);
    }
    return success(undefined);
  }

  /** The stored key packages that a welcome names, each with the name under which it is stored. */
  async function keyPackagesOf(
    welcome: MlsWelcomeMessage,
    hash: Hash,
  ): Promise<Outcome<{ name: string; record: StoredKeyPackage }[]>> {
    const names = await store.list(STORAGE_PREFIX);
    if (!names.ok) return names;
    const found: { name: string; record: StoredKeyPackage }[] = [];
    for (const name of names.value) {
      const stored = await store.read(name);
      if (!stored.ok) return stored;
      if (stored.value === null) continue;
      const record = readStored(stored.value);
      if (record === null) continue;
      const reference = await makeKeyPackageRef(record.keyPackage, hash);
      if (welcome.welcome.secrets.some((secret) => sameBytes(secret.newMember, reference))) found.push({ name, record });
    }
    return success(found);
  }

  async function encrypt(state: GroupState, content: string): Promise<Outcome<{ state: GroupState; message: string }>> {
    const current = await ready();
    if (!current.ok) return current;
    const opened = await openState(state, current.value.own);
    if (!opened.ok) return opened;
    const { client } = opened.value;
    if (client.groupActiveState.kind === "removedFromGroup") return refused("removed");

    let made: Awaited<ReturnType<typeof createApplicationMessage>>;
    try {
      made = await createApplicationMessage({
        context: contextOf(current.value, memberCheck(current.value)),
        state: client,
        message: encoder.encode(content),
      });
    } catch {
      return unknown(MESSAGES.encrypt);
    }
    for (const key of made.consumed) zeroOutUint8Array(key);
    const sealed = await sealState(made.newState, state.groupId);
    if (!sealed.ok) return sealed;
    return success({ state: sealed.value, message: toBase64Url(encode(mlsMessageEncoder, made.message)) });
  }

  async function process(state: GroupState, payload: string, rule: CommitRule, introduce?: Introducer): Promise<Outcome<Processed>> {
    // A payload that is no message is refused before the state is read.
    const message = readPayload(payload);
    if (!message.ok) return message;
    const framed = message.value;
    const current = await ready();
    if (!current.ok) return current;
    const opened = await openState(state, current.value.own);
    if (!opened.ok) return opened;
    const { client, members } = opened.value;
    if (!sameBytes(payloadGroupId(framed), client.groupContext.groupId)) return refused("decrypt");
    // A public message of a sender that is no member leaf is refused before the package reads its proposals.
    if (framed.wireformat === wireformats.mls_public_message) {
      const { sender, contentType } = framed.publicMessage.content;
      if (sender.senderType !== senderTypes.member) {
        return refused(contentType === contentTypes.commit ? "commit_refused" : "proposal");
      }
    }

    const check = memberCheck(current.value, introduce === undefined ? "strict" : "tolerate");
    let decision: Failure | null = null;
    let committer: string | null = null;
    let replaced: ReplacedLeaf[] = [];
    const callback: IncomingMessageCallback = (incoming) => {
      if (incoming.kind === "proposal") {
        decision = refused("proposal");
        return "reject";
      }
      const change = changeOf(incoming.senderLeafIndex, incoming.proposals, members, check);
      if (change === null) {
        decision = refused("commit_refused");
        return "reject";
      }
      let allowed = false;
      try {
        allowed = rule(change) === true;
      } catch {
        // A rule that fails is a rule that does not allow the commit.
        allowed = false;
      }
      if (!allowed) {
        decision = refused("commit_refused");
        return "reject";
      }
      committer = change.committer;
      replaced = change.replaced;
      return "accept";
    };

    let result: ProcessMessageResult;
    try {
      result = await processMessage({
        context: contextOf(current.value, check),
        state: client,
        message: framed,
        callback,
      });
    } catch {
      if (check.failure !== null) return check.failure;
      // A commit that the rule allowed and that the package does not apply breaks the group.
      return refused(committer === null ? "decrypt" : "commit_refused");
    }

    if (result.kind === "applicationMessage") {
      for (const key of result.consumed) zeroOutUint8Array(key);
      const sender = members.get(result.senderLeafIndex)?.leaf;
      if (sender === undefined) return refused("decrypt");
      let content: string;
      try {
        content = decoder.decode(result.message);
      } catch {
        return refused("decrypt");
      }
      const sealed = await sealState(result.newState, state.groupId);
      if (!sealed.ok) return sealed;
      return success({ state: sealed.value, content, sender: sender.account, replaced: [] });
    }

    if (result.actionTaken === "reject") return decision ?? refused("commit_refused");
    for (const key of result.consumed) zeroOutUint8Array(key);
    // A leaf that the commit adds and whose account is no contact is pinned after the rule allowed the commit.
    if (introduce !== undefined && check.unchecked.length > 0) {
      const members = await newMembers(check.unchecked);
      if (!members.ok) return members;
      if (members.value.length > 0) {
        const pinned = await introduce(members.value);
        if (!pinned.ok) return pinned;
      }
      for (const leaf of check.unchecked) {
        const contact = await checkMember(book, leaf.certificate, leaf.signatureKey);
        if (!contact.ok) return contact;
      }
    }
    // Each leaf of the new tree is a leaf that stood there before the commit or a leaf that the service accepted.
    const next = await membersOf(result.newState);
    if (!next.ok || !carries(client.ratchetTree, next.value, check)) return refused("commit_refused");
    const sealed = await sealState(result.newState, state.groupId);
    if (!sealed.ok) return sealed;
    return success({ state: sealed.value, content: null, sender: committer ?? "", replaced });
  }

  return { keyPackage, create, change, join, readWelcome, joinChat, joined, encrypt, process };
}

/**
 * The authentication service of one operation of the engine.
 *
 * The package calls `validateCredentialBatch` for each credential that enters
 * a group: the leaves of a key package that a commit adds, the new leaf of a
 * committer and each leaf of the tree of a welcome. The service keeps the
 * first failure and the leaves that it accepted, so that the operation can
 * tell why the package refused a message and which accounts a commit adds.
 */
/** How the check of the members of one operation treats an account that the contact book does not know. */
type CheckMode = "strict" | "discover" | "tolerate";

class MemberCheck implements AuthenticationService {
  readonly batchSize = BATCH_SIZE;
  /** The first failure that the check of a credential gave, or `null`. */
  failure: Failure | Unknown | null = null;
  /** The leaves of other accounts that entered the group without the check of the contact book. */
  readonly unchecked: Leaf[] = [];
  private readonly leaves = new Map<string, Leaf>();
  private readonly identity: Identity;
  private readonly book: ContactBook;
  private readonly own: OwnKeys;
  private readonly mode: CheckMode;

  constructor(identity: Identity, book: ContactBook, own: OwnKeys, mode: CheckMode) {
    this.identity = identity;
    this.book = book;
    this.own = own;
    this.mode = mode;
  }

  async validateCredentialBatch(batches: CredentialBatchItem[][]): Promise<AuthenticationResult> {
    for (const batch of batches) {
      for (const item of batch) {
        const leaf = await this.check(item);
        if (!leaf.ok) {
          this.failure ??= leaf;
          return { kind: "error", error: REFUSED };
        }
        this.leaves.set(leaf.value.certificate, leaf.value);
      }
    }
    return { kind: "ok" };
  }

  /** Checks one leaf of a batch: its credential, its signature key, the account that it replaces and its account. */
  private async check(item: CredentialBatchItem): Promise<Outcome<Leaf>> {
    const leaf = await readLeaf(item.credential, item.signaturePublicKey);
    if (!leaf.ok) return leaf;
    if (item.oldCredential !== undefined) {
      const before = await readLeaf(item.oldCredential.credential, item.oldCredential.signaturePublicKey);
      if (!before.ok) return refused("certificate");
      // A leaf keeps its account: no device takes the certificate of another account.
      if (before.value.account !== leaf.value.account) return refused("certificate");
      // The leaf of a member that is in the group already is always checked against the contact book.
      return this.accept(leaf.value, false);
    }
    return this.accept(leaf.value, this.mode === "tolerate");
  }

  /**
   * Accepts a leaf for its account: the own device by its own certificate, another account by the contact book.
   *
   * With `tolerate`, an account that is no contact is accepted for the moment and kept in `unchecked`.
   */
  async accept(leaf: Leaf, tolerate = this.mode !== "strict"): Promise<Outcome<Leaf>> {
    if (leaf.account === this.identity.account) {
      if (leaf.certificate !== this.identity.certificate) return refused("certificate");
      if (leaf.signatureKey !== this.own.signatureKey) return refused("leaf_key");
      return success(leaf);
    }
    if (this.mode === "discover") {
      this.unchecked.push(leaf);
      return success(leaf);
    }
    const contact = await checkMember(this.book, leaf.certificate, leaf.signatureKey);
    if (!contact.ok) {
      if (tolerate && contact.kind === "failure" && contact.reason === "unknown_member") {
        this.unchecked.push(leaf);
        return success(leaf);
      }
      return contact;
    }
    return success(leaf);
  }

  /** The leaf that the service accepted for a leaf of a tree, or `null` if it accepted none for it. */
  accepted(leafNode: LeafNode): Leaf | null {
    if (!isBasic(leafNode.credential)) return null;
    let text: string;
    try {
      text = decoder.decode(leafNode.credential.identity);
    } catch {
      return null;
    }
    const leaf = this.leaves.get(text);
    if (leaf === undefined || leaf.signatureKey !== toBase64Url(leafNode.signaturePublicKey)) return null;
    return leaf;
  }
}

/** The cipher suite of the package, or the reason why it does not start. */
async function cipherSuiteOf(): Promise<Outcome<CiphersuiteImpl>> {
  try {
    suite ??= getCiphersuiteImpl(CIPHER_SUITE);
    return success(await suite);
  } catch {
    return unknown(MESSAGES.suite);
  }
}

/** Reads the signature key pair of the device in the form that the package uses. */
async function readOwnKeys(identity: Identity): Promise<Outcome<OwnKeys>> {
  try {
    const certificate = await readCertificate(identity.certificate);
    if (!certificate.ok) return refused("certificate");
    if (certificate.value.account !== identity.account) return refused("certificate");
    const [publicKey, privateKey] = await Promise.all([
      crypto.subtle.exportKey("raw", identity.signatureKeys.publicKey),
      crypto.subtle.exportKey("pkcs8", identity.signatureKeys.privateKey),
    ]);
    const signatureKey = toBase64Url(new Uint8Array(publicKey));
    // The certificate names the key pair that the identity holds, or no leaf of the device is accepted.
    if (certificate.value.signatureKey !== signatureKey) return refused("leaf_key");
    return success({
      publicKey: new Uint8Array(publicKey),
      signKey: new Uint8Array(privateKey),
      signatureKey,
      certificate: identity.certificate,
    });
  } catch {
    return unknown(MESSAGES.own_keys);
  }
}

/** The lifetime of a key package of the library: from one day before its creation to 90 days after it. */
function keyPackageLifetime(): Lifetime {
  const now = Math.floor(Date.now() / 1000);
  return { notBefore: BigInt(now - DAY_SECONDS), notAfter: BigInt(now + LIFETIME_SECONDS) };
}

/** The credential of each leaf of a device: a basic credential whose identity is the device certificate. */
function ownCredential(identity: Identity): CredentialBasic {
  return { credentialType: defaultCredentialTypes.basic, identity: encoder.encode(identity.certificate) };
}

/** Reads the credential and the signature key of a leaf, without the check of its account. */
async function readLeaf(credential: Credential, signaturePublicKey: Uint8Array): Promise<Outcome<Leaf>> {
  if (!isBasic(credential)) return refused("certificate");
  let text: string;
  try {
    text = decoder.decode(credential.identity);
  } catch {
    return refused("certificate");
  }
  const certificate = await readCertificate(text);
  if (!certificate.ok) return refused("certificate");
  const signatureKey = toBase64Url(signaturePublicKey);
  if (certificate.value.signatureKey !== signatureKey) return refused("leaf_key");
  const { account, deviceId, identityKey } = certificate.value;
  return success({ certificate: text, signatureKey, account, deviceId, identityKey });
}

/** The leaves of a tree by their leaf index, each with a basic credential that is a valid device certificate. */
async function membersOf(client: ClientState): Promise<Outcome<Map<number, Member>>> {
  const nodes: { index: number; node: LeafNode }[] = [];
  for (const [index, node] of client.ratchetTree.entries()) {
    if (node?.nodeType !== nodeTypes.leaf) continue;
    nodes.push({ index: index / 2, node: node.leaf });
  }
  const read = await Promise.all(nodes.map(({ node }) => readLeaf(node.credential, node.signaturePublicKey)));
  const members = new Map<number, Member>();
  for (const [position, leaf] of read.entries()) {
    const entry = nodes[position];
    if (!leaf.ok || entry === undefined) return refused("state");
    members.set(entry.index, { node: entry.node, leaf: leaf.value });
  }
  return success(members);
}

/** Tells whether each leaf of a tree is a leaf that stood at its place in an earlier tree or a leaf that a check accepted. */
function carries(before: RatchetTree, after: Map<number, Member>, check: MemberCheck): boolean {
  for (const [index, member] of after.entries()) {
    const old = before[index * 2];
    if (old?.nodeType === nodeTypes.leaf && sameLeaf(old.leaf, member.node)) continue;
    if (check.accepted(member.node) === null) return false;
  }
  return true;
}

/** Tells whether two leaves of a tree hold the same credential and the same keys. */
function sameLeaf(first: LeafNode, second: LeafNode): boolean {
  if (first.credential.credentialType !== second.credential.credentialType) return false;
  if (!isBasic(first.credential) || !isBasic(second.credential)) return false;
  return (
    sameBytes(first.credential.identity, second.credential.identity) &&
    sameBytes(first.signaturePublicKey, second.signaturePublicKey) &&
    sameBytes(first.hpkePublicKey, second.hpkePublicKey)
  );
}

/** The accounts of the leaves that the contact book does not know, each one time, with the identity key of its certificate. */
async function newMembers(leaves: readonly Leaf[]): Promise<Outcome<NewMember[]>> {
  const members: NewMember[] = [];
  for (const leaf of leaves) {
    if (members.some((member) => member.account === leaf.account)) continue;
    const certificate = await readCertificate(leaf.certificate);
    if (!certificate.ok) return certificate;
    members.push({ account: leaf.account, identityKey: certificate.value.identityKey });
  }
  return success(members);
}

/** The group info of a welcome, as far as the library reads it. */
interface GroupInfoRead {
  /** The index of the leaf of the member whose commit made the welcome. */
  signer: number;
  /** The epoch of the group after that commit. */
  epoch: number;
  /** The bytes of the extension that marks the group info as the group info of a chat, or `null` if it has none. */
  data: Uint8Array | null;
  /** The bytes that the signature of the group info covers. */
  signed: Uint8Array;
  /** The signature of the group info. */
  signature: Uint8Array;
}

/** A reader of the bytes of a structure of RFC 9420, which gives `null` for bytes that are not there. */
class Reader {
  private offset = 0;

  constructor(private readonly bytes: Uint8Array) {}

  /** The next `size` bytes. */
  take(size: number): Uint8Array | null {
    if (size < 0 || this.offset + size > this.bytes.length) return null;
    const part = this.bytes.subarray(this.offset, this.offset + size);
    this.offset += size;
    return part;
  }

  /** The next byte. */
  byte(): number | null {
    const part = this.take(1);
    return part === null ? null : (part[0] ?? null);
  }

  /** The next whole number of 2, 4 or 8 bytes. */
  whole(size: 2 | 4 | 8): number | null {
    const part = this.take(size);
    if (part === null) return null;
    let value = 0;
    for (const byte of part) value = value * 256 + byte;
    return value;
  }

  /** The next vector, whose length is a number of bytes. */
  data(): Uint8Array | null {
    const first = this.byte();
    if (first === null) return null;
    const prefix = first >> 6;
    const size = prefix === 0 ? 1 : prefix === 1 ? 2 : prefix === 2 ? 4 : 0;
    if (size === 0) return null;
    const rest = this.take(size - 1);
    if (rest === null) return null;
    let length = first & 0x3f;
    for (const byte of rest) length = length * 256 + byte;
    return this.take(length);
  }
}

/** The bytes of the length of a vector. */
function lengthField(length: number): Uint8Array {
  if (length < 64) return new Uint8Array([length]);
  if (length < 16384) return new Uint8Array([0x40 | (length >> 8), length & 0xff]);
  return new Uint8Array([0x80 | (length >> 24), (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff]);
}

/** The bytes of a vector that holds the bytes of `content`. */
function vector(content: Uint8Array): Uint8Array {
  const field = lengthField(content.length);
  const bytes = new Uint8Array(field.length + content.length);
  bytes.set(field);
  bytes.set(content, field.length);
  return bytes;
}

/** The bytes of a vector that holds the bytes of `first` and of `second`. */
function joined(first: Uint8Array, second: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(first.length + second.length);
  bytes.set(first);
  bytes.set(second, first.length);
  return bytes;
}

/** The bytes of a label of RFC 9420: the text `MLS 1.0 `, the label, and a context. */
function labelled(label: string, context: Uint8Array): Uint8Array {
  return joined(vector(encoder.encode(`MLS 1.0 ${label}`)), vector(context));
}

/** The secret of a label of RFC 9420. */
function expandWithLabel(secret: Uint8Array, label: string, length: number, kdf: CiphersuiteImpl["kdf"]): Promise<Uint8Array> {
  const size = new Uint8Array([(length >> 8) & 0xff, length & 0xff]);
  return kdf.expand(secret, joined(joined(size, vector(encoder.encode(`MLS 1.0 ${label}`))), vector(new Uint8Array(0))), length);
}

/** The joiner secret of the group secrets of a welcome, or `null` if the library does not make such secrets. */
function joinerSecretOf(bytes: Uint8Array): Uint8Array | null {
  const reader = new Reader(bytes);
  const joinerSecret = reader.data();
  if (joinerSecret === null) return null;
  const path = reader.byte();
  if (path === null || (path !== 0 && path !== 1)) return null;
  if (path === 1 && reader.data() === null) return null;
  // The library makes no preshared key: the list of them is there, and it is empty.
  const psks = reader.data();
  return psks !== null && psks.length === 0 ? joinerSecret : null;
}

/** The group info of the bytes of a group info, or `null` if the bytes are no group info. */
function readGroupInfo(bytes: Uint8Array): GroupInfoRead | null {
  const reader = new Reader(bytes);
  // The version and the cipher suite of the group context, and its identifier.
  if (reader.whole(2) === null || reader.whole(2) === null || reader.data() === null) return null;
  const epoch = reader.whole(8);
  if (epoch === null) return null;
  // The tree hash, the confirmed transcript hash and the extensions of the group context.
  if (reader.data() === null || reader.data() === null || reader.data() === null) return null;
  const listed = reader.data();
  if (listed === null) return null;
  let data: Uint8Array | null = null;
  const extensions = new Reader(listed);
  for (;;) {
    const type = extensions.whole(2);
    if (type === null) break;
    const value = extensions.data();
    if (value === null) return null;
    if (type === CHAT_EXTENSION && data === null) data = value;
  }
  // The confirmation tag.
  if (reader.data() === null) return null;
  const signer = reader.whole(4);
  if (signer === null) return null;
  const signature = reader.data();
  if (signature === null) return null;
  const field = lengthField(signature.length).length;
  return { signer, epoch, data, signature, signed: bytes.subarray(0, bytes.length - field - signature.length) };
}

/**
 * The bytes of the state of a chat for the extension of the group info of a welcome, or `null` if the state is too large for a frame.
 *
 * The bytes are the JSON of the name, the admins and the post policy of the chat. The function does not throw.
 */
export function chatStateData(chat: ChatState): Uint8Array | null {
  let bytes: Uint8Array;
  try {
    bytes = encoder.encode(JSON.stringify({ groupId: chat.groupId, name: chat.name, admins: chat.admins, postPolicy: chat.postPolicy }));
  } catch {
    return null;
  }
  return bytes.length > CHAT_STATE_MAX_BYTES ? null : bytes;
}

/** The state of the chat of a group that the bytes of an extension hold, or `null` if they hold no state that is valid. */
function readChatState(bytes: Uint8Array, groupId: string): ChatState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { groupId: id, name, admins, postPolicy } = parsed;
  if (id !== groupId || typeof name !== "string" || name === "") return null;
  if (!isAccounts(admins) || admins.length === 0) return null;
  if (postPolicy !== "everyone" && postPolicy !== "admins") return null;
  const chat: ChatState = { groupId, name, admins: [...admins], postPolicy, accepted: false };
  return chatStateData(chat) === null ? null : chat;
}

/** Whether a value is a list of accounts. */
function isAccounts(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string" && item !== "");
}

/**
 * Reads the group info of a welcome for one of the stored key packages of the device.
 *
 * The group secrets are opened with the private key of the key package, and the group info with the welcome key
 * that they give. `null` means that the welcome is not for this key package or that its bytes are no group info.
 */
async function groupInfoOf(welcome: MlsWelcomeMessage, record: StoredKeyPackage, suite: CiphersuiteImpl): Promise<GroupInfoRead | null> {
  const reference = await makeKeyPackageRef(record.keyPackage, suite.hash);
  const secret = welcome.welcome.secrets.find((item) => sameBytes(item.newMember, reference));
  if (secret === undefined) return null;
  try {
    const key = await suite.hpke.importPrivateKey(record.privateKeys.initPrivateKey);
    const { kemOutput, ciphertext } = secret.encryptedGroupSecrets;
    const secrets = await suite.hpke.open(key, kemOutput, ciphertext, labelled("Welcome", welcome.welcome.encryptedGroupInfo), new Uint8Array());
    const joinerSecret = joinerSecretOf(secrets);
    if (joinerSecret === null) return null;
    const extracted = await suite.kdf.extract(joinerSecret, new Uint8Array(suite.kdf.size));
    const welcomeSecret = await expandWithLabel(extracted, "welcome", suite.kdf.size, suite.kdf);
    const contentKey = await expandWithLabel(welcomeSecret, "key", suite.hpke.keyLength, suite.kdf);
    const nonce = await expandWithLabel(welcomeSecret, "nonce", suite.hpke.nonceLength, suite.kdf);
    return readGroupInfo(await suite.hpke.decryptAead(contentKey, nonce, undefined, welcome.welcome.encryptedGroupInfo));
  } catch {
    return null;
  }
}

/** Whether the signature of a group info is the signature of its leaf. */
function signedBy(info: GroupInfoRead, publicKey: Uint8Array, suite: CiphersuiteImpl): Promise<boolean> {
  return suite.signature.verify(publicKey, labelled("GroupInfoTBS", info.signed), info.signature);
}

/**
 * The accounts of a commit for its rule, or `null` if the library does not make such a commit.
 *
 * The accounts are the accounts of the leaves of the state before the commit
 * and of the leaves that the authentication service accepted for the
 * key packages that the package decoded.
 */
function changeOf(
  senderLeafIndex: number | undefined,
  proposals: ProposalWithSender[],
  members: Map<number, Member>,
  check: MemberCheck,
): { committer: string; added: string[]; removed: string[]; replaced: ReplacedLeaf[] } | null {
  if (senderLeafIndex === undefined) return null;
  const committer = members.get(senderLeafIndex)?.leaf;
  if (committer === undefined) return null;
  const added: Leaf[] = [];
  const removed: Leaf[] = [];
  for (const { proposal } of proposals) {
    if (!isDefaultProposal(proposal)) return null;
    if (proposal.proposalType === defaultProposalTypes.add) {
      const leaf = check.accepted(proposal.add.keyPackage.leafNode);
      if (leaf === null) return null;
      added.push(leaf);
    } else if (proposal.proposalType === defaultProposalTypes.remove) {
      const leaf = members.get(proposal.remove.removed)?.leaf;
      if (leaf === undefined) return null;
      removed.push(leaf);
    } else {
      return null;
    }
  }
  // A leaf that the commit removes and adds again with the device identifier, the account and the identity key of the leaf that it removes
  // is replaced: its account is neither added nor removed, and the package puts the new leaf in the place of the old one. A device identifier
  // is chosen by its owner: a leaf with the identifier of a removed leaf and with another account or another identity key is an addition
  // and a removal.
  const isSameDevice = (first: Leaf, second: Leaf): boolean =>
    first.deviceId === second.deviceId && first.account === second.account && first.identityKey === second.identityKey;
  const replaced = added.filter((leaf) => removed.some((gone) => isSameDevice(gone, leaf)));
  return {
    committer: committer.account,
    added: added.filter((leaf) => !replaced.includes(leaf)).map((leaf) => leaf.account),
    removed: removed.filter((gone) => !replaced.some((leaf) => isSameDevice(gone, leaf))).map((leaf) => leaf.account),
    replaced: replaced.map((leaf) => ({ leaf: leaf.deviceId, account: leaf.account })),
  };
}

/** Decodes a state of the package and checks that its group, its epoch and its members are the ones that the caller names. */
async function openState(state: GroupState, own: OwnKeys): Promise<Outcome<Opened>> {
  let bytes: Uint8Array | null;
  let groupId: Uint8Array;
  try {
    if (typeof state.bytes !== "string" || typeof state.groupId !== "string") return refused("state");
    bytes = fromBase64Url(state.bytes);
    groupId = encoder.encode(state.groupId);
  } catch {
    return refused("state");
  }
  if (bytes === null) return refused("state");
  let client: ClientState | undefined;
  try {
    client = decode(clientStateDecoder, bytes);
  } catch {
    return refused("state");
  }
  if (client === undefined) return refused("state");
  if (client.groupContext.cipherSuite !== ciphersuites[CIPHER_SUITE]) return refused("state");
  if (client.groupActiveState.kind === "suspendedPendingReinit") return refused("state");
  if (Object.keys(client.unappliedProposals).length !== 0) return refused("state");
  if (!sameBytes(client.groupContext.groupId, groupId)) return refused("state");
  if (!Number.isSafeInteger(state.epoch) || state.epoch < 0) return refused("state");
  if (client.groupContext.epoch !== BigInt(state.epoch)) return refused("state");

  const read = await membersOf(client);
  if (!read.ok) return read;
  const members = read.value;
  const accounts = [...members.values()].map((member) => member.leaf.account);
  const leaves = [...members.values()].map((member) => member.leaf.deviceId);
  if (!sameList(accounts, state.accounts) || !sameList(leaves, state.leaves)) return refused("state");

  if (client.groupActiveState.kind === "active") {
    let leaf: LeafNode;
    try {
      leaf = getOwnLeafNode(client);
    } catch {
      return refused("state");
    }
    if (!isBasic(leaf.credential)) return refused("state");
    let text: string;
    try {
      text = decoder.decode(leaf.credential.identity);
    } catch {
      return refused("state");
    }
    if (text !== own.certificate || toBase64Url(leaf.signaturePublicKey) !== own.signatureKey) return refused("state");
  }
  return success({ client, members });
}

/** Encodes a state of the package and names its group, its epoch and its members. */
async function sealState(client: ClientState, groupId: string): Promise<Outcome<GroupState>> {
  const members = await membersOf(client);
  if (!members.ok) return members;
  const leaves = [...members.value.values()].map((member) => member.leaf);
  return success({
    groupId,
    epoch: Number(client.groupContext.epoch),
    bytes: toBase64Url(encode(clientStateEncoder, client)),
    accounts: leaves.map((leaf) => leaf.account),
    leaves: leaves.map((leaf) => leaf.deviceId),
  });
}

/** The bytes of a group identifier, or `null` if the text is empty, too long or no text that its bytes give back. */
function groupIdBytes(text: string): Uint8Array | null {
  if (typeof text !== "string" || text === "") return null;
  const bytes = encoder.encode(text);
  if (bytes.length > GROUP_ID_MAX_BYTES) return null;
  try {
    return decoder.decode(bytes) === text ? bytes : null;
  } catch {
    return null;
  }
}

/** The text of the bytes of a group identifier, or `null` if no text has exactly these bytes. */
function groupIdText(bytes: Uint8Array): string | null {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    return null;
  }
  return sameBytes(encoder.encode(text), bytes) ? text : null;
}

/**
 * The text form of a ratchet tree: the base64url of the JSON text of its
 * nodes from the left to the right. A blank node is `null`, a parent node is
 * `{"parent":…}` and a leaf node is `{"leaf":…}` with its keys and its
 * credential in base64url.
 *
 * The package exports no encoder of the tree, so the library has its own text
 * form for the tree that stands beside a welcome. The parent hash of a parent
 * node and of a leaf is the empty text when it has none, and it is read back
 * as an empty parent hash. `null` is given for a tree with a leaf that is no
 * leaf of this library.
 */
function encodeTree(tree: RatchetTree): string | null {
  const nodes: (Record<string, unknown> | null)[] = [];
  for (const node of tree) {
    if (node === undefined) {
      nodes.push(null);
    } else if (node.nodeType === nodeTypes.parent) {
      const { hpkePublicKey, parentHash, unmergedLeaves } = node.parent;
      nodes.push({ parent: { hpke: toBase64Url(hpkePublicKey), parent_hash: toBase64Url(parentHash), unmerged: unmergedLeaves } });
    } else {
      const leaf = treeLeaf(node.leaf);
      if (leaf === null) return null;
      nodes.push({ leaf });
    }
  }
  return toBase64Url(encoder.encode(JSON.stringify(nodes)));
}

/** The text form of one leaf node, or `null` if its credential is no basic credential. */
function treeLeaf(node: LeafNode): Record<string, unknown> | null {
  const credential = node.credential;
  if (!isBasic(credential)) return null;
  const lifetime = node.leafNodeSource === leafNodeSources.key_package ? node.lifetime : null;
  const parentHash = node.leafNodeSource === leafNodeSources.commit ? node.parentHash : null;
  return {
    hpke: toBase64Url(node.hpkePublicKey),
    signature_key: toBase64Url(node.signaturePublicKey),
    identity: toBase64Url(credential.identity),
    versions: node.capabilities.versions,
    ciphersuites: node.capabilities.ciphersuites,
    extensions: node.capabilities.extensions,
    proposals: node.capabilities.proposals,
    credentials: node.capabilities.credentials,
    source: node.leafNodeSource,
    lifetime: lifetime === null ? null : [lifetime.notBefore.toString(), lifetime.notAfter.toString()],
    parent_hash: parentHash === null ? null : toBase64Url(parentHash),
    signature: toBase64Url(node.signature),
  };
}

/** Reads the text form of a ratchet tree, or gives `null` if the text is no such form. */
function decodeTree(text: string): RatchetTree | null {
  const bytes = typeof text === "string" ? fromBase64Url(text) : null;
  if (bytes === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const tree: RatchetTree = [];
  for (const item of parsed) {
    const node = readNode(item);
    if (node === null) return null;
    tree.push(node);
  }
  return tree;
}

/** Reads one node of the text form of a ratchet tree. `undefined` is a blank node and `null` is a node that is not valid. */
function readNode(item: unknown): Node | undefined | null {
  if (item === null) return undefined;
  if (!isRecord(item)) return null;
  if (isRecord(item.parent)) {
    const { hpke, parent_hash: parentHash, unmerged } = item.parent;
    const hpkePublicKey = typeof hpke === "string" ? fromBase64Url(hpke) : null;
    // The parent hash of a parent node is optional in the protocol, and the package holds it as bytes, which are empty for a node that has none.
    const parentHashBytes = parentHash === "" ? new Uint8Array(0) : typeof parentHash === "string" ? fromBase64Url(parentHash) : null;
    if (hpkePublicKey === null || parentHashBytes === null || !isNumbers(unmerged)) return null;
    return { nodeType: nodeTypes.parent, parent: { hpkePublicKey, parentHash: parentHashBytes, unmergedLeaves: [...unmerged] } };
  }
  if (!isRecord(item.leaf)) return null;
  const leaf = item.leaf;
  const hpke = typeof leaf.hpke === "string" ? fromBase64Url(leaf.hpke) : null;
  const signatureKey = typeof leaf.signature_key === "string" ? fromBase64Url(leaf.signature_key) : null;
  const identity = typeof leaf.identity === "string" ? fromBase64Url(leaf.identity) : null;
  const signature = typeof leaf.signature === "string" ? fromBase64Url(leaf.signature) : null;
  if (hpke === null || signatureKey === null || identity === null || signature === null) return null;
  if (!isNumbers(leaf.versions) || !isNumbers(leaf.ciphersuites) || !isNumbers(leaf.extensions)) return null;
  if (!isNumbers(leaf.proposals) || !isNumbers(leaf.credentials)) return null;
  // A leaf of this library holds no extension.
  if (!Array.isArray(leaf.extensions) || leaf.extensions.length !== 0) return null;
  const data = {
    hpkePublicKey: hpke,
    signaturePublicKey: signatureKey,
    credential: { credentialType: defaultCredentialTypes.basic, identity },
    capabilities: {
      versions: [...leaf.versions],
      ciphersuites: [...leaf.ciphersuites],
      extensions: [...leaf.extensions],
      proposals: [...leaf.proposals],
      credentials: [...leaf.credentials],
    },
    extensions: [],
  };
  if (leaf.source === leafNodeSources.key_package) {
    const lifetime = readLifetime(leaf.lifetime);
    if (lifetime === null) return null;
    return { nodeType: nodeTypes.leaf, leaf: { ...data, leafNodeSource: leafNodeSources.key_package, lifetime, signature } };
  }
  if (leaf.source === leafNodeSources.commit) {
    // The parent hash of a leaf is optional in the protocol as well: the leaf of the only member of a group has none.
    const parentHash = leaf.parent_hash === "" ? new Uint8Array(0) : typeof leaf.parent_hash === "string" ? fromBase64Url(leaf.parent_hash) : null;
    if (parentHash === null) return null;
    return { nodeType: nodeTypes.leaf, leaf: { ...data, leafNodeSource: leafNodeSources.commit, parentHash, signature } };
  }
  if (leaf.source === leafNodeSources.update) {
    return { nodeType: nodeTypes.leaf, leaf: { ...data, leafNodeSource: leafNodeSources.update, signature } };
  }
  return null;
}

/** The lifetime of a leaf of a key package, or `null` if the value is no pair of whole numbers. */
function readLifetime(value: unknown): { notBefore: bigint; notAfter: bigint } | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [notBefore, notAfter] = value;
  if (typeof notBefore !== "string" || typeof notAfter !== "string" || !/^[0-9]+$/.test(notBefore) || !/^[0-9]+$/.test(notAfter)) {
    return null;
  }
  return { notBefore: BigInt(notBefore), notAfter: BigInt(notAfter) };
}

/** Tells whether a value is an array of whole numbers. */
function isNumbers(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item) => typeof item === "number" && Number.isSafeInteger(item) && item >= 0);
}

/** Reads the JSON of a taken key package: the requested account and the key package of its member `mls`. */
function readTaken(entry: string): Outcome<{ account: string; keyPackage: KeyPackage }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(entry);
  } catch {
    return refused("key_package");
  }
  if (!isRecord(parsed)) return refused("key_package");
  const { account, mls } = parsed;
  if (typeof account !== "string" || account === "" || typeof mls !== "string") return refused("key_package");
  const message = readMessage(mls);
  if (message === undefined || message.wireformat !== wireformats.mls_key_package) return refused("key_package");
  return success({ account, keyPackage: message.keyPackage });
}

/** Reads the stored parts of a key package, or `null` if the stored value is no such record. */
function readStored(text: string): StoredKeyPackage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { keyPackage, privateKeys } = parsed;
  if (typeof keyPackage !== "string" || typeof privateKeys !== "string") return null;
  const publicBytes = fromBase64Url(keyPackage);
  const privateBytes = fromBase64Url(privateKeys);
  if (publicBytes === null || privateBytes === null) return null;
  const decoded = decodeMessage(keyPackageDecoder, publicBytes);
  const keys = decodeMessage(privateKeyPackageDecoder, privateBytes);
  if (decoded === undefined || keys === undefined) return null;
  return { keyPackage: decoded, privateKeys: keys };
}

/** Reads a welcome, which is the base64url text of a welcome message of the protocol. */
function welcomeOf(text: string): Outcome<MlsWelcomeMessage> {
  const message = readMessage(text);
  if (message === undefined || message.wireformat !== wireformats.mls_welcome) return refused("decrypt");
  return success(message);
}

/** Reads a payload, which is the base64url text of a private or a public message of the protocol. */
function readPayload(text: string): Outcome<MlsFramedMessage> {
  if (typeof text !== "string" || text.length > PAYLOAD_MAX_CHARACTERS) return refused("decrypt");
  const message = readMessage(text);
  if (message === undefined) return refused("decrypt");
  if (message.wireformat !== wireformats.mls_private_message && message.wireformat !== wireformats.mls_public_message) {
    return refused("decrypt");
  }
  return success(message);
}

/** The identifier of the group that a message was made for. */
function payloadGroupId(message: MlsFramedMessage): Uint8Array {
  return message.wireformat === wireformats.mls_private_message
    ? message.privateMessage.groupId
    : message.publicMessage.content.groupId;
}

/**
 * Reads the base64url text of a message of the protocol.
 *
 * A message is taken only in its one form: its version is mls10, and the
 * bytes of the text are exactly the bytes that the message encodes to. Bytes
 * that are appended to a message, or a length that is written in more bytes
 * than it needs, give no second text of the same message.
 */
function readMessage(text: string): MlsMessage | undefined {
  const bytes = typeof text === "string" ? fromBase64Url(text) : null;
  if (bytes === null) return undefined;
  const message = decodeMessage(mlsMessageDecoder, bytes);
  if (message === undefined || message.version !== protocolVersions.mls10) return undefined;
  try {
    return sameBytes(encode(mlsMessageEncoder, message), bytes) ? message : undefined;
  } catch {
    return undefined;
  }
}

/** Decodes bytes with a decoder of the package, or gives `undefined` if the bytes are no value of the decoder. */
function decodeMessage<T>(decoderOf: Decoder<T>, bytes: Uint8Array): T | undefined {
  try {
    return decode(decoderOf, bytes);
  } catch {
    return undefined;
  }
}

function isBasic(credential: Credential): credential is CredentialBasic {
  return credential.credentialType === defaultCredentialTypes.basic;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameBytes(first: Uint8Array, second: Uint8Array): boolean {
  return first.length === second.length && first.every((byte, index) => byte === second[index]);
}

function sameList(first: string[], second: string[]): boolean {
  return Array.isArray(second) && first.length === second.length && first.every((item, index) => item === second[index]);
}

/** The failure of a reason of `MESSAGES`, which every fault of that reason gives. */
function refused(reason: keyof typeof MESSAGES): Failure {
  return failure(reason, MESSAGES[reason]);
}
