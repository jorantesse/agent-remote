import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import type { HarnessConfig } from "../config.js";
import { zodParam } from "../hostToolSchema.js";
import { promptParts } from "../../shared/chat.js";
import type {
  ChatAction,
  ChatEvent,
  ChatImageRef,
  ChatMode,
  ChatUiOption,
  ChatUiRequest,
  ChatUsage,
  ToolImage,
} from "../../shared/protocol.js";
import { estimateCost, sessionRollouts } from "./codex-cost.js";
import { effortOption } from "./effort.js";
import type {
  ChatSession,
  ChatSessionHandlers,
  HarnessAdapter,
  HostTool,
  HostToolSet,
  SessionOptions,
} from "./types.js";

// Codex via `codex app-server` (JSON-RPC over JSONL, the protocol its IDE
// extension speaks). ALL codex vocabulary lives here. Wire types:
// `codex app-server generate-ts --out <dir>`.

export function createCodexAdapter(cfg: HarnessConfig): HarnessAdapter {
  const invocation = () => ({
    command: cfg.command,
    args: ["app-server", ...(cfg.args ?? [])],
    env: cfg.env,
  });
  return {
    id: "codex",
    name: "Codex",
    appendsSystemPrompt: true,
    invocation,
    createChatSession: (opts) => new CodexChatSession(opts, invocation()),
  };
}

// --- modes -----------------------------------------------------------------------

type Json = Record<string, unknown>;

export const CODEX_MODES: ChatMode[] = [
  { id: "default", label: "Default", description: "Ask before edits and commands that aren't read-only" },
  { id: "plan", label: "Plan", description: "Research and propose a plan first" },
  { id: "acceptEdits", label: "Allow all edits", description: "Auto-accept file edits in this folder" },
  { id: "auto", label: "Auto (sandbox)", description: "Run freely inside Codex's sandbox, ask to leave it" },
  { id: "full", label: "Full access", description: "Never ask, no sandbox" },
];

/** Human approval, not the sandbox, is the gate except in `auto`: the sandbox
 * needs user namespaces, and where those are blocked every command fails. */
export function modePolicy(mode: string): { approvalPolicy: string; sandbox: string; sandboxPolicy: Json } {
  if (mode === "auto")
    return {
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots: [],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
    };
  return {
    approvalPolicy: mode === "full" ? "never" : "untrusted",
    sandbox: "danger-full-access",
    sandboxPolicy: { type: "dangerFullAccess" },
  };
}

// --- pure helpers ------------------------------------------------------------------

/** `/usr/bin/zsh -lc 'cmd'` → `cmd`; anything not cleanly quoted stays as is. */
export function unwrapShell(command: string): string {
  const m = /^(?:\S*\/)?(?:ba|z|da)?sh -l?c ([\s\S]+)$/.exec(command);
  if (!m) return command;
  const arg = m[1];
  if (/^'[^']*'$/.test(arg)) return arg.slice(1, -1);
  if (/^"(?:[^"\\]|\\[\s\S])*"$/.test(arg)) return arg.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
  return /^[\w./:=@%+,-]+$/.test(arg) ? arg : command;
}

