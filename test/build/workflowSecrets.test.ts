// @vitest-environment node
/**
 * A workflow that runs on pull requests, or on a push to any branch, runs
 * whatever that branch contains before anyone has reviewed it. It may read only
 * the secrets listed here: never an AI or Strava key, a database URL or the
 * Play Store's signing keys. `cypress.yml` used to pass the Gemini and Strava
 * keys to its test server, though the suite passes without them.
 *
 * This catches a slip, not an attacker: whoever can push a branch can edit its
 * workflows too. A secret no workflow reads should also be deleted from the
 * repository's settings.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const WORKFLOWS_DIR = path.resolve(import.meta.dirname, "../../.github/workflows");

const ALLOWED_BEFORE_REVIEW = new Set([
  "ANDROID_TEST_KEYSTORE_BASE64",
  "BEARER_TOKEN",
  "CLERK_PUBLISHABLE_KEY",
  "CYPRESS_RECORD_KEY",
  "GITHUB_TOKEN",
  "SENTRY_DSN",
  "SONAR_TOKEN",
  "VITE_SENTRY_DSN",
]);

// The repo has no YAML parser, so these read the triggers by layout: on lines of
// their own under `on:`, or inline as in `on: [push]`. A push to `main` is taken
// as reviewed, and so is a tag, because its workflow must first find the commit
// on `main` (the last test). A push limited in any other way is checked.
const PULL_REQUEST = /^(?:on:.*\b|[ -]{1,4})pull_request/m;
const PUSH = /^(?:on:.*\b|[ -]{1,4})push\b/m;
const REVIEWED_PUSH =
  /^ {2}push:\n {4}(?:tags:|branches:(?: \[ ?"?main"? ?\]|\n {6}- main\n(?! {6}-)))/m;

function runsBeforeReview(workflow: string): boolean {
  return PULL_REQUEST.test(workflow) || (PUSH.test(workflow) && !REVIEWED_PUSH.test(workflow));
}

/** The secrets a workflow reads. Ways of passing all of them count as themselves. */
function secretsRead(workflow: string): string[] {
  const uses = workflow.matchAll(/\bsecrets(?:\.(\w+)|: inherit|\[|\))/g);
  return [...uses].map((match) => match[1] ?? match[0]);
}

const workflows = readdirSync(WORKFLOWS_DIR)
  .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
  .map((name) => ({ name, text: readFileSync(path.join(WORKFLOWS_DIR, name), "utf8") }));

const beforeReview = workflows.filter(({ text }) => runsBeforeReview(text));

describe("workflow secrets", () => {
  it("tells workflows that run before review from those that don't", () => {
    const names = beforeReview.map(({ name }) => name);
    expect(names).toContain("cypress.yml");
    expect(names).not.toContain("mobile-release.yml");
  });

  it.each([
    [true, "every push", "on: push\n"],
    [true, "an inline list", "on: [workflow_dispatch, push]\n"],
    [true, "a push limited only by path", "on:\n  push:\n    paths:\n      - server/**\n"],
    [
      true,
      "main and other branches",
      "on:\n  push:\n    branches:\n      - main\n      - feat/**\n",
    ],
    [false, "main alone", "on:\n  push:\n    branches:\n      - main\n\njobs:\n"],
  ])("answers %s for a workflow that runs on %s", (expected, _style, workflow) => {
    expect(runsBeforeReview(workflow)).toBe(expected);
  });

  it.each(beforeReview.map(({ name, text }) => [name, text] as const))(
    "%s reads only secrets that unreviewed code may see",
    (_name, text) => {
      expect(secretsRead(text).filter((name) => !ALLOWED_BEFORE_REVIEW.has(name))).toEqual([]);
    },
  );

  // Such a workflow never runs on a pull request, so nothing else would notice.
  it.each(
    workflows
      .filter(({ text }) => /^ {4}tags:/m.test(text))
      .map(({ name, text }) => [name, text] as const),
  )("%s refuses a tag that isn't on main before it reads a secret", (_name, text) => {
    const steps = text.slice(text.indexOf("\n    steps:"));
    const check = steps.indexOf("git merge-base --is-ancestor HEAD origin/main");
    expect(check).toBeGreaterThan(-1);
    expect(steps.slice(0, check)).toContain("fetch-depth: 0");
    expect(steps.slice(0, check)).not.toMatch(/\bsecrets\./);
  });
});
