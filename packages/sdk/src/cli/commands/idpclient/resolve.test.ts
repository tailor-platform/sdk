import { describe, expect, test } from "vitest";
import { resolveIdPClient } from "./resolve";

describe("resolveIdPClient", () => {
  test("assigns a bare name to the only IdP service", () => {
    expect(
      resolveIdPClient({ value: "web", services: [{ name: "my-idp", clients: undefined }] }),
    ).toEqual({ namespaceName: "my-idp", name: "web" });
  });

  test("assigns a bare name to the one IdP service of several that defines it", () => {
    expect(
      resolveIdPClient({
        value: "web",
        services: [
          { name: "idp-a", clients: ["admin"] },
          { name: "idp-b", clients: ["web"] },
        ],
      }),
    ).toEqual({ namespaceName: "idp-b", name: "web" });
  });

  test("rejects a name several IdP services define", () => {
    expect(() =>
      resolveIdPClient({
        value: "web",
        services: [
          { name: "idp-a", clients: ["web"] },
          { name: "idp-b", clients: ["web"] },
        ],
      }),
    ).toThrow(expect.objectContaining({ code: "IDP_CLIENT_AMBIGUOUS" }));
  });

  test("rejects a name no IdP service defines", () => {
    expect(() =>
      resolveIdPClient({
        value: "web",
        services: [
          { name: "idp-a", clients: ["admin"] },
          { name: "idp-b", clients: undefined },
        ],
      }),
    ).toThrow(expect.objectContaining({ code: "IDP_CLIENT_NOT_FOUND" }));
  });

  test("rejects a config without IdP services", () => {
    expect(() => resolveIdPClient({ value: "web", services: [] })).toThrow(
      expect.objectContaining({ code: "IDP_CONFIG_REQUIRED" }),
    );
  });
});
