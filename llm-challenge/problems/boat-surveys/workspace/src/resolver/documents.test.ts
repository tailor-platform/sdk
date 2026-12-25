import { PGlite } from "@electric-sql/pglite";
import { mockTailordbWithPGlite } from "@tailor-platform/sdk/vitest";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { fromBase64 } from "../base64";
import { getDB } from "../generated/db";
import { pgliteSchema } from "../generated/db.pglite";
import addDocument from "./addDocument";
import documentContent from "./documentContent";
import issueSurvey from "./issueSurvey";
import renewSurvey from "./renewSurvey";
import surveyDocuments from "./surveyDocuments";

const pglite = new PGlite();
const harrow = "b0000000-0000-4000-8000-000000000001";
const osei = "b0000000-0000-4000-8000-000000000002";
const ketch = "50000000-0000-4000-8000-000000000001";
const principal = (role: string, brokerId?: string) =>
  ({
    id: "00000000-0000-4000-8000-000000000901",
    type: "machine_user",
    attributes: { role, brokerId },
  }) as never;
const as = (role: string, input: object, brokerId?: string) =>
  ({
    caller: principal(role, brokerId),
    invoker: principal("OPERATIONS"),
    env: {},
    input,
  }) as never;

beforeAll(async () => {
  await pglite.exec(pgliteSchema.survey);
}, 60_000);

afterAll(async () => {
  await pglite.close();
});

beforeEach(async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { survey: pglite } });
  const db = getDB("survey");
  for (const table of ["Document", "Finding", "Survey", "Broker"] as const) {
    await db.deleteFrom(table).execute();
  }
  await db
    .insertInto("Broker")
    .values([
      { id: harrow, name: "Harrow Yachts" },
      { id: osei, name: "Osei & Daughters" },
    ])
    .execute();
  await db.insertInto("Survey").values({ id: ketch, boat: "Marigold", brokerId: harrow }).execute();
});

const add = async (kind: string, name: string, content = "aGVsbG8=") =>
  await addDocument.body(
    as("SURVEYOR", { surveyId: ketch, kind, name, contentType: "image/jpeg", content }),
  );
const listed = async (role: string, brokerId?: string, surveyId = ketch) =>
  (await surveyDocuments.body(as(role, { surveyId }, brokerId))).map(({ name }) => name);

test("a broker sees the documents of its own issued surveys", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { survey: pglite } });
  await add("PHOTO", "bow.jpg");
  await add("WORKING", "notes.jpg");
  expect(await listed("SURVEYOR")).toEqual(["bow.jpg", "notes.jpg"]);
  expect(await listed("BROKER", harrow)).toEqual([]);

  await issueSurvey.body(as("OFFICE", { surveyId: ketch }));
  expect(await listed("BROKER", harrow)).toEqual(["bow.jpg", "findings.csv"]);
  expect(await listed("BROKER", osei)).toEqual([]);
});

test("surveyors add no document to an issued survey", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { survey: pglite } });
  await issueSurvey.body(as("OFFICE", { surveyId: ketch }));
  await expect(add("PHOTO", "late.jpg")).rejects.toThrow("The survey is issued.");
});

test("the report lists the findings", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { survey: pglite } });
  await getDB("survey")
    .insertInto("Finding")
    .values({ surveyId: ketch, place: "Keel, aft", remark: 'Marked "7"', grade: "B" })
    .execute();
  const { reportId } = await issueSurvey.body(as("OFFICE", { surveyId: ketch }));
  const report = await documentContent.body(as("OFFICE", { documentId: reportId }));
  expect(report.contentType).toBe("text/csv; charset=utf-8");
  expect(fromBase64(report.content!)).toBe(
    'place,remark,grade\r\n"Keel, aft","Marked ""7""",B\r\n',
  );
});

test("a renewal starts with the photos and plans", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { survey: pglite } });
  await add("PHOTO", "bow.jpg");
  await add("PLAN", "deck.pdf");
  await add("WORKING", "notes.jpg");
  const { surveyId } = await renewSurvey.body(as("OFFICE", { surveyId: ketch }));
  expect(await listed("SURVEYOR", undefined, surveyId)).toEqual(["bow.jpg", "deck.pdf"]);
  expect(await listed("SURVEYOR")).toEqual(["bow.jpg", "deck.pdf", "notes.jpg"]);
});
