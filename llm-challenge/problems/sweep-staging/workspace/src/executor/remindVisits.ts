import { createExecutor, scheduleTrigger } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";
import { textAboutVisit } from "../send-text";

export default createExecutor({
  name: "remind-visits",
  trigger: scheduleTrigger({ cron: "0 15 * * *" }),
  operation: {
    kind: "jobFunction",
    invoker: "batch",
    body: async ({ env }) => {
      const db = getDB("sweeps");
      const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
      const visits = await db
        .selectFrom("Visit")
        .leftJoin("Text", (join) =>
          join.onRef("Text.visitId", "=", "Visit.id").on("Text.kind", "=", "REMINDER"),
        )
        .select("Visit.id")
        .where("Visit.status", "=", "BOOKED")
        .where("Visit.startsAt", ">=", new Date(`${tomorrow}T00:00:00Z`))
        .where("Visit.startsAt", "<=", new Date(`${tomorrow}T23:59:59Z`))
        .where("Text.id", "is", null)
        .execute();
      for (const { id } of visits) await textAboutVisit(id, "REMINDER", env.SITE_URL);
    },
  },
});
