import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  calculateContextTokens,
  DEFAULT_COMPACTION_SETTINGS,
  estimateTokens,
} from "@earendil-works/pi-coding-agent";
import { isCustomApiProvider } from "@shared/customApi";
import { COPILOT_PROVIDER_ID } from "@shared/providers";
import { compactionTrigger } from "../session/compaction";
import type { SessionCompaction } from "../session/session";
import { customCompaction } from "./customCompaction";

/**
 * Budget compaction in Pi's own token count. Kept turns are a quarter of the
 * history room and never more than Pi's default; the reserve is sized so the
 * summary is that quarter, and never more than Pi's default. A connection's
 * stated values replace those within the history room, kept turns within
 * what the reserve Pi is given leaves of it. The spec's app-owned rule
 * lowers the trigger further (`compactionCeiling`). Rebudget at
 * each prompt boundary so a resumed session uses the current model. Overflow
 * still uses Pi's real compactor and its single retry. `roomless`: a custom
 * model's instructions, tool schemas and output limit leave no history room.
 */
export function budgetCustomCompaction(
  session: AgentSession,
  compaction: SessionCompaction | undefined,
  summaryBudget: { maxTokens: number | undefined },
  defaultReserve = DEFAULT_COMPACTION_SETTINGS.reserveTokens,
): { reserve: number; roomless: boolean } {
  summaryBudget.maxTokens = undefined;
  const model = session.model;
  if (!model) return { reserve: defaultReserve, roomless: false };
  const custom = isCustomApiProvider(model.provider);
  if (!custom && !compaction) return { reserve: defaultReserve, roomless: false };
  const historyRoom = custom
    ? Math.max(0, model.contextWindow - model.maxTokens - piPrefixTokens(session))
    : 0;
  const quarter = Math.max(1, Math.floor(historyRoom / 4));
  const stated = custom ? customCompaction(model.provider, model.id) : undefined;
  const within = (tokens: number) => Math.max(1, Math.min(tokens, historyRoom));
  const summaryShare = 0.8;
  const reserve = custom
    ? stated?.reserveTokens
      ? within(stated.reserveTokens)
      : Math.min(DEFAULT_COMPACTION_SETTINGS.reserveTokens, Math.ceil(quarter / summaryShare))
    : defaultReserve;
  const ceiling = compactionCeiling(session, model, compaction, reserve);
  // Pi triggers above window - reserve. Recompute rather than retaining a
  // previous large-window reserve when the next attachment uses a smaller model.
  const reserveTokens = Math.max(
    reserve,
    ceiling === undefined ? 0 : model.contextWindow - ceiling,
  );
  session.settingsManager.applyOverrides({
    compaction: {
      ...(custom
        ? {
            // Kept turns and the summary share the history room below Pi's trigger:
            // keeping more leaves the session above it right after compacting.
            keepRecentTokens: stated?.keepRecentTokens
              ? Math.max(1, Math.min(stated.keepRecentTokens, historyRoom - reserveTokens))
              : Math.min(DEFAULT_COMPACTION_SETTINGS.keepRecentTokens, quarter),
          }
        : {}),
      reserveTokens,
    },
  });
  // Size the first summary attempt from the history reserve, not from an
  // earlier trigger for price. The request observer handles a failed attempt.
  summaryBudget.maxTokens = custom ? Math.max(1, Math.floor(reserve * summaryShare)) : undefined;
  return { reserve, roomless: custom && historyRoom === 0 };
}

/**
 * The context an app-owned rule keeps a session under, when it states one.
 * Past a price step every input token costs more, so a session asked to stay
 * below one treats it as Pi treats the window: it summarizes once the context
 * passes the step less the same reserve, which leaves room for the incoming
 * prompt and the error in Pi's estimate.
 *
 * A step counts only when that trigger sits a reserve above what a summary
 * keeps (the instructions, tool schemas and Pi's kept turns); below it Pi
 * would summarize before every request and never get under, so the rule
 * takes the model's next step, or leaves Pi's own trigger. Copilot's plan
 * counts premium requests, not tokens (docs/quota.md), so its listed prices
 * are no cost a summary saves.
 */
