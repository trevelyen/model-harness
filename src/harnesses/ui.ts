// Visual replies: HTML the model writes in a reply renders in place in the chat
// (src/components/Markdown.tsx). This tells the model it can do that.
// pi-extensions/harness-capabilities.ts carries the same text for pi.

export const VISUAL_REPLIES_PROMPT = `## Your replies render HTML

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

// Added to the newest user message for the model only, not saved in the chat. The system
// prompt alone wasn't enough: local models drifted back to ASCII diagrams.
const REMINDER = "(Reminder from the chat app: draw any diagram, flow, layout or comparison as HTML elements right in your reply. No ASCII or box-drawing art, no files.)";

/** The messages with the reminder on the newest user message, unless the harness turns visual replies off. */
export function withVisualReminder<M extends { role: string; content: string }>(messages: M[], on: boolean | undefined): M[] {
  const last = messages.findLastIndex((m) => m.role === "user");
  if (on === false || last < 0) return messages;
  return messages.map((m, i) => (i === last ? { ...m, content: `${m.content}\n\n${REMINDER}` } : m));
}

/** The harness's system prompt with the visual-replies note added, unless the harness turns it off. */
export function withVisualReplies(systemPrompt: string, on: boolean | undefined) {
  if (on === false) return systemPrompt;
  return [systemPrompt.trim(), VISUAL_REPLIES_PROMPT].filter(Boolean).join("\n\n");
}
