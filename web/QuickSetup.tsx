import type { AssistantSettings, ChatMode } from "../shared/protocol";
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

function Row({
  title,
  choices,
  current,
  onPick,
}: {
  title: string;
  choices: Choice[];
  current: string | null;
  onPick: (id: string) => void;
}) {
  if (!choices.length) return null;
  return (
    <div className="chat-setup-row" role="group" aria-label={title}>
      <div className="chat-setup-title">{title}</div>
      <div className="chat-setup-choices">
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
}: {
  models: Choice[];
  currentModel: string | null;
  onModel: (id: string) => void;
  modes: ChatMode[];
  currentMode: string | null;
  onMode: (id: string) => void;
  assistant: AssistantSettings;
  onAssistant: (next: AssistantSettings) => void;
}) {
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
      />
    </div>
  );
}
