import { MethodOptions_IdempotencyLevel } from "@bufbuild/protobuf/wkt";
import {
  createContextValues,
  type CallOptions,
  type ContextKey,
  type ContextValues,
  type Interceptor,
} from "@connectrpc/connect";

/** What {@link withCallSignal} hands its run. */
export type CallScope = {
  /** The call's signal, for its waits. */
  signal: AbortSignal | undefined;
  /** Bind an Operator client to the call's signal. */
  bind<C extends object>(client: C): C;
  /**
   * Run a step of the call, which stops before it when the signal aborted. Until the step sends a
   * change, an abort keeps its changes from being sent, though the call sent changes before. Once
   * the step settles, the call sends its changes as before the step, or as after a sent change when
   * the step sent one. The steps of one call run one at a time, nested or one after another.
   */
  step<T>(run: () => Promise<T>): Promise<T>;
};

/** Check a request passes right before each attempt to send it, which throws to refuse it. */
export const sendGate: ContextKey<(() => void) | undefined> = {
  id: Symbol.for("@tailor-platform/sdk/send-gate"),
  defaultValue: undefined,
};

/**
 * Prepare to send again a request no attempt of which reached the Platform. The signal it returns
 * aborts once the request may not be sent again, for the wait before the next attempt, whose
 * {@link sendGate} then refuses it.
 */
export const resendGate: ContextKey<(() => AbortSignal) | undefined> = {
  id: Symbol.for("@tailor-platform/sdk/resend-gate"),
  defaultValue: undefined,
};

const gatedClient = Symbol.for("@tailor-platform/sdk/gated-client");

/**
 * Mark a client whose transport runs {@link sendGateInterceptor}.
 * @param client - The client
 * @returns The client
 */
export function markGated<C extends object>(client: C): C {
  Object.defineProperty(client, gatedClient, { value: true });
  return client;
}

/**
 * Create an interceptor that runs a request's {@link sendGate} before passing it on.
 * @returns Send gate interceptor
 */
export function sendGateInterceptor(): Interceptor {
  return (next) => async (req) => {
    req.contextValues.get(sendGate)?.();
    return await next(req);
  };
}

type Gates = { send: () => void; resend: () => AbortSignal };

