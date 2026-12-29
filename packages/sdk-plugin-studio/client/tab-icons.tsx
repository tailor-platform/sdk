import {
  ArrowLeftRight,
  Database,
  Network,
  Puzzle,
  SquareTerminal,
  Sprout,
  Workflow,
} from "lucide-react";
import type { ReactNode } from "react";

const ICONS: Record<string, typeof Database> = {
  "tailordb-erd": Database,
  architecture: Network,
  "data-flow": ArrowLeftRight,
  seed: Sprout,
  "function-run": SquareTerminal,
  workflow: Workflow,
};

export function tabIcon(id: string, title: string): ReactNode {
  const Icon = ICONS[id] ?? Puzzle;
  return <Icon size={18} role="img" aria-label={title} />;
}
