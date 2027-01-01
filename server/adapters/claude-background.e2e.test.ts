// Live: a backgrounded Bash command surfaces in `background-tasks` while it
// runs and leaves it when done; a slow foreground one never appears. Zero
// Claude tokens; self-skips without claude-local (see AGENTS.md).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { applyChatEvent, emptyChatState } from "../../shared/chat.js";
import { claudeLocal, endpointUp, settle, ChatDriver } from "./claude-local.testkit.js";

const DIR = mkdtempSync(join(tmpdir(), "agent-remote-e2e-"));
const local = claudeLocal();
const up = await endpointUp(local?.baseUrl);

describe.skipIf(!local || !up)("claude-local: background tasks", () => {
  const fold = (d: ChatDriver) => d.events.reduce(applyChatEvent, emptyChatState());
  const systemTurns = (d: ChatDriver) =>
    fold(d).messages.filter((m) => m.role === "system");

  it("lists a background command until it finishes, then says so in the chat", async () => {
    const driver = new ChatDriver(local!.create(DIR)).start();
    await driver.prompt(
      "Use the Bash tool with run_in_background set to true to run exactly " +
        "`sleep 8; echo finished`. Then reply OK and stop. Do not wait for it.",
    );
    // The turn is over, the task isn't.
    const live = fold(driver);
    expect(live.busy).toBe(false);
    expect(live.backgroundTasks).toHaveLength(1);
    expect(live.backgroundTasks[0].kind).toBe("Shell");
    expect(live.backgroundTasks[0].description).toBeTruthy();

    await driver.waitFor(() => fold(driver).backgroundTasks.length === 0, 30_000);
    await settle(1000);
    expect(systemTurns(driver)).toHaveLength(1);
    // A shell command is not a sub-agent.
    expect(fold(driver).agents).toEqual({});
    driver.close();
  }, 120_000);

  it("ignores a slow foreground command", async () => {
    const driver = new ChatDriver(local!.create(DIR)).start();
    await driver.prompt(
      "Use the Bash tool in the foreground (no run_in_background) to run exactly " +
        "`sleep 6; echo fg`. Then reply OK.",
    );
    await settle(1000);
    driver.close();
    expect(driver.events.some((e) => e.type === "tool-end")).toBe(true);
    expect(driver.events.some((e) => e.type === "background-tasks")).toBe(false);
    expect(systemTurns(driver)).toHaveLength(0);
    expect(fold(driver).agents).toEqual({});
  }, 120_000);
});
