import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { DataList } from "../data-list";

describe("DataList", () => {
  it("states the list role on a ul element, which Safari needs once the markers are gone", () => {
    render(
      <DataList aria-label="Facts your coach reads" className="space-y-2" data-testid="facts">
        <li>Left knee is sore</li>
        <li>Trains at 6am</li>
      </DataList>,
    );

    const list = screen.getByRole("list", { name: "Facts your coach reads" });
    expect(list.tagName).toBe("UL");
    expect(list).toHaveAttribute("role", "list");
    expect(list).toHaveClass("space-y-2");
    expect(list).toHaveAttribute("data-testid", "facts");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });
});
