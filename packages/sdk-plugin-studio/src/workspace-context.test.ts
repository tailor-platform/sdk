import { afterEach, describe, expect, test, vi } from "vitest";
import { createWorkspaceContext, watchProfileChanges } from "./workspace-context";

const PROFILES = [
  { name: "test", workspaceId: "7390c4cc-914f-4791-89ee-f4a4ab4699fc" },
  { name: "dev-example", workspaceId: "7582c1a4-51c7-483f-a59a-19bfde8659ae" },
];

async function context(profile?: string) {
  const ctx = createWorkspaceContext({
    ...(profile === undefined ? {} : { initialProfile: profile }),
    listProfiles: async () => PROFILES,
  });
  await ctx.restore();
  return ctx;
}

describe("createWorkspaceContext", () => {
  test("starts with the profile given at startup and its workspace ID", async () => {
    expect((await context("test")).selection()).toEqual({
      profile: "test",
      workspaceId: PROFILES[0]!.workspaceId,
    });
  });

  test("starts empty when nothing was given", async () => {
    expect((await context()).selection()).toEqual({});
  });

  test("rejects a startup profile that is not in the profile list", async () => {
    await expect(context("nope")).rejects.toThrow('Profile "nope" not found');
  });

  test("selecting a profile records its name and workspace ID", async () => {
    const ctx = await context("test");
    await ctx.select("dev-example");
    expect(ctx.selection()).toEqual({
      profile: "dev-example",
      workspaceId: "7582c1a4-51c7-483f-a59a-19bfde8659ae",
    });
  });

  test("selecting null clears the selection", async () => {
    const ctx = await context("test");
    await ctx.select(null);
    expect(ctx.selection()).toEqual({});
  });

  test("keeps the later selection when an earlier profile lookup finishes last", async () => {
    let release!: () => void;
    const slowLookup = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    const ctx = createWorkspaceContext({
      listProfiles: async () => {
        if (first) {
          first = false;
          await slowLookup;
        }
        return PROFILES;
      },
    });
    let notified = 0;
    ctx.subscribe(() => notified++);

    const earlier = ctx.select("test");
    await ctx.select(null);
    release();
    await earlier;

    expect(ctx.selection()).toEqual({});
    expect(notified).toBe(1);
  });

  test("rejects a profile that is not in the profile list and keeps the current selection", async () => {
    const ctx = await context("test");
    await expect(ctx.select("nope")).rejects.toThrow('Profile "nope" not found');
    expect(ctx.selection().profile).toBe("test");
  });

  test("describe reports the workspace a profile points to now, not the one it pointed to when selected", async () => {
    let profiles = PROFILES;
    const ctx = createWorkspaceContext({
      initialProfile: "test",
      listProfiles: async () => profiles,
    });
    await ctx.restore();
    profiles = [{ name: "test", workspaceId: "moved-workspace" }, PROFILES[1]!];

    expect((await ctx.describe()).selected).toEqual({
      profile: "test",
      workspaceId: "moved-workspace",
    });
  });

  test("describe also moves the shared selection to the workspace the profile points to now, and tells the listeners once", async () => {
    let profiles = PROFILES;
    const ctx = createWorkspaceContext({
      initialProfile: "test",
      listProfiles: async () => profiles,
    });
    await ctx.restore();
    let notified = 0;
    ctx.subscribe(() => notified++);
    profiles = [{ name: "test", workspaceId: "moved-workspace" }, PROFILES[1]!];

    await ctx.describe();
    await ctx.describe();

    expect(ctx.selection().workspaceId).toBe("moved-workspace");
    expect(notified).toBe(1);
  });

  test("describe lists the profiles with the current selection", async () => {
    expect(await (await context("test")).describe()).toEqual({
      profiles: PROFILES,
      selected: { profile: "test", workspaceId: PROFILES[0]!.workspaceId },
    });
  });
});

describe("subscribe", () => {
  test("calls the listener after a profile is selected and after it is cleared", async () => {
    const ctx = await context();
    let calls = 0;
    ctx.subscribe(() => calls++);
    await ctx.select("test");
    await ctx.select(null);
    expect(calls).toBe(2);
  });

  test("stops calling a listener once it unsubscribed", async () => {
    const ctx = await context();
    let calls = 0;
    const unsubscribe = ctx.subscribe(() => calls++);
    unsubscribe();
    await ctx.select("test");
    expect(calls).toBe(0);
  });

  test("keeps the selection and calls the other listeners when one listener throws", async () => {
    const errors: unknown[] = [];
    const ctx = createWorkspaceContext({
      listProfiles: async () => PROFILES,
      onListenerError: (error) => errors.push(error),
    });
    let calls = 0;
    ctx.subscribe(() => {
      throw new Error("tab crashed");
    });
    ctx.subscribe(() => calls++);

    await ctx.select("test");

    expect(ctx.selection().profile).toBe("test");
    expect(calls).toBe(1);
    expect(errors).toEqual([new Error("tab crashed")]);
  });

  test("does not call the listener when selecting an unknown profile fails", async () => {
    const ctx = await context();
    let calls = 0;
    ctx.subscribe(() => calls++);
    await expect(ctx.select("nope")).rejects.toThrow("not found");
    expect(calls).toBe(0);
  });
});

