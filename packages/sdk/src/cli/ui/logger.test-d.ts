import { describe, expectTypeOf, test } from "vitest";
import { logger, type OutOptions } from "./logger";

describe("logger.out", () => {
  test("text receives the printed data's type", () => {
    logger.out(
      { id: "abc", count: 1 },
      {
        text: (data) => {
          expectTypeOf(data).toEqualTypeOf<{ id: string; count: number }>();
          return data.id;
        },
      },
    );
  });

  test("accepts options typed with the unparameterized OutOptions", () => {
    const options: OutOptions = { display: { id: null } };
    expectTypeOf(logger.out).toBeCallableWith({ id: "abc" }, options);
    logger.out({ id: "abc" }, options);
    logger.out([{ id: "abc" }], options);
  });
});
