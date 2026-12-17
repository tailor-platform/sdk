import { MethodOptions_IdempotencyLevel } from "@bufbuild/protobuf/wkt";
import type { CallOptions } from "@connectrpc/connect";

/** What {@link withCallSignal} hands its run. */
export type CallScope = {
  /** The call's signal, for its waits. */
  signal: AbortSignal | undefined;
  /** Bind an Operator client to the call's signal. */
  bind<C extends object>(client: C): C;
};

let operatorMethods: Map<string, boolean> | undefined;

/** @returns Whether each Operator method, by its client name, only reads */
async function loadOperatorMethods(): Promise<Map<string, boolean>> {
  if (operatorMethods) return operatorMethods;
  const { OperatorService } = await import("@tailor-platform/tailor-proto/service_pb");
  operatorMethods = new Map(
    OperatorService.methods.map((method) => [
      method.localName,
      method.idempotency === MethodOptions_IdempotencyLevel.NO_SIDE_EFFECTS,
    ]),
  );
  return operatorMethods;
}

type Method = (request: unknown, options?: CallOptions) => unknown;

function readOptions(
  options: CallOptions | undefined,
  reads: AbortSignal,
  callSignal: AbortSignal,
): CallOptions {
  if (options?.signal === callSignal) return options;
  return {
    ...options,
    signal: options?.signal ? AbortSignal.any([options.signal, reads]) : reads,
  };
}

async function rejectWithReason(signal: AbortSignal): Promise<never> {
  throw signal.reason;
}

type OpenedCall = {
  call: CallScope;
  changeSent: () => boolean;
  close: () => void;
};

async function openCall(signal: AbortSignal): Promise<OpenedCall> {
  const methods = await loadOperatorMethods();
  signal.throwIfAborted();
  const reads = new AbortController();
  let changeSent = false;
  let settled = false;
  const stopReads = (): void => {
    if (!changeSent) reads.abort(signal.reason);
  };
  signal.addEventListener("abort", stopReads, { once: true });
  const readFailure = (error: unknown): never => {
    throw reads.signal.aborted ? signal.reason : error;
  };

  const bindMethod = (method: Method, read: boolean): Method => {
    return (request, options) => {
      if (settled) return method(request, options);
      if (read) {
        const response = method(request, readOptions(options, reads.signal, signal));
        return response instanceof Promise ? response.catch(readFailure) : response;
      }
      if (!changeSent) {
        if (signal.aborted) return rejectWithReason(signal);
        changeSent = true;
      }
      return method(request, options);
    };
  };

  const bind = <C extends object>(client: C): C =>
    new Proxy(client, {
      get(target, property, receiver) {
        const value: unknown = Reflect.get(target, property, receiver);
        const read = typeof property === "string" ? methods.get(property) : undefined;
        if (read === undefined || typeof value !== "function") return value;
        return bindMethod((request, options) => value.call(target, request, options), read);
      },
    });

  return {
    call: { signal, bind },
    changeSent: () => changeSent,
    close: () => {
      settled = true;
      signal.removeEventListener("abort", stopReads);
    },
  };
}

/**
 * Run a call that a signal stops. Until the call sends a request that changes something, an
 * abort aborts its reads in flight, keeps its changes from being sent, and makes the call reject
 * with the signal's reason, however the run settles. Once a change is sent, the call finishes:
 * neither that change nor any request after it is cut off. Clients bound to the call pass every
 * request through unchanged once it settles.
 * @param signal - Signal of the call, or undefined when it cannot be stopped
 * @param run - The call, which binds each Operator client it creates
 * @returns What the call returns
 */
export async function withCallSignal<T>(
  signal: AbortSignal | undefined,
  run: (call: CallScope) => Promise<T>,
): Promise<T> {
  if (!signal) return await run({ signal, bind: (client) => client });
  const { call, changeSent, close } = await openCall(signal);
  try {
    const value = await run(call);
    if (signal.aborted && !changeSent()) throw signal.reason;
    return value;
  } catch (error) {
    if (signal.aborted && !changeSent()) throw signal.reason;
    throw error;
  } finally {
    close();
  }
}

/**
 * {@link withCallSignal} for a call that settles by its own rules once its signal aborts: the
 * signal stops its reads and its first change as there, and a read it stops rejects with the
 * signal's reason, but the call settles as its run does.
 * @param signal - Signal of the call, or undefined when it cannot be stopped
 * @param run - The call, which binds each Operator client it creates
 * @returns What the call returns
 */
export async function withReadSignal<T>(
  signal: AbortSignal | undefined,
  run: (call: CallScope) => Promise<T>,
): Promise<T> {
  if (!signal) return await run({ signal, bind: (client) => client });
  const { call, close } = await openCall(signal);
  try {
    return await run(call);
  } finally {
    close();
  }
}