describe("remembering the selection", () => {
  function remembering(saved: string | undefined, initialProfile?: string) {
    const writes: (string | null)[] = [];
    const ctx = createWorkspaceContext({
      ...(initialProfile === undefined ? {} : { initialProfile }),
      listProfiles: async () => PROFILES,
      store: { load: () => saved, save: (profile) => void writes.push(profile) },
    });
    return { ctx, writes };
  }

  test("restores the remembered profile with its workspace ID", async () => {
    const { ctx } = remembering("dev-example");
    await ctx.restore();
    expect(ctx.selection()).toEqual({
      profile: "dev-example",
      workspaceId: "7582c1a4-51c7-483f-a59a-19bfde8659ae",
    });
  });

  test("ignores a remembered profile that no longer exists", async () => {
    const { ctx } = remembering("deleted");
    await ctx.restore();
    expect(ctx.selection()).toEqual({});
  });

  test("keeps the startup selection instead of the remembered one", async () => {
    const { ctx } = remembering("dev-example", "test");
    await ctx.restore();
    expect(ctx.selection().profile).toBe("test");
  });

  test("remembers each selection and the clearing of it", async () => {
    const { ctx, writes } = remembering(undefined);
    await ctx.select("test");
    await ctx.select(null);
    expect(writes).toEqual(["test", null]);
  });

  test("does not remember a rejected profile", async () => {
    const { ctx, writes } = remembering(undefined);
    await expect(ctx.select("nope")).rejects.toThrow("not found");
    expect(writes).toEqual([]);
  });
});

describe("overlapping profile reads", () => {
  function controlled() {
    const resolvers: Array<(profiles: typeof PROFILES) => void> = [];
    const ctx = createWorkspaceContext({
      initialProfile: "test",
      listProfiles: () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    });
    return { ctx, resolvers };
  }

  async function started() {
    const { ctx, resolvers } = controlled();
    const restoring = ctx.restore();
    resolvers[0]!(PROFILES);
    await restoring;
    return { ctx, resolvers: resolvers.slice(1), all: resolvers };
  }

  const moved = (name: string, workspaceId: string) =>
    PROFILES.map((profile) => (profile.name === name ? { ...profile, workspaceId } : profile));

  test("an older read that finishes last does not put the previous workspace back", async () => {
    const { ctx, all } = await started();
    const older = ctx.describe();
    const newer = ctx.describe();

    all[2]!(moved("test", "workspace-b"));
    await newer;
    all[1]!(moved("test", "workspace-a"));
    await older;

    expect(ctx.selection().workspaceId).toBe("workspace-b");
  });

  test("a read that an explicit selection overtook does not overwrite that selection", async () => {
    const { ctx, all } = await started();
    const reading = ctx.describe();
    const selecting = ctx.select("dev-example");

    all[2]!(PROFILES);
    await selecting;
    all[1]!(moved("dev-example", "stale-workspace"));
    await reading;

    expect(ctx.selection()).toEqual({
      profile: "dev-example",
      workspaceId: PROFILES[1]!.workspaceId,
    });
  });
});

describe("watchProfileChanges", () => {
  afterEach(() => vi.useRealTimers());

  async function watched() {
    vi.useFakeTimers();
    let profiles = PROFILES.map((profile) => ({ ...profile }));
    const ctx = createWorkspaceContext({
      initialProfile: "test",
      listProfiles: async () => profiles,
    });
    await ctx.restore();
    const listener = vi.fn();
    ctx.subscribe(listener);
    return {
      ctx,
      listener,
      moveTestTo: (workspaceId: string) => {
        profiles = profiles.map((p) => (p.name === "test" ? { ...p, workspaceId } : p));
      },
    };
  }

  test("notifies the listeners when the selected profile now points at another workspace, without any request", async () => {
    const { ctx, listener, moveTestTo } = await watched();
    const stop = watchProfileChanges(ctx, { intervalMs: 1000 });

    moveTestTo("00000000-0000-4000-8000-000000000000");
    await vi.advanceTimersByTimeAsync(1000);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(ctx.selection().workspaceId).toBe("00000000-0000-4000-8000-000000000000");
    stop();
  });

  test("stays quiet while the profile does not change", async () => {
    const { ctx, listener } = await watched();
    const stop = watchProfileChanges(ctx, { intervalMs: 1000 });

    await vi.advanceTimersByTimeAsync(3000);

    expect(listener).not.toHaveBeenCalled();
    stop();
  });

  test("stops looking once stopped", async () => {
    const { ctx, listener, moveTestTo } = await watched();
    const stop = watchProfileChanges(ctx, { intervalMs: 1000 });
    stop();

    moveTestTo("00000000-0000-4000-8000-000000000000");
    await vi.advanceTimersByTimeAsync(3000);

    expect(listener).not.toHaveBeenCalled();
  });

  test("reports a failed look and keeps looking", async () => {
    vi.useFakeTimers();
    let fail = true;
    const ctx = createWorkspaceContext({
      listProfiles: async () => {
        if (fail) throw new Error("config unreadable");
        return PROFILES;
      },
    });
    const onError = vi.fn();
    const stop = watchProfileChanges(ctx, { intervalMs: 1000, onError });

    await vi.advanceTimersByTimeAsync(1000);
    fail = false;
    await vi.advanceTimersByTimeAsync(1000);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toEqual(new Error("config unreadable"));
    stop();
  });
});
