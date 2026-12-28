import { describe, expect, it } from "vitest";
import { decideFlow, prLabel } from "./autopr.js";

describe("decideFlow", () => {
  it("commits whenever the tree is dirty", () => {
    expect(decideFlow({ dirty: true, onMain: true, diffVsBase: false })).toBe(
      "commit",
    );
    expect(decideFlow({ dirty: true, onMain: false, diffVsBase: true })).toBe(
      "commit",
    );
  });

  it("opens a PR for an already-committed branch", () => {
    expect(decideFlow({ dirty: false, onMain: false, diffVsBase: true })).toBe(
      "pr-only",
    );
  });

  it("does nothing on a clean branch that matches the base", () => {
    expect(decideFlow({ dirty: false, onMain: false, diffVsBase: false })).toBe(
      "nothing",
    );
  });

  it("does nothing on a clean integration branch, whatever the base diff says", () => {
    // origin/main vs local main can differ (we're behind); that's a pull, not a PR.
    expect(decideFlow({ dirty: false, onMain: true, diffVsBase: true })).toBe(
      "nothing",
    );
  });
});

describe("prLabel", () => {
  it("links the PR when its url is known", () => {
    expect(prLabel({ prNumber: 34, prUrl: "https://x/pull/34" })).toBe("[PR #34](https://x/pull/34)");
    expect(prLabel({ prNumber: null, prUrl: "https://x/pull/34" })).toBe("[PR](https://x/pull/34)");
  });

  it("falls back to plain text", () => {
    expect(prLabel({ prNumber: 34, prUrl: null })).toBe("PR #34");
    expect(prLabel({ prNumber: null, prUrl: null })).toBe("PR");
  });
});
