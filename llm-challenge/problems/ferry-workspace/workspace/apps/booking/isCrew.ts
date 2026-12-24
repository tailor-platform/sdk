export const isCrew = [
  { conditions: [{ user: "role" }, "=", "DESK"], permit: true },
  { conditions: [{ user: "role" }, "=", "YARD"], permit: true },
  { conditions: [{ user: "role" }, "=", "OFFICE"], permit: true },
] as const;
