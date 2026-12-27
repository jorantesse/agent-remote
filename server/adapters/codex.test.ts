import { describe, expect, it } from "vitest";
import { applyChatEvent, emptyChatState } from "../../shared/chat.js";
import type { ChatEvent } from "../../shared/protocol.js";
import {
  approvalCard,
  codexInput,
  CodexItems,
  codexUsage,
  diffEdits,
  dynamicTools,
  insideFolder,
  isReadOnlyCommand,
  modePolicy,
  unwrapShell,
} from "./codex.js";

const fold = (events: ChatEvent[]) => events.reduce(applyChatEvent, emptyChatState());

describe("unwrapShell", () => {
  it.each([
    ["/usr/bin/zsh -lc 'touch a && echo b'", "touch a && echo b"],
    ["/usr/bin/zsh -lc ls", "ls"],
    [`bash -c "echo \\"hi\\" \\$HOME"`, 'echo "hi" $HOME'],
    ["ls -la", "ls -la"],
    // Not one clean quoted word → left alone rather than misquoted.
    [`bash -lc 'a'"'"'b'`, `bash -lc 'a'"'"'b'`],
  ])("%s", (raw, out) => expect(unwrapShell(raw)).toBe(out));
});

describe("isReadOnlyCommand", () => {
  it.each(["ls", "ls -la src", "cat a.txt | head -5", "rg -n foo src", "sed -n '1,20p' a.ts", "git status", "git diff HEAD~1"])(
    "allows %s",
    (c) => expect(isReadOnlyCommand(c)).toBe(true),
  );
  it.each([
    "touch a",
    "cat a > b",
    "ls; rm -rf x",
    "ls && rm x",
    "ls & rm x",
    "ls\nrm x",
    "cat $(rm x)",
    "cat `rm x`",
    "ls | xargs rm",
    "lsof",
    "rg --pre ./evil foo",
    "sed -n 'w out' a",
    "sed -i 1d a",
    "git diff --output=x",
    "git log --ext-diff",
    "git checkout .",
    "git -c core.pager=x log",
    "find . -delete",
    "",
  ])("asks for %j", (c) => expect(isReadOnlyCommand(c)).toBe(false));
});

describe("insideFolder", () => {
  it.each([
    ["/w/a.txt", true],
    ["a/b.txt", true],
    ["/w/..foo", true],
    ["/w/../x", false],
    ["/wide/a", false],
    ["/w", false],
  ])("%s → %s", (p, ok) => expect(insideFolder("/w/", p)).toBe(ok));
});

describe("diffEdits", () => {
  it("splits hunks into old/new pairs, keeping context on both sides", () => {
    expect(diffEdits("@@ -1,2 +1,2 @@\n hi\n-there\n+world\n@@ -9 +9,2 @@\n x\n+y\n\\ No newline at end of file\n")).toEqual([
      { oldText: "hi\nthere", newText: "hi\nworld" },
      { oldText: "x", newText: "x\ny" },
    ]);
  });
});

describe("CodexItems", () => {
  it("streams prose, then starts a new message after a tool", () => {
    const t = new CodexItems();
    const state = fold([
      ...t.started({ type: "reasoning", id: "r" }),
      ...t.delta("r", "thinking", "hmm"),
      ...t.completed({ type: "reasoning", id: "r", summary: ["hmm"] }),
      ...t.delta("m", "text", "On it"),
      ...t.completed({ type: "agentMessage", id: "m", text: "On it" }),
      ...t.started({ type: "commandExecution", id: "c", command: "/bin/bash -lc 'exit 3'" }),
      ...t.output("c", "par"),
      ...t.completed({ type: "commandExecution", id: "c", status: "failed", aggregatedOutput: "partial", exitCode: 3 }),
      ...t.delta("m2", "text", "Done"),
      ...t.end(),
    ]);
    expect(state.messages.map((m) => m.parts)).toEqual([
      [
        { type: "thinking", text: "hmm" },
        { type: "text", text: "On it" },
        { type: "tool", toolId: "c", name: "Bash", args: { command: "exit 3" }, output: "partial\n(exit code 3)", status: "error" },
      ],
      [{ type: "text", text: "Done" }],
    ]);
  });

  it("rebuilds a transcript from completed items alone (resume)", () => {
    const t = new CodexItems();
    const state = fold([
      ...t.completed({ type: "agentMessage", id: "m", text: "hey" }),
      ...t.completed({
        type: "fileChange",
        id: "f",
        status: "completed",
        changes: [
          { path: "/w/a", kind: { type: "add" }, diff: "x\n" },
          { path: "/w/b", kind: { type: "update", move_path: null }, diff: "@@\n-1\n+2\n" },
        ],
      }),
      ...t.end(),
    ]);
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].parts).toMatchObject([
      { type: "text", text: "hey" },
      { toolId: "f", name: "Write", status: "done", args: { file_path: "/w/a", content: "x\n" } },
      { toolId: "f#1", name: "Edit", status: "done", args: { edits: [{ oldText: "1", newText: "2" }] } },
    ]);
  });
});

