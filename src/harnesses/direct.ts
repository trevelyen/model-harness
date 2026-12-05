import type { HarnessAdapter } from "./types";
import { withVisualReminder, withVisualReplies } from "./ui";

/** Sends the conversation to the model, with the definition's system prompt first. */
export const directHarness: HarnessAdapter = {
  id: "direct",
  label: "Direct",
  description: "Plain chat. Adds your system prompt and sampling settings, nothing else.",
  status: "ready",
  run({ definition, adapter, settings, model, messages, signal }) {
    const systemPrompt = withVisualReplies(definition.systemPrompt, definition.visualReplies);
    const sent = withVisualReminder(messages, definition.visualReplies);
    const withSystem = systemPrompt
      ? [{ role: "system" as const, content: systemPrompt }, ...sent]
      : sent;
    return adapter.chat(settings, { model, messages: withSystem, params: definition.params, signal });
  },
};
