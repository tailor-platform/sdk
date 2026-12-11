import "@tailor-platform/app-shell/styles";
import {
  AppShell,
  GlobalHeaderLayout,
  Menu,
  defineModule,
  useAppShellSidebar,
  useTheme,
} from "@tailor-platform/app-shell";
import { studioThemeCss } from "@tailor-platform/shared/studio-theme";
import { Check, ChevronDown, Menu as MenuIcon, Monitor, Moon, Sun } from "lucide-react";
import {
  StrictMode,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { createRoot } from "react-dom/client";
import { tabIcon } from "./tab-icons";
import { TailorLogo } from "./tailor-logo";
import type { ContextInfo, TabInfo } from "../src/shell-handler";
import "./shell.css";

type PlatformInfo = NonNullable<ContextInfo["platform"]>;

const PLATFORM_LABELS: [keyof PlatformInfo, string][] = [
  ["platformUrl", "Platform URL"],
  ["oauth2ClientId", "OAuth2 client ID"],
  ["consoleUrl", "Console URL"],
];

function NavigationTrigger() {
  const { isMobile, toggle } = useAppShellSidebar();
  if (!isMobile) return <GlobalHeaderLayout.Trigger />;
  return (
    <button
      type="button"
      className="shell-menu-button"
      aria-label="Open navigation"
      onClick={toggle}
    >
      <MenuIcon size={20} aria-hidden />
    </button>
  );
}

const THEMES = [
  { value: "light", label: "Light", Icon: Sun },
  { value: "dark", label: "Dark", Icon: Moon },
  { value: "system", label: "System", Icon: Monitor },
] as const;

function ThemeSwitch() {
  const { theme, setTheme } = useTheme();
  return (
    <div className="studio-segmented shell-theme" role="group" aria-label="Theme">
      {THEMES.map(({ value, label, Icon }) => (
        <button
          key={value}
          type="button"
          aria-pressed={theme === value}
          aria-label={label}
          onClick={() => setTheme(value)}
        >
          <Icon size={14} aria-hidden />
          <span>{label}</span>
        </button>
      ))}
    </div>
  );
}

function platformSummary(platform: PlatformInfo) {
  return PLATFORM_LABELS.flatMap(([key, label]) =>
    platform[key] ? [`${label}: ${platform[key]}`] : [],
  ).join("\n");
}

function PlatformDetails({ platform }: { platform: PlatformInfo }) {
  return (
    <dl className="shell-platform-details">
      {PLATFORM_LABELS.flatMap(([key, label]) =>
        platform[key]
          ? [
              <div key={key}>
                <dt>{label}: </dt>
                <dd>{platform[key]}</dd>
              </div>,
            ]
          : [],
      )}
    </dl>
  );
}

function NewProfileDialog({
  platform,
  onCreated,
  children,
}: {
  platform?: PlatformInfo;
  onCreated: (info: ContextInfo) => void;
  children: (open: () => void) => ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [users, setUsers] = useState<string[]>();
  const [workspaces, setWorkspaces] = useState<{ id: string; name: string }[]>();
  const [name, setName] = useState("");
  const [user, setUser] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [permission, setPermission] = useState<"write" | "read">("write");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const latestUser = useRef("");

  const open = () => {
    setError(undefined);
    void fetch("/api/accounts")
      .then((response) => response.json() as Promise<{ users: string[] } | { error: string }>)
      .then((body) => {
        if ("error" in body) setError(body.error);
        else setUsers(body.users);
      })
      .catch((e: unknown) => setError(String(e)));
    ref.current?.showModal();
  };

  const chooseUser = (value: string) => {
    latestUser.current = value;
    setUser(value);
    setWorkspaceId("");
    setWorkspaces(undefined);
    setError(undefined);
    if (value === "") return;
    void fetch(`/api/accounts/workspaces?user=${encodeURIComponent(value)}`)
      .then(
        (response) =>
          response.json() as Promise<{ id: string; name: string }[] | { error: string }>,
      )
      .then((body) => {
        if (latestUser.current !== value) return;
        if ("error" in body) setError(body.error);
        else setWorkspaces(body);
      })
      .catch((e: unknown) => {
        if (latestUser.current === value) setError(String(e));
      });
  };

  const create = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const response = await fetch("/api/profiles", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, user, workspaceId, permission }),
      });
      const body = (await response.json()) as ContextInfo | { error: string };
      if ("error" in body) setError(body.error);
      else {
        onCreated(body);
        ref.current?.close();
        setName("");
        chooseUser("");
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const canCreate = name.trim() !== "" && user !== "" && workspaceId !== "" && !busy;

  return (
    <>
      {children(open)}
      <dialog ref={ref} aria-labelledby="new-profile-title" className="shell-dialog">
        <form
          method="dialog"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
          className="shell-dialog-form"
        >
          <h2 id="new-profile-title">New profile</h2>
          {platform ? <PlatformDetails platform={platform} /> : null}
          <label className="shell-field">
            Name
            <input
              className="studio-input"
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoFocus
            />
          </label>
          <label className="shell-field">
            User
            <select
              className="studio-input"
              value={user}
              onChange={(event) => chooseUser(event.target.value)}
            >
              <option value="">
                {users?.length === 0 ? "No logged-in user: run `tailor login`" : "Select a user…"}
              </option>
              {users?.map((u) => (
                <option key={u} value={u}>
                  {u}
                </option>
              ))}
            </select>
          </label>
          <label className="shell-field">
            Workspace
            <select
              className="studio-input"
              value={workspaceId}
              disabled={workspaces === undefined}
              onChange={(event) => setWorkspaceId(event.target.value)}
            >
              <option value="">
                {user !== "" && workspaces === undefined ? "Loading…" : "Select a workspace…"}
              </option>
              {workspaces?.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name} ({w.id})
                </option>
              ))}
            </select>
          </label>
          <label className="shell-field">
            Permission
            <select
              className="studio-input"
              value={permission}
              onChange={(event) => setPermission(event.target.value as "write" | "read")}
            >
              <option value="write">write</option>
              <option value="read">read (blocks write commands)</option>
            </select>
          </label>
          {error ? <span className="shell-error">{error}</span> : null}
          <div className="shell-dialog-actions">
            <button type="button" className="studio-button" onClick={() => ref.current?.close()}>
              Cancel
            </button>
            <button
              type="submit"
              className="studio-button studio-button--primary"
              disabled={!canCreate}
            >
              {busy ? "Creating…" : "Create"}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}

