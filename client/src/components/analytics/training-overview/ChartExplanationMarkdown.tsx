import { AiMarkdown } from "@/components/AiMarkdown";

/**
 * An Overview chart's AI reading rendered as Markdown. This is its own module
 * so ChartExplanation can load it lazily: react-markdown and rehype-sanitize
 * (~122 kB raw / ~37 kB gzip) then download only once an explanation is shown,
 * not on every /analytics visit.
 */
export default function ChartExplanationMarkdown({ content }: { readonly content: string }) {
  return <AiMarkdown content={content} />;
}