describe("approvalCard", () => {
  it("names the rule an always-allow saves and round-trips it", () => {
    const card = approvalCard("item/commandExecution/requestApproval", {
      itemId: "c",
      command: "/bin/zsh -lc 'npm test'",
      proposedExecpolicyAmendment: ["npm", "test"],
    })!;
    expect(card.request).toMatchObject({ toolId: "c", tool: { name: "Bash", args: { command: "npm test" } } });
    expect(card.request.options!.map((o) => o.intent)).toEqual(["accept", "always", "reject"]);
    expect(card.request.options![1].detail).toContain("npm test");
    const a = (value: string) => ({ type: "ui-response" as const, requestId: "x", value });
    expect(card.reply(a("allow"), true)).toEqual({ decision: "accept" });
    expect(card.reply(a("deny"), false)).toEqual({ decision: "decline" });
    expect(card.reply(a("always"), true)).toEqual({
      decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["npm", "test"] } },
    });
  });

  it("lists every file of a multi-file patch", () => {
    const card = approvalCard("item/fileChange/requestApproval", { itemId: "f" }, {
      type: "fileChange",
      id: "f",
      changes: [
        { path: "/w/a", kind: { type: "add" }, diff: "x" },
        { path: "/etc/b", kind: { type: "delete" }, diff: "y" },
      ],
    })!;
    expect(card.request.title).toContain("2 files");
    expect(card.request.message).toContain("/etc/b");
  });

  it("maps question answers back to codex's ids; cancel answers nothing", () => {
    const card = approvalCard("item/tool/requestUserInput", {
      questions: [{ id: "q1", header: "H", question: "Which?", options: [{ label: "A", description: "" }] }],
    })!;
    const base = { type: "ui-response" as const, requestId: "x" };
    expect(card.request.kind).toBe("questions");
    expect(card.reply({ ...base, answers: { "Which?": "A" } }, false)).toEqual({ answers: { q1: { answers: ["A"] } } });
    expect(card.reply({ ...base, cancelled: true }, false)).toEqual({ answers: {} });
  });

  it("denied permissions grant nothing", () => {
    const card = approvalCard("item/permissions/requestApproval", { permissions: { network: { enabled: true }, fileSystem: null } })!;
    const base = { type: "ui-response" as const, requestId: "x" };
    expect(card.reply({ ...base, value: "deny" }, false)).toEqual({ permissions: {}, scope: "turn" });
    expect(card.reply({ ...base, value: "always" }, true)).toEqual({ permissions: { network: { enabled: true } }, scope: "session" });
  });

  it("refuses requests it has no UI for", () => {
    expect(approvalCard("mcpServer/elicitation/request", { mode: "form", requestedSchema: { required: ["x"] } })).toBeNull();
    expect(approvalCard("attestation/generate", {})).toBeNull();
  });
});

it("only `full` never asks, only `auto` relies on the sandbox", () => {
  expect(modePolicy("default")).toMatchObject({ approvalPolicy: "untrusted" });
  expect(modePolicy("plan")).toMatchObject({ approvalPolicy: "untrusted" });
  expect(modePolicy("full")).toMatchObject({ approvalPolicy: "never" });
  expect(modePolicy("auto")).toMatchObject({ approvalPolicy: "on-request", sandbox: "workspace-write" });
});

it("codexUsage maps windows onto the keys Continuity checks", () => {
  const u = codexUsage({
    planType: "plus",
    primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1_800_000_000 },
    secondary: { usedPercent: 95, windowDurationMins: 10080, resetsAt: null },
  });
  expect(u).toMatchObject({ available: true, subscriptionType: "plus" });
  expect(u.windows.map((w) => [w.key, w.utilization, w.windowMs])).toEqual([
    ["five_hour", 40, 18_000_000],
    ["seven_day", 95, 604_800_000],
  ]);
  expect(codexUsage(null).available).toBe(false);
});

it("codexInput carries images as data urls and drops unresolved ones", () => {
  expect(
    codexInput("hi", [{ id: "1", mediaType: "image/png", data: "QUJD" }, { id: "2", mediaType: "image/png" }]),
  ).toEqual([
    { type: "text", text: "hi", text_elements: [] },
    { type: "image", url: "data:image/png;base64,QUJD" },
  ]);
});

it("dynamicTools yields plain JSON schema with required params", () => {
  const [ns] = dynamicTools({
    name: "agent-remote",
    tools: [
      {
        name: "t",
        description: "d",
        params: { a: { type: "string", description: "x" }, b: { type: "number", description: "y", optional: true } },
        run: async () => "",
      },
    ],
  }) as { name: string; tools: { inputSchema: Record<string, unknown> }[] }[];
  expect(ns.name).toBe("agent-remote");
  expect(ns.tools[0].inputSchema).toMatchObject({ type: "object", required: ["a"], properties: { a: { type: "string" }, b: { type: "number" } } });
});
