import { describe, expect, test } from "vitest";
import { db } from "#/configure/services/tailordb/schema";
import { toSchemaOutputs } from "#/utils/test/internal";
import { parseTypes } from "./type-parser";

// Bypass type check by directly setting metadata
function withMetadataFlag<F>(field: F, key: "index" | "unique"): F {
  (field as unknown as { _metadata: Record<string, boolean> })._metadata[key] = true;
  return field;
}

describe("parseTypes", () => {
  describe("array field validation", () => {
    test.each([
      ["index", "index cannot be set on array fields"],
      ["unique", "unique cannot be set on array fields"],
    ] as const)("should throw error when %s is set on array field", (metadataKey, message) => {
      const testType = db.table("Test", {
        tags: withMetadataFlag(db.string({ array: true }), metadataKey),
      });

      expect(() => parseTypes(toSchemaOutputs({ Test: testType }), "test-namespace")).toThrow(
        `Field "tags" on table "Test": ${message}`,
      );
    });

    test.each(["index", "unique"] as const)(
      "should report array fields when %s is set on an array of objects",
      (metadataKey) => {
        const testType = db.table("Test", {
          geos: withMetadataFlag(db.object({ lat: db.float() }, { array: true }), metadataKey),
        });

        expect(() => parseTypes(toSchemaOutputs({ Test: testType }), "test-namespace")).toThrow(
          `Field "geos" on table "Test": ${metadataKey} cannot be set on array fields`,
        );
      },
    );

    test.each([
      ["index", () => db.string().index()],
      ["unique", () => db.string().unique()],
    ] as const)("should allow %s on non-array fields", (metadataKey, buildField) => {
      const testType = db.table("Test", {
        email: buildField(),
      });

      const result = parseTypes(toSchemaOutputs({ Test: testType }), "test-namespace");
      expect(result.Test!.fields.email!.config[metadataKey]).toBe(true);
    });
  });

  describe("modifiers on a field cloned into another array shape", () => {
    test.each([
      [
        "serial on an integer field",
        () => db.int().serial({ start: 1 }).clone({ array: true }),
        "serial can only be set on non-array integer or string fields",
      ],
      [
        "serial on a string field",
        () => db.string().serial({ start: 1, format: "ORD_%d" }).clone({ array: true }),
        "serial can only be set on non-array integer or string fields",
      ],
      [
        "vector",
        () => db.string().vector().clone({ array: true }),
        "vector can only be set on non-array string fields",
      ],
      [
        "a scalar default",
        () => db.string().default("open").clone({ array: true }),
        "the default of an array field must be an array",
      ],
      [
        "an array default",
        () => db.string({ array: true }).default(["open"]).clone({ array: false }),
        "the default of a non-array field cannot be an array",
      ],
    ] as const)("rejects %s", (_label, buildField, message) => {
      const testType = db.table("Test", { value: buildField() });

      expect(() => parseTypes(toSchemaOutputs({ Test: testType }), "test-namespace")).toThrow(
        `Field "value" on table "Test": ${message}`,
      );
    });

    test("rejects a table built from fields picked as arrays", () => {
      const order = db.table("Order", { number: db.int().serial({ start: 1 }) });
      const history = db.table("OrderHistory", {
        ...order.pickFields(["number"], { array: true }),
      });

      expect(() =>
        parseTypes(toSchemaOutputs({ OrderHistory: history }), "test-namespace"),
      ).toThrow(
        'Field "number" on table "OrderHistory": serial can only be set on non-array integer or string fields',
      );
    });

    test("allows a default whose shape matches the field", () => {
      const testType = db.table("Test", {
        status: db.string().default("open"),
        tags: db.string({ array: true }).default(["new"]),
        kept: db.string({ array: true }).default(["new"]).clone({ array: true }),
      });

      const result = parseTypes(toSchemaOutputs({ Test: testType }), "test-namespace");

      expect(result.Test!.fields.status!.config.default).toBe("open");
      expect(result.Test!.fields.tags!.config.default).toEqual(["new"]);
      expect(result.Test!.fields.kept!.config.default).toEqual(["new"]);
    });
  });

  describe("nested type field validation", () => {
    test.each(["index", "unique"] as const)("rejects %s on a nested type field", (modifier) => {
      const testType = db.table("Test", {
        geo: withMetadataFlag(db.object({ lat: db.float() }), modifier),
      });

      expect(() => parseTypes(toSchemaOutputs({ Test: testType }), "test-namespace")).toThrow(
        `Field "geo" on table "Test": ${modifier} cannot be set on nested type fields`,
      );
    });

    test.each(["index", "unique"] as const)(
      "rejects %s on a member that is itself an object",
      (modifier) => {
        const testType = db.table("Test", {
          info: db.object({
            geo: withMetadataFlag(db.object({ lat: db.float() }), modifier),
          } as never),
        });

        expect(() => parseTypes(toSchemaOutputs({ Test: testType }), "test-namespace")).toThrow(
          `Field "info.geo" on table "Test": ${modifier} cannot be set on nested type fields`,
        );
      },
    );

    test("reports nested type fields for an object member inside an array of objects", () => {
      const testType = db.table("Test", {
        info: db.object(
          { geo: withMetadataFlag(db.object({ lat: db.float() }), "index") } as never,
          { array: true },
        ),
      });

      expect(() => parseTypes(toSchemaOutputs({ Test: testType }), "test-namespace")).toThrow(
        'Field "info.geo" on table "Test": index cannot be set on nested type fields',
      );
    });
  });

  describe("fields inside an array of objects", () => {
    test.each([
      ["unique", () => db.string().unique()],
      ["index", () => db.string().index()],
    ] as const)("rejects %s on a member of an array of objects", (modifier, buildField) => {
      const testType = db.table("Test", {
        info: db.object({ code: buildField() }, { array: true }),
      });

      expect(() => parseTypes(toSchemaOutputs({ Test: testType }), "test-namespace")).toThrow(
        `Field "info.code" on table "Test": ${modifier} cannot be set on a field inside an array of objects`,
      );
    });

    test("rejects unique on a member nested deeper inside an array of objects", () => {
      const testType = db.table("Test", {
        info: db.object({ geo: db.object({ code: db.string().unique() }) } as never, {
          array: true,
        }),
      });

      expect(() => parseTypes(toSchemaOutputs({ Test: testType }), "test-namespace")).toThrow(
        'Field "info.geo.code" on table "Test": unique cannot be set on a field inside an array of objects',
      );
    });

    test.each([
      ["unique", () => db.string().unique().clone({ array: true })],
      ["index", () => db.string().index().clone({ array: true })],
    ] as const)("rejects %s on a member that is itself an array", (modifier, buildField) => {
      const testType = db.table("Test", {
        info: db.object({ codes: buildField() as never }),
      });

      expect(() => parseTypes(toSchemaOutputs({ Test: testType }), "test-namespace")).toThrow(
        `Field "info.codes" on table "Test": ${modifier} cannot be set on array fields`,
      );
    });

    test("allows unique and index on members of an object that is not an array", () => {
      const testType = db.table("Test", {
        info: db.object({ code: db.string().unique(), tag: db.string().index() }),
      });

      const result = parseTypes(toSchemaOutputs({ Test: testType }), "test-namespace");

      expect(result.Test!.fields.info!.config.fields?.code?.unique).toBe(true);
      expect(result.Test!.fields.info!.config.fields?.tag?.index).toBe(true);
    });
  });

  describe("buildBackwardRelationships", () => {
    test.each([
      ["without a description", undefined, ""],
      ["with a description", "Employee reviews", "Employee reviews"],
    ] as const)(
      "should build backward relationships correctly from a source table %s",
      (_label, description, expectedDescription) => {
        const employee = db.table("Employee", {
          name: db.string(),
        });

        const fields = {
          employeeId: db.uuid().relation({
            type: "n-1",
            toward: { table: employee },
            backward: "performanceReviews",
          }),
        };
        const performanceReview =
          description === undefined
            ? db.table("PerformanceReview", fields)
            : db.table("PerformanceReview", description, fields);

        const result = parseTypes(
          toSchemaOutputs({ Employee: employee, PerformanceReview: performanceReview }),
          "test-namespace",
        );

        expect(result.Employee!.backwardRelationships).toEqual({
          performanceReviews: {
            name: "performanceReviews",
            targetType: "PerformanceReview",
            targetField: "employeeId",
            sourceField: "id",
            isArray: true,
            description: expectedDescription,
          },
        });
        expect(result.PerformanceReview!.backwardRelationships).toEqual({});
      },
    );

    test("should throw error when backward relation names are duplicated", () => {
      const employee = db.table("Employee", {
        name: db.string(),
      });

      // Two fields referencing the same type without explicit backward names
      // Both will generate "performanceReviews" as the backward name
      const performanceReview = db.table("PerformanceReview", {
        targetEmployeeId: db.uuid().relation({
          type: "n-1",
          toward: { table: employee, as: "targetEmployee" },
        }),
        authorEmployeeId: db.uuid().relation({
          type: "n-1",
          toward: { table: employee, as: "authorEmployee" },
        }),
      });

      const run = () =>
        parseTypes(
          toSchemaOutputs({ Employee: employee, PerformanceReview: performanceReview }),
          "test-namespace",
        );

      expect(run).toThrow(/Backward relation name conflicts detected/);
      expect(run).toThrow(/performanceReviews/);
      expect(run).toThrow(/Employee/);
    });

    test("should not throw error when backward names are explicitly set to be unique", () => {
      const employee = db.table("Employee", {
        name: db.string(),
      });

      // Two fields referencing the same type with explicit unique backward names
      const performanceReview = db.table("PerformanceReview", {
        targetEmployeeId: db.uuid().relation({
          type: "n-1",
          toward: { table: employee, as: "targetEmployee" },
          backward: "targetReviews",
        }),
        authorEmployeeId: db.uuid().relation({
          type: "n-1",
          toward: { table: employee, as: "authorEmployee" },
          backward: "authorReviews",
        }),
      });

      const result = parseTypes(
        toSchemaOutputs({ Employee: employee, PerformanceReview: performanceReview }),
        "test-namespace",
      );

      expect(result.Employee!.backwardRelationships).toHaveProperty("targetReviews");
      expect(result.Employee!.backwardRelationships).toHaveProperty("authorReviews");
      expect(result.Employee!.backwardRelationships.targetReviews).toMatchObject({
        name: "targetReviews",
        targetType: "PerformanceReview",
        targetField: "targetEmployeeId",
      });
      expect(result.Employee!.backwardRelationships.authorReviews).toMatchObject({
        name: "authorReviews",
        targetType: "PerformanceReview",
        targetField: "authorEmployeeId",
      });
    });

    test("should include source file information in error message when available", () => {
      const employee = db.table("Employee", {
        name: db.string(),
      });

      const performanceReview = db.table("PerformanceReview", {
        targetEmployeeId: db.uuid().relation({
          type: "n-1",
          toward: { table: employee, as: "targetEmployee" },
        }),
        authorEmployeeId: db.uuid().relation({
          type: "n-1",
          toward: { table: employee, as: "authorEmployee" },
        }),
      });

      const typeSourceInfo = {
        PerformanceReview: {
          filePath: "/path/to/performanceReview.ts",
          exportName: "performanceReview",
        },
      };

      expect(() =>
        parseTypes(
          toSchemaOutputs({ Employee: employee, PerformanceReview: performanceReview }),
          "test-namespace",
          typeSourceInfo,
        ),
      ).toThrow(/\/path\/to\/performanceReview\.ts/);
    });

    test("should generate default backward names using inflection", () => {
      const user = db.table("User", {
        name: db.string(),
      });

      // No explicit backward name, should generate "posts" (plural of "Post")
      const post = db.table("Post", {
        userId: db.uuid().relation({
          type: "n-1",
          toward: { table: user },
        }),
      });

      const result = parseTypes(toSchemaOutputs({ User: user, Post: post }), "test-namespace");

      expect(result.User!.backwardRelationships).toHaveProperty("posts");
      expect(result.User!.backwardRelationships.posts).toMatchObject({
        name: "posts",
        targetType: "Post",
        isArray: true,
      });
    });

    test("should generate singular backward name for unique relations", () => {
      const user = db.table("User", {
        name: db.string(),
      });

      // Unique relation (1-1), should generate singular "profile"
      const profile = db.table("Profile", {
        userId: db.uuid().relation({
          type: "1-1",
          toward: { table: user },
        }),
      });

      const result = parseTypes(
        toSchemaOutputs({ User: user, Profile: profile }),
        "test-namespace",
      );

      expect(result.User!.backwardRelationships).toHaveProperty("profile");
      expect(result.User!.backwardRelationships.profile).toMatchObject({
        name: "profile",
        targetType: "Profile",
        isArray: false,
      });
    });

    test.each([
      [
        "existing field",
        () =>
          db.table("User", {
            name: db.string(),
            posts: db.string({ array: true }),
          }),
      ],
      [
        "files field",
        () =>
          db
            .table("User", {
              name: db.string(),
            })
            .files({
              posts: "user posts file",
            }),
      ],
    ] as const)(
      "should throw error when backward name conflicts with %s named 'posts'",
      (label, buildUser) => {
        const user = buildUser();

        // Post's backward relation will generate "posts" which conflicts
        const post = db.table("Post", {
          userId: db.uuid().relation({
            type: "n-1",
            toward: { table: user },
          }),
        });

        expect(() =>
          parseTypes(toSchemaOutputs({ User: user, Post: post }), "test-namespace"),
        ).toThrow(
          `Backward relation name "posts" from Post.userId conflicts with ${label} "posts" on table "User"`,
        );
      },
    );
  });

  describe("forwardRelationships", () => {
    test("should derive default forward relation names from field names", () => {
      const unit = db.table("Unit", {
        name: db.string(),
      });

      const inventoryExecutionLine = db.table("InventoryExecutionLine", {
        unitId: db.uuid().relation({
          type: "n-1",
          toward: { table: unit },
          backward: "inventoryExecutionLines",
        }),
        primaryUnitId: db.uuid().relation({
          type: "n-1",
          toward: { table: unit },
          backward: "primaryInventoryExecutionLines",
        }),
      });

      const result = parseTypes(
        toSchemaOutputs({ Unit: unit, InventoryExecutionLine: inventoryExecutionLine }),
        "test-namespace",
      );

      expect(result.InventoryExecutionLine!.forwardRelationships).toEqual({
        unit: {
          name: "unit",
          targetType: "Unit",
          targetField: "unitId",
          sourceField: "id",
          isArray: false,
          description: "",
        },
        primaryUnit: {
          name: "primaryUnit",
          targetType: "Unit",
          targetField: "primaryUnitId",
          sourceField: "id",
          isArray: false,
          description: "",
        },
      });
    });

    test.each([
      ["assigneeID", "assignee"],
      ["assigneeId", "assignee"],
      ["assigneeid", "assignee"],
      ["identityId", "identity"],
    ])("should strip a trailing ID suffix from %s", (fieldName, forwardName) => {
      const user = db.table("User", {
        name: db.string(),
      });
      const task = db.table("Task", {
        [fieldName]: db.uuid().relation({
          type: "n-1",
          toward: { table: user },
          backward: "tasks",
        }),
      });

      const result = parseTypes(toSchemaOutputs({ User: user, Task: task }), "test-namespace");

      expect(result.Task!.forwardRelationships[forwardName]).toMatchObject({
        name: forwardName,
        targetType: "User",
        targetField: fieldName,
      });
    });

    test("should require toward.as when a relation field has no ID suffix", () => {
      const user = db.table("User", {
        email: db.string().unique(),
      });
      const profile = db.table("Profile", {
        userEmail: db.string().relation({
          type: "1-1",
          toward: { table: user, key: "email" },
        }),
      });

      expect(() =>
        parseTypes(toSchemaOutputs({ User: user, Profile: profile }), "test-namespace"),
      ).toThrow(/Forward relation name "userEmail".*same as its own relation field/s);
    });

    test("should throw error when forward relation names are duplicated", () => {
      const user = db.table("User", {
        name: db.string(),
      });

      // Different supported ID suffixes can still normalize to the same name.
      const post = db.table("Post", {
        authorId: db.uuid().relation({
          type: "n-1",
          toward: { table: user },
          backward: "authoredPosts",
        }),
        authorID: db.uuid().relation({
          type: "n-1",
          toward: { table: user },
          backward: "reviewedAuthoredPosts",
        }),
      });

      expect(() =>
        parseTypes(toSchemaOutputs({ User: user, Post: post }), "test-namespace"),
      ).toThrow(/Forward relation name "author".*duplicated.*authorId.*authorID/s);
    });

    test("should not throw error when forward names are explicitly set to be unique", () => {
      const user = db.table("User", {
        name: db.string(),
      });

      const post = db.table("Post", {
        authorId: db.uuid().relation({
          type: "n-1",
          toward: { table: user, as: "author" },
          backward: "authoredPosts",
        }),
        authorID: db.uuid().relation({
          type: "n-1",
          toward: { table: user, as: "reviewer" },
          backward: "reviewedPosts",
        }),
      });

      const result = parseTypes(toSchemaOutputs({ User: user, Post: post }), "test-namespace");

      expect(result.Post!.forwardRelationships).toHaveProperty("author");
      expect(result.Post!.forwardRelationships).toHaveProperty("reviewer");
      expect(result.Post!.forwardRelationships.author).toMatchObject({
        name: "author",
        targetType: "User",
        targetField: "authorId",
      });
      expect(result.Post!.forwardRelationships.reviewer).toMatchObject({
        name: "reviewer",
        targetType: "User",
        targetField: "authorID",
      });
    });

    test("should throw error when forward name conflicts with existing field", () => {
      const user = db.table("User", {
        name: db.string(),
      });

      // Post has a field named "author"
      const post = db.table("Post", {
        author: db.string(),
        authorID: db.uuid().relation({
          type: "n-1",
          toward: { table: user },
        }),
      });

      expect(() =>
        parseTypes(toSchemaOutputs({ User: user, Post: post }), "test-namespace"),
      ).toThrow(/Forward relation name "author".*conflicts with existing field/s);
    });

    test("should throw error when conflicting field is defined after the relation field", () => {
      const user = db.table("User", {
        name: db.string(),
      });

      // The conflicting "author" field is defined after authorID in the object
      const post = db.table("Post", {
        authorID: db.uuid().relation({
          type: "n-1",
          toward: { table: user },
        }),
        author: db.string(),
      });

      expect(() =>
        parseTypes(toSchemaOutputs({ User: user, Post: post }), "test-namespace"),
      ).toThrow(/Forward relation name "author".*conflicts with existing field/s);
    });

    test("should throw error when forward name equals its own relation field name", () => {
      const user = db.table("User", {
        name: db.string(),
      });

      // "as" is set to the same name as the relation field itself: the manifest
      // would end up with both a scalar field and a relationship named "authorID"
      const post = db.table("Post", {
        authorID: db.uuid().relation({
          type: "n-1",
          toward: { table: user, as: "authorID" },
        }),
      });

      expect(() =>
        parseTypes(toSchemaOutputs({ User: user, Post: post }), "test-namespace"),
      ).toThrow(/Forward relation name "authorID".*is the same as its own relation field/s);
    });

    test("should throw error when forward name conflicts with files field", () => {
      const user = db.table("User", {
        name: db.string(),
      });

      // Post has a files field named "avatar"
      const post = db
        .table("Post", {
          authorID: db.uuid().relation({
            type: "n-1",
            toward: { table: user, as: "avatar" },
          }),
        })
        .files({
          avatar: "post avatar file",
        });

      expect(() =>
        parseTypes(toSchemaOutputs({ User: user, Post: post }), "test-namespace"),
      ).toThrow(/Forward relation name "avatar".*conflicts with files field/s);
    });

    test("should throw error when forward name conflicts with backward name", () => {
      const user = db.table("User", {
        name: db.string(),
      });

      const post = db.table("Post", {
        authorID: db.uuid().relation({
          type: "n-1",
          toward: { table: user },
          backward: "authoredPosts",
        }),
      });

      const comment = db.table("Comment", {
        postID: db.uuid().relation({
          type: "n-1",
          toward: { table: post, as: "post" },
          backward: "author",
        }),
      });

      expect(() =>
        parseTypes(toSchemaOutputs({ User: user, Post: post, Comment: comment }), "test-namespace"),
      ).toThrow(/Relation name "author" on table "Post".*forward.*backward/s);
    });

    test("should include source file information in forward conflict error message", () => {
      const user = db.table("User", {
        name: db.string(),
      });

      const post = db.table("Post", {
        authorId: db.uuid().relation({
          type: "n-1",
          toward: { table: user },
          backward: "authoredPosts",
        }),
        authorID: db.uuid().relation({
          type: "n-1",
          toward: { table: user },
          backward: "reviewedAuthoredPosts",
        }),
      });

      const typeSourceInfo = {
        Post: {
          filePath: "/path/to/post.ts",
          exportName: "post",
        },
      };

      expect(() =>
        parseTypes(toSchemaOutputs({ User: user, Post: post }), "test-namespace", typeSourceInfo),
      ).toThrow(/Forward relation name "author".*\/path\/to\/post\.ts/s);
    });

    test("should throw error when self relation forward name is empty", () => {
      const node = db.table("Node", {
        ID: db.uuid().relation({
          type: "n-1",
          toward: { table: "self" },
        }),
      });

      expect(() => parseTypes(toSchemaOutputs({ Node: node }), "test-namespace")).toThrow(
        /Forward relation name for field "ID" on table "Node" cannot be empty/s,
      );
    });

    test("should throw error when non-self relation forward name is empty", () => {
      const user = db.table("User", {
        name: db.string(),
      });
      const post = db.table("Post", {
        ID: db.uuid().relation({
          type: "n-1",
          toward: { table: user },
        }),
      });

      expect(() =>
        parseTypes(toSchemaOutputs({ User: user, Post: post }), "test-namespace"),
      ).toThrow(/Forward relation name for field "ID" on table "Post" cannot be empty/s);
    });
  });

  describe("validateRelationType", () => {
    test("should throw error when relation type is missing", () => {
      const user = db.table("User", {
        name: db.string(),
      });

      // Missing 'type' property - only TypeScript error, need runtime check
      const post = db.table("Post", {
        // @ts-ignore - intentionally missing 'type' to test runtime validation (tsgo/tsc compat)
        userId: db.uuid().relation({
          // @ts-ignore - ignore No overload matches this call error
          toward: { table: user },
        }),
      });

      // Now validated at schema level by Zod - error is thrown in toSchemaOutput
      expect(() => toSchemaOutputs({ User: user, Post: post })).toThrow(/Invalid option/);
      expect(() => toSchemaOutputs({ User: user, Post: post })).toThrow(/rawRelation/);
    });

    test("should throw error when relation type is invalid", () => {
      const user = db.table("User", {
        name: db.string(),
      });

      const post = db.table("Post", {
        userId: db.uuid().relation({
          // @ts-ignore - intentionally invalid 'type' to test runtime validation (tsgo/tsc compat)
          type: "invalid-type",
          // @ts-ignore - ignore No overload matches this call error
          toward: { table: user },
        }),
      });

      // Now validated at schema level by Zod - error is thrown in toSchemaOutput
      expect(() => toSchemaOutputs({ User: user, Post: post })).toThrow(/Invalid option/);
    });

    test("should throw error when target table does not exist", () => {
      const user = db.table("User", {
        name: db.string(),
      });

      const post = db.table("Post", {
        userId: db.uuid().relation({
          type: "n-1",
          toward: { table: user },
        }),
      });

      // Only include Post, not User - should throw error about unknown type
      expect(() => parseTypes(toSchemaOutputs({ Post: post }), "test-namespace")).toThrow(
        /references unknown table "User"/,
      );
    });

    test.each(["oneToOne", "1-1", "manyToOne", "n-1", "N-1", "keyOnly"] as const)(
      "should accept valid relation type %s",
      (relationType) => {
        const user = db.table("User", {
          name: db.string(),
        });

        const post = db.table("Post", {
          userId: db.uuid().relation({
            type: relationType,
            toward: { table: user },
          }),
        });

        expect(() =>
          parseTypes(toSchemaOutputs({ User: user, Post: post }), "test-namespace"),
        ).not.toThrow(/relation type/);
      },
    );
  });

  describe("relation key validation", () => {
    const user = db.table("User", { email: db.string().unique() });

    test.each([
      ["a uuid field to id", db.uuid().relation({ type: "n-1", toward: { table: user } })],
      [
        "a uuid array field to id",
        db.uuid({ array: true }).relation({ type: "keyOnly", toward: { table: user } }),
      ],
      [
        "a string field to a string key",
        db.string().relation({ type: "1-1", toward: { table: user, key: "email", as: "user" } }),
      ],
    ])("accepts a relation from %s", (_, userID) => {
      const post = db.table("Post", { userID });

      expect(() =>
        parseTypes(toSchemaOutputs({ User: user, Post: post }), "test-namespace"),
      ).not.toThrow();
    });

    test.each([
      [
        "a string field to id",
        db.string().relation({ type: "n-1", toward: { table: user } }),
        /"userID" on table "Post" is of type "string", but the field it references, "User\.id", is of type "uuid"/,
      ],
      [
        "a string array field to id",
        db.string({ array: true }).relation({ type: "keyOnly", toward: { table: user } }),
        /"userID" on table "Post" is of type "string", but the field it references, "User\.id", is of type "uuid"/,
      ],
      [
        "an integer field to a string key",
        db.int().relation({ type: "keyOnly", toward: { table: user, key: "email" } }),
        /"userID" on table "Post" is of type "integer", but the field it references, "User\.email", is of type "string"/,
      ],
    ])("rejects a relation from %s", (_, userID, error) => {
      const post = db.table("Post", { userID });

      expect(() =>
        parseTypes(toSchemaOutputs({ User: user, Post: post }), "test-namespace"),
      ).toThrow(error);
    });

    test("rejects a same-type relation to a non-unique key", () => {
      const user = db.table("User", { email: db.string() });
      const post = db.table("Post", {
        userEmail: db.string().relation({ type: "keyOnly", toward: { table: user, key: "email" } }),
      });

      expect(() =>
        parseTypes(toSchemaOutputs({ User: user, Post: post }), "test-namespace"),
      ).toThrow('Field "userEmail" on table "Post" references "User.email", which must be unique.');
    });

    test.each([
      [
        "a 1-1 relation",
        (account: ReturnType<typeof db.table>) =>
          db.uuid().relation({ type: "1-1", toward: { table: account } }),
      ],
      [
        "a oneToOne relation",
        (account: ReturnType<typeof db.table>) =>
          db.uuid().relation({ type: "oneToOne", toward: { table: account } }),
      ],
      [
        ".unique() on a keyOnly relation field",
        (account: ReturnType<typeof db.table>) =>
          db
            .uuid()
            .unique()
            .relation({ type: "keyOnly", toward: { table: account } }),
      ],
    ] as const)("accepts a relation to a key made unique by %s", (_label, buildAccountID) => {
      const account = db.table("Account", { name: db.string() });
      const user = db.table("User", {
        accountID: buildAccountID(account),
      });
      const post = db.table("Post", {
        accountID: db.uuid().relation({
          type: "keyOnly",
          toward: { table: user, key: "accountID" },
        }),
      });

      expect(() =>
        parseTypes(toSchemaOutputs({ Account: account, User: user, Post: post }), "test-namespace"),
      ).not.toThrow();
    });

    test("rejects a relation to an array key with a 1-1 relation", () => {
      const account = db.table("Account", { name: db.string() });
      const user = db.table("User", {
        accountIDs: db
          .uuid({ array: true })
          .relation({ type: "1-1", toward: { table: account, as: "accounts" } }),
      });
      const post = db.table("Post", {
        accountID: db.uuid().relation({
          type: "keyOnly",
          toward: { table: user, key: "accountIDs" },
        }),
      });

      expect(() =>
        parseTypes(toSchemaOutputs({ Account: account, User: user, Post: post }), "test-namespace"),
      ).toThrow(
        'Field "accountID" on table "Post" references "User.accountIDs", which must be unique.',
      );
    });

    test.each(["missing", "toString"])("rejects a key %s that the table does not have", (key) => {
      const node = db.table("Node", {
        parentID: db.uuid().relation({ type: "keyOnly", toward: { table: "self", key } }),
      });

      expect(() => parseTypes(toSchemaOutputs({ Node: node }), "test-namespace")).toThrow(
        `Field "parentID" on table "Node" references unknown field "${key}" on table "Node".`,
      );
    });

    test("rejects a relation to a missing table named after an Object prototype property", () => {
      const missing = db.table("toString", { name: db.string() });
      const post = db.table("Post", {
        ownerID: db.uuid().relation({ type: "keyOnly", toward: { table: missing } }),
      });

      expect(() => parseTypes({ ...toSchemaOutputs({ Post: post }) }, "test-namespace")).toThrow(
        'Field "ownerID" on table "Post" references unknown table "toString".',
      );
    });
  });

  describe("processRelation", () => {
    test("should compute derived metadata for relations", () => {
      const user = db.table("User", {
        name: db.string(),
      });

      const post = db.table("Post", {
        authorId: db.uuid().relation({
          type: "n-1",
          toward: { table: user, as: "author" },
          backward: "posts",
        }),
      });

      const result = parseTypes(toSchemaOutputs({ User: user, Post: post }), "test-namespace");

      // Check computed metadata on field config
      const authorIdConfig = result.Post!.fields.authorId!.config;
      expect(authorIdConfig.foreignKey).toBe(true);
      expect(authorIdConfig.foreignKeyType).toBe("User");
      expect(authorIdConfig.foreignKeyField).toBe("id");
      expect(authorIdConfig.unique).toBe(false);
      expect(authorIdConfig.index).toBe(true);
    });

    test.each([
      [
        "relation only",
        (user: ReturnType<typeof db.table>) =>
          db.uuid().relation({
            type: "1-1",
            toward: { table: user },
          }),
      ],
      [
        "unique before relation",
        (user: ReturnType<typeof db.table>) =>
          db
            .uuid()
            .unique()
            .relation({
              type: "1-1",
              toward: { table: user },
            }),
      ],
    ] as const)("should set unique=true for oneToOne relations (%s)", (_label, buildUserId) => {
      const user = db.table("User", {
        name: db.string(),
      });

      const profile = db.table("Profile", {
        userId: buildUserId(user),
      });

      const result = parseTypes(
        toSchemaOutputs({ User: user, Profile: profile }),
        "test-namespace",
      );

      expect(result.Profile!.fields.userId!.config.unique).toBe(true);
    });

    test("should set unique=true for oneToOne relations (unique after relation)", () => {
      const user = db.table("User", {
        name: db.string(),
      });
      const relatedUserId = db.uuid().relation({
        type: "1-1",
        toward: { table: user },
      });
      // @ts-expect-error - Testing runtime behavior: 1-1 already implies unique, but we test the call order
      const userId = relatedUserId.unique();

      const profile = db.table("Profile", {
        userId,
      });

      const result = parseTypes(
        toSchemaOutputs({ User: user, Profile: profile }),
        "test-namespace",
      );

      expect(result.Profile!.fields.userId!.config.unique).toBe(true);
    });

    const nToOneRelationTypes = ["n-1", "manyToOne", "N-1"] as const;
    type UniqueRelationType = (typeof nToOneRelationTypes)[number] | "keyOnly";
    const uniqueRelationBuilders = [
      [
        "unique before relation",
        (user: ReturnType<typeof db.table>, type: UniqueRelationType) =>
          db
            .uuid()
            .unique()
            .relation({ type, toward: { table: user } }),
      ],
      [
        "unique after relation",
        (user: ReturnType<typeof db.table>, type: UniqueRelationType) =>
          db
            .uuid()
            .relation({ type, toward: { table: user } })
            .unique(),
      ],
    ] as const;

    test.each(uniqueRelationBuilders)(
      "should keep unique=true for keyOnly relations (%s)",
      (_label, buildUserId) => {
        const user = db.table("User", { name: db.string() });
        const post = db.table("Post", { userId: buildUserId(user, "keyOnly") });

        const result = parseTypes(toSchemaOutputs({ User: user, Post: post }), "test-namespace");

        expect(result.Post!.fields.userId!.config.unique).toBe(true);
      },
    );

    test.each(
      nToOneRelationTypes.flatMap((type) =>
        uniqueRelationBuilders.map(([label, build]) => [type, label, build] as const),
      ),
    )("should throw error when unique is set on %s relation (%s)", (type, _label, buildUserId) => {
      const user = db.table("User", {
        name: db.string(),
      });

      const employee = db.table("Employee", {
        userID: buildUserId(user, type),
      });

      expect(() =>
        parseTypes(toSchemaOutputs({ User: user, Employee: employee }), "test-namespace"),
      ).toThrow(
        'Field "userID" on table "Employee": cannot set unique on n-1 (manyToOne) relation. ' +
          "Use 1-1 (oneToOne) relation instead, or remove the unique constraint.",
      );
    });

    test("should handle self-referencing relations", () => {
      const node = db.table("Node", {
        name: db.string(),
        parentId: db.uuid().relation({
          type: "n-1",
          toward: { table: "self" },
          backward: "children",
        }),
      });

      const result = parseTypes(toSchemaOutputs({ Node: node }), "test-namespace");

      // Check that self-reference is resolved to type name
      expect(result.Node!.fields.parentId!.config.foreignKeyType).toBe("Node");
      expect(result.Node!.fields.parentId!.relation?.targetType).toBe("Node");
    });

    test("should not create forward/backward relationships for keyOnly relations", () => {
      const user = db.table("User", {
        name: db.string(),
      });

      const post = db.table("Post", {
        userId: db.uuid().relation({
          type: "keyOnly",
          toward: { table: user },
        }),
      });

      const result = parseTypes(toSchemaOutputs({ User: user, Post: post }), "test-namespace");

      expect(result.Post!.fields.userId!.config.unique).toBe(false);
      // keyOnly should not create relation info
      expect(result.Post!.fields.userId!.relation).toBeUndefined();
      expect(result.Post!.forwardRelationships).toEqual({});
      expect(result.User!.backwardRelationships).toEqual({});
    });
  });

  describe("relations inside object fields", () => {
    const user = db.table("User", { name: db.string() });

    test("sets the foreign key on the inner field", () => {
      const order = db.table("Order", {
        info: db.object({
          ownerID: db.uuid().relation({ type: "n-1", toward: { table: user, key: "id" } }),
        }),
      });

      const result = parseTypes(toSchemaOutputs({ User: user, Order: order }), "test-namespace");

      expect(result.Order!.fields.info!.config.fields!.ownerID).toMatchObject({
        type: "uuid",
        foreignKey: true,
        foreignKeyType: "User",
        foreignKeyField: "id",
      });
    });

    test("sets the foreign key on the inner fields of an object array", () => {
      const order = db.table("Order", {
        items: db.object(
          { ownerID: db.uuid().relation({ type: "keyOnly", toward: { table: user } }) },
          { array: true },
        ),
      });

      const result = parseTypes(toSchemaOutputs({ User: user, Order: order }), "test-namespace");

      expect(result.Order!.fields.items!.config.fields!.ownerID).toMatchObject({
        type: "uuid",
        foreignKey: true,
        foreignKeyType: "User",
      });
    });

    test("resolves a self reference to the table name", () => {
      const node = db.table("Node", {
        links: db.object({
          parentID: db.uuid().relation({ type: "n-1", toward: { table: "self" } }),
        }),
      });

      const result = parseTypes(toSchemaOutputs({ Node: node }), "test-namespace");

      expect(result.Node!.fields.links!.config.fields!.parentID!.foreignKeyType).toBe("Node");
    });

    test("does not add an index, a unique constraint, or forward and backward relationships", () => {
      const profile = db.table("Profile", {
        info: db.object({ ownerID: db.uuid().relation({ type: "1-1", toward: { table: user } }) }),
      });

      const result = parseTypes(
        toSchemaOutputs({ User: user, Profile: profile }),
        "test-namespace",
      );

      const inner = result.Profile!.fields.info!.config.fields!.ownerID!;
      expect(inner.index).toBeFalsy();
      expect(inner.unique).toBeFalsy();
      expect(result.Profile!.fields.info!.relation).toBeUndefined();
      expect(result.Profile!.forwardRelationships).toEqual({});
      expect(result.User!.backwardRelationships).toEqual({});
    });

    test("rejects a relation whose type differs from the field it references, naming the nested field", () => {
      const order = db.table("Order", {
        info: db.object({
          ownerID: db.string().relation({ type: "keyOnly", toward: { table: user } }),
        }),
      });

      expect(() =>
        parseTypes(toSchemaOutputs({ User: user, Order: order }), "test-namespace"),
      ).toThrow(
        /"info\.ownerID" on table "Order" is of type "string".*"User\.id", is of type "uuid"/,
      );
    });
  });
});
