import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ConfirmDialog } from "../ConfirmDialog";

function renderConfirm(props: { keepOpenOnConfirm?: boolean } = {}) {
  const onOpenChange = vi.fn();
  const onConfirm = vi.fn();
  render(
    <ConfirmDialog
      open
      onOpenChange={onOpenChange}
      title="Delete forever?"
      description="This cannot be undone."
      onConfirm={onConfirm}
      confirmTestId="confirm"
      {...props}
    />,
  );
  return { onOpenChange, onConfirm };
}

describe("ConfirmDialog", () => {
  it("asks to close as soon as Confirm is pressed", async () => {
    const { onOpenChange, onConfirm } = renderConfirm();

    await userEvent.setup().click(screen.getByTestId("confirm"));

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("leaves the close to the caller with keepOpenOnConfirm", async () => {
    const { onOpenChange, onConfirm } = renderConfirm({ keepOpenOnConfirm: true });

    await userEvent.setup().click(screen.getByTestId("confirm"));

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
