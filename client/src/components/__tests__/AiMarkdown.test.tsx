import { render } from "@testing-library/react";
import remarkGfm from "remark-gfm";
import { describe, expect, it } from "vitest";

import { AiMarkdown } from "../AiMarkdown";

/** Anything the browser would fetch by itself; React hoists a preload for an image it renders. */
const SELF_LOADING =
  "img, picture, source, video, audio, iframe, object, embed, link[rel='preload']";

describe("AiMarkdown", () => {
  it("renders ordinary Markdown", () => {
    const { container } = render(
      <AiMarkdown content={"## On track\n\nKeep **easy** days easy.\n\n- Row\n- Ski"} />,
    );

    expect(container.querySelector("h2")).toHaveTextContent("On track");
    expect(container.querySelector("strong")).toHaveTextContent("easy");
    expect(container.querySelectorAll("li")).toHaveLength(2);
  });

  // The address is fetched the moment the text is shown, with no tap: the
  // athlete's own cookies go with it when it points at this app.
  it.each([
    ["another site", "![pacing chart](https://example.test/log?d=secret)"],
    ["this app's own API", "![pacing chart](/api/v1/race-prediction?refresh=1)"],
    ["a protocol-relative address", "![pacing chart](//example.test/x)"],
    ["a reference", "![pacing chart][ref]\n\n[ref]: https://example.test/x"],
    ["inside a link", "[![pacing chart](https://example.test/x)](https://example.test/y)"],
  ])("shows an image from %s as its description, loading nothing", (_from, content) => {
    const { container } = render(<AiMarkdown content={content} />);

    expect(document.querySelectorAll(SELF_LOADING)).toHaveLength(0);
    expect(container).toHaveTextContent("pacing chart");
  });

  it("shows nothing for an image with no description", () => {
    const { container } = render(<AiMarkdown content="![](https://example.test/x)" />);

    expect(document.querySelectorAll(SELF_LOADING)).toHaveLength(0);
    expect(container).toHaveTextContent("");
  });

  it("keeps images out even when a caller sets its own elements", () => {
    const components = {
      table: (props: object) => <table data-testid="own-table" {...props} />,
      img: (props: object) => <img alt="" {...props} />,
    };
    const { container, getByTestId } = render(
      <AiMarkdown
        content={"| a |\n| - |\n| ![chart](https://example.test/x) |"}
        remarkPlugins={[remarkGfm]}
        components={components}
      />,
    );

    expect(getByTestId("own-table")).toHaveTextContent("chart");
    expect(container.querySelector("img")).toBeNull();
  });

  it("still strips scripts and unsafe links", () => {
    const code = "alert(1)";
    const { container } = render(
      <AiMarkdown
        content={`[tap](javascript:${code})\n\n<script>${code}</script>\n\n<b onclick='${code}'>hi</b>`}
      />,
    );

    expect(container.querySelector("script, [onclick], [href^='javascript:']")).toBeNull();
    // Without the sanitizer, the tags would show as text.
    expect(container).toHaveTextContent(/^tap hi$/);
  });
});
