import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ChatAction, ChatEvent, ChatState, ChatUiRequest } from "../../shared/protocol.js";
import { SessionManager } from "../sessions/manager.js";
import { createCodexAdapter } from "./codex.js";
import type { HostTool } from "./types.js";
import { callCustom, callFn, FakeResponses, say, think, type FakeRequest } from "./codex.testkit.js";

// Live: the REAL `codex app-server` through the production SessionManager,
// against a scripted fake Responses API — no tokens, no login. Skips without codex.
let have = true;
try {
  execFileSync("codex", ["--version"], { stdio: "ignore" });
} catch {
  have = false;
}

const addFile = (name: string, line: string) =>
  callCustom("apply_patch", `*** Begin Patch\n*** Add File: ${name}\n+${line}\n*** End Patch`);

class Driver {
  readonly events: ChatEvent[] = [];
  resumeKey = "";
  id = "";
  exited = false;
  private waiters: (() => void)[] = [];
  constructor(private readonly manager: SessionManager, cwd: string, resume?: string) {
    const wake = () => this.waiters.splice(0).forEach((w) => w());
    manager.subscribe({
      onStarted: () => {},
      onOutput: () => {},
      onExit: (id) => {
        if (id === this.id) this.exited = true;
        wake();
      },
      onResumable: (id, key) => {
        if (!this.id || id === this.id) this.resumeKey ||= key;
      },
      onChatEvent: (id, e) => {
        if (id !== this.id) return;
        this.events.push(e);
        wake();
      },
    });
    this.id = manager.start("codex", { cwd, resume, appendSystemPrompt: "FRAMING-MARK" }).id;
  }
  get state(): ChatState {
    return this.manager.chatState(this.id)!;
  }
  act(action: ChatAction) {
    this.manager.chatAction(this.id, action);
  }
  async until(what: string, ok: () => boolean, ms = 10_000): Promise<void> {
    const end = Date.now() + ms;
    while (!ok()) {
      const left = end - Date.now();
      if (left <= 0)
        throw new Error(`timeout: ${what}\n${JSON.stringify(this.state.notices)}\n${JSON.stringify(this.events.slice(-6))}`);
      await new Promise<void>((r) => {
        const t = setTimeout(r, left);
        this.waiters.push(() => (clearTimeout(t), r()));
      });
    }
  }
  async turn(text: string) {
    const n = this.idles();
    this.act({ type: "prompt", text });
    await this.until(`turn "${text}"`, () => this.idles() > n);
  }
  private idles() {
    return this.events.filter((e) => e.type === "busy" && !e.busy).length;
  }
  async card(): Promise<ChatUiRequest> {
    await this.until("a card", () => this.state.pendingRequests.length > 0);
    return this.state.pendingRequests[0];
  }
  async answer(value: string, note?: string) {
    this.act({ type: "ui-response", requestId: (await this.card()).id, value, note });
  }
  tools() {
    return this.state.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool" ? [p] : [])));
  }
  texts() {
    return this.state.messages.map(
      (m) => `${m.role}: ${m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("|")}`,
    );
  }
}

const inputText = (r: FakeRequest) => JSON.stringify(r.input);

/** One isolated world per test (own API script, CODEX_HOME, manager), so a
 * reply left over in one can't shift another's — and they can run concurrently. */
async function world(body: (w: World) => Promise<void>): Promise<void> {
  const w = new World(await FakeResponses.start());
  try {
    await body(w);
  } finally {
    await w.close();
  }
}

