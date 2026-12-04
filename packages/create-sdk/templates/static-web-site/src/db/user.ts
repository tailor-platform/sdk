import { db } from "@tailor-platform/sdk";

export const user = db
  .table("User", {
    name: db.string(),
    email: db.string().unique(),
    role: db.enum(["ADMIN", "MEMBER"]),
    ...db.fields.timestamps(),
  })
  .permission({
    create: [[{ user: "role" }, "=", "ADMIN"]],
    read: [[{ user: "_loggedIn" }, "=", true]],
    update: [[{ user: "role" }, "=", "ADMIN"]],
    delete: [[{ user: "role" }, "=", "ADMIN"]],
  })
  .gqlPermission([
    {
      conditions: [[{ user: "role" }, "=", "ADMIN"]],
      actions: "all",
      permit: true,
    },
    {
      conditions: [[{ user: "_loggedIn" }, "=", true]],
      actions: ["read"],
      permit: true,
    },
  ]);
