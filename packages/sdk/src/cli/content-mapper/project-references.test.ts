import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { join } from "pathe";
import { expect, test } from "vitest";
import { linkSdk } from "#/cli/test-helpers/consumer-project";

const compiler = fileURLToPath(new URL("./bin/tsrs", import.meta.resolve("tsrs/package.json")));

function writeProject(root: string, name: "orders" | "shop", source: string) {
  const dir = join(root, name);
  const publishing = name === "orders";
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        composite: true,
        strict: true,
        module: "NodeNext",
        rootDir: "src",
        outDir: "dist",
        skipLibCheck: true,
        types: [],
      },
      include: ["src"],
      contentMappers: [
        {
          package: "@tailor-platform/sdk",
          extensions: [".tailor"],
          options: publishing ? { exportName: "Orders" } : undefined,
        },
      ],
      references: publishing ? [] : [{ path: "../orders" }],
    }),
  );
  writeFileSync(
    join(dir, "tailor.config.ts"),
    `
    import { defineConfig, definePlugins } from "@tailor-platform/sdk";
    import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";
    export const plugins = definePlugins(kyselyTypePlugin({ contentMapper: true }));
    export default defineConfig({
      name: "${name}",
      env: { shared: ${publishing ? '"example"' : 1} },
      db: { main: { files: ["src/table.ts"] } },
    });
  `,
  );
  writeFileSync(
    join(dir, "src/table.ts"),
    `
    import { db, unsafeAllowAllTypePermission, unsafeAllowAllGqlPermission } from "@tailor-platform/sdk";
    export const sample = db.table("Sample", { tag: db.enum(["${name}"]) })
      .permission(unsafeAllowAllTypePermission)
      .gqlPermission(unsafeAllowAllGqlPermission);
  `,
  );
  writeFileSync(join(dir, "src/index.ts"), source);
}

test(
  "keeps Env and getDB bound to their declaring project across a declaration boundary",
  { timeout: 60_000 },
  () => {
    using project = tempDir("sdk-mapper-references-");
    const { dir } = project;
    linkSdk(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
    writeProject(
      dir,
      "orders",
      `
    import type { Env, GetDB, Scoped } from "@tailor-platform/sdk/content-mapper";
    import { getDB as local, createScopedGetDB } from "@tailor-platform/sdk/plugin/kysely-type/db";
    // @ts-expect-error project names are checked at the source
    type Typo = Env<"Order">;
    export type AppEnv = Env<"Orders">;
    export type Shared = Env<"Orders">["shared"];
    export const getDB: GetDB<"Orders"> = local;
    export const scoped: Scoped<"Orders", "main"> = createScopedGetDB<"main">();
  `,
    );
    writeProject(
      dir,
      "shop",
      `
    import type { Env } from "@tailor-platform/sdk";
    import { getDB as local } from "@tailor-platform/sdk/plugin/kysely-type/db";
    import { type AppEnv, getDB, scoped } from "../../orders/src/index.js";
    const own: Env["shared"] = 1;
    const remote: AppEnv["shared"] = "ok";
    // @ts-expect-error Env<"Orders"> must reject the local number even with skipLibCheck
    const wrong: AppEnv["shared"] = 1;
    local("main").selectFrom("Sample").where("tag", "=", "shop");
    getDB("main").selectFrom("Sample").where("tag", "=", "orders");
    // @ts-expect-error Orders does not accept the local enum value
    getDB("main").selectFrom("Sample").where("tag", "=", "shop");
    // @ts-expect-error the local DB does not accept the remote enum value
    local("main").selectFrom("Sample").where("tag", "=", "orders");
    // @ts-expect-error the scope survives declaration emit
    scoped("other");
    // @ts-expect-error project types are never added to the SDK root
    import type { Orders } from "@tailor-platform/sdk";
  `,
    );
    const check = (...args: string[]) => {
      const result = spawnSync(process.execPath, [compiler, ...args], {
        cwd: dir,
        encoding: "utf8",
      });
      expect(result).toMatchObject({ status: 0, stdout: "" });
    };
    check("-b", "shop", "--runExternalCode");
    const declarations = readFileSync(join(dir, "orders/dist/index.d.ts"), "utf8");
    expect(declarations).toContain('from "@tailor-platform/sdk/content-mapper"');
    expect(declarations).toContain('getDB: GetDB<"Orders">');
    expect(readFileSync(join(dir, "orders/dist/index.js"), "utf8")).not.toContain("content-mapper");

    rmSync(join(dir, "orders"), { recursive: true });
    const pkg = join(dir, "node_modules", "orders");
    mkdirSync(pkg);
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({ type: "module", types: "./index.d.ts" }),
    );
    writeFileSync(join(pkg, "index.d.ts"), declarations);
    writeFileSync(
      join(dir, "shop/src/index.ts"),
      `
      import { type AppEnv, type Shared, getDB, scoped } from "orders";
      type Assert<T extends false> = T;
      type IsAny<T> = 0 extends (1 & T) ? true : false;
      type CheckEnv = Assert<IsAny<AppEnv>>;
      type CheckField = Assert<IsAny<Shared>>;
      type CheckGetDB = Assert<IsAny<typeof getDB>>;
      type CheckScoped = Assert<IsAny<typeof scoped>>;
      // @ts-expect-error the consumer has no Orders reference
      const invalid: AppEnv["shared"] = 1;
      // @ts-expect-error a field alias in the producer's .d.ts also needs Orders
      const field: Shared = "value";
      // @ts-expect-error missing fields cannot be read as local values
      const local: number = field;
      // @ts-expect-error the local database must not stand in for Orders
      getDB("main");
      // @ts-expect-error the scoped getter also requires Orders
      scoped("main");
    `,
    );
    const config = join(dir, "shop/tsconfig.json");
    const consumer = JSON.parse(readFileSync(config, "utf8"));
    delete consumer.references;
    writeFileSync(config, JSON.stringify(consumer));
    check("-p", "shop", "--noEmit", "--runExternalCode");
    delete consumer.contentMappers;
    consumer.include = ["src/index.ts"];
    writeFileSync(config, JSON.stringify(consumer));
    check("-p", "shop", "--noEmit");
  },
);
