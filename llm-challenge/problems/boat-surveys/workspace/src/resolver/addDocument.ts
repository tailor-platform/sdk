import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "addDocument",
  operation: "mutation",
  permission: [
    { conditions: [[{ user: "role" }, "=", "OFFICE"]], permit: true },
    { conditions: [[{ user: "role" }, "=", "SURVEYOR"]], permit: true },
  ],
  invoker: "batch",
  input: {
    surveyId: t.uuid(),
    kind: t.enum(["PHOTO", "PLAN", "WORKING"]),
    name: t.string(),
    contentType: t.string(),
    content: t.string().description("The file in Base64"),
  },
  output: t.object({ id: t.uuid() }),
  body: async ({ input, caller }) => {
    const db = getDB("survey");
    const survey = await db
      .selectFrom("Survey")
      .select("status")
      .where("id", "=", input.surveyId)
      .executeTakeFirstOrThrow();
    if (survey.status === "ISSUED" && caller?.attributes.role === "SURVEYOR") {
      throw new Error("The survey is issued.");
    }
    return await db.insertInto("Document").values(input).returning("id").executeTakeFirstOrThrow();
  },
});