function StudioHeader() {
  const [info, setInfo] = useState<ContextInfo>();
  const [error, setError] = useState<string>();

  const latest = useRef(0);
  const apply = (ticket: number, body: ContextInfo | { error: string }) => {
    if (ticket !== latest.current) return;
    if ("error" in body) setError(body.error);
    else {
      setError(undefined);
      setInfo(body);
    }
  };

  useEffect(() => {
    const load = () => {
      const ticket = ++latest.current;
      void fetch("/api/context")
        .then((response) => response.json() as Promise<ContextInfo | { error: string }>)
        .then((body) => apply(ticket, body))
        .catch((e: unknown) => {
          if (ticket === latest.current) setError(String(e));
        });
    };
    load();
    const events = new EventSource("/api/context/events");
    events.addEventListener("open", load);
    events.addEventListener("changed", load);
    return () => events.close();
  }, []);

  const select = async (profile: string) => {
    if (!info) return;
    const ticket = ++latest.current;
    const response = await fetch("/api/context", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile: profile === "" ? null : profile }),
    });
    apply(ticket, (await response.json()) as ContextInfo | { error: string });
  };

  const selected = info?.selected;
  const hasProfile = info?.profiles.some((p) => p.name === selected?.profile) ?? false;
  const workspaceId = selected?.workspaceId;

  return (
    <header className="shell-header">
      <span className="shell-brand">
        <TailorLogo />
        <strong className="shell-title">Tailor Studio</strong>
        <NavigationTrigger />
      </span>
      <NewProfileDialog
        platform={info?.platform}
        onCreated={(created) => apply(++latest.current, created)}
      >
        {(openNewProfile) => (
          <Menu.Root>
            <Menu.Trigger className="shell-context" disabled={!info}>
              <span className="shell-context-dot" data-selected={hasProfile || undefined} />
              <span className="shell-context-profile">
                {hasProfile ? selected?.profile : "Select a profile"}
              </span>
              {workspaceId ? (
                <span className="shell-context-workspace studio-mono">
                  / ws {shortId(workspaceId)}
                </span>
              ) : null}
              <ChevronDown size={14} aria-hidden />
            </Menu.Trigger>
            <Menu.Content>
              <Menu.Group>
                <Menu.GroupLabel>Profile</Menu.GroupLabel>
                {info?.profiles.map((p) => (
                  <Menu.Item key={p.name} onClick={() => void select(p.name)}>
                    <span className="shell-menu-check">
                      {p.name === selected?.profile ? <Check size={14} aria-hidden /> : null}
                    </span>
                    {p.name}
                  </Menu.Item>
                ))}
                {hasProfile ? (
                  <Menu.Item onClick={() => void select("")}>
                    <span className="shell-menu-check" />
                    Clear selection
                  </Menu.Item>
                ) : null}
              </Menu.Group>
              <Menu.Separator />
              <Menu.Item onClick={openNewProfile}>
                <span className="shell-menu-check" />
                New profile…
              </Menu.Item>
              {workspaceId ? (
                <>
                  <Menu.Separator />
                  <div className="shell-menu-note studio-mono">workspace {workspaceId}</div>
                </>
              ) : null}
            </Menu.Content>
          </Menu.Root>
        )}
      </NewProfileDialog>
      {info?.platform ? (
        <span className="studio-pill shell-platform" title={platformSummary(info.platform)}>
          platform: {info.platform.platformUrl ?? "custom settings"}
        </span>
      ) : null}
      {error ? <span className="shell-error">{error}</span> : null}
      <span className="studio-spacer" />
      <ThemeSwitch />
    </header>
  );
}

