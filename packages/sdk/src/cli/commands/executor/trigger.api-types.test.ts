import { assertType, describe, test } from "vitest";
import { createExecutor } from "#/configure/services/executor/index";
import { idpUserCreatedTrigger } from "#/configure/services/executor/trigger/event";
import { scheduleTrigger } from "#/configure/services/executor/trigger/schedule";
import { incomingWebhookTrigger } from "#/configure/services/executor/trigger/webhook";
import { type TriggerExecutorTypedOptions } from "./trigger";

const incomingWebhookExecutor = createExecutor({
  name: "incoming-webhook-executor",
  trigger: incomingWebhookTrigger<{
    body: { message: string };
    headers: { "x-request-id": string };
  }>(),
  operation: { kind: "function", body: () => {} },
});

const scheduleExecutor = createExecutor({
  name: "schedule-executor",
  trigger: scheduleTrigger({ cron: "0 12 * * *" }),
  operation: { kind: "function", body: () => {} },
});

const eventExecutor = createExecutor({
  name: "event-executor",
  trigger: idpUserCreatedTrigger(),
  operation: { kind: "function", body: () => {} },
});

describe("triggerExecutor API types", () => {
  test("allows payload for incomingWebhook executors", () => {
    assertType<TriggerExecutorTypedOptions<typeof incomingWebhookExecutor>>({
      executor: incomingWebhookExecutor,
      payload: { message: "hello" },
    });
  });

  test("allows headers for incomingWebhook executors, as a string or a list of strings", () => {
    assertType<TriggerExecutorTypedOptions<typeof incomingWebhookExecutor>>({
      executor: incomingWebhookExecutor,
      headers: { "x-request-id": "req-1", accept: ["application/json", "text/html"] },
    });

    assertType<TriggerExecutorTypedOptions<typeof incomingWebhookExecutor>>({
      executor: incomingWebhookExecutor,
      // @ts-expect-error - a header value is a string or a list of strings
      headers: { "x-request-id": 1 },
    });
  });

  test("disallows headers for schedule executors", () => {
    assertType<TriggerExecutorTypedOptions<typeof scheduleExecutor>>({
      executor: scheduleExecutor,
      // @ts-expect-error - schedule trigger does not accept headers
      headers: { "x-request-id": "req-1" },
    });
  });

  test("disallows payload for schedule executors", () => {
    assertType<TriggerExecutorTypedOptions<typeof scheduleExecutor>>({
      executor: scheduleExecutor,
    });

    assertType<TriggerExecutorTypedOptions<typeof scheduleExecutor>>({
      executor: scheduleExecutor,
      // @ts-expect-error - schedule trigger does not accept payload
      payload: { message: "hello" },
    });
  });

  test("rejects event trigger executors", () => {
    // @ts-expect-error - event trigger executors cannot be triggered manually
    assertType<TriggerExecutorTypedOptions<typeof eventExecutor>>({ executor: eventExecutor });
  });

  test("works with default generic when TriggerExecutorTypedOptions generic is omitted", () => {
    assertType<TriggerExecutorTypedOptions>({
      executor: incomingWebhookExecutor,
      payload: { message: "hello" },
    });

    assertType<TriggerExecutorTypedOptions>({ executor: scheduleExecutor });

    // @ts-expect-error - payload is not allowed for schedule trigger
    assertType<TriggerExecutorTypedOptions>({
      executor: scheduleExecutor,
      payload: { message: "hello" },
    });
  });
});
