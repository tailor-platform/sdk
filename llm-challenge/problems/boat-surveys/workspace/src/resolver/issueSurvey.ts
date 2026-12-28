import { createResolver, t } from "@tailor-platform/sdk";
import { toBase64 } from "../base64";
import { getDB } from "../generated/db";

const cell = (value: string) =>
  /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;

export default createResolver({
  name: "issueSurvey",
  operation: "mutation",
  permission: [{ conditions: [[{ user: "role" }, "=", "OFFICE"]], permit: true }],
  invoker: "batch",
  input: { surveyId: t.uuid() },
  output: t.object({ reportId: t.uuid() }),
  body: async ({ input }) => {
    return await getDB("survey")
      .transaction()
      .execute(async (trx) => {
        const survey = await trx
          .updateTable("Survey")
          .set({ status: "ISSUED" })
          .where("id", "=", input.surveyId)
          .where("status", "=", "OPEN")
          .returning("id")
          .executeTakeFirst();
        if (survey === undefined) throw new Error("There is no open survey to issue.");
        const findings = await trx
          .selectFrom("Finding")
          .select(["place", "remark", "grade"])
          .where("surveyId", "=", survey.id)
          .orderBy("createdAt")
          .orderBy("id")
          .execute();
        const report = [
          "place,remark,grade",
          ...findings.map(({ place, remark, grade }) => [place, remark, grade].map(cell).join(",")),
        ].join("\r\n");
        const { id } = await trx
          .insertInto("Document")
          .values({
            surveyId: survey.id,
            kind: "REPORT",
            name: "findings.csv",
            contentType: "text/csv; charset=utf-8",
            content: toBase64(`${report}\r\n`),
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        return { reportId: id };
      });
  },
});
