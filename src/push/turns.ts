/**
 * The turns of the device identifiers.
 *
 * A device identifier names one device in the whole gateway, so every
 * registration and every removal of one identifier takes its turn: the steps
 * of one identifier run one after the other, and the steps of two identifiers
 * run at the same time. A step is the part of a request that reads the holder
 * of the identifier and writes the records.
 *
 * The turn is shared by every route that registers or removes a device:
 * `POST /v1/devices` and `DELETE /v1/devices/{device_id}` of
 * `src/push/devices.ts` and `POST /v1/webapp/registration` of
 * `src/webapp/registration.ts` call the same `inTurn`. A step of one route
 * waits for the steps of the other routes, so a registration of one route and
 * a registration of another route for one identifier cannot both pass the
 * check of the identifier, and a registration cannot write the record of a
 * device that a removal has just removed.
 *
 * The module imports nothing, so that every route can import it without a
 * cycle. It keeps no state besides the turns of the identifiers that are being
 * registered or removed.
 */

/**
 * The requests that wait for their turn, by device identifier.
 *
 * The value of an identifier is the promise that settles when the request
 * that holds the turn has finished. An identifier leaves the map when its
 * last request has finished, so the map holds only the identifiers that are
 * being registered or removed.
 */
const turns = new Map<string, Promise<void>>();

/**
 * Runs a step after the steps that wait for the same device identifier.
 *
 * The step runs whether the step before it succeeded or failed, so a
 * registration that threw does not hold up the registrations behind it.
 *
 * The turn of an identifier is a promise that never rejects, so a step that
 * throws settles its turn at once for the steps behind it.
 */
export async function inTurn<T>(deviceId: string, step: () => Promise<T>): Promise<T> {
  const before = turns.get(deviceId) ?? Promise.resolve();
  const result = before.then(step, step);
  const finished = result.then(
    () => undefined,
    () => undefined,
  );
  turns.set(deviceId, finished);
  try {
    return await result;
  } finally {
    // The identifier leaves the map when no request waits behind this one.
    if (turns.get(deviceId) === finished) turns.delete(deviceId);
  }
}
