import {
  AppWindow,
  Code,
  Database,
  Globe,
  Lock,
  Shield,
  Sparkles,
  TriangleExclamationPoint,
  Users,
  Workflow,
  Zap,
} from "lucide-static";
import type { CardKind } from "./model";
import type { NodeKind } from "@tailor-platform/sdk/cli";

export interface KindStyle {
  /** SVG markup of the kind's icon. */
  icon: string;
  /** CSS custom property holding the kind's colour. */
  colorVar: string;
  label: string;
}

const style = (icon: string, colorVar: string, label: string): KindStyle => ({
  icon: icon.trim(),
  colorVar,
  label,
});

/** Marks a card or row with references that could not be resolved. */
export const FLAG_ICON = TriangleExclamationPoint.trim();

export const KIND_STYLE: Record<CardKind, KindStyle> = {
  staticWebsite: style(Globe, "--kind-static-website", "Static Website"),
  application: style(AppWindow, "--kind-application", "Application"),
  aiGateway: style(Sparkles, "--kind-ai-gateway", "AI Gateway"),
  auth: style(Shield, "--kind-auth", "Auth"),
  idp: style(Users, "--kind-idp", "IdP"),
  resolverNamespace: style(Code, "--kind-resolver", "Resolver"),
  executor: style(Zap, "--kind-executor", "Executor"),
  workflow: style(Workflow, "--kind-workflow", "Workflow"),
  tailordb: style(Database, "--kind-tailordb", "TailorDB"),
  secretVault: style(Lock, "--kind-secret-vault", "Secret Vault"),
};

const CARD_OF: Record<NodeKind, CardKind> = {
  staticWebsite: "staticWebsite",
  application: "application",
  aiGateway: "aiGateway",
  auth: "auth",
  idp: "idp",
  resolverNamespace: "resolverNamespace",
  executor: "executor",
  workflow: "workflow",
  tailordb: "tailordb",
  secretVault: "secretVault",
  tailordbType: "tailordb",
  resolver: "resolverNamespace",
  workflowJob: "workflow",
  secret: "secretVault",
  authHook: "auth",
  oauth2Client: "auth",
  machineUser: "auth",
};

/**
 * The icon and colour for any node kind; a child kind borrows its owning card's.
 * @param kind - Node kind
 * @returns The style of the kind's card
 */
export function styleOf(kind: NodeKind): KindStyle {
  return KIND_STYLE[CARD_OF[kind]];
}
