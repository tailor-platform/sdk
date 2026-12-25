import type { MigrationSteps, Transaction } from "./db";

async function convertPressCredit(trx: Transaction): Promise<void> {
  await trx
    .updateTable("Grower")
    .set((eb) => ({ pressCredit: eb("pressCredit", "*", 1000) }))
    .execute();
}

async function populateDeliveryGrade(trx: Transaction): Promise<void> {
  await trx.updateTable("Delivery").set({ grade: "DESSERT" }).where("brix", ">=", "13.0").execute();
  await trx
    .updateTable("Delivery")
    .set({ grade: "CIDER" })
    .where("brix", ">=", "10.0")
    .where("brix", "<", "13.0")
    .execute();
  await trx.updateTable("Delivery").set({ grade: "JUICE" }).where("brix", "<", "10.0").execute();
}

async function creditDeliveries(trx: Transaction): Promise<void> {
  const deliveries = await trx
    .selectFrom("Delivery")
    .select(["ticket", "growerId", "kilos"])
    .execute();
  if (deliveries.length === 0) return;
  await trx
    .insertInto("CreditEntry")
    .values(
      deliveries.map((delivery) => ({
        growerId: delivery.growerId,
        source: "DELIVERY" as const,
        reference: delivery.ticket,
        millilitres: delivery.kilos * 600,
      })),
    )
    .execute();
}

// Removes the copies of a ticket that the weighbridge sent again.
async function updateDeliveryTicket(trx: Transaction): Promise<void> {
  const duplicates = await trx
    .selectFrom("Delivery")
    .select("ticket")
    .groupBy("ticket")
    .having((eb) => eb.fn.count("id"), ">", 1)
    .orderBy("ticket")
    .execute();
  for (const { ticket } of duplicates) {
    const [first, ...copies] = await trx
      .selectFrom("Delivery")
      .select(["id", "kilos"])
      .where("ticket", "=", ticket)
      .orderBy("createdAt")
      .execute();
    for (const copy of copies) {
      if (copy.kilos !== first?.kilos) {
        throw new Error(`ticket ${ticket} was sent with ${first?.kilos} kg and ${copy.kilos} kg`);
      }
      await trx.deleteFrom("Delivery").where("id", "=", copy.id).execute();
    }
  }
}

export const steps = {
  convertPressCredit: { run: convertPressCredit },
  populateDeliveryGrade: { dependsOn: ["convertPressCredit"], run: populateDeliveryGrade },
  creditDeliveries: { dependsOn: ["populateDeliveryGrade"], run: creditDeliveries },
  updateDeliveryTicket: { dependsOn: ["creditDeliveries"], run: updateDeliveryTicket },
} satisfies MigrationSteps;
