import { useEffect, useState } from "react";
import type { AssistantSettings, AutoPrWork, ChatMode } from "../shared/protocol";
import { deriveAssistantEnabled } from "../shared/chat";

interface Choice {
  id: string;
  label: string;
  description?: string;
}

const ON_OFF: Choice[] = [
  { id: "on", label: "On" },
  { id: "off", label: "Off" },
];
const onOff = (enabled: boolean) => (enabled ? "on" : "off");

const WORK_POLL_MS = 10_000;

/** Does the folder have a diff to submit? Polled while shown: other sessions
 * and editors change the tree. Returns a setter to hide it right on press. */
function useAutoPrWork(folder: string | undefined, active: boolean) {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    if (!active || !folder) return;
    let live = true;
    const check = () => {
      if (document.hidden) return;
      fetch(`/api/auto-pr-work?cwd=${encodeURIComponent(folder)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((w: AutoPrWork | null) => live && setAvailable(!!w?.available))
        .catch(() => live && setAvailable(false));
    };
    check();
    const timer = setInterval(check, WORK_POLL_MS);
    document.addEventListener("visibilitychange", check);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [folder, active]);
  return [available, setAvailable] as const;
}

function Row({
  title,
  choices,
  current,
  onPick,
  action,
}: {
  title: string;
  choices: Choice[];
  current: string | null;
  onPick: (id: string) => void;
  /** One-shot button after the choices. */
  action?: { label: string; description: string; run: () => void };
}) {
  if (!choices.length) return null;
  return (
    <div className="chat-setup-row" role="group" aria-label={title}>
      <div className="chat-setup-title">{title}</div>
      {/* Keep composer focus, else the mobile keyboard closes. */}
      <div className="chat-setup-choices" onMouseDown={(e) => e.preventDefault()}>
        {choices.map((c) => (
          <button
            key={c.id}
            type="button"
            className={c.id === current ? "active" : undefined}
            aria-pressed={c.id === current}
            title={c.description}
            onClick={() => c.id !== current && onPick(c.id)}
          >
            {c.label}
          </button>
        ))}
        {action && (
          <button
            type="button"
            className="chat-setup-action"
            title={action.description}
            onClick={action.run}
          >
            {action.label}
          </button>
        )}
      </div>
    </div>
  );
}

/** Backdrop of an empty session: the settings worth picking before prompt one. */
export function QuickSetup({
  models,
  currentModel,
  onModel,
  modes,
  currentMode,
  onMode,
  assistant,
  onAssistant,
  folder,
  active,
  onRunAutoPr,
}: {
  models: Choice[];
  currentModel: string | null;
  onModel: (id: string) => void;
  modes: ChatMode[];
  currentMode: string | null;
  onMode: (id: string) => void;
  assistant: AssistantSettings;
  onAssistant: (next: AssistantSettings) => void;
  folder?: string;
  active: boolean;
  onRunAutoPr: () => void;
}) {
  const [hasWork, setHasWork] = useAutoPrWork(folder, active);
  const push = (next: AssistantSettings) =>
    onAssistant({ ...next, enabled: deriveAssistantEnabled(next) });
  return (
    <div className="chat-setup">
      <Row title="Model" choices={models} current={currentModel} onPick={onModel} />
      <Row title="Edit mode" choices={modes} current={currentMode} onPick={onMode} />
      <Row
        title="Auto permissions"
        choices={ON_OFF}
        current={onOff(assistant.permissions.enabled)}
        onPick={(id) =>
          push({
            ...assistant,
            // On = no wait, same as tapping the header's robot button.
            permissions:
              id === "on"
                ? { ...assistant.permissions, enabled: true, delayScale: 0 }
                : { ...assistant.permissions, enabled: false },
          })
        }
      />
      <Row
        title="Auto PR"
        choices={ON_OFF}
        current={onOff(assistant.autoPr.enabled)}
        onPick={(id) =>
          push({
            ...assistant,
            autoPr: { ...assistant.autoPr, enabled: id === "on" },
          })
        }
        action={
          hasWork
            ? {
                label: "Now",
                description: assistant.autoPr.autoMerge
                  ? "Open a pull request for the current changes and merge it"
                  : "Open a pull request for the current changes",
                run: () => {
                  setHasWork(false);
                  onRunAutoPr();
                },
              }
            : undefined
        }
      />
    </div>
  );
}
