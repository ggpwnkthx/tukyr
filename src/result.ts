/**
 * The result type of the gateway.
 *
 * Every operation of the gateway that can fail gives an `Outcome`:
 * a `Success` with the value, a `Failure` with a machine-readable `reason`
 * and a human-readable `message`, or an `Unknown` with a `cause`
 * when the operation cannot tell whether it succeeded.
 *
 * `ok` is the quick check of the two happy and unhappy sides,
 * and `kind` names the three cases.
 */

export interface Success<T> {
  kind: "success";
  ok: true;
  value: T;
}

export interface Failure {
  kind: "failure";
  ok: false;
  reason: string;
  message: string;
}

export interface Unknown {
  kind: "unknown";
  ok: false;
  cause: string;
}

export type Outcome<T> = Success<T> | Failure | Unknown;

export function success<T>(value: T): Success<T> {
  return { kind: "success", ok: true, value };
}

export function failure(reason: string, message: string): Failure {
  return { kind: "failure", ok: false, reason, message };
}

export function unknown(cause: string): Unknown {
  return { kind: "unknown", ok: false, cause };
}
