import ReactMarkdown, { type Components, type Options } from "react-markdown";
import rehypeSanitize from "rehype-sanitize";

const SANITIZE_PLUGINS = [rehypeSanitize];

/** An image's description, in place of the image. */
const altText: Components["img"] = ({ alt }) => alt;

interface AiMarkdownProps {
  readonly content: string;
  readonly remarkPlugins?: Options["remarkPlugins"];
  /** How to render particular elements. Images can't be brought back this way. */
  readonly components?: Omit<Components, "img">;
}

/**
 * Text the AI wrote, rendered as Markdown. The only way to do it: lint refuses
 * react-markdown anywhere else, so every surface gets the same treatment.
 *
 * AI text is untrusted. A document, a photo or a synced title the model read
 * can steer what it writes, so:
 * - rehype-sanitize strips script tags, event handlers and javascript:/data:
 *   URLs, so nothing in it can run in the athlete's session (C2).
 * - Images show as their description. An image loads by itself: the browser
 *   requests whatever address the text names as soon as it is shown, with the
 *   athlete's cookies when that is this app's own API. The coach never has a
 *   real one to show.
 *
 * It pulls in react-markdown (~122 kB raw), so load it lazily from anything
 * that isn't already behind a lazy boundary.
 */
export function AiMarkdown({ content, remarkPlugins, components }: AiMarkdownProps) {
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={SANITIZE_PLUGINS}
      components={{ ...components, img: altText }}
    >
      {content}
    </ReactMarkdown>
  );
}
