import { describe, expect, test, vi } from "vitest";
import { createProblemReporter } from "./problem-reporter";

describe("createProblemReporter", () => {
  test("reports what failed, with the reason of the error", () => {
    const warn = vi.fn();

    createProblemReporter(warn)("Could not read the argument file", new Error("EACCES: denied"));

    expect(warn).toHaveBeenCalledWith("Could not read the argument file: EACCES: denied");
  });

  test("keeps quiet while the same problem repeats, so a poll does not fill the terminal", () => {
    const warn = vi.fn();
    const report = createProblemReporter(warn);

    report("Could not write the result file", new Error("ENOSPC"));
    report("Could not write the result file", new Error("ENOSPC"));
    report("Could not write the result file", new Error("ENOSPC"));

    expect(warn).toHaveBeenCalledTimes(1);
  });

  test("reports again when the problem changes", () => {
    const warn = vi.fn();
    const report = createProblemReporter(warn);

    report("Could not write the result file", new Error("ENOSPC"));
    report("Could not write the result file", new Error("EACCES"));

    expect(warn).toHaveBeenCalledTimes(2);
  });

  test("accepts a thrown value that is not an Error", () => {
    const warn = vi.fn();

    createProblemReporter(warn)("Could not read the argument file", "denied");

    expect(warn).toHaveBeenCalledWith("Could not read the argument file: denied");
  });
});
