// Shared by the session list (App) and the chat header (lazy ChatView).
export function backgroundLabel(count: number): string {
  return `${count} background ${count === 1 ? "task" : "tasks"}`;
}
