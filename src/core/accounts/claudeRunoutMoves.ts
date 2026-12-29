import { englishOf, type Said } from "@shared/i18n/said";

/**
 * Crew work on a Claude account that ran out moves by itself
 * (docs/claude-client.md, "Moving work between Claude accounts"): once a
 * spent allowance cut the account (or a model on it) off, each started task
 * still bound to it moves between turns to the account with the most room
 * whose Use on allows its project (docs/subscriptions-tab.md, "Use on"), with
 * its conversation - the move the switch card's click makes. A task of this
 * Mac's moves among this Mac's accounts; a task on a computer that runs
 * work, among that computer's own. Only that cut-off starts a move: an
 * account that serves, whatever its spend priority, keeps its work, and
 * nothing moves back after a reset.
 *
 * A task mid-turn is queued to switch at its turn boundary (`queueIfBusy`),
 * and a transient busy/moving refusal retries at the next sync. Any other
 * `{ ok: false }` refusal is surfaced once per refusal instead of being
 * silently dropped (#3344). A task with no allowed account to go to waits,
 * and the switch card (`ClaudeAccountCards`) offers only an account its
 * project allows.
 */
const TRANSIENT_SWITCH_REFUSALS: ReadonlySet<string> = new Set([
  "crewmateSwitchBusy",
  "crewmateSwitchMoving",
  "crewmateSwitchAlreadyThere",
]);

export type ClaudeRunoutMovesOptions = {
  /**
   * The Claude accounts of one place: this Mac's, or each computer's that
   * runs work by its key. `spent` is whether a spent allowance cut the
   * account off (`no_headroom`); `heldModels` names any models of that
   * account currently held by a spent model-specific/group limit (#3344).
   */
  accounts: () => {
    id: string;
    label: string;
    enabled: boolean;
    spent: boolean;
    heldModels?: readonly string[];
  }[];
  /** The started tasks still bound to the account. */
  tasksOn: (accountId: string) => { id: string }[];
  /** The allowed account the task would move to (`claudeRunOutTarget`). */
  target: (taskId: string, fromAccountId: string) => string | undefined;
  /**
   * The move itself (`TaskMoves.switchAccount`): queues mid-turn tasks when
   * `queueIfBusy` is set, and writes the task's timeline and feed line.
   */
  move: (
    taskId: string,
    toAccountId: string,
    ranOut: { fromLabel: string; queueIfBusy?: boolean },
  ) => Promise<{ ok: boolean; said: Said }>;
  /** A move that threw or was refused (`ok: false`), said on the task like any failed move. */
  failed: (taskId: string, fromLabel: string, error: unknown) => void;
  /** Optional typed callback for a non-transient `{ ok: false, said }` refusal. */
  refused?: (taskId: string, fromLabel: string, said: Said) => void;
};

export class ClaudeRunoutMoves {
  /** Tasks whose move is under way, so a sync while it runs does not ask again. */
  private readonly inFlight = new Set<string>();
  /** Last non-transient refusal already surfaced per task, so periodic ticks do not spam. */
  private readonly reportedRefusals = new Map<string, string>();

  constructor(private readonly options: ClaudeRunoutMovesOptions) {}

  /** Whether a task on the spent account has an allowed account to move to by itself. */
  movesByItself(taskId: string, fromAccountId: string): boolean {
    return this.options.target(taskId, fromAccountId) !== undefined;
  }

  /** Start the move of every task on a spent account (or held model) that has somewhere to go. */
  sync(): void {
    const activeTasks = new Set<string>();
    for (const account of this.options.accounts()) {
      const hasSpent = account.spent || (account.heldModels?.length ?? 0) > 0;
      if (!account.enabled || !hasSpent) continue;
      for (const task of this.options.tasksOn(account.id)) {
        activeTasks.add(task.id);
        if (this.inFlight.has(task.id)) continue;
        const to = this.options.target(task.id, account.id);
        if (!to) continue;
        this.inFlight.add(task.id);
        void this.options
          .move(task.id, to, { fromLabel: account.label, queueIfBusy: true })
          .then((result) => {
            if (result.ok) {
              this.reportedRefusals.delete(task.id);
              return;
            }
            if (TRANSIENT_SWITCH_REFUSALS.has(result.said.m)) return;
            const refusalKey = `${account.id}:${result.said.m}`;
            if (this.reportedRefusals.get(task.id) === refusalKey) return;
            this.reportedRefusals.set(task.id, refusalKey);
            if (this.options.refused) {
              this.options.refused(task.id, account.label, result.said);
            } else {
              this.options.failed(
                task.id,
                account.label,
                new Error(englishOf(result.said) || result.said.m),
              );
            }
          })
          .catch((error) => this.options.failed(task.id, account.label, error))
          .finally(() => this.inFlight.delete(task.id));
      }
    }
    for (const taskId of this.reportedRefusals.keys()) {
      if (!activeTasks.has(taskId)) this.reportedRefusals.delete(taskId);
    }
  }
}
