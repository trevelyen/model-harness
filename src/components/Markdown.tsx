import { memo, useId, useMemo } from "react";
import { Marked } from "marked";
import DOMPurify from "dompurify";
import { splitHtml } from "../lib/htmlBlocks";

function escapeHtml(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const marked = new Marked({
  gfm: true,
  renderer: {
    code({ text, lang }) {
      const language = escapeHtml((lang || "text").split(/\s/)[0]);
      return `<div class="code-block"><div class="code-head"><span>${language}</span><button type="button" class="code-copy" data-copy>Copy</button></div><pre><code>${escapeHtml(text)}</code></pre></div>`;
    },
  },
});

function onClick(event: React.MouseEvent<HTMLDivElement>) {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-copy]");
  if (!button) return;
  const code = button.closest(".code-block")?.querySelector("code")?.textContent ?? "";
  void navigator.clipboard.writeText(code).then(() => {
    button.textContent = "Copied";
    window.setTimeout(() => (button.textContent = "Copy"), 1400);
  });
}

// Elements the model writes into its reply render in place. Scripts and frames are
// removed, so it can lay things out and style them but not run code in the app.
const PURIFY = { FORCE_BODY: true, FORBID_TAGS: ["form", "iframe", "object", "embed", "base", "link", "meta"] };

/** Confine a reply's own <style> rules to that reply, so they can't restyle the app. */
function scopeStyles(html: string, scope: string) {
  return html.replace(/<style([^>]*)>([\s\S]*?)<\/style>/gi, (_, attrs, css) => `<style${attrs}>@scope ([data-reply="${scope}"]) {${css}}</style>`);
}

/** A reply's markdown, with the HTML elements the model wrote rendered in place as they stream. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const scope = useId().replace(/[^\w-]/g, "");
  const html = useMemo(() => {
    const parts = splitHtml(text).map((s) => (s.type === "html" ? s.html : (marked.parse(s.text, { async: false }) as string)));
    return scopeStyles(DOMPurify.sanitize(parts.join("\n"), PURIFY), scope);
  }, [text, scope]);
  return <div className="markdown" data-reply={scope} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
});
