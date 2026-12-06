import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { SidebarProvider, SidebarRail, SidebarTrigger } from "../sidebar";

const viewportState = vi.hoisted(() => ({ isMobile: false }));

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => viewportState.isMobile,
}));

// The toggle controls announce the action they will take ("Open sidebar" /
// "Close sidebar") rather than a static "Toggle Sidebar".
describe("sidebar toggle labels", () => {
  it("labels the desktop rail by the sidebar's open state and flips it on click", () => {
    viewportState.isMobile = false;
    render(
      <SidebarProvider>
        <SidebarRail />
      </SidebarProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Close sidebar" }));

    expect(screen.getByRole("button", { name: "Open sidebar" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close sidebar" })).not.toBeInTheDocument();
  });

  it("labels the rail Open sidebar when the sidebar starts collapsed", () => {
    viewportState.isMobile = false;
    render(
      <SidebarProvider defaultOpen={false}>
        <SidebarRail />
      </SidebarProvider>,
    );

    expect(screen.getByRole("button", { name: "Open sidebar" })).toBeInTheDocument();
  });

  it("labels the phone trigger by the drawer, not the desktop open state", () => {
    viewportState.isMobile = true;
    // Desktop state defaults to open; the phone drawer starts closed.
    render(
      <SidebarProvider>
        <SidebarTrigger data-testid="trigger" />
      </SidebarProvider>,
    );

    const trigger = screen.getByTestId("trigger");
    expect(trigger).toHaveAccessibleName("Open sidebar");

    fireEvent.click(trigger);

    expect(trigger).toHaveAccessibleName("Close sidebar");
  });
});
