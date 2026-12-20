import type { TimelineAnnotation } from "@shared/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";

import { AnnotationsDialog } from "../AnnotationsDialog";

// Mock the api module. The dialog calls list() on mount and create()
// / delete() on user interactions.
vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    api: {
      ...actual.api,
      timelineAnnotations: {
        list: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
      },
    },
  };
});

const mockApi = api.timelineAnnotations as unknown as {
  list: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
};

const DIALOG_TIMEOUT_MS = 10_000;

function renderDialog(props: { open?: boolean } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AnnotationsDialog open={props.open ?? true} onOpenChange={vi.fn()} />
    </QueryClientProvider>,
  );
}

describe("AnnotationsDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it(
    "renders the empty state when there are no annotations",
    async () => {
      mockApi.list.mockResolvedValue([]);
      renderDialog();
      expect(await screen.findByTestId("annotations-empty")).toHaveTextContent(
        /no annotations yet/i,
      );
    },
    DIALOG_TIMEOUT_MS,
  );

  it("lists existing annotations", async () => {
    const annotations: TimelineAnnotation[] = [
      {
        id: "a1",
        userId: "user-1",
        startDate: "2026-03-01",
        endDate: "2026-03-07",
        type: "injury",
        note: "Calf strain during sled push",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];
    mockApi.list.mockResolvedValue(annotations);
    renderDialog();

    const item = await screen.findByTestId("annotation-item-a1");
    expect(item).toHaveTextContent(/injury/i);
    expect(item).toHaveTextContent("Mar 1, 2026 – Mar 7, 2026 · 7 days");
    expect(item).toHaveTextContent("Calf strain during sled push");
  });

  it("calls create() when the user submits the form", async () => {
    mockApi.list.mockResolvedValue([]);
    mockApi.create.mockResolvedValue({
      id: "new",
      userId: "user-1",
      startDate: "2026-05-01",
      endDate: "2026-05-03",
      type: "injury",
      note: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } satisfies TimelineAnnotation);

    renderDialog();
    await screen.findByTestId("annotations-empty");

    const user = userEvent.setup();
    // Type text in the start/end inputs. They're native <input type="date">
    // which react-testing-library doesn't support natively for typing;
    // use fireEvent-style direct input change instead.
    const startInput = screen.getByTestId("input-annotation-start");
    const endInput = screen.getByTestId("input-annotation-end");
    // The dialog initializes both dates to today — override them for the test.
    await user.clear(startInput);
    await user.type(startInput, "2026-05-01");
    await user.clear(endInput);
    await user.type(endInput, "2026-05-03");

    await user.click(screen.getByTestId("button-create-annotation"));

    await waitFor(() => {
      expect(mockApi.create).toHaveBeenCalled();
    });
    const arg = mockApi.create.mock.calls[0][0] as {
      type: string;
      startDate: string;
      endDate: string;
    };
    expect(arg).toMatchObject({
      type: "injury",
      startDate: "2026-05-01",
      endDate: "2026-05-03",
    });
  });

  // U36 (CODEBASE_ANALYSIS_2026-10-03): the card's Edit opened the create
  // form, so extending an injury added a second, overlapping annotation.
  describe("opened on an annotation to edit", () => {
    const INJURY: TimelineAnnotation = {
      id: "a1",
      userId: "user-1",
      startDate: "2026-03-01",
      endDate: "2026-03-07",
      type: "illness",
      note: "Flu",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    function renderEditing(editingAnnotation: TimelineAnnotation | null = INJURY) {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      const view = (editing: TimelineAnnotation | null) => (
        <QueryClientProvider client={queryClient}>
          <AnnotationsDialog open onOpenChange={vi.fn()} editingAnnotation={editing} />
        </QueryClientProvider>
      );
      const result = render(view(editingAnnotation));
      return {
        ...result,
        rerenderWith: (editing: TimelineAnnotation | null) => {
          result.rerender(view(editing));
        },
      };
    }

    it("loads the annotation and saves changes to it instead of adding one", async () => {
      mockApi.list.mockResolvedValue([INJURY]);
      mockApi.update.mockResolvedValue({ ...INJURY, endDate: "2026-03-14" });
      renderEditing();
      await screen.findByTestId("annotation-item-a1");

      expect(screen.getByText("Edit annotation")).toBeInTheDocument();
      expect(screen.getByTestId("input-annotation-start")).toHaveValue("2026-03-01");
      expect(screen.getByTestId("input-annotation-end")).toHaveValue("2026-03-07");
      expect(screen.getByTestId("input-annotation-note")).toHaveValue("Flu");
      expect(screen.getByTestId("select-annotation-type")).toHaveTextContent(/illness/i);

      const user = userEvent.setup();
      const endInput = screen.getByTestId("input-annotation-end");
      await user.clear(endInput);
      await user.type(endInput, "2026-03-14");
      await user.click(screen.getByRole("button", { name: "Save changes" }));

      await waitFor(() => {
        expect(mockApi.update).toHaveBeenCalledWith("a1", {
          type: "illness",
          startDate: "2026-03-01",
          endDate: "2026-03-14",
          note: "Flu",
        });
      });
      expect(mockApi.create).not.toHaveBeenCalled();
      // Back to a fresh create form once the change is saved.
      expect(await screen.findByRole("button", { name: "Add annotation" })).toBeInTheDocument();
      expect(screen.getByTestId("input-annotation-note")).toHaveValue("");
    });

    it("starts a fresh create form once the edit is closed", async () => {
      mockApi.list.mockResolvedValue([INJURY]);
      const { rerenderWith } = renderEditing();
      await screen.findByTestId("annotation-item-a1");

      rerenderWith(null);

      expect(screen.getByRole("button", { name: "Add annotation" })).toBeInTheDocument();
      expect(screen.getByTestId("input-annotation-note")).toHaveValue("");
      expect(screen.getByTestId("select-annotation-type")).toHaveTextContent(/injury/i);
    });
  });

  it("calls delete() when the user clicks a trash button", async () => {
    const annotations: TimelineAnnotation[] = [
      {
        id: "a1",
        userId: "user-1",
        startDate: "2026-03-01",
        endDate: "2026-03-07",
        type: "injury",
        note: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];
    mockApi.list.mockResolvedValue(annotations);
    mockApi.delete.mockResolvedValue({ success: true });

    renderDialog();
    await screen.findByTestId("annotation-item-a1");

    const user = userEvent.setup();
    await user.click(screen.getByTestId("button-delete-annotation-a1"));
    await user.click(screen.getByTestId("confirm-delete-annotation"));

    await waitFor(() => {
      expect(mockApi.delete).toHaveBeenCalledWith("a1");
    });
  });

  // The confirm button is a Radix AlertDialogAction, which closes its dialog
  // on click. Unless that is held back, the dialog is gone before the delete
  // starts and its spinner is never seen.
  it("keeps the delete confirmation open and busy until the delete settles", async () => {
    const annotations: TimelineAnnotation[] = [
      {
        id: "a1",
        userId: "user-1",
        startDate: "2026-03-01",
        endDate: "2026-03-07",
        type: "injury",
        note: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];
    mockApi.list.mockResolvedValue(annotations);
    const pendingDelete = Promise.withResolvers<{ success: boolean }>();
    mockApi.delete.mockReturnValue(pendingDelete.promise);

    renderDialog();
    await screen.findByTestId("annotation-item-a1");

    const user = userEvent.setup();
    await user.click(screen.getByTestId("button-delete-annotation-a1"));
    await user.click(screen.getByTestId("confirm-delete-annotation"));

    await waitFor(() => {
      expect(mockApi.delete).toHaveBeenCalledWith("a1");
    });
    expect(screen.getByRole("alertdialog")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByTestId("confirm-delete-annotation")).toBeDisabled();

    pendingDelete.resolve({ success: true });

    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });
  });
});
