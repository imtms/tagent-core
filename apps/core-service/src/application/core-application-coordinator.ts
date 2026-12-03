import type { CoreApplicationServices } from "./core-application-services.js";

const PUBLIC_METHODS = {
  admission: [
    "recoverSessionInbox", "approveRunApproval", "enqueueSessionInput", "updateSessionInputProfile",
    "reorderSessionInputsProfile", "deleteSessionInputProfile", "decideSessionInputProfile",
    "mergeSessionInputsProfile", "startSessionInputNow", "requestParallelSessionInputApproval",
    "retryInboxLaunch", "start",
  ],
  execution: [
    "initialize", "startBackgroundWork", "closeRuntimes", "recoverContinuations", "enqueueControl",
    "followUp", "steer", "compact", "cancel", "resume", "rejectRunApproval", "submitUserInput",
    "subscribe", "replay", "getRun", "getCurrentAttemptId",
  ],
  workspaceGoals: [
    "listWorkspaceGoals", "createWorkspaceGoal", "getWorkspaceGoal",
    "reviseWorkspaceGoalDefinition", "reviseWorkspaceGoalRoadmap",
    "requestWorkspaceGoalRoadmapGeneration", "getWorkspaceGoalOperation",
    "decideWorkspaceGoal", "generateWorkspaceGoalRoadmap",
    "startWorkspaceGoalRoadmapItem", "startWorkspaceGoalRoadmapTask",
  ],
  skills: [
    "listSkills", "listSkillsProfile", "getSkill", "getSkillProfile", "listSkillRevisions",
    "listSkillRevisionsProfile", "uploadSkill", "uploadSkillProfile", "updateSkill",
    "updateSkillProfile", "deleteSkill", "deleteSkillProfile", "listWorkspaceSkills",
    "listWorkspaceSkillsProfile", "replaceWorkspaceSkills", "replaceWorkspaceSkillsProfile",
  ],
  governance: ["acceptRunUncertainty", "getSupervisorReviewRecovery", "retrySupervisorReview"],
} as const satisfies {
  [Group in keyof CoreApplicationServices]: readonly (keyof CoreApplicationServices[Group])[];
};

type SelectedMethods<Group extends keyof CoreApplicationServices> = Pick<
  CoreApplicationServices[Group],
  Extract<(typeof PUBLIC_METHODS)[Group][number], keyof CoreApplicationServices[Group]>
>;

export type CoreApplicationCoordinator =
  & SelectedMethods<"admission">
  & SelectedMethods<"execution">
  & SelectedMethods<"workspaceGoals">
  & SelectedMethods<"skills">
  & SelectedMethods<"governance">;

/**
 * Exposes the intentionally flat application ABI without maintaining a forwarding God class.
 * Binding is explicit, collision-checked, and performed once at composition time.
 */
export function createCoreApplicationCoordinator(
  services: CoreApplicationServices,
  onClosing?: () => void,
): CoreApplicationCoordinator {
  const coordinator: Record<string, (...args: never[]) => unknown> = {};
  // These model callers are outside Attempt executionTasks. Keep their complete
  // use cases (including usage and validation writes) owned through shutdown.
  const pending = new Set<Promise<unknown>>();
  const modelCallers = new Set(["start", "enqueueSessionInput", "generateWorkspaceGoalRoadmap", "requestWorkspaceGoalRoadmapGeneration", "retrySupervisorReview"]);
  let closing = false;
  for (const [group, methods] of Object.entries(PUBLIC_METHODS) as Array<
    [keyof CoreApplicationServices, readonly string[]]
  >) {
    const service = services[group] as unknown as Record<string, (...args: never[]) => unknown>;
    for (const method of methods) {
      if (coordinator[method]) throw new Error(`Duplicate Core application method ${method}`);
      const implementation = service[method];
      if (typeof implementation !== "function") {
        throw new Error(`Core application service ${String(group)} is missing method ${method}`);
      }
      const invoke = implementation.bind(service);
      coordinator[method] = modelCallers.has(method) ? (...args) => {
        if (closing) return Promise.reject(new Error("Service is shutting down"));
        const task = Promise.resolve(invoke(...args));
        pending.add(task);
        void task.finally(() => pending.delete(task)).catch(() => undefined);
        return task;
      } : invoke;
    }
  }
  const closeRuntimes = coordinator.closeRuntimes;
  coordinator.closeRuntimes = async () => {
    closing = true;
    onClosing?.();
    const [shutdown] = await Promise.allSettled([closeRuntimes(), ...pending]);
    if (shutdown.status === "rejected") throw shutdown.reason;
    return shutdown.value;
  };
  return Object.preventExtensions(coordinator) as unknown as CoreApplicationCoordinator;
}
