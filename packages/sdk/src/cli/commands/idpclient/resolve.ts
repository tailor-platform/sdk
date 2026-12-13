import { loadConfigForBareName } from "#/cli/config/bare-name-config";
import { idpConfigList } from "#/cli/config/idp-config";
import { CLIError } from "#/cli/errors/errors";
import type { LoadedConfigFile } from "#/cli/config/config-loader";

/** An IdP client with the IdP service it belongs to. */
export interface IdPClientRef {
  namespaceName: string;
  name: string;
}

/** An IdP service with the clients it defines; `undefined` when they are not known. */
interface IdPClientService {
  name: string;
  clients: ReadonlyArray<string> | undefined;
}

/**
 * IdP services of a config file with the clients each defines; an external IdP service's clients
 * are not known.
 * @param loaded - Loaded config file
 * @returns IdP services in declaration order
 */
function idpClientServices(loaded: LoadedConfigFile): IdPClientService[] {
  const idps =
    loaded.kind === "workspace"
      ? Object.entries(loaded.workspace.idp).map(([name, idp]) => ({ ...idp, name }))
      : idpConfigList(loaded.config.idp);
  return idps.map((idp) => ({
    name: idp.name,
    clients: "clients" in idp ? idp.clients : undefined,
  }));
}

function parseIdPClientRef(value: string): { namespaceName?: string; name: string } {
  const parts = value.split("/");
  const [first, second] = parts;
  if (parts.length === 1 && first) return { name: first };
  if (parts.length === 2 && first && second) return { namespaceName: first, name: second };
  throw CLIError({
    code: "IDP_CLIENT_INVALID",
    message: `IdP client "${value}" is neither a name nor <idp>/<name>.`,
    suggestion: "Pass the IdP client's name, or its IdP service and name as <idp>/<name>.",
    context: { idpClient: value },
  });
}

export interface ResolveIdPClientParams {
  /** IdP client value: `<name>` or `<idp>/<name>`. */
  value: string;
  /** IdP services to look in. */
  services: ReadonlyArray<IdPClientService>;
}

/**
 * Resolve the IdP service of an unqualified IdP client name. With one IdP service, the name belongs
 * to that one; with several, to the one that defines it.
 * @param params - IdP client name and the IdP services to look in
 * @returns IdP service and client name
 */
export function resolveIdPClient(params: ResolveIdPClientParams): IdPClientRef {
  const { value, services } = params;
  const serviceNames = services.map((service) => service.name);
  const [only, ...others] = services;
  if (!only) {
    throw CLIError({
      code: "IDP_CONFIG_REQUIRED",
      message: "No IdP service configured.",
      suggestion: "Pass the name as <idp>/<name>, or add an IdP service to the config file.",
    });
  }
  if (others.length === 0) return { namespaceName: only.name, name: value };
  const defining = services.filter((service) => service.clients?.includes(value));
  const [found, ...alsoDefining] = defining;
  if (!found) {
    throw CLIError({
      code: "IDP_CLIENT_NOT_FOUND",
      message: `None of the IdP services ${serviceNames.join(", ")} defines a client "${value}".`,
      suggestion: "Pass the name as <idp>/<name>.",
      context: { idpClient: value, idpNamespaces: serviceNames },
    });
  }
  if (alsoDefining.length > 0) {
    throw CLIError({
      code: "IDP_CLIENT_AMBIGUOUS",
      message: `IdP client "${value}" is defined in several IdP services: ${defining.map((service) => service.name).join(", ")}.`,
      suggestion: `Name the IdP service as <idp>/<name>, for example ${found.name}/${value}.`,
      context: { idpClient: value, idpNamespaces: defining.map((service) => service.name) },
    });
  }
  return { namespaceName: found.name, name: value };
}

/**
 * Resolve an IdP client given as `<idp>/<name>`, which needs no config file, or as `<name>`, whose
 * IdP service the config file names.
 * @param value - IdP client value
 * @param configPath - Path given with `--config`
 * @returns IdP service and client name
 */
export async function resolveIdPClientTarget(
  value: string,
  configPath: string | undefined,
): Promise<IdPClientRef> {
  const ref = parseIdPClientRef(value);
  if (ref.namespaceName !== undefined) return { namespaceName: ref.namespaceName, name: ref.name };
  const loaded = await loadConfigForBareName({ configPath, value, qualifiedForm: "<idp>/<name>" });
  return resolveIdPClient({ value: ref.name, services: idpClientServices(loaded) });
}
