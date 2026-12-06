---
paths:
  - "packages/sdk/src/**/*-model.test.ts"
  - "packages/sdk/src/**/test-helpers/*-model.ts"
  - "packages/sdk/src/**/test-helpers/*-machine.ts"
---

# Model-Based Tests (chisel)

Follow [Writing Model-Based Tests](../../docs/testing.md#writing-model-based-tests) when adding or changing a chisel machine or the test that replays it: keep the machine to the intended behavior and state what its rules are for as invariants, name each known gap as a definition of what the machine leaves unchecked that fails the test once it hides nothing, and list the cases a new start choice creates in the test's coverage list.