function withGates(values: ContextValues | undefined, gates: Gates): ContextValues {
  const own = values ?? createContextValues();
  const nestedSend = own.get(sendGate);
  const nestedResend = own.get(resendGate);
  const send = nestedSend
    ? () => {
        gates.send();
        nestedSend();
      }
    : gates.send;
  const resend = nestedResend
    ? () => AbortSignal.any([gates.resend(), nestedResend()])
    : gates.resend;
  return {
    get: <T>(key: ContextKey<T>): T => {
      if (key.id === sendGate.id) return send as T;
      if (key.id === resendGate.id) return resend as T;
      return own.get(key);
    },
    set(key, value) {
      own.set(key, value);
      return this;
    },
    delete(key) {
      own.delete(key);
      return this;
    },
  };
}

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
  options: CallOptions,
  reads: AbortSignal,
  callSignal: AbortSignal,
): CallOptions {
  if (options.signal === callSignal) return options;
  return {
    ...options,
    signal: options.signal ? AbortSignal.any([options.signal, reads]) : reads,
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

type Step = { changeSent: boolean; unsentChanges: AbortController };

type Resend = { refusable: () => boolean; refuse: () => void };

const newStep = (): Step => ({ changeSent: false, unsentChanges: new AbortController() });

async function openCall(signal: AbortSignal): Promise<OpenedCall> {
  const methods = await loadOperatorMethods();
  signal.throwIfAborted();
  const reads = new AbortController();
  let changeSent = false;
  let sends = 0;
  let current = newStep();
  let settled = false;
  const resends = new Set<Resend>();
  const stopUnsent = (): void => {
    for (const resend of resends) {
      if (resend.refusable()) resend.refuse();
    }
    if (!changeSent) reads.abort(signal.reason);
    if (!current.changeSent) current.unsentChanges.abort(signal.reason);
  };
  signal.addEventListener("abort", stopUnsent);
  const markSent = (): void => {
    changeSent = true;
    current.changeSent = true;
    sends += 1;
  };

  const stoppable = (
    method: Method,
    request: unknown,
    options: CallOptions,
    stop: AbortSignal,
    refused: () => boolean = () => false,
  ): unknown => {
    const response = method(request, readOptions(options, stop, signal));
    if (!(response instanceof Promise)) return response;
    return response.catch((error: unknown) => {
      throw stop.aborted || refused() ? signal.reason : error;
    });
  };

  const sendGated = (method: Method, request: unknown, options: CallOptions | undefined) => {
    let ownStep: Step | undefined;
    let first = false;
    let firstOfCall = false;
    let sendsAfterOwn = 0;
    let stopResend: AbortController | undefined;
    const resend: Resend = {
      refusable: () => first && sendsAfterOwn === sends,
      refuse: () => {
        stopResend?.abort(signal.reason);
        if (ownStep) ownStep.changeSent = false;
        if (firstOfCall) changeSent = false;
      },
    };
    const send = (): void => {
      if (stopResend) {
        resends.delete(resend);
        stopResend.signal.throwIfAborted();
      }
      if (ownStep) return;
      if (!current.changeSent) {
        signal.throwIfAborted();
        first = true;
        firstOfCall = !changeSent;
      }
      ownStep = current;
      markSent();
      sendsAfterOwn = sends;
    };
    const prepareResend = (): AbortSignal => {
      stopResend = new AbortController();
      resends.add(resend);
      if (signal.aborted) stopUnsent();
      return stopResend.signal;
    };
    const contextValues = withGates(options?.contextValues, { send, resend: prepareResend });
    return stoppable(
      method,
      request,
      { ...options, contextValues },
      current.unsentChanges.signal,
      () => stopResend?.signal.aborted === true,
    );
  };

  const bindMethod = (method: Method, read: boolean, gated: boolean): Method => {
    return (request, options) => {
      if (settled) return method(request, options);
      if (read) return stoppable(method, request, options ?? {}, reads.signal);
      if (!current.changeSent && signal.aborted) return rejectWithReason(signal);
      if (gated) return sendGated(method, request, options);
      markSent();
      return method(request, options);
    };
  };

  const bind = <C extends object>(client: C): C => {
    const gated = (client as { [gatedClient]?: unknown })[gatedClient] === true;
    return new Proxy(client, {
      get(target, property, receiver) {
        const value: unknown = Reflect.get(target, property, receiver);
        const read = typeof property === "string" ? methods.get(property) : undefined;
        if (read === undefined || typeof value !== "function") return value;
        return bindMethod((request, options) => value.call(target, request, options), read, gated);
      },
    });
  };

  const step = async <T>(run: () => Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    const outer = current;
    const own = newStep();
    current = own;
    try {
      return await run();
    } finally {
      if (own.changeSent) outer.changeSent = true;
      current = outer;
    }
  };

  return {
    call: { signal, bind, step },
    changeSent: () => changeSent,
    close: () => {
      settled = true;
      signal.removeEventListener("abort", stopUnsent);
    },
  };
}

const unstoppable: CallScope = {
  signal: undefined,
  bind: (client) => client,
  step: async (run) => await run(),
};

/**
 * Run a call that a signal stops. Until the call sends a request that changes something, an
 * abort aborts its reads in flight, keeps its changes from being sent, and makes the call reject
 * with the signal's reason, however the run settles. Once a change is sent, the call finishes:
 * neither that change nor any request after it is cut off, apart from the first change of a later
 * {@link CallScope.step}, and the retry of the call's or a step's first change while no attempt
 * delivered it to the Platform and the call sent no other change since. A refused retry counts its
 * change as not sent by its step, and by the call when it was the call's first, while that step
 * runs. Clients bound to the call pass every request through unchanged once it settles.
 * @param signal - Signal of the call, or undefined when it cannot be stopped
 * @param run - The call, which binds each Operator client it creates
 * @returns What the call returns
 */
export async function withCallSignal<T>(
  signal: AbortSignal | undefined,
  run: (call: CallScope) => Promise<T>,
): Promise<T> {
  if (!signal) return await run(unstoppable);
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
 * signal stops its reads, its first change, and the first change of each step as there, and a read
 * it stops rejects with the signal's reason, but the call settles as its run does.
 * @param signal - Signal of the call, or undefined when it cannot be stopped
 * @param run - The call, which binds each Operator client it creates
 * @returns What the call returns
 */
export async function withReadSignal<T>(
  signal: AbortSignal | undefined,
  run: (call: CallScope) => Promise<T>,
): Promise<T> {
  if (!signal) return await run(unstoppable);
  const { call, close } = await openCall(signal);
  try {
    return await run(call);
  } finally {
    close();
  }
}
