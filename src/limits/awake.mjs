/** One look at a run and the pause after it count as at most this much. */
const LONGEST_STEP_MS = 500;

/**
 * A clock for looking at what is left of a run. It counts only time in which the app could look:
 * a computer that froze or slept says nothing about the run, neither that its time is over nor
 * that nothing more showed up. Ask it after every look.
 * @returns {(waited?: number) => number} milliseconds since the start. `waited`: how long calls
 *   that ran into their own time limit took since the last question. That was no freeze, so it counts.
 */
export function startAwakeClock() {
  let awake = 0;
  let last = performance.now();
  return (waited = 0) => {
    const now = performance.now();
    awake += Math.min(now - last, LONGEST_STEP_MS + waited);
    last = now;
    return awake;
  };
}
