import { defineAuth } from "@tailor-platform/sdk";
import { staff } from "./db/staff";

export const crewAuth = defineAuth("crew-auth", {
  userProfile: { type: staff, usernameField: "email", attributes: { role: true } },
  machineUsers: {
    desk: { attributes: { role: "DESK" } },
    foreman: { attributes: { role: "YARD" } },
    batch: { attributes: { role: "OFFICE" } },
  },
  oauth2Clients: {
    "crew-screens": {
      redirectURIs: ["https://crew.pebblewick.example/callback"],
      grantTypes: ["authorization_code", "refresh_token"],
    },
  },
});
