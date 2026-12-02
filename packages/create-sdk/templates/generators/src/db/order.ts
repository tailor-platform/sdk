import { db } from "@tailor-platform/sdk";
import { product } from "./product";
import { user } from "./user";

export const order = db
  .table("Order", {
    productId: db.uuid().relation({
      type: "n-1",
      toward: { table: product },
    }),
    userId: db.uuid().relation({
      type: "n-1",
      toward: { table: user },
    }),
    quantity: db.int(),
    totalPrice: db.float(),
    status: db.enum([
      { value: "PENDING", description: "Awaiting confirmation" },
      { value: "CONFIRMED", description: "Order confirmed" },
      { value: "SHIPPED", description: "In transit" },
      { value: "DELIVERED", description: "Successfully delivered" },
      { value: "CANCELLED", description: "Order cancelled" },
    ]),
    ...db.fields.timestamps(),
  })
  .permission({
    create: [[{ user: "_loggedIn" }, "=", true]],
    read: [[{ user: "_loggedIn" }, "=", true]],
    update: [[{ user: "_loggedIn" }, "=", true]],
    delete: [[{ user: "_loggedIn" }, "=", true]],
  })
  .gqlPermission([
    {
      conditions: [[{ user: "role" }, "=", "admin"]],
      actions: "all",
      permit: true,
    },
    {
      conditions: [[{ user: "_loggedIn" }, "=", true]],
      actions: ["read"],
      permit: true,
    },
  ]);
