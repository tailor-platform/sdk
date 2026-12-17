import * as c from "@toiroakr/chisel/full";
import {
  isWorkspaceManaged,
  sdkAppIdLabelKey,
  sdkAppIdLabelValue,
  sdkNameLabelKey,
  type DeployOwner,
} from "./label";

const Facts = c.object({
  owner: c.enum(["workspace", "application"]),
  ownerHasId: c.boolean(),
  labelled: c.boolean(),
  name: c.enum(["absent", "own", "other"]),
  appId: c.enum(["absent", "own", "other"]),
  managed: c.boolean(),
});

const Outcome = c.enum([
  "own",
  "takeoverUpdate",
  "takeoverDelete",
  "conflict",
  "unmanaged",
  "unmanagedByWorkspace",
  "foreignOwnerNoted",
  "untouched",
]);

const is = c.is<c.Infer<typeof Facts>>;

export const classifyOwnership = c.behavior("classify-resource-ownership", {
  input: c.variants("question", { desired: Facts, remaining: Facts }),
  result: Outcome,
  effects: c.variants("type", { none: c.object({}) }),
  ensures: (clause) => [
    clause.never(
      "an application never owns a resource tagged with another app id",
      is({ owner: "application", appId: "other" }),
      "own",
    ),
    clause.never(
      "an application without an id owns nothing that carries an app id",
      is({ owner: "application", ownerHasId: false, appId: c.not("absent") }),
      "own",
    ),
    clause.always("an unlabelled resource is never owned or taken over", (i, a) =>
      c.implies(i.labelled.$eq(false), c.or(a.$eq("unmanaged"), a.$eq("untouched"))),
    ),
    clause.always("only the workspace takes over, and only what an application deployed", (i, a) =>
      c.implies(
        c.or(a.$eq("takeoverUpdate"), a.$eq("takeoverDelete")),
        c.and(
          i.owner.$eq("workspace"),
          i.labelled.$eq(true),
          i.managed.$eq(false),
          c.or(i.name.$ne("absent"), i.appId.$ne("absent")),
        ),
      ),
    ),
    clause.always(
      "a resource is reported as workspace-managed only when it carries the workspace mark",
      (i, a) =>
        c.implies(a.$eq("unmanagedByWorkspace"), c.and(i.labelled.$eq(true), i.managed.$eq(true))),
    ),
    clause.never(
      "a resource carrying the workspace mark is never reported as plain unmanaged",
      is({ labelled: true, managed: true }),
      "unmanaged",
    ),
    clause.never(
      "the workspace deletes an application's resource only when it carries an app id",
      is({ appId: "absent" }),
      "takeoverDelete",
    ),
  ],
});

export const classifyOwnershipImplementation = c.implement(classifyOwnership, {
  cases: {
    desired: c.model("desired", () => ({
      result: c.cond(
        [
          [is({ labelled: false }), "unmanaged"],
          [is({ owner: "workspace", managed: true }), "own"],
          [is({ owner: "workspace", name: c.not("absent") }), "takeoverUpdate"],
          [is({ owner: "workspace", appId: c.not("absent") }), "takeoverUpdate"],
          [is({ owner: "workspace" }), "unmanaged"],
          [is({ appId: "own", ownerHasId: true }), "own"],
          [is({ appId: "absent", name: "own" }), "own"],
          [is({ name: c.not("absent") }), "conflict"],
          [is({ managed: true }), "unmanagedByWorkspace"],
        ],
        "unmanaged",
      ),
      effects: [],
    })),
    remaining: c.model("remaining", () => ({
      result: c.cond(
        [
          [is({ labelled: false }), "untouched"],
          [is({ owner: "workspace", managed: true }), "own"],
          [is({ owner: "workspace", appId: c.not("absent") }), "takeoverDelete"],
          [is({ owner: "workspace" }), "untouched"],
          [is({ appId: "own", ownerHasId: true }), "own"],
          [is({ appId: "absent", name: "own" }), "own"],
          [is({ name: c.not("absent") }), "foreignOwnerNoted"],
        ],
        "untouched",
      ),
      effects: [],
    })),
  },
  controls: {},
});

type OwnershipQuestion = "desired" | "remaining";
type OwnershipOutcome = c.Infer<typeof Outcome>;

interface ClassifyExistingParams {
  question: OwnershipQuestion;
  labels: Record<string, string> | undefined;
  owner: DeployOwner;
}

/**
 * Classify an existing resource against the deploy's owner with the checked model.
 * @param params - What to classify
 * @param params.question - "desired" when the config has the resource, "remaining" when only the remote does
 * @param params.labels - Labels of the existing resource
 * @param params.owner - Owner of the resources the deploy manages
 * @returns What the deploy does with the resource
 */
export function classifyExisting(params: ClassifyExistingParams): OwnershipOutcome {
  const { question, labels, owner } = params;
  const application = owner.kind === "application" ? owner : undefined;
  const nameLabel = labels?.[sdkNameLabelKey];
  const appIdLabel = labels?.[sdkAppIdLabelKey];
  return c.performSync(classifyOwnershipImplementation, {
    question,
    owner: owner.kind,
    ownerHasId: application?.id !== undefined,
    labelled: labels !== undefined,
    name: !nameLabel ? "absent" : nameLabel === application?.name ? "own" : "other",
    appId: !appIdLabel
      ? "absent"
      : application?.id !== undefined && appIdLabel === sdkAppIdLabelValue(application.id)
        ? "own"
        : "other",
    managed: isWorkspaceManaged(labels),
  }).result;
}

type OwnsOrTakesOverParams = Pick<ClassifyExistingParams, "labels" | "owner">;

/**
 * Determine whether the deploy manages a resource, or, for the workspace, takes it over from the
 * application config that deployed it.
 * @param params - Labels currently stored on the remote resource and the owner of the deploy
 * @returns True when the deploy plans the resource's contents
 */
export function ownsOrTakesOver(params: OwnsOrTakesOverParams): boolean {
  const outcome = classifyExisting({ ...params, question: "desired" });
  return outcome === "own" || outcome === "takeoverUpdate";
}
