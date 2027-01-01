import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const showSpy = vi.fn();

vi.mock("@clerk/react", () => ({
  ClerkProvider: ({ children }: { children: React.ReactNode }) => <div data-testid="clerk-provider">{children}</div>,
  Show: ({ when, fallback, children }: { when: string; fallback: React.ReactNode; children: React.ReactNode }) => {
    showSpy(when);
    return <>{children ?? fallback}</>;
  },
}));

vi.mock("@/components/ThemeProvider", () => ({ ThemeProvider: ({ children }: { children: React.ReactNode }) => <div data-testid="theme-provider">{children}</div> }));
vi.mock("@/components/ui/tooltip", () => ({ TooltipProvider: ({ children }: { children: React.ReactNode }) => <div data-testid="tooltip-provider">{children}</div> }));
vi.mock("@tanstack/react-query", () => ({
  QueryClientProvider: ({ children }: { children: React.ReactNode }) => <div data-testid="query-provider">{children}</div>,
  // Hooks needed by useDetectTimezone / other AuthenticatedLayout hooks; safe no-ops for provider-shape tests.
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("./lib/queryClient", () => ({ queryClient: {} }));

vi.mock("@/components/ui/toaster", () => ({ Toaster: () => <div data-testid="toaster" /> }));
vi.mock("@/components/ui/OfflineIndicator", () => ({ OfflineIndicator: () => <div data-testid="offline-indicator" /> }));
vi.mock("@/components/PrivacyConsentBanner", () => ({ PrivacyConsentBanner: () => <div data-testid="privacy-banner" /> }));
vi.mock("@/components/Breadcrumbs", () => ({ Breadcrumbs: () => <div data-testid="breadcrumbs" /> }));
vi.mock("@/components/AppSidebar", () => ({
  AppSidebar: () => (
    <div data-testid="app-sidebar">
      <a href="/settings"><span data-testid="settings-link-label">Settings</span></a>
      <a href="/analytics"><span data-testid="analytics-link-label">Analytics</span></a>
      <a href="/review" data-testid="review-link">Review</a>
      <a href="https://example.com/review" data-testid="external-link">Elsewhere</a>
    </div>
  ),
}));
vi.mock("@/components/brand/Logo", () => ({ Logo: () => <div data-testid="logo" /> }));
vi.mock("@/components/FeatureErrorBoundaryWrapper", () => ({ FeatureErrorBoundaryWrapper: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("@/components/ui/loading-spinner", () => ({ LoadingSpinner: () => <div data-testid="loading-spinner" /> }));
vi.mock("@/components/ui/sidebar", () => ({
  SidebarProvider: ({
    children,
    className,
  }: {
    children: React.ReactNode;
    className?: string;
  }) => <div className={className} data-testid="sidebar-provider">{children}</div>,
  SidebarTrigger: () => <button data-testid="button-sidebar-toggle" />,
  useSidebar: () => ({ state: "expanded" }),
}));

const authState = vi.hoisted(() => ({ isAuthenticated: true, isLoading: false, isAppUserLoaded: true }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ ...authState }) }));
vi.mock("@/hooks/useEmailCheck", () => ({ useEmailCheck: vi.fn() }));
vi.mock("@/hooks/useNavigationBreadcrumb", () => ({ useNavigationBreadcrumb: vi.fn() }));
vi.mock("@/hooks/useOfflineDropNotifier", () => ({ useOfflineDropNotifier: vi.fn() }));

vi.mock("@/pages/not-found", () => ({ default: () => <div>Not Found</div> }));
// A mock factory runs once per file, resetModules or not, so each page below
// can be seen loading in one test only.
const loadedPages = vi.hoisted(() => new Set<string>());
vi.mock("@/pages/Timeline", () => {
  loadedPages.add("Timeline");
  return { default: () => <div data-testid="timeline-page">Timeline</div> };
});
vi.mock("@/pages/LogWorkout", () => {
  loadedPages.add("LogWorkout");
  return { default: () => <div data-testid="log-workout-page">Log Workout</div> };
});
vi.mock("@/pages/Settings", () => {
  loadedPages.add("Settings");
  return { default: () => <div data-testid="settings-page">Settings</div> };
});
vi.mock("@/pages/Analytics", () => {
  loadedPages.add("Analytics");
  return { default: () => <div data-testid="analytics-page">Analytics</div> };
});
vi.mock("@/pages/Review", () => {
  loadedPages.add("Review");
  return { default: () => <div>Review</div> };
});
vi.mock("@/pages/Landing", () => ({ default: () => <div>Landing</div> }));
vi.mock("@/pages/Privacy", () => ({ default: () => <div>Privacy</div> }));

async function loadApp() {
  const mod = await import("./App");
  return mod.default;
}

/**
 * `/` imports Timeline twice at once, from `lazy` and from the preload, and
 * Vitest gives the second of two concurrent imports the real page instead of
 * the mock. Importing it first means both get the mock.
 */
async function resetModulesWithTimelineMocked() {
  vi.resetModules();
  await import("@/pages/Timeline");
}

describe("page preload while the user row loads", () => {
  beforeEach(() => {
    vi.resetModules();
    loadedPages.clear();
    authState.isLoading = true;
    (globalThis as typeof globalThis & { Cypress?: unknown }).Cypress = {};
  });

  afterEach(() => {
    authState.isLoading = false;
    globalThis.history.replaceState(null, "", "/");
    delete (globalThis as typeof globalThis & { Cypress?: unknown }).Cypress;
  });

  it.each([
    ["/", "Timeline", "timeline-page"],
    ["/log", "LogWorkout", "log-workout-page"],
  ])("loads only the page at %s before the user arrives, then renders it", async (path, page, testId) => {
    globalThis.history.replaceState(null, "", path);
    const App = await loadApp();

    const { rerender } = render(<App />);

    await waitFor(() => expect([...loadedPages]).toEqual([page]));
    expect(screen.getByTestId("loading-spinner")).toBeInTheDocument();
    expect(screen.queryByTestId(testId)).not.toBeInTheDocument();

    authState.isLoading = false;
    rerender(<App />);
    expect(await screen.findByTestId(testId)).toBeInTheDocument();
  });

  it("preloads nothing for an unknown path", async () => {
    globalThis.history.replaceState(null, "", "/nowhere");
    const App = await loadApp();

    render(<App />);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(screen.getByTestId("loading-spinner")).toBeInTheDocument();
    expect(loadedPages.size).toBe(0);
  });
});

describe("page preload from a link", () => {
  beforeEach(async () => {
    await resetModulesWithTimelineMocked();
    loadedPages.clear();
    (globalThis as typeof globalThis & { Cypress?: unknown }).Cypress = {};
  });

  afterEach(() => {
    globalThis.history.replaceState(null, "", "/");
    delete (globalThis as typeof globalThis & { Cypress?: unknown }).Cypress;
  });

  async function renderTimeline() {
    const App = await loadApp();
    const view = render(<App />);
    await screen.findByTestId("timeline-page");
    return view;
  }

  it.each([
    ["pointed at", fireEvent.pointerOver, "Settings", "settings"],
    ["focused", fireEvent.focusIn, "Analytics", "analytics"],
  ])("loads a page when its link is %s, then opens it without the spinner", async (_how, fire, page, slug) => {
    await renderTimeline();
    expect(loadedPages).not.toContain(page);

    fire(screen.getByTestId(`${slug}-link-label`));
    await waitFor(() => expect(loadedPages).toContain(page));
    // The preload stores the page just after its module is evaluated.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByTestId("timeline-page")).toBeInTheDocument();

    act(() => {
      globalThis.history.pushState(null, "", `/${slug}`);
    });
    expect(screen.getByTestId(`${slug}-page`)).toBeInTheDocument();
    expect(screen.queryByTestId("loading-spinner")).not.toBeInTheDocument();
  });

  it("ignores links to other sites, and stops listening after unmount", async () => {
    const { unmount } = await renderTimeline();

    fireEvent.pointerOver(screen.getByTestId("external-link"));
    const link = screen.getByTestId("review-link");
    unmount();
    document.body.append(link);
    fireEvent.pointerOver(link);
    link.remove();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(loadedPages).not.toContain("Review");
  });
});

describe("App providers", () => {
  beforeEach(async () => {
    showSpy.mockClear();
    await resetModulesWithTimelineMocked();
    vi.unstubAllEnvs();
    delete (globalThis as typeof globalThis & { Cypress?: unknown }).Cypress;
  });

  it("renders the same base provider stack when auth is bypassed", async () => {
    (globalThis as typeof globalThis & { Cypress?: unknown }).Cypress = {};
    const App = await loadApp();

    render(<App />);

    expect(screen.getByTestId("query-provider")).toBeInTheDocument();
    expect(screen.getByTestId("theme-provider")).toBeInTheDocument();
    expect(screen.getByTestId("tooltip-provider")).toBeInTheDocument();
    expect(screen.queryByTestId("clerk-provider")).not.toBeInTheDocument();
    expect(await screen.findByTestId("timeline-page")).toBeInTheDocument();
    expect(screen.getByTestId("toaster")).toBeInTheDocument();
    expect(screen.getByTestId("offline-indicator")).toBeInTheDocument();
  });

  it("keeps the same app shell composition when auth is enabled", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_123");
    const App = await loadApp();

    render(<App />);

    expect(screen.getByTestId("clerk-provider")).toBeInTheDocument();
    expect(screen.getByTestId("query-provider")).toBeInTheDocument();
    expect(screen.getByTestId("theme-provider")).toBeInTheDocument();
    expect(screen.getByTestId("tooltip-provider")).toBeInTheDocument();
    expect(await screen.findByTestId("timeline-page")).toBeInTheDocument();
    expect(screen.getByTestId("toaster")).toBeInTheDocument();
    expect(screen.getByTestId("offline-indicator")).toBeInTheDocument();
    expect(showSpy).toHaveBeenCalledWith("signed-in");
  });

  it("keeps authenticated pages constrained to the main scroll region", async () => {
    (globalThis as typeof globalThis & { Cypress?: unknown }).Cypress = {};
    const App = await loadApp();

    render(<App />);

    const mainContent = document.querySelector("#main-content");
    const sidebarProvider = screen.getByTestId("sidebar-provider");
    expect(sidebarProvider.parentElement).toHaveClass("flex", "h-svh", "min-h-0", "flex-col", "overflow-hidden");
    expect(sidebarProvider).toHaveClass("min-h-0", "flex-1", "overflow-hidden");
    expect(sidebarProvider).not.toHaveClass("h-svh");
    expect(mainContent).toHaveClass("min-h-0", "flex-1", "overflow-y-auto", "overflow-x-hidden");
    expect(mainContent?.parentElement).toHaveClass("min-h-0", "flex-1", "min-w-0", "flex-col");
    expect(document.documentElement).toHaveClass("app-shell-locked");
  });
});
