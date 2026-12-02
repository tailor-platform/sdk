import { createTailorDBHook } from "@tailor-platform/sdk/test";
import { describe, expect, test } from "vitest";
import { customer } from "../tailordb/customer";

describe("customer create hook", () => {
  test("builds fullAddress from the address components the input sets", () => {
    const hook = createTailorDBHook(customer);

    const record = hook({
      name: "customer",
      email: "customer@example.com",
      country: "USA",
      postalCode: "12345",
      city: "Los Angeles",
      fullAddress: "placeholder",
      state: "California",
    });

    expect(record).toMatchObject({ fullAddress: "12345 Los Angeles" });
  });
});
