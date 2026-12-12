import { CLIError } from "#/cli/errors/errors";
import type { DeployedHookRef } from "./deployed-hooks";
import type { PendingConfirmations } from "./pending-confirmations";
import type { DeployPlan, DeploymentPlanTexts } from "./plan-report";

/** A plan a deploy has built, for the review that decides whether to apply it. */
interface DeployReview {
  confirmations: PendingConfirmations;
  plans: DeploymentPlanTexts;
  dryRun: boolean;
  /** Whether `validate: false` skipped the client-side validation. */
  validationSkipped: boolean;
  pendingDeployedHooks?: readonly DeployedHookRef[] | undefined;
}

/**
 * Reviews a plan before it is applied: returns to apply it, or throws to stop the deploy.
 * `deploy()` reviews with its `confirm` option; `tailor deploy` prints the plan and asks.
 */
export type ReviewDeployPlan = (review: DeployReview) => Promise<void>;

/** Decides whether to apply a deploy's plan; see `DeployOptions.confirm`. */
export type ConfirmDeployPlan = (plan: DeployPlan) => boolean | Promise<boolean>;

/**
 * The review of a `deploy()` call: a dry run or a plan with nothing to confirm passes; otherwise
 * `confirm` decides, and without it the deploy stops before applying anything.
 * @param confirm - The caller's `confirm` option, or a callback that approves every plan
 * @returns The review
 */
export function confirmationReview(confirm: ConfirmDeployPlan | undefined): ReviewDeployPlan {
  return async ({ plans, dryRun }) => {
    const { plan } = plans;
    if (dryRun || plan.confirmations.length === 0) return;
    if (!confirm) {
      throw CLIError({
        code: "DEPLOY_CONFIRMATION_REQUIRED",
        message: `Applying the plan needs confirmation: ${[
          ...new Set(plan.confirmations.map(({ type }) => type)),
        ].join(", ")}.`,
        suggestion:
          "Pass `confirm`, a callback that receives the plan and returns whether to apply it, such as `confirm: () => true`.",
        context: { confirmations: plan.confirmations },
      });
    }
    if (!(await confirm(plan))) {
      throw CLIError({
        code: "DEPLOY_CANCELLED",
        message: "The deploy was cancelled: `confirm` declined the plan.",
        suggestion: "Approve the plan in `confirm` to apply it.",
      });
    }
  };
}
