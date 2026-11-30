/** What a watch has said that still leaves a run to report back */
export interface RunFlags {
  /** A file change is waiting for the watch's debounce to start a run */
  armed: boolean;
  /** A change arrived during a run, so one more run follows it */
  queued: boolean;
  /** A run began and has not reported back */
  inRun: boolean;
}

/**
 * Move the flags along with what the watch reported; an event that is not about a run leaves them.
 * @param flags - The flags to update in place
 * @param type - The type of the event the watch reported
 */
export function advancePhase(flags: RunFlags, type: string): void {
  switch (type) {
    case "scheduled":
      flags.armed = true;
      break;
    case "queued":
      flags.armed = false;
      flags.queued = true;
      break;
    case "started":
      flags.armed = false;
      flags.queued = false;
      flags.inRun = true;
      break;
    case "finished":
    case "failed":
      flags.inRun = false;
      break;
    default:
      break;
  }
}
