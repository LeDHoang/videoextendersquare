/**
 * The server's side of notifications. A stand-in until its token routes are here: nothing asks for permission, and
 * everything else works.
 */

/** Whether the server sends notifications at all. */
export async function isPushAvailable(): Promise<boolean> {
  return false;
}

/** Tells the server where to send them. Called after the person said yes, and at each start, as the address can change. */
export async function registerPush(): Promise<void> {}
