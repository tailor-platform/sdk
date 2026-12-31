---
paths:
  - "packages/sdk/src/cli/deploy/apply-phases.ts"
  - "packages/sdk/src/cli/deploy/apply-phases.test.ts"
  - "packages/sdk/src/cli/deploy/managed-resource-type.ts"
  - "packages/sdk/src/cli/deploy/test-helpers/plan-results.ts"
  - "packages/sdk/src/cli/commands/remove.ts"
  - "packages/sdk/src/cli/commands/remove.test.ts"
  - "packages/sdk/src/cli/deploy/deploy.ts"
  - "packages/sdk/src/cli/deploy/deploy.test.ts"
  - "packages/sdk/src/cli/deploy/plan-report.ts"
  - "packages/sdk/src/cli/deploy/validate-plan.ts"
  - "packages/sdk/src/cli/deploy/validate-plan.test.ts"
  - "packages/sdk/src/cli/deploy/managed-resources.ts"
  - "packages/sdk/src/cli/deploy/managed-resources.test.ts"
  - "packages/sdk/src/cli/deploy/resources-in-use.ts"
  - "packages/sdk/src/cli/deploy/label-refresh.test.ts"
  - "packages/sdk/src/cli/deploy/drift-check-coverage.test.ts"
---

# Adding a Deploy-Managed Resource Type

`PlannedDeployment` (`cli/deploy/apply-phases.ts`) names the plan kinds `deploy`
manages, and `ManagedResourceType` (`cli/deploy/managed-resource-type.ts`) names the
resource types their change sets hold. A new change set or plan kind needs an entry in each
consumer below; the guard named with it fails while one is missing.

## Per resource type

- `managed-resource-type.ts` — add the id to `ManagedResourceType` and its label to
  `MANAGED_RESOURCE_LABELS`, which messages and prompts use (guard: `satisfies Record`).
  `deploy --dry-run --json` reports the id, so keep existing ids. Keep the module import-free:
  planners and `confirm.ts` cannot import `managed-resources.ts` without an import cycle.
- `managed-resources.ts`'s `MANAGED_RESOURCES` — map the type to its change set, and an item in a
  service namespace to that namespace and its owner type. Read the namespace from the items' own
  fields, so a renamed request field fails to compile. Guard: `managed-resources.test.ts` fails for
  a change set or `*Deletes` list that is not exactly one entry's. The entry also states each
  decision below (guard: required fields under `satisfies Record`); the key order is the order
  confirmations and duplicate-name errors list the types in, with duplicate BigQuery datasets after
  them.
  - `trnPath` — the part of the Platform's TRN after the workspace ID, by which
    `protected-resources.ts` finds the resources that the `sdk-keep` label protects; `false` when
    the Platform gives the type no TRN. Take the path from the Platform, not from the type's id, and
    add it to `managed-resources.test.ts`: no guard compares it with the Platform, and with a wrong
    one deploy would delete a protected resource. Give `deletesWith` too when deleting an item
    deletes a resource outside its own path. List the TRN in the table under **Resources Managed
    Outside the Config** in `packages/sdk/docs/cli/application.template.md` (guard:
    `managed-resources.test.ts`).
  - `globalNames` — the names each config defines when the type's name is workspace-global (its
    TRN carries no namespace or application), so two configs cannot define one name. Give the
    type an entry in `deploy.ts`'s `FORCE_APPLY_SERVICE_KINDS` too (guard: `satisfies Record` over
    `GloballyNamedResourceType`): for a top-level service, the TRN kind `shouldForceApplyAll` looks
    its names up under, so that a service another SDK version applied makes every planner that
    reads `forceApplyAll` re-apply; otherwise `false`, as for `application`, which it looks up
    separately (only apps with subgraphs).
  - `confirms` — `"delete"` when deleting an item needs confirmation, `"deleteWithOpenExecutions"`
    when it does only while the item has open executions or an unknown number of them (only
    workflow deletes are counted), or a `replace` note when replacing one does too; list the type
    under **Confirmation** in `packages/sdk/docs/cli/application.template.md`.
  - `claimedAcrossConfigs` — `false` when another config planning the same item must not keep this
    config from deleting it.
  - `inUseChecked` — `true` when other resources reference the type, so deleting it while
    referenced fails; give it a label in `resources-in-use.ts`'s `CHECKED_RESOURCES` (guard: its
    `Record` over the checked types).
