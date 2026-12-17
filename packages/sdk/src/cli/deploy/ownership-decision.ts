import * as c from "@toiroakr/chisel/full";
import {
  isWorkspaceManaged,
  sdkAppIdLabelKey,
  sdkAppIdLabelValue,
  sdkNameLabelKey,
  type DeployOwner,
} from "./label";

const Facts = c.object({
  question: c.enum(["desired", "remaining"]),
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
  input: Facts,
  result: Outcome,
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
    clause.never(
      "an unlabelled resource is never owned or taken over",
      is({ labelled: false }),
      c.oneOf([
        "own",
        "takeoverUpdate",
        "takeoverDelete",
        "conflict",
        "unmanagedByWorkspace",
        "foreignOwnerNoted",
      ]),
    ),
    clause.only(
      "only the workspace takes over, and only what an application deployed",
      c.oneOf(["takeoverUpdate", "takeoverDelete"]),
      is([
        { owner: "workspace", labelled: true, managed: false, name: c.not("absent") },
        { owner: "workspace", labelled: true, managed: false, appId: c.not("absent") },
      ]),
    ),
    clause.only(
      "a resource is reported as workspace-managed only when it carries the workspace mark",
      "unmanagedByWorkspace",
      is({ labelled: true, managed: true }),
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
  model: () =>
    c.cond(
      [
        [is({ question: "desired", labelled: false }), "unmanaged"],
        [is({ question: "remaining", labelled: false }), "untouched"],
        [is({ owner: "workspace", managed: true }), "own"],
        [
          is([
            { question: "desired", owner: "workspace", name: c.not("absent") },
            { question: "desired", owner: "workspace", appId: c.not("absent") },
          ]),
          "takeoverUpdate",
        ],
        [
          is({ question: "remaining", owner: "workspace", appId: c.not("absent") }),
          "takeoverDelete",
        ],
        [is({ question: "desired", owner: "workspace" }), "unmanaged"],
        [is({ question: "remaining", owner: "workspace" }), "untouched"],
        [is({ appId: "own", ownerHasId: true }), "own"],
        [is({ appId: "absent", name: "own" }), "own"],
        [is({ question: "desired", name: c.not("absent") }), "conflict"],
        [is({ question: "remaining", name: c.not("absent") }), "foreignOwnerNoted"],
        [is({ question: "desired", managed: true }), "unmanagedByWorkspace"],
        [is({ question: "desired" }), "unmanaged"],
      ],
      "untouched",
    ),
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
  });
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
