import type { AttachmentRef } from "@shared/attachments";
import { HERE } from "@shared/deviceNames";
import * as m from "@shared/i18n/messages.generated";
import type { Slot } from "@shared/modelSlots";
import { levelDefaultReasoning, type WorkShape } from "@shared/routingPolicy";
import type { ContainerRuntime } from "@shared/runsIn";
import { refuseUncontained } from "../environments/runtimeFacts";
import { accountKeyOn } from "../placed/placedAccounts";
import { type RouteOptions, type RouteResult, requiresReasoningWait } from "../routing/router";
import { isDowngrade, type PiModelRef } from "../routing/routingEngine";
import type { ModelSession } from "../session/session";
import type { TaskRecord } from "../storage/taskRecords";
import { briefCarriesPictures } from "./crewBrief";
import type { CrewCore } from "./crewCore";
import type { TaskRuntime } from "./crewRuntime";
import { stopUnaskedPremium } from "./premiumHold";
import { noModelHere, noModelThere, SpentStart } from "./spentStarts";
import { downgradeLine } from "./starts";
import { workShape } from "./workShape";

export type StartRouteOptions = Pick<RouteOptions, "avoidProvider" | "avoidAlso" | "images">;

// i18n-exempt: start failure served to the first mate's model, matching starts.ts
const NO_ELIGIBLE_ACCOUNT =
  "No eligible account can serve the selected model now. Check your accounts and their allowance in Settings → Intelligence.";

/** Internal signal thrown from `beforeOpen` when a model's allowance ran out mid-open. */
class SpentBeforeOpen extends Error {
  constructor() {
    // i18n-exempt: internal control-flow signal caught inside openModelForStart, never shown
    super("The chosen model's allowance ran out before the conversation opened.");
  }
}

/** A re-routed start whose new choice would drop below a premium ask / escalation and must wait. */
export class ReasoningWaitBeforeOpen extends Error {
  constructor(readonly routed: RouteResult) {
    // i18n-exempt: internal control-flow signal caught by CrewStarts to gate on quota reset
    super("Waiting for allowance reset before starting at a lower level.");
  }
}

export type SpentHold = { resetsAt?: number };

/**
 * Whether a spent-allowance hold stands on `(model, accountId)` right now:
 * either a standing whole-account `no_headroom` cut-off, a standing per-model
 * hold on that account, or every serving account for that model holding it.
 */
function standingSpentHold(
  core: CrewCore,
  taskId: string,
  target: string | null,
  model: PiModelRef | undefined,
  accountId: string | undefined,
  skipModelHold = false,
): SpentHold | undefined {
  if (!model) return undefined;
  if (accountId) {
    const key = accountKeyOn(target, accountId);
    const serveability = core.facts.serveability();
    const cutOff = serveability?.cutOff(key);
    if (cutOff?.class === "no_headroom") {
      return cutOff.resetsAt !== undefined ? { resetsAt: cutOff.resetsAt } : {};
    }
    if (!skipModelHold) {
      const modelHeld = serveability?.modelHeld?.(key, model.id);
      if (modelHeld !== undefined) {
        return { resetsAt: modelHeld.resetsAt };
      }
    }
  }
  if (
    !skipModelHold &&
    core.options.accounts?.onlyHeld?.(taskId, model.provider, model.id, target) === true
  ) {
    return {};
  }
  return undefined;
}

async function pickAccountForModel(
  core: CrewCore,
  taskId: string,
  target: string | null,
  routedModel: PiModelRef | undefined,
  fallbackAccount: string | undefined,
  signInsUnread: () => Promise<boolean>,
): Promise<{ accountId: string | undefined; unread: boolean }> {
  const selecting = routedModel
    ? core.options.accounts?.selectForSpawn(
        taskId,
        routedModel.provider,
        { model: routedModel.id },
        target,
      )
    : undefined;
  const picked = selecting instanceof Promise ? await selecting : selecting;
  const unread = picked === undefined && (await signInsUnread());
  return { accountId: unread ? fallbackAccount : picked, unread };
}

/**
 * Selects the account, re-checks whether the routed model's allowance was held
 * while the start was preparing (re-routing to another model with room or
 * stopping with `SpentStart` when none has room), and opens the crewmate
 * session with a final pre-open check right before `factory.open`.
 */