const READ_ONLY = [
  /^(?:ls|cat|pwd|head|tail|wc|nl|stat|which|grep)(?: |$)/,
  /^rg (?!.*--(?:pre|hostname-bin))/,
  /^sed -n ['"]?\d+(?:,\d+)?p['"]?(?: [\w./@+-]+)?$/,
  /^git (?:status|log|diff|show)(?: (?!.*--(?:output|ext-diff|textconv))|$)/,
];

/** Conservative: any shell syntax beyond a plain pipe means "ask". Codex's own
 * `commandActions` is documented as best-effort, so it isn't used as a gate. */
export function isReadOnlyCommand(command: string): boolean {
  if (/[;&<>$`\\(){}\r\n]/.test(command)) return false;
  return command.split("|").every((s) => READ_ONLY.some((re) => re.test(s.trim())));
}

/** Unified-diff hunks → the `{oldText,newText}` pairs `toolView` diffs. */
export function diffEdits(diff: string): { oldText: string; newText: string }[] {
  const edits: { oldText: string; newText: string }[] = [];
  let old: string[] = [];
  let next: string[] = [];
  let inHunk = false;
  const flush = () => {
    if (old.length || next.length) edits.push({ oldText: old.join("\n"), newText: next.join("\n") });
    old = [];
    next = [];
  };
  for (const line of diff.replace(/\n$/, "").split("\n")) {
    if (line.startsWith("@@")) {
      flush();
      inHunk = true;
    } else if (!inHunk || line.startsWith("\\")) continue;
    else if (line.startsWith("+")) next.push(line.slice(1));
    else if (line.startsWith("-")) old.push(line.slice(1));
    else {
      old.push(line.slice(1));
      next.push(line.slice(1));
    }
  }
  flush();
  return edits;
}

interface FileChange {
  path: string;
  kind: { type: "add" | "delete" | "update"; move_path?: string | null };
  diff: string;
}

function changeTool(c: FileChange): { name: string; args: Json } {
  if (c.kind.type === "add") return { name: "Write", args: { file_path: c.path, content: c.diff } };
  if (c.kind.type === "delete")
    return { name: "Delete", args: { file_path: c.path, old_string: c.diff, new_string: "" } };
  return {
    name: c.kind.move_path ? "Move" : "Edit",
    args: {
      file_path: c.path,
      ...(c.kind.move_path ? { move_to: c.kind.move_path } : {}),
      edits: diffEdits(c.diff),
    },
  };
}

export function insideFolder(folder: string, path: string): boolean {
  const rel = relative(resolve(folder), resolve(folder, path));
  return rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}

interface RateWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

/** `account/rateLimits/read` → usage panel. Keys match what Continuity's
 * usage blocker looks for (`five_hour`, `seven_day*`). */
export function codexUsage(limits: Json | null, now = Date.now()): ChatUsage {
  const windows = [limits?.primary, limits?.secondary].flatMap((raw) => {
    const w = raw as RateWindow | null | undefined;
    if (!w) return [];
    const mins = w.windowDurationMins;
    const [key, label] =
      mins === 300
        ? ["five_hour", "5-hour"]
        : mins === 10080
          ? ["seven_day", "Week"]
          : [`window_${mins ?? "?"}`, mins ? `${Math.round(mins / 60)}-hour` : "Limit"];
    return [
      {
        key,
        label,
        utilization: w.usedPercent,
        resetsAt: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : null,
        windowMs: mins ? mins * 60_000 : null,
      },
    ];
  });
  return {
    available: windows.length > 0,
    subscriptionType: typeof limits?.planType === "string" ? limits.planType : null,
    windows,
    sessionCostUsd: 0,
    at: now,
  };
}

/** HostToolSet → codex `dynamicTools` (client-executed tools). */
export function dynamicTools(set: HostToolSet): Json[] {
  return [
    {
      type: "namespace",
      name: set.name,
      description: set.instructions ?? set.name,
      tools: set.tools.map((t) => {
        const { $schema: _, ...inputSchema } = z.toJSONSchema(
          z.strictObject(
            Object.fromEntries(Object.entries(t.params).map(([k, p]) => [k, zodParam(p)])),
          ),
        ) as Json;
        return { type: "function", name: t.name, description: t.description, inputSchema };
      }),
    },
  ];
}

export function codexInput(text: string, images?: ChatImageRef[], skill?: Skill): Json[] {
  return [
    ...(skill ? [{ type: "skill", name: skill.name, path: skill.path }] : []),
    ...(text ? [{ type: "text", text, text_elements: [] }] : []),
    ...(images ?? []).flatMap((i) =>
      i.data ? [{ type: "image", url: `data:${i.mediaType};base64,${i.data}` }] : [],
    ),
  ];
}

interface Skill {
  name: string;
  path: string;
  description?: string;
}

// --- items → chat events --------------------------------------------------------------

type Item = Json & { type: string; id: string };

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const dataUrl = (url: string): ToolImage[] => {
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(url);
  return m ? [{ mediaType: m[1], data: m[2] }] : [];
};

/** One thread's item stream → chat events. Each thread (main, sub-agents) gets
 * its own, so their streaming state can't collide. */
export class CodexItems {
  private open = false;
  /** The open message already holds a tool → the next prose starts a new one. */
  private hasTool = false;
  /** Prose items: whether any text was streamed for them. */
  private streamed = new Map<string, boolean>();
  private outputs = new Map<string, string>();
  private tools = new Set<string>();
  private plans = 0;

  /** Close the open message (turn end, or before a user bubble). */
  end(): ChatEvent[] {
    if (!this.open) return [];
    this.open = this.hasTool = false;
    return [{ type: "assistant-end" }];
  }

  delta(itemId: string, kind: "text" | "thinking", delta: string): ChatEvent[] {
    if (!delta) return [];
    const events = this.streamed.has(itemId) ? [] : this.startProse(itemId, kind);
    this.streamed.set(itemId, true);
    return [...events, { type: "part-delta", kind, delta }];
  }

  output(itemId: string, delta: string): ChatEvent[] {
    // Capped like the reducer: a chatty command re-sends its whole tail.
    const output = ((this.outputs.get(itemId) ?? "") + delta).slice(-20_000);
    this.outputs.set(itemId, output);
    return [{ type: "tool-update", toolId: itemId, output }];
  }

  /** `turn/plan/updated`: codex's todo list. */
  todo(explanation: unknown, plan: { step: string; status: string }[]): ChatEvent[] {
    const toolId = `plan-${++this.plans}-${randomUUID()}`;
    const mark: Record<string, string> = { completed: "✓", inProgress: "▸" };
    const current = plan.find((p) => p.status === "inProgress")?.step ?? str(explanation);
    return [
      ...this.tool(toolId, "Todo", { description: current || `${plan.length} steps` }),
      {
        type: "tool-end",
        toolId,
        output: plan.map((p) => `${mark[p.status] ?? "·"} ${p.step}`).join("\n"),
        isError: false,
      },
    ];
  }

  started(item: Item): ChatEvent[] {
    switch (item.type) {
      case "reasoning":
        // Shows "Thinking…" even when codex reveals no summary.
        return this.streamed.has(item.id) ? [] : this.startProse(item.id, "thinking");
      case "commandExecution":
        return this.tool(item.id, "Bash", { command: unwrapShell(str(item.command)) });
      case "fileChange":
        return this.changes(item).flatMap((c, i) => {
          const { name, args } = changeTool(c);
          return this.tool(changeId(item.id, i), name, args);
        });
      case "mcpToolCall":
        return this.tool(item.id, `mcp__${str(item.server)}__${str(item.tool)}`, item.arguments);
      case "dynamicToolCall":
        return this.tool(item.id, str(item.tool), item.arguments);
      case "collabAgentToolCall":
        return item.tool === "spawnAgent"
          ? this.tool(item.id, "Agent", { prompt: str(item.prompt) })
          : this.tool(item.id, `Agent ${str(item.tool)}`, item.prompt ? { prompt: item.prompt } : {});
      case "subAgentActivity":
        return item.kind === "started"
          ? this.tool(item.id, "Agent", { description: agentName(item) })
          : [];
      case "webSearch":
        return this.tool(item.id, "WebSearch", { query: str(item.query) });
      case "imageView":
        return this.tool(item.id, "Read", { file_path: str(item.path) });
      case "imageGeneration":
        return this.tool(item.id, "ImageGen", { prompt: str(item.revisedPrompt) });
      case "contextCompaction":
        return [{ type: "notice", level: "info", text: "Compacting context…" }];
      default:
        return [];
    }
  }

  completed(item: Item): ChatEvent[] {
    switch (item.type) {
      case "agentMessage": {
        const questions = askedText(item);
        return [
          ...(this.streamed.get(item.id) ? [] : this.delta(item.id, "text", str(item.text))),
          ...(questions ? this.delta(item.id, "text", `${item.text ? "\n\n" : ""}${questions}`) : []),
        ];
      }
      case "plan":
        return this.streamed.get(item.id) ? [] : this.delta(item.id, "text", str(item.text));
      case "reasoning": {
        if (this.streamed.get(item.id)) return [];
        const summary = (item.summary as string[] | undefined) ?? [];
        const content = (item.content as string[] | undefined) ?? [];
        return this.delta(item.id, "thinking", (summary.length ? summary : content).join("\n\n"));
      }
      case "contextCompaction":
        return [{ type: "notice", level: "info", text: "Compacted context" }];
      case "fileChange": {
        const error =
          item.status === "declined" ? "Declined" : item.status === "failed" ? "Failed to apply" : "";
        return [
          ...this.ensure(item),
          ...this.changes(item).map(
            (_, i): ChatEvent => ({
              type: "tool-end",
              toolId: changeId(item.id, i),
              output: error,
              isError: !!error,
            }),
          ),
        ];
      }
      case "subAgentActivity":
        if (item.kind !== "started") return [];
    }
    const result = toolResult(item);
    if (!result) return [];
    this.outputs.delete(item.id);
    return [...this.ensure(item), { type: "tool-end", toolId: item.id, ...result }];
  }

  private changes(item: Item): FileChange[] {
    return (item.changes as FileChange[] | undefined) ?? [];
  }

  /** History replay (and some live items) only ever completes, never starts. */
  private ensure(item: Item): ChatEvent[] {
    return this.tools.has(item.type === "fileChange" ? changeId(item.id, 0) : item.id)
      ? []
      : this.started(item);
  }

  private startMessage(): ChatEvent[] {
    if (this.open) return [];
    this.open = true;
    return [{ type: "assistant-start", messageId: randomUUID() }];
  }

  private startProse(itemId: string, kind: "text" | "thinking"): ChatEvent[] {
    const events = this.hasTool ? this.end() : [];
    this.streamed.set(itemId, false);
    return [...events, ...this.startMessage(), { type: "part-start", kind }];
  }

  private tool(toolId: string, name: string, args: unknown): ChatEvent[] {
    if (this.tools.has(toolId)) return [];
    this.tools.add(toolId);
    const events = this.startMessage();
    this.hasTool = true;
    return [...events, { type: "tool-call", toolId, name, args }];
  }
}

/** Non-blocking questions ride on a message; the user answers with a prompt. */
function askedText(item: Item): string {
  const text = str(item.text);
  return ((item.questions as { title: string; options: string[] | null }[] | null) ?? [])
    .filter((q) => !text.includes(q.title))
    .map((q) => [`**${q.title}**`, "", ...(q.options ?? []).map((o) => `- ${o}`)].join("\n").trim())
    .join("\n\n");
}

/** `/root/kid` → `kid`. */
const agentName = (item: Item) => str(item.agentPath).replace(/^\/root\//, "");

/** A multi-file patch is one codex item but one tool row per file. */
const changeId = (itemId: string, i: number) => (i === 0 ? itemId : `${itemId}#${i}`);

function toolResult(item: Item): { output: string; isError: boolean; images?: ToolImage[] } | null {
  const isError = item.status === "failed" || item.status === "declined";
  switch (item.type) {
    case "commandExecution": {
      const code = item.exitCode as number | null;
      const output = str(item.aggregatedOutput);
      return {
        output:
          item.status === "declined"
            ? "Declined"
            : code
              ? `${output}${output && !output.endsWith("\n") ? "\n" : ""}(exit code ${code})`
              : output,
        isError,
      };
    }
    case "mcpToolCall": {
      const error = (item.error as { message?: string } | null)?.message;
      const content = ((item.result as Json | null)?.content as Json[] | undefined) ?? [];
      return {
        output: error ?? content.map((c) => str(c.text)).filter(Boolean).join("\n"),
        isError: isError || !!error,
        images: content.flatMap((c) =>
          c.type === "image" ? [{ mediaType: str(c.mimeType), data: str(c.data) }] : [],
        ),
      };
    }
    case "dynamicToolCall": {
      const content = (item.contentItems as Json[] | null) ?? [];
      return {
        output: content.map((c) => str(c.text)).filter(Boolean).join("\n"),
        isError: isError || item.success === false,
        images: content.flatMap((c) => dataUrl(str(c.imageUrl))),
      };
    }
    case "collabAgentToolCall": {
      const states = Object.values((item.agentsStates as Record<string, Json>) ?? {});
      return { output: states.map((s) => str(s.message)).filter(Boolean).join("\n\n"), isError };
    }
    case "imageGeneration":
      return {
        output: str(item.savedPath),
        isError: isError || !!item.failure,
        images: item.result ? [{ mediaType: "image/png", data: str(item.result) }] : [],
      };
    case "webSearch":
    case "imageView":
    case "subAgentActivity":
      return { output: "", isError };
    default:
      return null;
  }
}

export function userText(item: Item): string {
  return ((item.content as Json[] | undefined) ?? [])
    .map((c) => (c.type === "text" ? str(c.text) : /image/i.test(str(c.type)) ? "🖼 image" : ""))
    .filter(Boolean)
    .join("\n");
}

// --- approvals ------------------------------------------------------------------------

const ALLOW: ChatUiOption = { value: "allow", label: "Allow", intent: "accept" };
const DENY: ChatUiOption = { value: "deny", label: "Deny", intent: "reject" };

type Answer = Extract<ChatAction, { type: "ui-response" }>;
interface Card {
  request: Omit<ChatUiRequest, "id">;
  /** JSON-RPC result for the user's answer. */
  reply(answer: Answer, allowed: boolean): unknown;
}

/** Server request → the card to show, or null for ones we can't put to a user. */
export function approvalCard(method: string, p: Json, item?: Item): Card | null {
  const reason = str(p.reason) || undefined;
  const toolId = str(p.itemId) || undefined;
  const decision = (always: unknown) => (a: Answer, allowed: boolean) => ({
    decision: a.value === "always" ? always : allowed ? "accept" : "decline",
  });
  switch (method) {
    case "item/commandExecution/requestApproval": {
      const command = unwrapShell(str(p.command));
      const amendment = p.proposedExecpolicyAmendment as string[] | null | undefined;
      const net = p.networkApprovalContext as { host?: string } | null | undefined;
      return {
        request: {
          kind: "select",
          title: net?.host ? `Allow network access to ${net.host}?` : "Allow Bash?",
          message: reason,
          options: [
            ALLOW,
            ...(amendment?.length
              ? [
                  {
                    value: "always",
                    label: "Always allow",
                    detail: `${amendment.join(" ")} … · saved to Codex rules`,
                    intent: "always" as const,
                  },
                ]
              : []),
            DENY,
          ],
          tool: command ? { name: "Bash", args: { command } } : undefined,
          toolId,
        },
        reply: decision({ acceptWithExecpolicyAmendment: { execpolicy_amendment: amendment } }),
      };
    }
    case "item/fileChange/requestApproval": {
      const changes = (item?.changes as FileChange[] | undefined) ?? [];
      const others = changes.slice(1).map((c) => `- ${c.kind.type} \`${c.path}\``);
      const root = str(p.grantRoot);
      return {
        request: {
          kind: "select",
          title: changes.length > 1 ? `Allow edits to ${changes.length} files?` : "Allow this edit?",
          message:
            [
              reason,
              root && `Grants write access to ${root} for this session.`,
              others.length && `Also changes:\n${others.join("\n")}`,
            ]
              .filter(Boolean)
              .join("\n\n") || undefined,
          options: [ALLOW, { value: "always", label: "Allow all edits", intent: "always" }, DENY],
          tool: changes[0] && changeTool(changes[0]),
          toolId,
        },
        reply: decision("accept"),
      };
    }
    case "item/permissions/requestApproval":
      return {
        request: {
          kind: "select",
          title: "Grant extra permissions?",
          message: reason,
          options: [ALLOW, { value: "always", label: "Allow for this session", intent: "always" }, DENY],
          tool: { name: "Permissions", args: p.permissions },
          toolId,
        },
        reply: (a, allowed) => ({
          permissions: allowed
            ? Object.fromEntries(Object.entries((p.permissions as Json) ?? {}).filter(([, v]) => v))
            : {},
          scope: a.value === "always" ? "session" : "turn",
        }),
      };
    case "item/tool/requestUserInput": {
      const questions = (p.questions as {
        id: string;
        header: string;
        question: string;
        options: { label: string; description: string }[] | null;
      }[]) ?? [];
      const answers = (by: (q: (typeof questions)[number]) => string | undefined) => ({
        answers: Object.fromEntries(
          questions.flatMap((q) => {
            const v = by(q);
            return v ? [[q.id, { answers: [v] }]] : [];
          }),
        ),
      });
      const free = questions.length === 1 && !questions[0].options?.length;
      return {
        request: free
          ? { kind: "input", title: questions[0].question, toolId }
          : {
              kind: "questions",
              title: "Codex asks",
              questions: questions.map((q) => ({
                question: q.question,
                header: q.header,
                options: q.options ?? [],
              })),
              toolId,
            },
        reply: (a) => answers((q) => (a.cancelled ? undefined : free ? a.value : a.answers?.[q.question])),
      };
    }
    case "mcpServer/elicitation/request": {
      const required = ((p.requestedSchema as Json | undefined)?.required as unknown[]) ?? [];
      if (p.mode !== "url" && required.length) return null; // a real form: no UI for it
      return {
        request: {
          kind: "select",
          title: `${str(p.serverName)} asks`,
          message: [str(p.message), str(p.url)].filter(Boolean).join("\n\n"),
          options: [ALLOW, { value: "deny", label: "Decline", intent: "cancel" }],
        },
        reply: (_, allowed) => ({
          action: allowed ? "accept" : "decline",
          content: allowed && p.mode !== "url" ? {} : null,
          _meta: null,
        }),
      };
    }
    default:
      return null;
  }
}

// --- session -----------------------------------------------------------------------------

interface Model {
  id: string;
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  supportedReasoningEfforts: { reasoningEffort: string; description: string }[];
  defaultReasoningEffort: string;
}

interface Turn {
  id: string;
  status: string;
  error: { message: string; additionalDetails?: string | null } | null;
  items: Item[];
}

/** A user bubble and the codex turn it opened (`steer`: joined a running one). */
interface Prompt {
  id: string;
  turnId?: string;
  steer?: boolean;
}

const HISTORY_TURNS = 100;
const COMMANDS = [{ name: "compact", description: "Summarize the conversation to free up context" }];

class CodexChatSession implements ChatSession {
  private handlers!: ChatSessionHandlers;
  private child!: ChildProcessWithoutNullStreams;
  private closed = false;
  private exited = false;
  private stderr = "";
  private buffer = "";
  private nextId = 0;
  private calls = new Map<number, { resolve(v: Json): void; reject(e: Error): void }>();

  private threadId = "";
  /** Settles once the thread exists; every prompt waits on it. */
  private ready!: Promise<void>;
  /** Serializes turn/start vs turn/steer, whose choice depends on the last one. */
  private sending: Promise<void> = Promise.resolve();
  private turnId: string | null = null;
  private turnDone: (() => void)[] = [];
  private main = new CodexItems();
  private items = new Map<string, Item>();
  private prompts: Prompt[] = [];
  /** Steering text codex hasn't consumed yet, by clientUserMessageId. */
  private steers = new Map<string, Extract<ChatAction, { type: "prompt" }>>();
  private cards = new Map<string, { rpcId: unknown; threadId?: string; answer(a: Answer): void }>();

  private mode = "default";
  private planUsed = false;
  private planned = false;
  private models: Model[] = [];
  private model = "";
  private effort: string | null = null;
  private skills: Skill[] = [];
  private chatgpt = false;
  private codexHome = "";
  private sandboxWarning?: string;

  /** Sub-agent thread → its nested transcript. */
  private agents = new Map<string, { toolId: string; items: CodexItems }>();
  /** Sub-agent traffic that beat the item naming its thread. */
  private orphans = new Map<string, { method: string; params: Json }[]>();

  constructor(
    private readonly opts: SessionOptions,
    private readonly cmd: { command: string; args: string[]; env?: Record<string, string> },
  ) {}

  start(handlers: ChatSessionHandlers): void {
    this.handlers = handlers;
    this.emit({ type: "modes", modes: CODEX_MODES, current: this.mode });
    this.emit({ type: "capabilities", capabilities: { rewind: true } });
    this.child = spawn(this.cmd.command, this.cmd.args, {
      cwd: this.opts.cwd,
      env: { ...process.env, ...this.cmd.env },
      stdio: "pipe",
    });
    this.child.stdout.setEncoding("utf8").on("data", (c: string) => this.read(c));
    this.child.stderr.setEncoding("utf8").on("data", (c: string) => {
      this.stderr = (this.stderr + c).slice(-2000);
    });
    this.child.stdin.on("error", () => {}); // EPIPE; the exit handler reports it
    this.child.on("error", (e) => this.exit(null, `Couldn't start Codex: ${e.message}`));
    this.child.on("exit", (code) =>
      this.exit(code, code ? `Codex exited (${code}). ${this.stderr.trim()}` : undefined),
    );
    this.ready = this.handshake();
    this.ready.catch((e: Error) => this.fail("Codex failed to start a session", e));
  }

  close(): void {
    this.closed = true;
    this.child.kill("SIGTERM");
  }

  private exit(code: number | null, error?: string): void {
    if (this.exited) return;
    this.exited = true;
    if (error && !this.closed) this.notice("error", error);
    for (const c of this.calls.values()) c.reject(new Error("Codex exited"));
    this.calls.clear();
    this.handlers.onExit(code);
  }

  private emit(...events: ChatEvent[]): void {
    for (const e of events) this.handlers.onEvent(e);
  }

  private notice(level: "info" | "warning" | "error", text: string): void {
    this.emit({ type: "notice", level, text });
  }

  private fail(what: string, e: Error): void {
    if (!this.closed && !this.exited) this.notice("error", `${what}: ${e.message}`);
  }

  // --- JSON-RPC ---

  private write(msg: Json): void {
    if (!this.exited) this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  private call(method: string, params: unknown): Promise<Json> {
    if (this.exited) return Promise.reject(new Error("Codex exited"));
    const id = ++this.nextId;
    this.write({ id, method, params });
    return new Promise((resolve, reject) => this.calls.set(id, { resolve, reject }));
  }

  private read(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl === -1) return;
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      let msg: Json;
      try {
        msg = JSON.parse(line) as Json;
      } catch {
        continue;
      }
      const params = (msg.params as Json | undefined) ?? {};
      if (typeof msg.method === "string") {
        if (msg.id !== undefined) this.request(msg.id, msg.method, params);
        else this.notification(msg.method, params);
        continue;
      }
      const call = this.calls.get(msg.id as number);
      this.calls.delete(msg.id as number);
      if (msg.error) call?.reject(new Error(str((msg.error as Json).message)));
      else call?.resolve((msg.result as Json) ?? {});
    }
  }

  // --- startup ---

  private async handshake(): Promise<void> {
    const init = await this.call("initialize", {
      clientInfo: { name: "agent_remote", title: "agent-remote", version: "0" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    this.codexHome = str(init.codexHome);
    this.write({ method: "initialized" });

    const { approvalPolicy, sandbox } = modePolicy(this.mode);
    const params = {
      cwd: this.opts.cwd,
      approvalPolicy,
      sandbox,
      ...(this.opts.appendSystemPrompt ? { developerInstructions: await this.instructions() } : {}),
    };
    let res: Json | undefined;
    if (this.opts.resume) {
      try {
        res = await this.call("thread/resume", {
          ...params,
          threadId: this.opts.resume,
          excludeTurns: true,
        });
      } catch (e) {
        this.fail("Couldn't resume; started a fresh session", e as Error);
      }
    }
    const resumed = !!res;
    res ??= await this.call("thread/start", {
      ...params,
      ...(this.opts.hostTools ? { dynamicTools: dynamicTools(this.opts.hostTools) } : {}),
    });
    this.threadId = str((res.thread as Json).id);
    this.model = str(res.model);
    this.effort = (res.reasoningEffort as string | null) ?? null;
    this.handlers.onResumable?.(this.threadId);
    if (resumed) await this.replayHistory().catch((e: Error) => this.fail("Couldn't load history", e));
    // Menus aren't worth holding the first prompt for.
    void this.loadMenus();
  }

  /** `developerInstructions` replaces the user's configured ones, so keep both. */
  private async instructions(): Promise<string> {
    const res = await this.call("config/read", { cwd: this.opts.cwd }).catch(() => ({}) as Json);
    const own = str((res.config as Json | undefined)?.developer_instructions);
    return [own, this.opts.appendSystemPrompt].filter(Boolean).join("\n\n");
  }

  private async loadMenus(): Promise<void> {
    const quiet = () => ({}) as Json;
    const [models, account, skills] = await Promise.all([
      this.call("model/list", {}).catch(quiet),
      this.call("account/read", {}).catch(quiet),
      this.call("skills/list", { cwds: [this.opts.cwd] }).catch(quiet),
    ]);
    if (this.exited) return;
    this.models = ((models.data as Model[]) ?? []).filter((m) => !m.hidden || m.model === this.model);
    const menu = this.models.map((m) => ({
      id: m.model,
      label: m.displayName,
      description: m.description,
    }));
    // A custom provider's model isn't in OpenAI's catalog.
    if (this.model && !menu.some((m) => m.id === this.model))
      menu.unshift({ id: this.model, label: this.model, description: "From your Codex config" });
    this.emit({ type: "models", models: menu, current: this.model || null });
    this.emitEfforts();

    this.chatgpt = (account.account as Json | null)?.type === "chatgpt";
    if (account.requiresOpenaiAuth && !account.account)
      this.notice("error", "Codex isn't logged in. Run `codex login` in a terminal, then start a new session.");

    this.skills = ((skills.data as { skills: (Skill & { enabled: boolean })[] }[]) ?? [])
      .flatMap((e) => e.skills)
      .filter((s) => s.enabled);
    this.emit({
      type: "commands",
      commands: [
        ...COMMANDS,
        { name: "usage", description: this.chatgpt ? "Plan limits" : "Estimated session cost" },
        ...this.skills.map((s) => ({ name: s.name, description: s.description })),
      ],
    });
  }

  private emitEfforts(): void {
    const model = this.models.find((m) => m.model === this.model);
    const efforts = (model?.supportedReasoningEfforts ?? []).map((e) => ({
      ...effortOption(e.reasoningEffort),
      description: e.description,
    }));
    if (model && !efforts.some((e) => e.id === this.effort)) this.effort = model.defaultReasoningEffort;
    this.emit({ type: "efforts", efforts, current: this.effort });
  }

  private async replayHistory(): Promise<void> {
    const pages: Turn[][] = [];
    let cursor: unknown = null;
    for (let n = 0; n < HISTORY_TURNS; ) {
      const res = await this.call("thread/turns/list", {
        threadId: this.threadId,
        cursor,
        limit: 25,
        sortDirection: "desc",
        itemsView: "full",
      });
      const page = (res.data as Turn[]) ?? [];
      pages.push(page);
      n += page.length;
      cursor = res.nextCursor;
      if (!cursor || !page.length) break;
    }
    const replay = new CodexItems();
    for (const turn of pages.flat().reverse()) {
      let steer = false;
      for (const item of turn.items) {
        if (item.type === "userMessage") {
          this.emit(...replay.end());
          this.echo({ type: "prompt", text: userText(item) }, { turnId: turn.id, steer });
          steer = true;
        } else this.emit(...replay.completed(item));
      }
      this.emit(...replay.end());
    }
  }

  // --- codex → chat ---

  private notification(method: string, p: Json): void {
    const threadId = str(p.threadId);
    if (threadId && this.threadId && threadId !== this.threadId) return this.agentTraffic(threadId, method, p);
    switch (method) {
      case "turn/started":
        this.turnId = (p.turn as Turn).id;
        this.planned = false;
        return this.emit({ type: "busy", busy: true });
      case "turn/completed":
        return this.turnCompleted(p.turn as Turn);
      case "item/started":
      case "item/completed": {
        const item = p.item as Item;
        if (item.type === "userMessage") {
          if (method === "item/started") this.steerConsumed(str(item.clientId));
          return;
        }
        if (item.type === "plan") this.planned = true;
        break;
      }
      case "serverRequest/resolved":
        // Also fires for ones codex withdrew itself (an interrupt).
        for (const [id, card] of this.cards) if (card.rpcId === p.requestId) this.dropCard(id);
        return;
      case "error": {
        // The final failure arrives again on turn/completed.
        const err = p.error as Turn["error"];
        if (p.willRetry)
          this.notice("warning", [err?.message, err?.additionalDetails].filter(Boolean).join(" — "));
        return;
      }
      case "warning":
        return this.notice("warning", str(p.message));
      case "configWarning": {
        const text = [str(p.summary), str(p.details)].filter(Boolean).join("\n");
        // Only `auto` uses the sandbox; elsewhere this is noise.
        if (/sandbox/i.test(text)) this.sandboxWarning = text;
        else this.notice("warning", text);
        return;
      }
      case "model/rerouted":
        return this.notice("warning", `Codex switched from ${str(p.fromModel)} to ${str(p.toModel)}`);
    }
    this.emit(...this.itemEvents(this.main, method, p));
  }

  private itemEvents(items: CodexItems, method: string, p: Json): ChatEvent[] {
    const id = str(p.itemId);
    switch (method) {
      case "item/started":
      case "item/completed": {
        const item = p.item as Item;
        this.items.set(item.id, item);
        const events = method === "item/started" ? items.started(item) : items.completed(item);
        return [...events, ...this.linkAgent(item)];
      }
      case "item/agentMessage/delta":
      case "item/plan/delta":
        return items.delta(id, "text", str(p.delta));
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        return items.delta(id, "thinking", str(p.delta));
      case "item/reasoning/summaryPartAdded":
        return p.summaryIndex ? items.delta(id, "thinking", "\n\n") : [];
      case "item/commandExecution/outputDelta":
        return items.output(id, str(p.delta));
      case "turn/plan/updated":
        return items.todo(p.explanation, (p.plan as { step: string; status: string }[]) ?? []);
      default:
        return [];
    }
  }

  private turnCompleted(turn: Turn): void {
    this.emit(...this.main.end());
    this.turnId = null;
    // Sub-agents outlive the turn that spawned them; keep their state and cards.
    if (!this.agents.size) this.items.clear();
    for (const [id, card] of this.cards) if (card.threadId === this.threadId) this.dropCard(id);
    if (turn.status === "failed")
      this.notice(
        "error",
        [turn.error?.message ?? "Codex turn failed", turn.error?.additionalDetails].filter(Boolean).join("\n"),
      );
    const leftover = [...this.steers.values()];
    this.steers.clear();
    // Before busy:false, so a turn-end listener sees the card and stands down.
    if (turn.status === "completed" && this.planned && this.mode === "plan" && !leftover.length)
      this.planCard();
    this.emit({ type: "busy", busy: false });
    for (const done of this.turnDone.splice(0)) done();
    if (turn.status === "completed") for (const a of leftover) this.prompt(a);
    else if (leftover.length)
      this.notice("warning", `Not sent: ${leftover.map((a) => a.text).join("\n")}`);
  }

  // --- sub-agents ---

  /** Bind a spawned agent's thread to the tool row that spawned it. */
  private linkAgent(item: Item): ChatEvent[] {
    const threads =
      item.type === "collabAgentToolCall" && item.tool === "spawnAgent"
        ? ((item.receiverThreadIds as string[]) ?? [])
        : item.type === "subAgentActivity" && item.kind === "started"
          ? [str(item.agentThreadId)]
          : [];
    return threads.flatMap((thread): ChatEvent[] => {
      if (!thread || this.agents.has(thread)) return [];
      const items = new CodexItems();
      this.agents.set(thread, { toolId: item.id, items });
      const early = this.orphans.get(thread) ?? [];
      this.orphans.delete(thread);
      return [
        {
          type: "agent-start",
          toolId: item.id,
          description: str(item.prompt) || agentName(item) || undefined,
        },
        ...early.flatMap((o) => this.agentEvents(thread, o.method, o.params)),
      ];
    });
  }

  private agentTraffic(threadId: string, method: string, p: Json): void {
    if (method === "serverRequest/resolved") {
      for (const [id, card] of this.cards) if (card.rpcId === p.requestId) this.dropCard(id);
    } else if (this.agents.has(threadId)) this.emit(...this.agentEvents(threadId, method, p));
    else {
      const queue = this.orphans.get(threadId) ?? [];
      if (queue.length < 500) queue.push({ method, params: p });
      this.orphans.set(threadId, queue);
    }
  }

  private agentEvents(threadId: string, method: string, p: Json): ChatEvent[] {
    const agent = this.agents.get(threadId);
    if (!agent) return [];
    const events =
      method === "turn/completed" ? agent.items.end() : this.itemEvents(agent.items, method, p);
    return [
      // The run map is root-only: a nested agent's own envelopes aren't wrapped.
      ...events.map((event): ChatEvent =>
        event.type.startsWith("agent-") ? event : { type: "agent-event", toolId: agent.toolId, event },
      ),
      ...(method === "turn/completed" ? [{ type: "agent-done" as const, toolId: agent.toolId }] : []),
    ];
  }

  // --- cards ---

  private request(rpcId: unknown, method: string, p: Json): void {
    const reply = (result: unknown) => this.write({ id: rpcId, result: result as Json });
    if (method === "item/tool/call") return void this.hostTool(rpcId, p, reply);

    const item = this.items.get(str(p.itemId));
    const card = approvalCard(method, p, item);
    if (!card) {
      if (method === "mcpServer/elicitation/request") {
        this.notice("warning", `${str(p.serverName)} asked for a form, which isn't supported here; declined.`);
        return reply({ action: "decline", content: null, _meta: null });
      }
      return this.write({ id: rpcId, error: { code: -32601, message: `Unsupported: ${method}` } });
    }
    if (this.autoAllowed(method, p, item)) return reply({ decision: "accept" });
    this.ask({ rpcId, threadId: str(p.threadId) }, card.request, (a, allowed) => {
      reply(card.reply(a, allowed));
      if (method === "item/fileChange/requestApproval" && a.value === "always") this.setMode("acceptEdits");
      // Codex only tells the model "rejected by user"; steer the why in.
      const note = a.note?.trim();
      if (!allowed && note && this.turnId && p.threadId === this.threadId)
        this.prompt({ type: "prompt", text: note });
    });
  }

  /** Modes the user switched to mid-turn apply here at once; codex itself only
   * takes a new policy with the next turn. */
  private autoAllowed(method: string, p: Json, item?: Item): boolean {
    const command = method === "item/commandExecution/requestApproval";
    const edit = method === "item/fileChange/requestApproval";
    if (this.mode === "full") return command || edit;
    if (command)
      return this.mode !== "auto" && !p.networkApprovalContext && isReadOnlyCommand(unwrapShell(str(p.command)));
    const changes = (item?.changes as FileChange[] | undefined) ?? [];
    return (
      edit &&
      this.mode === "acceptEdits" &&
      !p.grantRoot &&
      changes.length > 0 &&
      changes.every((c) =>
        [c.path, c.kind.move_path].every((f) => !f || insideFolder(this.opts.cwd, f)),
      )
    );
  }

  private ask(
    from: { rpcId?: unknown; threadId?: string },
    request: Omit<ChatUiRequest, "id">,
    answered: (a: Answer, allowed: boolean) => void,
  ): void {
    const id = randomUUID();
    this.cards.set(id, {
      rpcId: from.rpcId,
      threadId: from.threadId,
      answer: (a) => answered(a, !a.cancelled && (a.value === "allow" || a.value === "always")),
    });
    this.emit({ type: "ui-request", request: { id, ...request } });
  }

  private dropCard(id: string): void {
    if (this.cards.delete(id)) this.emit({ type: "ui-request-done", requestId: id });
  }

  private async hostTool(rpcId: unknown, p: Json, reply: (r: unknown) => void): Promise<void> {
    const respond = (text: string, success: boolean) =>
      reply({ contentItems: [{ type: "inputText", text }], success });
    const tool = this.opts.hostTools?.tools.find((t) => t.name === p.tool);
    if (!tool) return respond(`Unknown tool: ${str(p.tool)}`, false);
    const args = (p.arguments as Json | null) ?? {};
    if (!tool.readOnly && this.mode !== "full" && !(await this.askHostTool(rpcId, p, tool, args)))
      return respond("Denied by user", false);
    try {
      respond(await tool.run(args), true);
    } catch (e) {
      respond((e as Error).message, false);
    }
  }

  private askHostTool(rpcId: unknown, p: Json, tool: HostTool, args: Json): Promise<boolean> {
    return new Promise((done) =>
      this.ask(
        { rpcId, threadId: str(p.threadId) },
        {
          kind: "select",
          title: `Allow ${tool.name}?`,
          options: [ALLOW, { ...DENY, intent: "cancel" }],
          tool: { name: tool.name, args },
          toolId: str(p.callId),
        },
        (_, allowed) => done(allowed),
      ),
    );
  }

  /** Codex ends the turn on a finished plan; the card is ours. */
  private planCard(): void {
    this.ask(
      {},
      {
        kind: "plan",
        title: "Plan ready",
        message: "Codex's plan is above.",
        options: [
          { value: "allow", label: "Accept plan", intent: "accept" },
          { value: "keep", label: "Keep planning", intent: "reject" },
        ],
      },
      (a, allowed) => {
        if (allowed) {
          this.setMode("acceptEdits");
          this.prompt({ type: "prompt", text: "Implement the plan." });
        } else if (a.note?.trim()) this.prompt({ type: "prompt", text: a.note.trim() });
      },
    );
  }

  // --- chat → codex ---

  action(action: ChatAction): void {
    switch (action.type) {
      case "prompt":
        return this.prompt(action);
      case "abort":
        void this.interrupt().catch((e: Error) => this.fail("Couldn't stop", e));
        return;
      case "ui-response": {
        const card = this.cards.get(action.requestId);
        this.dropCard(action.requestId);
        card?.answer(action);
        return;
      }
      case "set-mode":
        return this.setMode(action.mode);
      case "set-model":
        this.model = action.model;
        this.emit({ type: "model-changed", current: action.model });
        return this.emitEfforts();
      case "set-effort":
        this.effort = action.effort;
        return this.emit({ type: "effort-changed", current: action.effort });
      case "usage":
        void this.usage();
        return;
      case "rewind":
        void this.rewind(action.messageId).catch((e: Error) => this.fail("Couldn't rewind", e));
        return;
      case "rewind-preview": {
        const steer = this.prompts.find((m) => m.id === action.messageId)?.steer;
        return this.emit({
          type: "rewind-preview",
          preview: {
            messageId: action.messageId,
            canRewind: !steer,
            ...(steer ? { error: STEER_REWIND } : {}),
          },
        });
      }
    }
  }

  private setMode(mode: string): void {
    if (!CODEX_MODES.some((m) => m.id === mode)) return;
    this.mode = mode;
    this.emit({ type: "mode-changed", current: mode });
    if (mode === "auto" && this.sandboxWarning)
      this.notice("warning", `The sandbox may not work on this machine: ${this.sandboxWarning}`);
  }

  private echo(action: Extract<ChatAction, { type: "prompt" }>, extra: Partial<Prompt>): Prompt {
    const prompt: Prompt = { id: randomUUID(), ...extra };
    this.prompts.push(prompt);
    this.emit({
      type: "user-message",
      message: {
        id: prompt.id,
        role: "user",
        parts: promptParts(action.text, action.images),
        createdAt: Date.now(),
      },
    });
    return prompt;
  }

  private prompt(action: Extract<ChatAction, { type: "prompt" }>): void {
    // Typing past our plan card answers it.
    for (const [id, c] of this.cards) if (c.rpcId === undefined) this.dropCard(id);
    this.sending = this.sending
      .then(() => this.ready)
      .then(() => this.send(action))
      .catch((e: Error) => {
        this.emit({ type: "busy", busy: false });
        this.fail("Couldn't send", e);
      });
  }

  private async send(action: Extract<ChatAction, { type: "prompt" }>): Promise<void> {
    const [, name] = /^\/([\w:.-]+)(?=\s|$)/.exec(action.text) ?? [];
    if (name === "compact" && !this.turnId) {
      await this.call("thread/compact/start", { threadId: this.threadId });
      return;
    }
    const skill = this.skills.find((s) => s.name === name);
    const input = codexInput(action.text, action.images, skill);

    if (this.turnId) {
      const clientId = randomUUID();
      // Its bubble waits until codex consumes it, so the transcript stays in order.
      this.steers.set(clientId, action);
      this.emitQueue();
      try {
        await this.call("turn/steer", {
          threadId: this.threadId,
          expectedTurnId: this.turnId,
          clientUserMessageId: clientId,
          input,
        });
        return;
      } catch (e) {
        // Already re-sent by turnCompleted, or not steerable.
        if (!this.steers.delete(clientId)) return;
        this.emitQueue();
        if (this.turnId) throw e;
      }
    }

    const prompt = this.echo(action, {});
    this.emit({ type: "busy", busy: true });
    const { approvalPolicy, sandboxPolicy } = modePolicy(this.mode);
    this.planUsed ||= this.mode === "plan";
    const res = await this.call("turn/start", {
      threadId: this.threadId,
      input,
      approvalPolicy,
      sandboxPolicy,
      ...(this.model ? { model: this.model } : {}),
      ...(this.effort ? { effort: this.effort } : {}),
      // Sticky, so once plan mode was on it must be switched off explicitly.
      ...(this.planUsed
        ? {
            collaborationMode: {
              mode: this.mode === "plan" ? "plan" : "default",
              settings: { model: this.model, reasoning_effort: this.effort, developer_instructions: null },
            },
          }
        : {}),
    });
    prompt.turnId = (res.turn as Turn).id;
  }

  private emitQueue(): void {
    this.emit({ type: "queue", queued: [...this.steers.values()].map((a) => a.text) });
  }

  private steerConsumed(clientId: string): void {
    const action = this.steers.get(clientId);
    if (!action) return;
    this.steers.delete(clientId);
    this.emitQueue();
    this.emit(...this.main.end());
    this.echo(action, { turnId: this.turnId ?? undefined, steer: true });
  }

  /** Resolves once the running turn (if any) has actually ended. */
  private async interrupt(): Promise<void> {
    if (!this.turnId) return;
    const done = new Promise<void>((r) => this.turnDone.push(r));
    await this.call("turn/interrupt", { threadId: this.threadId, turnId: this.turnId });
    await done;
  }

  private async rewind(messageId: string): Promise<void> {
    const at = this.prompts.findIndex((m) => m.id === messageId);
    const prompt = this.prompts[at];
    if (!prompt?.turnId) throw new Error("unknown message");
    if (prompt.steer) throw new Error(STEER_REWIND);
    await this.interrupt();
    await this.call("thread/revert", { threadId: this.threadId, beforeTurnId: prompt.turnId });
    this.prompts.length = at;
    this.emit({ type: "rewind", messageId });
  }

  private async usage(): Promise<void> {
    if (this.chatgpt) {
      const res = await this.call("account/rateLimits/read", null).catch(() => ({}) as Json);
      return this.emit({ type: "usage", usage: codexUsage((res.rateLimits as Json | undefined) ?? null) });
    }
    // Pay-per-token: no plan limits, but a cost. Unreadable files just leave it out.
    const usage = codexUsage(null);
    try {
      const { usd, estimate } = estimateCost(await sessionRollouts(this.codexHome, this.threadId));
      usage.sessionCostUsd = usd;
      usage.costEstimate = estimate;
    } catch {}
    this.emit({ type: "usage", usage });
  }
}

const STEER_REWIND = "This message steered a running turn; rewind to the prompt that started it.";