class World {
  readonly ran: unknown[] = [];
  readonly manager: SessionManager;
  private dirs: string[] = [];
  private drivers: Driver[] = [];
  constructor(readonly api: FakeResponses) {
    const adapter = createCodexAdapter({
      enabled: true,
      command: "codex",
      // Never let a real key through, whatever the developer's shell exports.
      env: { CODEX_HOME: api.home, OPENAI_API_KEY: "", CODEX_API_KEY: "" },
    });
    this.manager = new SessionManager(new Map([["codex", adapter]]));
    const tools: HostTool[] = [
        { name: "peek", description: "d", params: {}, readOnly: true, run: async () => "peeked" },
        {
          name: "poke",
          description: "d",
          params: { what: { type: "string", description: "w" } },
          run: async (a) => (this.ran.push(a), "poked"),
        },
      ];
    this.manager.setHostTools(() => ({ name: "agent-remote", tools }));
  }
  dir(): string {
    const d = mkdtempSync(join(tmpdir(), "codex-e2e-"));
    this.dirs.push(d);
    return d;
  }
  open(cwd = this.dir(), resume?: string) {
    const d = new Driver(this.manager, cwd, resume);
    this.drivers.push(d);
    return { d, cwd };
  }
  async close() {
    for (const d of this.drivers) this.manager.stop(d.id);
    await Promise.all(this.drivers.map((d) => d.until("exit", () => d.exited, 5000).catch(() => {})));
    this.api.close();
    for (const d of this.dirs) rmSync(d, { recursive: true, force: true });
  }
}

