import { describe, expect, test } from "vitest";
import { mockCliLogger } from "./cli-logger";

function realLogger() {
  let jsonMode = false;
  return {
    printed: [] as string[],
    get jsonMode() {
      return jsonMode;
    },
    set jsonMode(value: boolean) {
      jsonMode = value;
    },
    info(message: string) {
      this.printed.push(message);
    },
  };
}

describe("mockCliLogger", () => {
  test("replaces each method with a mock that does not call the real one", () => {
    const real = realLogger();
    const logger = mockCliLogger(real);

    logger.info("hello");

    expect(logger.info).toHaveBeenCalledWith("hello");
    expect(real.printed).toEqual([]);
  });

  test("reads and writes the real logger's other members", () => {
    const real = realLogger();
    const logger = mockCliLogger(real);

    real.jsonMode = true;
    expect(logger.jsonMode).toBe(true);

    logger.jsonMode = false;
    expect(real.jsonMode).toBe(false);
  });
});
