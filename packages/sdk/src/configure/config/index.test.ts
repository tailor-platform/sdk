import { assertType, describe, test } from "vitest";
import { defineAuth } from "#/configure/services/auth/index";
import { defineIdp } from "#/configure/services/idp/index";
import { db } from "#/configure/services/tailordb/schema";
import { defineConfig } from "./index";
import type { AppConfig } from "./types";

describe("defineConfig", () => {
  test("rejects configuration with unknown properties", () => {
    assertType(
      defineConfig({
        name: "my-app",
        // @ts-expect-error - unknownProperty is not a valid AppConfig property
        unknownProperty: "value",
      }),
    );
  });

  test("accepts metadata as a record of string labels", () => {
    assertType(
      defineConfig({
        name: "my-app",
        metadata: { "erp-kit-version": "v1-2-3" },
      }),
    );
    assertType(
      defineConfig({
        name: "my-app",
        // @ts-expect-error - metadata values must be strings
        metadata: { count: 1 },
      }),
    );
  });

  test("accepts an Auth whose user table has a required UUID field, with or without tenantIdField", () => {
    const user = db.table("User", { email: db.string().unique(), tenantId: db.uuid() });
    const withoutField = defineAuth("my-auth", {
      userProfile: { type: user, usernameField: "email" },
    });
    const withField = defineAuth("my-auth", {
      userProfile: { type: user, usernameField: "email", tenantIdField: "tenantId" },
    });

    assertType(defineConfig({ name: "my-app", auth: withoutField }));
    assertType(defineConfig({ name: "my-app", auth: withField }));
  });

  test("accepts idp as a single IdP or as an array", () => {
    const idp = defineIdp("my-idp", { clients: ["my-client"] });
    assertType(defineConfig({ name: "my-app", idp }));
    // oxlint-disable-next-line typescript/no-deprecated -- Verify the deprecated array form still works until it is removed.
    assertType(defineConfig({ name: "my-app", idp: [idp] }));
    assertType(defineConfig({ name: "my-app", idp: { name: "shared-idp", external: true } }));
    assertType(
      defineConfig({
        name: "my-app",
        // @ts-expect-error - idp must be an IdP or an array of IdPs, not a name
        idp: "my-idp",
      }),
    );
  });

  test("accepts a config typed as AppConfig and an idp that is optional or either form", () => {
    const idp = defineIdp("my-idp", { clients: ["my-client"] });
    const typed: AppConfig = { name: "my-app" };
    const enabled = Math.random() > 0.5;
    assertType(defineConfig(typed));
    assertType(defineConfig({ name: "my-app", idp: enabled ? idp : undefined }));
    assertType(defineConfig({ name: "my-app", idp: enabled ? [idp] : undefined }));
    assertType(
      defineConfig({
        name: "my-app",
        idp: enabled ? [idp] : idp,
        // @ts-expect-error - unknownProperty is not a valid AppConfig property
        unknownProperty: "value",
      }),
    );
  });

  test("accepts logLevel from an environment variable fallback", () => {
    assertType(
      defineConfig({
        name: "my-app",
        logLevel: process.env.TAILOR_APP_LOG_LEVEL ?? "DEBUG",
      }),
    );
  });
});