function shortId(id: string) {
  return id.length > 12 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id;
}

/**
 * Copy the tab's hash into the address bar whenever the tab changes it, by navigation or through
 * the History API, so a reload or bookmark opens the tab where it was.
 * @param event - The iframe's load event
 */
function followTabHash(event: SyntheticEvent<HTMLIFrameElement>) {
  const tabWindow = event.currentTarget.contentWindow;
  if (!tabWindow) return;
  const copy = () => {
    const { hash } = tabWindow.location;
    if (hash === window.location.hash) return;
    const { pathname, search } = window.location;
    window.history.replaceState(window.history.state, "", `${pathname}${search}${hash}`);
  };
  copy();
  tabWindow.addEventListener("hashchange", copy);
  const { history } = tabWindow;
  for (const method of ["pushState", "replaceState"] as const) {
    const original = history[method].bind(history);
    history[method] = (...args: Parameters<History["pushState"]>) => {
      original(...args);
      copy();
    };
  }
}

function TabPage({ tab }: { tab: TabInfo }) {
  if (tab.state === "mounted") {
    return (
      <iframe
        title={tab.title}
        src={`/plugins/${tab.id}/${window.location.hash}`}
        className="shell-frame"
        onLoad={followTabHash}
      />
    );
  }
  return (
    <div className="studio-page">
      <div className="studio-page-header">
        <h1 className="studio-page-title">{tab.title}</h1>
      </div>
      <div className="shell-notice">
        {tab.state === "not-installed" ? (
          <>
            <p>{tab.title} is not installed. Install it to show it here:</p>
            <pre className="studio-mono">{tab.installCommand}</pre>
          </>
        ) : (
          <p>
            The installed version of {tab.title} does not provide a UI yet. Update it to show it
            here.
          </p>
        )}
      </div>
      <div />
    </div>
  );
}

async function main() {
  const response = await fetch("/api/tabs");
  const tabs = (await response.json()) as TabInfo[];
  if (window.location.pathname === "/" && tabs[0]) {
    window.history.replaceState(null, "", `/${tabs[0].id}`);
  }
  const modules = tabs.map((tab) =>
    defineModule({
      path: tab.id,
      component: () => <TabPage tab={tab} />,
      meta: { title: tab.title, icon: tabIcon(tab.id, tab.title) },
      resources: [],
    }),
  );

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <AppShell title="Tailor Studio" modules={modules}>
        <style>{studioThemeCss}</style>
        <GlobalHeaderLayout
          sidebarBehaviour="collapse"
          header={<StudioHeader />}
          sidebar={<GlobalHeaderLayout.DefaultSidebar hideSearch footer={<div />} />}
          body={
            <main className="shell-main">
              <GlobalHeaderLayout.Outlet />
            </main>
          }
        />
      </AppShell>
    </StrictMode>,
  );
}

void main();