- `test-helpers/plan-results.ts`'s `emptyPlanResults` — add the new plan result. `deploy.test.ts`
  puts a create, an update, and a delete into each change set and a delete into each `*Deletes`
  list, and checks the plan report; `remove.test.ts` checks that `remove` lists each delete. Name a
  delete list outside a change set `*Deletes`, and add a list removal never plans to
  `DELETE_LISTS_REMOVAL_NEVER_PLANS` in `remove.test.ts`.
- `plan-report.ts` — add the change set to a grouped section of `buildPlanReport` or to
  `plainChangeSetsOf`.
- `remove.ts` — add the type to `REMOVAL_LISTING_ORDER`.
- `validate-plan.ts`'s `REQUEST_CHECKS` — check the request that each item of the type's
  `creates`, `updates`, and `replaces` sends against its proto schema, and give a list whose items
  send none an empty array (guard: `satisfies`, which requires each list the change set can hold).
  Check `unchanged` items only when deploy sends them again. `validate-plan.test.ts` plans an item
  whose workspace ID is not a UUID into each list with checks and expects a violation.
- `label-refresh.test.ts`'s `CASES` — when the type's planner reads its SDK labels, attach a
  refresh to its unchanged items (`labeledResourceChecks` or `labelRefreshOf`) and write it in its
  create-update apply with `writeLabelRefreshes`; add its case, or the reason it has none (guard:
  `satisfies Record`). The cases check only the apply, so also plan an owned unchanged resource
  with stale SDK labels in the planner's tests and expect its `labelRefresh`.
- `drift-check-coverage.test.ts`'s `COVERAGE` — name the config whose redeploy checks the type
  for planned changes: `example/` (the Workspace Deploy Test) or the fixture of
  `e2e/redeploy-drift.test.ts`, with a predicate the loaded config must meet, or the reason
  neither can create it (guard: `satisfies Record`). Configure the type there when neither does.

## Per plan kind

- `apply-phases.ts` — apply the plan in a create-update phase, add its delete to `PLAN_DELETES`,
  and list the kind in a `DELETION_WINDOWS` window after every kind whose resources can use it;
  deploy and remove both delete in that order. Put a delete that must finish before the kind's
  own, such as of the resources inside a service, in `SUBGRAPH_RESOURCE_DELETES` when deploy
  runs it too (in `apply.deleteSubgraphResources`, before the application update), or in
  `REMOVAL_PRE_DELETES` when only remove runs it because deploy deletes those resources in an
  earlier phase. Guards: `PLAN_DELETES`'s `Record<keyof PlanResults, PlanDelete>` type,
  `apply-phases.test.ts`'s `PLAN_MARKERS` (`satisfies Record<keyof PlanResults, string>`), and the
  full call orders in `apply-phases.test.ts` and `remove.test.ts`, which also fail on a kind
  listed twice.
- `remove.ts` — add the plan to `plans` (`satisfies PlanResults`); `applyRemovalPlans` deletes it.
  Guard: `remove.test.ts`'s `APPLY_BY_PLAN`.
- `apply-phases.ts`'s `REUSABLE_PLAN_KINDS` — add the kind when its plan embeds neither `env` nor
  this run's bundle content, and give its planner call in `deploy.ts`'s `planDeploymentTarget` a
  `skip?.has("<kind>") && previous` branch that returns `previous.<kind>`, so the conditional
  rebuild reuses the plan instead of re-planning it. No guard: a listed kind without the branch is
  re-planned.
- The plan result carries `conflicts`, `unmanaged`, `takeovers`, `kept`, and `resourceOwners`;
  `collectOwnerConflicts`, `collectUnmanagedResources`, `collectTakeovers`, and
  `collectResourceOwners` (`managed-resources.ts`) and `keepProtectedResources`
  (`protected-resources.ts`) read every plan through `Object.values`. A plan that merges the results
  of several trackers carries each of these fields over.
- `keepProtectedResources` removes protected resources from the planned deletes in place, after
  `dropCrossDeploymentManagedDeletes` and `scheduleRenamedAppDeletes`, and stops the run when a config
  declares one. Record every existing resource the config declares in the change set, an unchanged one
  under `unchanged` with its namespace, or the run does not stop for it; leave out only one the run
  never writes, such as an existing create-only secret (guard for the namespace: the types of
  `MANAGED_RESOURCES` and `diffKeyed`). What a planner derives from `deletes` before that step misses
  the resources kept there; read `PlannedDeployment.kept` for them.
