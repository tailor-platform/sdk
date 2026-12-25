import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";
import { maySee } from "../visible";

export default createResolver({
  name: "documentContent",
  operation: "query",
  permission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
  invoker: "batch",
  input: { documentId: t.uuid() },
  output: t.object({ contentType: t.string(), content: t.string({ optional: true }) }),
  body: async ({ input, caller }) => {
    const document = await getDB("survey")
      .selectFrom("Document")
      .innerJoin("Survey", "Survey.id", "Document.surveyId")
      .select([
        "Document.kind",
        "Document.contentType",
        "Document.content",
        "Survey.status",
        "Survey.brokerId",
      ])
      .where("Document.id", "=", input.documentId)
      .executeTakeFirst();
    if (document === undefined || !maySee(caller, document)) {
      throw new Error("There is no such document.");
    }
    // The old tablets sent a data URL, and the office's scanner breaks the lines.
    const content = document.content?.replace(/^data:[^,]*,/, "").replace(/\s/g, "");
    return { contentType: document.contentType, content: content || null };
  },
});