function compactionCeiling(
  session: AgentSession,
  model: NonNullable<AgentSession["model"]>,
  compaction: SessionCompaction | undefined,
  reserve: number,
): number | undefined {
  const tiers =
    !compaction?.belowPriceStep || model.provider === COPILOT_PROVIDER_ID
      ? []
      : (model.cost.tiers ?? []);
  if (tiers.length === 0) return compactionTrigger(compaction, [], 0, reserve);
  const estimated =
    piPrefixTokens(session) + session.settingsManager.getCompactionKeepRecentTokens(model);
  const measured = measuredPostSummaryTokens(session, model);
  return compactionTrigger(
    compaction,
    tiers.map((tier) => tier.inputTokensAbove),
    measured === undefined ? estimated : Math.max(estimated, measured),
    reserve,
  );
}

/** Whether a session message is a completed assistant reply (neither an error nor an abort). */
function isCompletedAssistantReply(message: unknown): message is AssistantMessage {
  const msg = message as Partial<AssistantMessage> | undefined;
  return msg?.role === "assistant" && msg.stopReason !== "error" && msg.stopReason !== "aborted";
}

/**
 * Provider-measured input context tokens on a completed reply from `model`, or
 * undefined for errors, aborts, zero usage, or replies from another model.
 */
export function validModelReplyTokens(
  message: unknown,
  model: NonNullable<AgentSession["model"]>,
): number | undefined {
  if (!isCompletedAssistantReply(message) || !message.usage) return undefined;
  if (
    (message.provider !== undefined && message.provider !== model.provider) ||
    (message.model !== undefined && message.model !== model.id)
  )
    return undefined;
  const input =
    (message.usage.input || 0) + (message.usage.cacheRead || 0) + (message.usage.cacheWrite || 0);
  const tokens = input > 0 ? input : calculateContextTokens(message.usage);
  return Number.isFinite(tokens) && tokens > 0 ? tokens : undefined;
}

/**
 * Context size measured by the model's provider on the first completed reply
 * after the most recent summary that was answered by `model` (issue #3461).
 * Pi's chars/4 estimate of instructions and tool schemas can sit well below
 * real token counts, leaving a session above or too close to a price step after
 * compacting. Stops each summary's scan at the first completed assistant reply
 * (skipping errors and aborts) so later multi-turn growth after a model
 * failover is never mistaken for the post-summary floor.
 */
export function measuredPostSummaryTokens(
  session: AgentSession,
  model: NonNullable<AgentSession["model"]>,
): number | undefined {
  const branch = session.sessionManager?.getBranch?.();
  if (!branch || branch.length === 0) return undefined;
  let end = branch.length;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    if (branch[i]?.type !== "compaction") continue;
    for (let j = i + 1; j < end; j += 1) {
      const entry = branch[j];
      if (entry?.type !== "message" || !isCompletedAssistantReply(entry.message)) continue;
      const tokens = validModelReplyTokens(entry.message, model);
      if (tokens !== undefined) return tokens;
      break;
    }
    end = i;
  }
  return undefined;
}

/**
 * Whether the latest summary on this session's branch has not yet been
 * followed by any completed assistant reply on a tiered model.
 */
export function awaitingPostSummaryReading(session: AgentSession): boolean {
  const model = session.model;
  if (!model || model.provider === COPILOT_PROVIDER_ID || !model.cost.tiers?.length) return false;
  const branch = session.sessionManager?.getBranch?.();
  if (!branch || branch.length === 0) return false;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (!entry) continue;
    if (entry.type === "compaction") return true;
    if (entry.type !== "message") continue;
    if (isCompletedAssistantReply(entry.message)) return false;
  }
  return false;
}

/** Instructions and tool schemas, counted the way Pi's compactor counts them. */
function piPrefixTokens(session: AgentSession): number {
  const prompt = estimateTokens({ role: "system", content: session.systemPrompt, timestamp: 0 });
  const tools = session.agent.state.tools;
  return prompt + (tools.length > 0 ? Math.ceil(JSON.stringify(tools).length / 4) : 0);
}