describe.skipIf(!have)("codex (live binary, fake API)", { concurrent: true }, () => {
  it("runs a turn: thinking, approval cards, tools, menus", () => world(async (w) => {
    const { api } = w;
    const { d, cwd } = w.open();
    api.script(
      [think("hmm"), say("Working on it."), callFn("exec_command", { cmd: "ls" }), callFn("exec_command", { cmd: "touch made.txt" })],
      [addFile("hello.txt", "hi")],
      [callFn("peek", {}, "agent-remote"), callFn("poke", { what: "x" }, "agent-remote")],
      [say("All done.")],
    );
    const turn = d.turn("go");
    const bash = await d.card();
    // `ls` was auto-allowed; only the write asks, linked to its transcript row.
    expect(bash.tool).toEqual({ name: "Bash", args: { command: "touch made.txt" } });
    await d.answer("allow");
    await d.until("edit card", () => d.state.pendingRequests[0]?.tool?.name === "Write");
    expect(existsSync(join(cwd, "hello.txt"))).toBe(false);
    await d.answer("allow");
    await d.until("host tool card", () => d.state.pendingRequests[0]?.tool?.name === "poke");
    expect(w.ran).toEqual([]);
    await d.answer("allow");
    await turn;

    expect(existsSync(join(cwd, "made.txt"))).toBe(true);
    expect(readFileSync(join(cwd, "hello.txt"), "utf8")).toBe("hi\n");
    expect(w.ran).toEqual([{ what: "x" }]);
    expect(d.tools().map((t) => [t.name, t.status]).sort()).toEqual(
      [["Bash", "done"], ["Bash", "done"], ["Write", "done"], ["peek", "done"], ["poke", "done"]].sort(),
    );
    expect(d.tools().find((t) => t.toolId === bash.toolId)?.args).toEqual(bash.tool!.args);
    expect(d.state.messages[1].parts[0]).toEqual({ type: "thinking", text: "hmm" });
    expect(d.texts().at(-1)).toBe("assistant: All done.");
    expect(d.state.pendingRequests).toEqual([]);

    expect(inputText(api.requests[0])).toContain("FRAMING-MARK");
    await d.until("menus", () => d.state.commands.length > 0);
    expect(d.state.currentModel).toBe("gpt-5.5");
    expect(d.state.efforts.map((e) => e.id)).toContain("high");
    expect(d.state.efforts.map((e) => e.id)).toContain(d.state.currentEffort);
  }));

  it("deny keeps the file away and steers the reason to the model", () => world(async (w) => {
    const { api } = w;
    const { d, cwd } = w.open();
    api.script([callFn("exec_command", { cmd: "touch no.txt" })], [say("ok, stopping")]);
    const turn = d.turn("try");
    await d.answer("deny", "use another name");
    await turn;
    await d.until("reason sent", () => api.requests.some((r) => inputText(r).includes("use another name")));
    await d.until("idle", () => !d.state.busy);
    expect(existsSync(join(cwd, "no.txt"))).toBe(false);
    expect(d.tools()[0]).toMatchObject({ status: "error", output: "Declined" });
    expect(d.texts().filter((t) => t === "user: use another name")).toHaveLength(1);
  }));

  it("allow-all-edits stops asking inside the folder, still asks outside", () => world(async (w) => {
    const { api } = w;
    const { d, cwd } = w.open();
    const other = w.dir();
    api.script([addFile("a.txt", "1")], [addFile("b.txt", "2")], [addFile(join(other, "c.txt"), "3")], [say("ok")]);
    const turn = d.turn("edit");
    await d.answer("always");
    await d.until("outside card", () => JSON.stringify(d.state.pendingRequests).includes("c.txt"));
    expect(d.state.currentMode).toBe("acceptEdits");
    expect(existsSync(join(cwd, "b.txt"))).toBe(true);
    await d.answer("deny");
    await turn;
    expect(existsSync(join(other, "c.txt"))).toBe(false);
  }));

  it("switches model and effort for the next turn", () => world(async (w) => {
    const { api } = w;
    const { d } = w.open();
    await d.until("menus", () => d.state.models.length > 1);
    const next = d.state.models.find((m) => m.id !== d.state.currentModel)!.id;
    d.act({ type: "set-model", model: next });
    d.act({ type: "set-effort", effort: "high" });
    api.script([say("hi")]);
    await d.turn("x");
    expect(api.requests.at(-1)).toMatchObject({ model: next, reasoning: { effort: "high" } });
  }));

  it("plans, then implements on accept with edits allowed", () => world(async (w) => {
    const { api } = w;
    const { d, cwd } = w.open();
    d.act({ type: "set-mode", mode: "plan" });
    api.script([say("<proposed_plan>\n# The plan\n</proposed_plan>")], [addFile("p.txt", "1")], [say("built")]);
    await d.turn("plan it");
    expect(inputText(api.requests.at(-1)!)).toContain("Plan Mode");
    expect((await d.card()).kind).toBe("plan");
    expect(d.texts().at(-1)).toContain("# The plan");
    await d.answer("allow");
    await d.until("built", () => d.texts().at(-1) === "assistant: built" && !d.state.busy);
    expect(d.state.currentMode).toBe("acceptEdits");
    expect(existsSync(join(cwd, "p.txt"))).toBe(true);
  }));

  it("asks structured questions", () => world(async (w) => {
    const { api } = w;
    const { d } = w.open();
    d.act({ type: "set-mode", mode: "plan" });
    api.script(
      [callFn("request_user_input", { questions: [{ id: "q1", header: "H", question: "Which?", options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }] })],
      [say("B it is")],
    );
    const turn = d.turn("ask");
    const card = await d.card();
    expect(card.kind).toBe("questions");
    d.act({ type: "ui-response", requestId: card.id, answers: { "Which?": "B" } });
    await turn;
    expect(inputText(api.requests.at(-1)!)).toMatch(/q1.{1,20}answers.{1,10}B/);
  }));

  it("aborts a turn and stays usable", () => world(async (w) => {
    const { api } = w;
    const { d } = w.open();
    api.script("hang");
    const seen = api.requests.length;
    const turn = d.turn("hang");
    while (api.requests.length === seen) await new Promise((r) => setTimeout(r, 20));
    d.act({ type: "abort" });
    await turn;
    api.script([say("back")]);
    await d.turn("again");
    expect(d.texts().at(-1)).toBe("assistant: back");
  }));

  it("rewinds, then resumes in a new process with context and tools", () => world(async (w) => {
    const { api } = w;
    const { d, cwd } = w.open();
    api.script([say("one")], [say("two")], [say("three")]);
    await d.turn("KEEP-ME");
    await d.turn("DROP-ME");
    const target = d.state.messages.find((m) => m.role === "user" && JSON.stringify(m).includes("DROP-ME"))!;
    d.act({ type: "rewind", messageId: target.id });
    await d.until("rewind", () => d.events.some((e) => e.type === "rewind"));
    expect(d.texts()).toEqual(["user: KEEP-ME", "assistant: one"]);
    await d.turn("next");
    expect(inputText(api.requests.at(-1)!)).toContain("KEEP-ME");
    expect(inputText(api.requests.at(-1)!)).not.toContain("DROP-ME");

    w.manager.stop(d.id);
    await d.until("exit", () => d.exited);
    const { d: r } = w.open(cwd, d.resumeKey);
    await r.until("history", () => r.texts().at(-1) === "assistant: three");
    expect(r.texts()).toEqual(d.texts());
    api.script([callFn("peek", {}, "agent-remote")], [say("four")]);
    await r.turn("resumed");
    expect(inputText(api.requests.at(-1)!)).toContain("KEEP-ME");
    expect(r.tools().at(-1)).toMatchObject({ name: "peek", output: "peeked", status: "done" });

    // Rewinding a replayed prompt works too.
    const first = r.state.messages[0].id;
    r.act({ type: "rewind", messageId: first });
    await r.until("rewind", () => r.events.some((e) => e.type === "rewind"));
    expect(r.texts()).toEqual([]);
  }));

  it("drives the newer code-mode models: nested tools, async questions, v2 sub-agents", () => world(async (w) => {
    const { api } = w;
    const { d, cwd } = w.open();
    await d.until("menus", () => d.state.models.length > 1);
    d.act({ type: "set-model", model: "gpt-6.3-astra" });
    const js = `await tools.exec_command({cmd:"touch v.txt"});
      await tools.apply_patch("*** Begin Patch\\n*** Add File: w.txt\\n+hi\\n*** End Patch");
      text(await tools.agent_remote__peek({}));`;
    api.script(
      [{ ...callCustom("exec", js), namespace: "functions" }],
      [callFn("request_user_input_async", { questions: [{ title: "Which colour?", options: ["Red", "Blue"] }] }, "functions")],
      [say("ok")],
    );
    const turn = d.turn("parent-go");
    await d.answer("allow");
    await d.until("edit card", () => d.state.pendingRequests[0]?.tool?.name === "Write");
    await d.answer("allow");
    await turn;
    expect(existsSync(join(cwd, "v.txt")) && existsSync(join(cwd, "w.txt"))).toBe(true);
    expect(d.tools().map((t) => [t.name, t.status])).toEqual([["Bash", "done"], ["Write", "done"], ["peek", "done"]]);
    expect(d.texts().join()).toMatch(/Which colour\?[\s\S]*- Blue/);

    // The child runs without the parent's history, which tells the two apart.
    api.route = (r) => (inputText(r).includes("parent-go") ? undefined : [say("child says hi")]);
    api.script([callFn("spawn_agent", { task_name: "kid", message: "x", fork_turns: "none" }, "collaboration")], [say("spawned")]);
    await d.turn("delegate");
    await d.until("child done", () => JSON.stringify(d.state.agents).includes("child says hi"));
    const spawn = d.tools().find((t) => t.name === "Agent")!;
    expect(spawn.args).toEqual({ description: "kid" });
    expect(Object.keys(d.state.agents)).toEqual([spawn.toolId]);
    expect(d.texts().join()).not.toContain("child says hi");
  }));

  it("estimates an API-key session's cost across rewind, resume and sub-agents", () => world(async (w) => {
    const { api } = w;
    api.usage = {
      input_tokens: 100_000,
      input_tokens_details: { cached_tokens: 50_000 },
      output_tokens: 1_000,
      total_tokens: 101_000,
    };
    const cost = async (d: Driver) => {
      const n = d.events.length;
      d.act({ type: "usage" });
      await d.until("usage", () => d.events.slice(n).some((e) => e.type === "usage"));
      const u = d.state.usage!;
      // Every request reports the same usage, so the tokens count the requests.
      return { usd: u.sessionCostUsd, requests: u.costEstimate!.tokens.output / 1_000, unpriced: u.costEstimate!.unpriced };
    };
    const each = 0.05 * 8 + 0.05 * 0.4 + 0.001 * 40; // gpt-6.3-astra

    const { d, cwd } = w.open();
    await d.until("menus", () => d.state.models.length > 1);
    expect(d.state.commands.map((c) => c.name)).toContain("usage");
    expect(await cost(d)).toMatchObject({ usd: 0, requests: 0 });
    d.act({ type: "set-model", model: "gpt-6.3-astra" });
    api.route = (r) => (inputText(r).includes("parent-go") ? undefined : [say("child says hi")]);
    api.script([callFn("spawn_agent", { task_name: "kid", message: "x", fork_turns: "none" }, "collaboration")], [say("spawned")]);
    await d.turn("parent-go");
    await d.until("child done", () => JSON.stringify(d.state.agents).includes("child says hi"));
    api.script([say("two")]);
    await d.turn("DROP-ME");
    await d.until("idle", () => !d.state.busy);
    const before = await cost(d);
    expect(before.requests).toBe(api.requests.length);
    expect(before.requests).toBeGreaterThanOrEqual(4); // spawn, its follow-up, the child, "two"
    expect(before.usd).toBeCloseTo(before.requests * each);

    // A rewind drops the turn, not what it cost.
    d.act({ type: "rewind", messageId: d.state.messages.findLast((m) => m.role === "user")!.id });
    await d.until("rewind", () => d.events.some((e) => e.type === "rewind"));
    api.script([say("three")]);
    await d.turn("next");
    expect((await cost(d)).requests).toBe(before.requests + 1);

    w.manager.stop(d.id);
    await d.until("exit", () => d.exited);
    const { d: r } = w.open(cwd, d.resumeKey);
    await r.until("menus", () => r.state.commands.length > 0);
    expect(await cost(r)).toMatchObject({ requests: before.requests + 1, unpriced: [] });

    // Another session in the same CODEX_HOME isn't counted in.
    const { d: other } = w.open();
    await other.until("menus", () => other.state.commands.length > 0);
    await other.turn("parent-go elsewhere");
    expect((await cost(r)).requests).toBe(before.requests + 1);
  }));

  it("compacts on /compact", () => world(async (w) => {
    const { api } = w;
    const { d } = w.open();
    api.script([say("one")], [say("summary")]);
    await d.turn("a");
    await d.turn("/compact");
    expect(d.state.notices.map((n) => n.text)).toEqual(expect.arrayContaining(["Compacting context…", "Compacted context"]));
    expect(d.state.busy).toBe(false);
  }));

  it("nests a sub-agent's transcript under the call that spawned it", () => world(async (w) => {
    const { api } = w;
    const { d } = w.open();
    api.route = (r) =>
      inputText(r).includes("CHILD-TASK") && !inputText(r).includes("spawn_agent") ? [say("child says hi")] : undefined;
    api.script([callFn("spawn_agent", { message: "CHILD-TASK", agent_type: "default" }, "multi_agent_v1")], [say("parent done")]);
    await d.turn("delegate");
    await d.until("child done", () => JSON.stringify(d.state.agents).includes("child says hi"));
    api.route = undefined;
    const spawn = d.tools().find((t) => t.name === "Agent")!;
    expect(Object.keys(d.state.agents)).toEqual([spawn.toolId]);
    expect(d.texts().join()).not.toContain("child says hi");
  }));
});

it.skipIf(!have)("a missing binary ends the session with a reason", async () => {
  const manager = new SessionManager(new Map([["codex", createCodexAdapter({ enabled: true, command: "no-such-codex" })]]));
  const d = new Driver(manager, tmpdir());
  await d.until("exit", () => d.exited);
  expect(d.state.notices.at(-1)?.text).toContain("no-such-codex");
});
