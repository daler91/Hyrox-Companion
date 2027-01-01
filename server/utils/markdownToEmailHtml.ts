import { sanitizeHtml, withoutWebAddresses } from "./sanitize";

/**
 * Render the small Markdown subset the coach writes into email-safe HTML.
 *
 * The input is model output, so everything is entity-escaped FIRST and the
 * conversion only ever emits tags of its own: `#`/`##`/`###` headings,
 * `**bold**`, `-`/`*` bullets, `1.` numbered items, and blank-line separated
 * paragraphs. Code, tables and raw HTML stay as literal text, and web addresses
 * don't survive (withoutWebAddresses). No markdown library is installed
 * server-side and this covers the four-section shape `coachInsightsService`
 * asks for.
 *
 * Every line is trimmed before matching, so each block pattern separates its
 * marker from a capture that starts at a non-space character — the whitespace
 * run and the content can't overlap, which keeps the matching linear.
 */
export function markdownToEmailHtml(markdown: string): string {
  const lines = sanitizeHtml(markdown).replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  const out: string[] = [];
  let list: "ul" | "ol" | null = null;
  let paragraph: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    out.push(`<p>${inline(paragraph.join(" "))}</p>`);
    paragraph = [];
  };
  const closeList = () => {
    if (!list) return;
    out.push(`</${list}>`);
    list = null;
  };
  const openList = (kind: "ul" | "ol") => {
    if (list === kind) return;
    closeList();
    list = kind;
    out.push(`<${kind}>`);
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (line === "") {
      flushParagraph();
      closeList();
      continue;
    }

    const heading = /^(#{1,3})\s+(\S.*)$/u.exec(line);
    if (heading) {
      flushParagraph();
      closeList();
      const level = heading[1].length + 1; // "#" is the email's h2; h1 is the header
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }

    const bullet = /^[-*•]\s+(\S.*)$/u.exec(line);
    if (bullet) {
      flushParagraph();
      openList("ul");
      out.push(`<li>${inline(bullet[1])}</li>`);
      continue;
    }

    const numbered = /^\d{1,3}[.)]\s+(\S.*)$/u.exec(line);
    if (numbered) {
      flushParagraph();
      openList("ol");
      out.push(`<li>${inline(numbered[1])}</li>`);
      continue;
    }

    closeList();
    paragraph.push(line);
  }

  flushParagraph();
  closeList();
  return out.join("\n");
}

/**
 * `**bold**` only; an unmatched `**` is left as typed. Every word of the text
 * comes through here, so this is where web addresses go. A block that had one
 * loses its bold: markers inside an address ("name.**com**") would hide it from
 * the check and then vanish, leaving the address whole.
 */
function inline(text: string): string {
  const plain = text.replaceAll("**", "");
  const safe = withoutWebAddresses(plain);
  if (safe !== plain) return safe;
  return text.replaceAll(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
}
