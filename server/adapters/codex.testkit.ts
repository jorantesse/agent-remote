// Shared helper for the live codex e2e test: a scripted fake of the OpenAI
// Responses API, so the REAL `codex app-server` runs with no tokens and no
// credentials (its own CODEX_HOME, so the developer's login is never read).
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

export type FakeItem = Record<string, unknown> & { type: string };
export interface FakeRequest {
  model?: string;
  instructions?: string;
  input: Record<string, unknown>[];
  tools?: Record<string, unknown>[];
  reasoning?: { effort?: string };
}
/** Output items for one model response; "hang" never answers (abort tests). */
export type FakeReply = FakeItem[] | "hang";

let seq = 0;
export const say = (text: string): FakeItem => ({
  type: "message",
  id: `msg_${++seq}`,
  role: "assistant",
  content: [{ type: "output_text", text, annotations: [] }],
});
export const think = (text: string): FakeItem => ({
  type: "reasoning",
  id: `rs_${++seq}`,
  summary: [{ type: "summary_text", text }],
  encrypted_content: "x",
});
export const callFn = (name: string, args: object, namespace?: string): FakeItem => ({
  type: "function_call",
  id: `fc_${++seq}`,
  call_id: `call_${seq}`,
  name,
  ...(namespace ? { namespace } : {}),
  arguments: JSON.stringify(args),
});
export const callCustom = (name: string, input: string): FakeItem => ({
  type: "custom_tool_call",
  id: `ct_${++seq}`,
  call_id: `call_${seq}`,
  name,
  input,
});

export class FakeResponses {
  readonly requests: FakeRequest[] = [];
  private replies: FakeReply[] = [];
  /** Answers matching requests out of band (sub-agents race the main script). */
  route?: (r: FakeRequest) => FakeReply | undefined;
  /** Token usage every response reports. */
  usage: Record<string, unknown> = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
  private server!: Server;
  readonly home = mkdtempSync(join(tmpdir(), "codex-home-"));

  static async start(): Promise<FakeResponses> {
    const f = new FakeResponses();
    f.server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (!req.url?.includes("/responses")) return void res.writeHead(404).end();
        const request = JSON.parse(body) as FakeRequest;
        f.requests.push(request);
        const reply = f.route?.(request) ?? f.replies.shift() ?? [say("(unscripted)")];
        res.writeHead(200, { "content-type": "text/event-stream" });
        const send = (type: string, data: object) =>
          res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        send("response.created", { response: { id: `resp_${++seq}` } });
        if (reply === "hang") return;
        reply.forEach((item, output_index) => {
          const at = { output_index, item_id: item.id };
          if (item.type === "message") {
            send("response.output_item.added", { output_index, item: { ...item, content: [] } });
            const text = (item.content as { text: string }[])[0].text;
            for (const delta of text.match(/[\s\S]{1,8}/g) ?? [])
              send("response.output_text.delta", { ...at, content_index: 0, delta });
          } else if (item.type === "reasoning") {
            send("response.output_item.added", { output_index, item: { ...item, summary: [] } });
            send("response.reasoning_summary_part.added", { ...at, summary_index: 0 });
            const delta = (item.summary as { text: string }[])[0].text;
            send("response.reasoning_summary_text.delta", { ...at, summary_index: 0, delta });
          }
          send("response.output_item.done", { output_index, item });
        });
        send("response.completed", {
          response: {
            id: `resp_${seq}`,
            usage: f.usage,
          },
        });
        res.end();
      });
    });
    await new Promise<void>((r) => f.server.listen(0, "127.0.0.1", r));
    const { port } = f.server.address() as AddressInfo;
    writeFileSync(
      join(f.home, "config.toml"),
      [
        'model = "gpt-5.5"',
        'model_provider = "fake"',
        "[model_providers.fake]",
        'name = "fake"',
        `base_url = "http://127.0.0.1:${port}/v1"`,
        'wire_api = "responses"',
        "request_max_retries = 0",
        "stream_max_retries = 0",
        "",
      ].join("\n"),
    );
    return f;
  }

  script(...replies: FakeReply[]): void {
    this.replies.push(...replies);
  }

  close(): void {
    this.server.closeAllConnections();
    this.server.close();
    rmSync(this.home, { recursive: true, force: true });
  }
}
