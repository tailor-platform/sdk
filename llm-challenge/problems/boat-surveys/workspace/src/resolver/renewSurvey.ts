import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "renewSurvey",
  operation: "mutation",
  permission: [{ conditions: [[{ user: "role" }, "=", "OFFICE"]], permit: true }],
  invoker: "batch",
  input: { surveyId: t.uuid() },
  output: t.object({ surveyId: t.uuid() }),
  body: async ({ input }) => {
    return await getDB("survey")
      .transaction()
      .execute(async (trx) => {
        const { boat, brokerId } = await trx
          .selectFrom("Survey")
          .select(["boat", "brokerId"])
          .where("id", "=", input.surveyId)
          .executeTakeFirstOrThrow();
        const renewal = await trx
          .insertInto("Survey")
          .values({ boat, brokerId })
          .returning("id")
          .executeTakeFirstOrThrow();
        const documents = await trx
          .selectFrom("Document")
          .select(["kind", "name", "contentType", "content"])
          .where("surveyId", "=", input.surveyId)
          .where("kind", "in", ["PHOTO", "PLAN"])
          .orderBy("createdAt")
          .execute();
        for (const document of documents) {
          await trx
            .insertInto("Document")
            .values({ ...document, surveyId: renewal.id })
            .execute();
        }
        return { surveyId: renewal.id };
      });
  },
});
