/** The limits, retry counts and notes the board works to, in one place. */
import type { TaskOrigin } from './types.js';

export const SUSPENDED = 'SUSPENDED_AWAITING_APPROVAL';
export const MAX_BUDGET_EXTENSION_USD = 1000;

export const STOPPED_NOTE = 'Stopped by you. Anything the team had changed was reverted. Run it again when you are ready.';
export const DISCARDED_NOTE = 'Discarded by you. Nothing had been applied.';
export const LOST_NOTE = 'Stopped by you. The backend no longer had this run, so there was nothing to revert.';
export const RESTART_NOTE = 'Interrupted by a server restart. Run it again when you are ready.';
export const NO_DECISION_NOTE = 'No decision arrived: the run waited too long or was lost in a restart.';
/** A run a restart killed is tried again this many times, once: the journal that could undo what it had written lives in memory, so a second try would start from an unknown state. */
export const MAX_RESTART_RETRIES = 1;
export const RESTART_AGAIN_NOTE =
  'Interrupted by a server restart. Autopilot puts it back to run again. Files the interrupted run had already written are still in the workspace, because nothing could undo them.';
/** Planner turns in a row that may fail before a goal stops itself and asks for a person. */
export const MAX_PLAN_FAILURES = 3;
/** Tasks of a goal in a row that may fail, with none finishing in between, before the goal stops itself and asks for a person. */
export const MAX_GOAL_FAILURES = 3;
export const MAX_GOAL_TEXT_CHARS = 20_000;
export const MAX_GOAL_BUDGET_USD = 1_000_000;
export const MAX_GOAL_ROUNDS = 100;
export const MS_PER_MINUTE = 60_000;
/** How long a run gets to wind down after it is stopped at its time limit before its task is failed regardless. */
export const DEADLINE_GRACE_MS = 60_000;
export const deadlineNote = (minutes: number): string => `The run was still going after ${minutes} min, the longest an unattended run may take, so it was stopped and its changes were rolled back.`;
export const MS_PER_HOUR = 60 * MS_PER_MINUTE;

/** How long a stop waits for the run to report that it ended before the card is released regardless. */
export const STOP_GRACE_MS = 10_000;
export const MAX_TITLE_CHARS = 200;
export const MAX_DESCRIPTION_CHARS = 50_000;
export const MAX_ACTIVITY = 300;
export const MAX_STEP_SUMMARY = 240;
export const MAX_OUTPUT_CHARS = 4000;
/** Origins whose `autonomous` flag is the operator's own. */
export const OPERATOR_ORIGINS: readonly TaskOrigin[] = ['human', 'import'];
