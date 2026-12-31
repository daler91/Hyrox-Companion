/**
 * How much coaching material an athlete may keep. A leaf module on purpose,
 * like `shared/athleteFacts.ts`, so the client can use it without pulling the
 * schema barrel into its bundle.
 *
 * Each material is stored whole, then cut into excerpts that each carry a
 * 3,072-number embedding, so what it costs to keep and to embed grows with its
 * text. Without a cap, one account could add documents as fast as the rate
 * limit let it: tens of gigabytes a day.
 */

/** Materials an athlete may keep. */
export const MAX_COACHING_MATERIALS = 50;

/** Characters across all of an athlete's materials: some 2,500 pages. */
export const MAX_COACHING_MATERIALS_TOTAL_CHARS = 5_000_000;

/** What the athlete is told when a new or longer material would go over either cap. */
export const COACHING_MATERIAL_LIMIT_MESSAGE =
  `You can keep up to ${MAX_COACHING_MATERIALS} coaching materials, with ${MAX_COACHING_MATERIALS_TOTAL_CHARS / 1_000_000} million characters ` +
  "between them. Delete one you no longer need first.";
