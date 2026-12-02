type Query = {
  selectFrom(table: string): { execute(): Promise<unknown[]> };
};

export async function countOrders(): Promise<number> {
  const query = (globalThis as unknown as { query: Query }).query;
  const rows = await query.selectFrom("Order").execute();
  return rows.length;
}
