import type { ComponentProps } from "react";

/**
 * A `<ul>` for a list of data (entries, items, facts) that VoiceOver still
 * reads as a list.
 *
 * Tailwind's preflight sets `list-style: none` on every list, and Safari
 * answers that by dropping the list role: VoiceOver stops announcing
 * "list, N items" and its list shortcuts skip the element. Stating the role
 * puts it back. ARIA in HTML allows `role="list"` on a `<ul>` for exactly this
 * case (https://www.w3.org/TR/html-aria/, "Avoid specifying redundant roles").
 *
 * A list with visible bullets (`list-disc`) keeps its role and needs none of
 * this.
 */
export function DataList(props: Readonly<ComponentProps<"ul">>) {
  return <ul role="list" {...props} />; // NOSONAR typescript:S6822 reads the role as redundant; in Safari it is not (see above)
}
