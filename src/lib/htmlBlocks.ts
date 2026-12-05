// HTML the model writes straight into a reply, between its sentences. Each run of it
// is cut out before markdown sees the text: markdown ends an HTML block at a blank
// line and turns indented lines after it into code, which models write all the time.

export type Segment = { type: "markdown"; text: string } | { type: "html"; html: string };

// A line that opens one of these starts a run of HTML. Inline tags such as <b> or
// <kbd> mid-sentence stay with markdown, which passes them through.
const BLOCK = /^\s*<(div|section|article|aside|header|footer|nav|figure|figcaption|svg|table|details|style|ul|ol|dl|p|h[1-6]|blockquote|form|fieldset|label|button|input|select|textarea|progress|meter|hr|img|picture|pre)\b/i;
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const TAG = /<(\/?)([a-zA-Z][\w-]*)\b[^>]*?(\/?)>/g;

/** How far this line moves the nesting depth. <style> content has no tags, so it needs no special case. */
function depthChange(line: string) {
  let change = 0;
  for (const m of line.matchAll(TAG)) {
    const name = m[2].toLowerCase();
    if (m[3] || VOID.has(name)) continue;
    change += m[1] ? -1 : 1;
  }
  return change;
}

/**
 * Split a reply into markdown and runs of HTML. A run starts at a line opening a
 * block element and ends on the line its outermost element closes, so blank lines
 * and indents inside it are kept. Code fences stay markdown. A tag still being
 * written at the very end is held back, so it never flashes up as text.
 */
export function splitHtml(text: string): Segment[] {
  const out: Segment[] = [];
  let markdown: string[] = [];
  let html: string[] | null = null;
  let depth = 0;
  let fence: string | null = null;
  const flushMarkdown = () => {
    if (markdown.length) out.push({ type: "markdown", text: markdown.join("\n") });
    markdown = [];
  };
  for (const line of text.split("\n")) {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!html && f && (!fence || (f[0] === fence[0] && f.length >= fence.length))) fence = fence ? null : f;
    if (!html && !fence && BLOCK.test(line)) {
      flushMarkdown();
      html = [];
      depth = 0;
    }
    if (!html) {
      markdown.push(line);
      continue;
    }
    html.push(line);
    depth += depthChange(line);
    if (depth <= 0) {
      out.push({ type: "html", html: html.join("\n") });
      html = null;
    }
  }
  if (html) out.push({ type: "html", html: html.join("\n").replace(/<\/?[a-zA-Z][^>]*$/, "") });
  else {
    // A line that is only the start of a tag yet.
    if (/^\s*<\/?[a-zA-Z][^>\s]*$/.test(markdown.at(-1) ?? "")) markdown.pop();
    flushMarkdown();
  }
  return out;
}