export async function openModelForStart(input: {
  core: CrewCore;
  task: TaskRuntime;
  taskId: string;
  title: string;
  brief: string | (() => string);
  cwd: string;
  machine: string;
  target: string | null;
  personal: CrewCore["options"]["personal"];
  record: TaskRecord | undefined;
  routed: RouteResult | undefined;
  modelHeldAtRoute?: boolean;
  fallbackAccount: string | undefined;
  attachments: readonly AttachmentRef[] | undefined;
  route: StartRouteOptions | undefined;
  ignoreAsk: boolean | undefined;
  runsIn: ContainerRuntime | null;
  queuedShape: (record: TaskRecord) => WorkShape;
  resolveWorkspaceRepoDir: () => Promise<string>;
  onStepConversation: () => void;
}): Promise<{
  session: ModelSession;
  routed: RouteResult | undefined;
  routedModel: PiModelRef | undefined;
  accountless: PiModelRef | undefined;
  accountId: string | undefined;
  workspaceRepoDir: string;
}> {
  const { core, task, taskId, title, machine, target, personal, cwd, runsIn } = input;
  const signInsUnread = async (): Promise<boolean> =>
    Boolean(target) && (await core.options.machines?.signInsOf(machine).catch(() => null)) == null;
  const requiresAccount = (model: PiModelRef): boolean =>
    !target && Boolean(core.options.accounts) && core.options.accountlessServes?.(model) !== true;
  const recheckOnMissingAccount = (): boolean => !target || core.options.router !== undefined;
  const noModelError = (rerouted: RouteResult): Error | undefined => {
    if (target) return noModelThere(rerouted, machine, core.options.machines?.placeOf(machine).who);
    if (rerouted.spent || core.options.accountlessServes?.() === false)
      return noModelHere(rerouted);
    return undefined;
  };
  const spentHoldError = (bucket: Slot, model: PiModelRef, hold: SpentHold): Error => {
    // i18n-exempt: matches noModelThere fallback computer name for first-mate start failures
    const who = target
      ? (core.options.machines?.placeOf(machine).who ?? "That computer")
      : HERE.This;
    return new SpentStart({
      deviceId: machine,
      who,
      where: target ? who : m.cardSpentStartHere(),
      bucket,
      spent: {
        providers: [model.provider],
        ...(hold.resetsAt !== undefined ? { resetsAt: hold.resetsAt } : {}),
        room: [],
        withRoom: [],
      },
    });
  };
  const checkContained = async (provider: string): Promise<void> => {
    if (runsIn)
      await refuseUncontained(runsIn, provider, target ? undefined : core.options.environments);
  };
  let routed = input.routed;
  let fallbackAccount = input.fallbackAccount;
  let heldAccountBeforeOpen: { accountId: string | undefined } | undefined;

  for (let attempt = 0; attempt < 2; attempt++) {
    let routedModel = routed?.choice;
    let { accountId, unread } = await pickAccountForModel(
      core,
      taskId,
      target,
      routedModel,
      fallbackAccount,
      signInsUnread,
    );
    const skipModelHold = input.modelHeldAtRoute === true && routed === input.routed;
    const hold = standingSpentHold(core, taskId, target, routedModel, accountId, skipModelHold);
    const missingEligible = Boolean(
      routedModel &&
        core.options.accounts &&
        !accountId &&
        !unread &&
        core.options.accountlessServes?.(routedModel) !== true,
    );
    const sameHeldAccount =
      heldAccountBeforeOpen !== undefined && accountId === heldAccountBeforeOpen.accountId;
    const shouldRecheck =
      sameHeldAccount || hold !== undefined || (missingEligible && recheckOnMissingAccount());

    if (shouldRecheck && routedModel) {
      heldAccountBeforeOpen = undefined;
      const latest = core.options.tasks.get(taskId) ?? input.record;
      const shape = latest ? input.queuedShape(latest) : workShape(core.options.tasks, undefined);
      const images =
        input.route?.images ??
        briefCarriesPictures(core.options.tasks, taskId, shape, input.attachments);
      const prompt =
        latest?.prompt || (typeof input.brief === "string" ? input.brief : input.brief());
      const rerouted = core.options.router
        ? await core.placement.routeTask(taskId, prompt, shape, target, {
            ...input.route,
            images,
          })
        : undefined;
      if (rerouted) {
        const named = shape.override_model_id?.trim();
        const namedUnserved =
          named !== undefined &&
          named.length > 0 &&
          !core.placement.servesNamed(named, target, rerouted);
        if (!rerouted.choice || namedUnserved) {
          const stopped = noModelError(rerouted);
          if (stopped) throw stopped;
          routed = rerouted;
          routedModel = undefined;
          accountId = undefined;
        } else {
          await checkContained(rerouted.choice.provider);
          if (!input.ignoreAsk && requiresReasoningWait(shape, rerouted)) {
            throw new ReasoningWaitBeforeOpen(rerouted);
          }
          const repicked = await pickAccountForModel(
            core,
            taskId,
            target,
            rerouted.choice,
            undefined,
            signInsUnread,
          );
          const reHold = standingSpentHold(
            core,
            taskId,
            target,
            rerouted.choice,
            repicked.accountId,
          );
          if (reHold !== undefined) {
            throw spentHoldError(rerouted.bucket, rerouted.choice, reHold);
          }
          if (!repicked.accountId && requiresAccount(rerouted.choice)) {
            throw new Error(NO_ELIGIBLE_ACCOUNT);
          }
          routed = rerouted;
          routedModel = rerouted.choice;
          accountId = repicked.accountId;
          fallbackAccount = undefined;
        }
      } else if (hold !== undefined) {
        throw spentHoldError(routed?.bucket ?? "medium", routedModel, hold);
      } else if (missingEligible && requiresAccount(routedModel)) {
        throw new Error(NO_ELIGIBLE_ACCOUNT);
      }
    }

    const latestRecord = core.options.tasks.get(taskId) ?? input.record;
    // Routing placed it on no model here: a model its user named that this
    // Mac's account-less runtime serves is the one it runs on.
    const namedHere = latestRecord?.shape?.override_model_id?.trim();
    const accountless = namedHere
      ? core.placement.accountlessNamed(namedHere, machine, routed)
      : undefined;
    if (accountId) task.accountId = accountId;
    else delete task.accountId;
    // Care must be stamped before opening the session: its first request
    // already carries the model's chosen effort.
    const rigor = core.briefs.deriveRigor(taskId);
    const servedLevel = routed?.servedBucket ?? routed?.bucket ?? "medium";
    // The captain's word on this task's effort outranks the model's
    // Settings choice, which outranks the level's default. Read as the
    // record stands now, as the requested speed is, never from the copy
    // taken before the working copy was prepared.
    const chosenReasoning = routedModel
      ? (core.options.tasks.get(taskId)?.shape?.override_reasoning ??
        core.options.router?.reasoningChoice?.(routedModel, servedLevel))
      : undefined;
    const workspaceRepoDir = await input.resolveWorkspaceRepoDir();
    // A close during the workspace lookup must not send an open to another computer.
    core.sessions.endIfLetGo(task);
    input.onStepConversation();
    try {
      const session = await core.sessions.openCrewmate(
        task,
        {
          taskId,
          machineId: machine,
          ...(rigor === "quick" && !chosenReasoning ? { quick: true } : {}),
          cwd,
          ...(routedModel ? { model: routedModel } : accountless ? { model: accountless } : {}),
          ...(routedModel
            ? {
                thinkingLevel: chosenReasoning ?? levelDefaultReasoning(servedLevel),
              }
            : {}),
          ...core.toolHooks.crewmateHooks(task, personal),
        },
        accountId,
        undefined,
        undefined,
        // The captain may have placed the part's model at premium, or its
        // allowance may have run out while its working copy, account and
        // session were prepared: read last, right before the open.
        (model) => {
          stopUnaskedPremium(core, taskId, model);
          const skipBeforeOpen = input.modelHeldAtRoute === true && routed === input.routed;
          if (
            standingSpentHold(core, taskId, target, model ?? routedModel, accountId, skipBeforeOpen)
          ) {
            throw new SpentBeforeOpen();
          }
        },
      );
      // Never silently downgrade intelligence (P7): a task served from a
      // lesser bucket than it called for says so in the feed.
      if (routed?.servedBucket && isDowngrade(routed.bucket, routed.servedBucket)) {
        core.options.broadcastEvent({
          type: "firstmate_note",
          text: downgradeLine(title, routed.servedBucket, routed),
        });
      }
      return { session, routed, routedModel, accountless, accountId, workspaceRepoDir };
    } catch (caught) {
      if (caught instanceof SpentBeforeOpen && attempt === 0) {
        heldAccountBeforeOpen = { accountId };
        continue;
      }
      if (caught instanceof SpentBeforeOpen && routedModel) {
        const latestHold = standingSpentHold(core, taskId, target, routedModel, accountId) ?? {};
        throw spentHoldError(routed?.bucket ?? "medium", routedModel, latestHold);
      }
      throw caught;
    }
  }
  // i18n-exempt: unreachable loop fallback, served to the first mate's model
  throw new Error("Could not select an eligible model before opening the conversation.");
}
