import { arg } from "@politty/zod";
import { z } from "zod";

export const idpClientArgs = {
  name: arg(z.string(), {
    positional: true,
    description:
      "IdP client name, or `<idp>/<name>` to name its IdP service too. Without a config file, `<idp>/<name>` is required.",
  }),
  "vault-name": arg(z.string().optional(), {
    description:
      "Vault to write the secret to, when no Auth service's built-in IdP reads it for this client. Must be the vault `tailor deploy` creates for the client.",
  }),
};
