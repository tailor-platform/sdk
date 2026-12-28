import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";
import { maySee } from "../visible";

export default createResolver({
  name: "surveyDocuments",
  operation: "query",
  permission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
  invoker: "batch",
  input: { surveyId: t.uuid() },
  output: t.object(
    { id: t.uuid(), kind: t.string(), name: t.string(), contentType: t.string() },
    { array: true },
  ),
  body: async ({ input, caller }) => {
    const documents = await getDB("survey")
      .selectFrom("Document")
      .innerJoin("Survey", "Survey.id", "Document.surveyId")
      .select([
        "Document.id",
        "Document.kind",
        "Document.name",
        "Document.contentType",
        "Survey.status",
        "Survey.brokerId",
      ])
      .where("Document.surveyId", "=", input.surveyId)
      .orderBy("Document.createdAt")
      .execute();
    return documents
      .filter((document) => maySee(caller, document))
      .map(({ id, kind, name, contentType }) => ({ id, kind, name, contentType }));
  },
});
