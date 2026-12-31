import type { Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { AiMarkdown } from "@/components/AiMarkdown";

/**
 * GFM gives the coach tables (pacing splits, a week's sessions), strikethrough
 * and task lists, which plain CommonMark printed as pipes and tildes. A table
 * wider than the bubble scrolls instead of squashing its columns on a phone.
 */
const MARKDOWN_PLUGINS = [remarkGfm];
const MARKDOWN_COMPONENTS: Components = {
  table: ({ node: _node, ...props }) => (
    <div className="my-2 max-w-full overflow-x-auto">
      <table {...props} />
    </div>
  ),
};

/**
 * A coach reply rendered as markdown. Its own module so ChatMessage can load it
 * lazily: react-markdown, remark-gfm and rehype-sanitize then stay out of the
 * Timeline chunk, which reaches ChatMessage through the workout sheets' coach
 * chat (PF8, CODEBASE_ANALYSIS_2026-10-03). AiMarkdown makes the untrusted text
 * safe to show.
 */
export default function ChatMarkdown({ content }: { readonly content: string }) {
  return (
    <AiMarkdown content={content} remarkPlugins={MARKDOWN_PLUGINS} components={MARKDOWN_COMPONENTS} />
  );
}
