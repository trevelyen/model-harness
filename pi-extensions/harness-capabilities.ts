// Loaded by server/pi.ts on every run. The daemon knows what this chat's UI
// renders that a bare pi session does not — the model cannot, so say it.
// Without this, the model answers "can you show me X?" from general knowledge
// about CLI agents and misses features that are one command away in the
// harness's own source.
//
// pi loads this file itself, so its imports resolve from pi's install. That is
// why it sits outside server/, which the app's own typecheck covers.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const VISUAL = process.env.MODEL_HARNESS_VISUAL_REPLIES !== "0";

// The same note as src/harnesses/ui.ts gives other harnesses.
const VISUAL_REPLIES = `## Your replies render HTML

This chat is shown in the model-harness app, not a terminal. HTML elements you write in a reply render right there in the conversation, styled, as you type them. Use them.

When an answer explains steps, a flow, parts of a system, options to compare, numbers, or a layout, include at least one HTML element that shows it: a row of step cards, a flow of boxes with arrows, a comparison grid, an SVG diagram or bar chart, a mockup. Put a sentence, then the element, then more text. Draw it in the reply itself: never write a file or call a tool to show something, unless the person asks for a file. Never draw diagrams with ASCII or box-drawing characters (┌ │ └ ─ ▼ ->) or in code blocks; draw them in HTML. Code blocks are for real code only.

How to write them:
- Write the HTML directly in your reply, not in a code block. No <html>, <head> or <body>.
- Inline style="" attributes are easiest. A <style> block works too and only affects your reply.
- Scripts are removed. For something that opens and closes, use <details> and <summary>. :hover styles work.
- Use the chat's colours so it fits light and dark mode: var(--bg), var(--bg-soft), var(--elev), var(--text), var(--text-soft), var(--muted), var(--border), var(--accent), var(--accent-soft), var(--accent-text), var(--ok), var(--danger), var(--code-bg), var(--font), var(--mono).
- Inline <svg> is good for diagrams and charts.
- The reply is about 700px wide. Keep each element small and about one idea.

Example:

A request checks the cache before it reaches the database:

<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:12px 0">
  <div style="padding:8px 12px;border:1px solid var(--border);border-radius:8px;background:var(--bg-soft)">Request</div>
  <span style="color:var(--muted)">→</span>
  <div style="padding:8px 12px;border:1px solid var(--accent);border-radius:8px;background:var(--accent-soft)">Cache</div>
  <span style="color:var(--muted)">→</span>
  <div style="padding:8px 12px;border:1px solid var(--border);border-radius:8px;background:var(--bg-soft)">Database</div>
</div>

On a hit, the database is never asked.`;

// Added to the newest user message on each model call, never saved. The system prompt
// alone wasn't enough: after a tool call, local models went back to ASCII diagrams.
const REMINDER = "(Reminder from the chat app: draw any diagram, flow, layout or comparison as HTML elements right in your reply. No ASCII or box-drawing art, no files.)";

function note() {
  const lines = [
    "This chat is displayed in the model-harness app, which renders more than plain text. When asked whether the UI can show something, check these before answering no, and check the app's source (src/components/MessageView.tsx, server/pi.ts) for anything not listed here:",
    "Tool calls stream live: their arguments reach the UI as the model writes them.",
    "File changes appear in a changes pane with their diffs.",
    "You cannot capture screenshots or stream video.",
  ];
  // Visual replies go first: placed after the notes, local models read them as reference and kept drawing ASCII.
  return (VISUAL ? `${VISUAL_REPLIES}\n\n` : "") + lines.join(" ");
}

export default function (pi: ExtensionAPI) {
  // Its own prompt section, as pi's docs advise, rather than replacing the whole prompt.
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections["model-harness-capabilities"] = note();
  });
  if (!VISUAL) return;
  pi.on("context", (event) => {
    const messages = event.messages;
    const last = messages.findLastIndex((m) => m.role === "user");
    if (last < 0) return;
    const message = messages[last] as { content: string | { type: string; text?: string }[] };
    message.content = typeof message.content === "string"
      ? `${message.content}\n\n${REMINDER}`
      : [...message.content, { type: "text", text: REMINDER }];
    return { messages };
  });
}
