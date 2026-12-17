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

type FactsTerm = c.TermOf<c.Infer<typeof Facts>>;

export const classifyOwnership = c.behavior("classify-resource-ownership", {
  input: c.variants("question", { desired: Facts, remaining: Facts }),
  result: Outcome,
  effects: c.variants("type", { none: c.object({}) }),
  ensures: (clause) => [
    clause.always("an application never owns a resource tagged with another app id", (i, a) =>
      c.implies(c.and(i.owner.$eq("application"), i.appId.$eq("other")), a.$ne("own")),
    ),
    clause.always("an application without an id owns nothing that carries an app id", (i, a) =>
      c.implies(
        c.and(i.owner.$eq("application"), i.ownerHasId.$eq(false), i.appId.$ne("absent")),
        a.$ne("own"),
      ),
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
    clause.always(
      "a resource carrying the workspace mark is never reported as plain unmanaged",
      (i, a) => c.implies(c.and(i.labelled.$eq(true), i.managed.$eq(true)), a.$ne("unmanaged")),
    ),
    clause.always(
      "the workspace deletes an application's resource only when it carries an app id",
      (i, a) => c.implies(a.$eq("takeoverDelete"), i.appId.$ne("absent")),
    ),
  ],
});

const carriesOwner = (i: FactsTerm) => c.or(i.name.$ne("absent"), i.appId.$ne("absent"));

const ownedByApplication = (i: FactsTerm) =>
  c.or(
    c.and(i.appId.$ne("absent"), i.ownerHasId.$eq(true), i.appId.$eq("own")),
    c.and(i.appId.$eq("absent"), i.name.$eq("own")),
  );

export const classifyOwnershipImplementation = c.implement(classifyOwnership, {
  cases: {
    desired: c.model("desired", (i) => ({
      result: c.cond(
        [
          [i.labelled.$eq(false), "unmanaged"],
          [c.and(i.owner.$eq("workspace"), i.managed.$eq(true)), "own"],
          [c.and(i.owner.$eq("workspace"), carriesOwner(i)), "takeoverUpdate"],
          [i.owner.$eq("workspace"), "unmanaged"],
          [ownedByApplication(i), "own"],
          [i.name.$ne("absent"), "conflict"],
          [i.managed.$eq(true), "unmanagedByWorkspace"],
        ],
        "unmanaged",
      ),
      effects: [],
    })),
    remaining: c.model("remaining", (i) => ({
      result: c.cond(
        [
          [i.labelled.$eq(false), "untouched"],
          [c.and(i.owner.$eq("workspace"), i.managed.$eq(true)), "own"],
          [c.and(i.owner.$eq("workspace"), i.appId.$ne("absent")), "takeoverDelete"],
          [i.owner.$eq("workspace"), "untouched"],
          [ownedByApplication(i), "own"],
          [i.name.$ne("absent"), "foreignOwnerNoted"],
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
