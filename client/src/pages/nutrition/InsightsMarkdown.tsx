import { AiMarkdown } from "@/components/AiMarkdown";

/**
 * Stored nutrition insights rendered as Markdown. This is its own module so
 * NutritionInsightsPanel can load it lazily: react-markdown and rehype-sanitize
 * (~122 kB raw / ~37 kB gzip) then download only once there are insights to
 * show, not on every /nutrition visit.
 */
export default function InsightsMarkdown({ content }: { readonly content: string }) {
  return <AiMarkdown content={content} />;
}
