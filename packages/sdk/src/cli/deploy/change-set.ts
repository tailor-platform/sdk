import { styles, symbols } from "#/cli/ui/logger";
import type { UnchangedAnnotation } from "./label";

export interface HasName {
  name: string;
  /**
   * Optional pre-formatted lines rendered indented beneath the item by
   * `ChangeSet.lines()` (e.g. per-sub-resource diffs embedded in a single
   * resource).
   */
  details?: readonly string[] | undefined;
}

/** Marks an update that differs from the config in nothing, or only in what maintenance mode overrides. */
export type UpdateAnnotation = {
  /**
   * The current SDK found the config unchanged, and the application's resources were last applied
   * by a different SDK version.
   */
  forcedBySdkVersion?: true | undefined;
  /**
   * The table differs from the config only in the settings that maintenance mode overrides, and an
   * earlier deploy may have left its namespace in maintenance mode.
   *
   * **Beta:** This API may change in future releases.
   */
  leavesMaintenanceMode?: true | undefined;
};

const FORCED_BY_SDK_VERSION = "forced by SDK version";
const LEAVES_MAINTENANCE_MODE = "leaves maintenance mode";

/**
 * Render the plan-line suffix that says why an update is planned.
 * @param item - Plan item that may carry the annotation
 * @returns Suffix to append to the item's line, or an empty string
 */
export function updateAnnotationSuffix(item: UpdateAnnotation): string {
  if (item.forcedBySdkVersion) return ` ${styles.dim(`[${FORCED_BY_SDK_VERSION}]`)}`;
  if (item.leavesMaintenanceMode) return ` ${styles.dim(`[${LEAVES_MAINTENANCE_MODE}]`)}`;
  return "";
}

/** An unchanged resource that lives in a service namespace. */
export type UnchangedInNamespace = HasName & { request: { namespaceName: string } };

export type ChangeSet<
  C extends HasName,
  U extends HasName,
  D extends HasName,
  R extends HasName = never,
  Un extends HasName = HasName,
> = {
  readonly title: string;
  readonly creates: C[];
  readonly updates: Array<U & UpdateAnnotation>;
  readonly deletes: D[];
  readonly replaces: R[];
  readonly unchanged: Array<Un & UnchangedAnnotation>;
  isEmpty: () => boolean;
  lines: () => string[];
};

export interface PlanSummary {
  create: number;
  update: number;
  delete: number;
  replace: number;
  /** Updates, also counted in `update`, that are forced by the SDK version. */
  forcedBySdkVersion: number;
  /**
   * Resources left as they are whose labels are rewritten, apart from TailorDB tables and
   * resolvers; not counted in `update`.
   */
  labelRefreshes: number;
}

/**
 * Create a new ChangeSet for tracking resource changes.
 * @param title - Title for the change set
 * @returns Empty ChangeSet instance with isEmpty() and lines() methods
 */
export function createChangeSet<
  C extends HasName,
  U extends HasName,
  D extends HasName,
  R extends HasName = never,
  Un extends HasName = HasName,
>(title: string): ChangeSet<C, U, D, R, Un> {
  const creates: C[] = [];
  const updates: Array<U & UpdateAnnotation> = [];
  const deletes: D[] = [];
  const replaces: R[] = [];
  const unchanged: Array<Un & UnchangedAnnotation> = [];

  const isEmpty = (): boolean =>
    creates.length === 0 && updates.length === 0 && deletes.length === 0 && replaces.length === 0;

  return {
    title,
    creates,
    updates,
    deletes,
    replaces,
    unchanged,
    isEmpty,
    lines: () => {
      if (isEmpty()) return [];
      const itemLines = (symbol: string) => (item: HasName & UpdateAnnotation) => [
        `  ${symbol} ${item.name}${updateAnnotationSuffix(item)}`,
        ...(item.details ?? []).map((d) => `    ${d}`),
      ];
      return [
        styles.bold(`${title}:`),
        ...creates.flatMap(itemLines(symbols.create)),
        ...deletes.flatMap(itemLines(symbols.delete)),
        ...updates.flatMap(itemLines(symbols.update)),
        ...replaces.flatMap(itemLines(symbols.replace)),
      ];
    },
  };
}

/**
 * Summarize resource counts across multiple change sets.
 * @param changeSets - Change sets to aggregate
 * @returns Aggregated plan counts by action
 */
export function summarizeChangeSets(
  changeSets: Array<
    Pick<
      ChangeSet<HasName, HasName, HasName, HasName>,
      "creates" | "updates" | "deletes" | "replaces"
    >
  >,
): PlanSummary {
  const summary: PlanSummary = {
    create: 0,
    update: 0,
    delete: 0,
    replace: 0,
    forcedBySdkVersion: 0,
    labelRefreshes: 0,
  };

  for (const changeSet of changeSets) {
    summary.create += changeSet.creates.length;
    summary.update += changeSet.updates.length;
    summary.delete += changeSet.deletes.length;
    summary.replace += changeSet.replaces.length;
    summary.forcedBySdkVersion += changeSet.updates.filter(
      (item) => item.forcedBySdkVersion,
    ).length;
  }

  return summary;
}

/**
 * Format an aggregated plan summary for CLI output.
 * @param summary - Aggregated plan counts
 * @returns Human-readable plan summary line
 */
export function formatPlanSummary(summary: PlanSummary): string {
  const parts = [
    `${summary.create} to create`,
    summary.forcedBySdkVersion > 0
      ? `${summary.update} to update (${summary.forcedBySdkVersion} ${FORCED_BY_SDK_VERSION})`
      : `${summary.update} to update`,
    `${summary.delete} to delete`,
  ];

  if (summary.replace > 0) {
    parts.push(`${summary.replace} to replace`);
  }

  if (summary.labelRefreshes > 0) {
    parts.push(`${summary.labelRefreshes} to refresh labels`);
  }

  return `Plan: ${parts.join(", ")}`;
}
