import type { AppGraph, GraphNode } from "@tailor-platform/sdk/cli";

interface CatalogJob {
  name: string;
  /** Relative to the directory of the config file */
  file: string;
  /** Jobs its code starts */
  starts: string[];
}

export interface CatalogWorkflow {
  name: string;
  mainJob: string;
  /** The main job first, then the jobs it reaches, nearest first */
  jobs: CatalogJob[];
}

/**
 * List the workflows of an application with the jobs each one reaches from its main job.
 * @param graph - Application graph
 * @returns Workflows by name
 */
export function buildCatalog(graph: AppGraph): CatalogWorkflow[] {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const jobNode = (id: string): GraphNode | undefined => {
    const node = nodes.get(id);
    return node?.kind === "workflowJob" && node.source ? node : undefined;
  };
  const started = new Map<string, GraphNode[]>();
  for (const edge of graph.edges) {
    const target = edge.relation === "start" ? jobNode(edge.to) : undefined;
    if (target) started.set(edge.from, [...(started.get(edge.from) ?? []), target]);
  }

  return graph.nodes
    .filter((node) => node.kind === "workflow")
    .flatMap((workflow) => {
      const mainJob = jobNode(String(workflow.attrs?.mainJob));
      if (!mainJob) return [];
      const reached = new Map([[mainJob.id, mainJob]]);
      for (const job of reached.values()) {
        for (const next of started.get(job.id) ?? []) reached.set(next.id, next);
      }
      const jobs = [...reached.values()].map((job) => ({
        name: job.name,
        file: job.source!.file,
        starts: (started.get(job.id) ?? []).map((next) => next.name),
      }));
      return [{ name: workflow.name, mainJob: mainJob.name, jobs }];
    })
    .toSorted((a, b) => a.name.localeCompare(b.name));
}
