import { memo, useEffect, useMemo, useRef, useState } from "react";
import { CheckIcon, CopyIcon } from "./Icons";

/**
 * The design a write/edit call is producing, read out of the argument string as it streams.
 * The model writes `path` first and `content` last, so the path is known early and the code
 * grows live. Returns null until a content-like field has started.
 */
export function streamingDesign(argsText: string): { path?: string; code: string } | null {
  const code = streamingField(argsText, "content") ?? streamingField(argsText, "newText");
  if (code === null) return null;
  return { path: streamingField(argsText, "path") ?? streamingField(argsText, "file_path") ?? undefined, code };
}

/**
 * Decode one JSON string value from the raw argument text, which may be cut off mid-string:
 * an unterminated final value is included, and a dangling backslash at the end is ignored,
 * so the text grows correctly as the model writes it. Returns null before the value starts.
 */
function streamingField(argsText: string, field: string): string | null {
  const start = argsText.indexOf(`"${field}"`);
  if (start < 0) return null;
  const i = argsText.indexOf(":", start + field.length + 2);
  if (i < 0) return null;
  const open = argsText.indexOf("\"", i + 1);
  if (open < 0) return null;
  let out = "";
  for (let j = open + 1; j < argsText.length; j++) {
    const c = argsText[j];
    if (c === "\\" && j + 1 < argsText.length) {
      const e = argsText[++j];
      if (e === "u" && j + 5 < argsText.length) { out += String.fromCharCode(parseInt(argsText.slice(j + 1, j + 5), 16) || 0); j += 4; }
      else out += (e === "n" ? "\n" : e === "t" ? "\t" : e === "r" ? "\r" : e === "b" ? "\b" : e === "f" ? "\f" : e);
    } else if (c === "\"") break;
    else out += c;
  }
  return out;
}

// The app's theme, handed to each frame as CSS variables so designs match light and dark.
const THEME_VARS: [string, string][] = [
  ["--bg", "--bg"], ["--surface", "--bg-soft"], ["--elev", "--elev"], ["--text", "--text"], ["--text-soft", "--text-soft"],
  ["--muted", "--muted"], ["--border", "--border"], ["--accent", "--accent"], ["--accent-soft", "--accent-soft"],
  ["--accent-text", "--accent-text"], ["--danger", "--danger"], ["--ok", "--ok"], ["--font", "--font"], ["--mono", "--mono"],
];

function themeCss() {
  const style = getComputedStyle(document.documentElement);
  const vars = THEME_VARS.map(([name, from]) => `${name}:${style.getPropertyValue(from).trim()};`).join("");
  return `:root{${vars}color-scheme:${style.colorScheme || "light"}}`
    + "html,body{margin:0}body{padding:12px 14px;background:var(--bg);color:var(--text);font:14px/1.55 var(--font);overflow-wrap:anywhere}"
    + "*{box-sizing:border-box}";
}

// Inside the frame: report the page's height so the frame grows to fit it.
const REPORTER = `<script>(()=>{const post=()=>parent.postMessage({liveUi:"height",height:Math.ceil(document.documentElement.getBoundingClientRect().height)},"*");new ResizeObserver(post).observe(document.documentElement);addEventListener("load",post);post()})()</script>`;

// The frame while the block streams: each update replaces the body, which shows
// styles and markup at once but runs no scripts. Those wait for the finished page.
const STREAM_SHELL = `<div id="live-ui-root"></div><script>addEventListener("message",(e)=>{if(e.data&&e.data.liveUi==="html")document.getElementById("live-ui-root").innerHTML=e.data.html});parent.postMessage({liveUi:"ready"},"*")</script>`;

/** A whole document from the model's code, which may be a fragment or a full page, with the theme and height reporter added. */
function documentFor(code: string, theme: string, body: string = code) {
  const head = `<meta charset="utf-8"><style>${theme}</style>`;
  if (!/<html[\s>]/i.test(code)) return `<!doctype html><html><head>${head}</head><body>${body}${REPORTER}</body></html>`;
  let doc = /<head[^>]*>/i.test(code) ? code.replace(/<head[^>]*>/i, (tag) => tag + head) : code.replace(/<html[^>]*>/i, (tag) => `${tag}<head>${head}</head>`);
  doc = /<\/body>/i.test(doc) ? doc.replace(/<\/body>/i, `${REPORTER}</body>`) : doc + REPORTER;
  return /^\s*<!doctype/i.test(doc) ? doc : `<!doctype html>${doc}`;
}

const MAX_HEIGHT = 720;

/**
 * A page the model is writing, rendered live in the reply. The frame is sandboxed with
 * scripts but no same-origin, so the page can't reach the app, its storage or its API.
 * While it streams, the markup updates in place; once the block closes, the finished
 * page loads once with its scripts running.
 */
export const LiveUI = memo(function LiveUI({ code, done, label }: { code: string; done: boolean; label?: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const ready = useRef(false);
  const [height, setHeight] = useState(120);
  const [showCode, setShowCode] = useState(false);
  const [copied, setCopied] = useState(false);
  const theme = useMemo(themeCss, []);
  // The streaming shell loads once; the finished page replaces it once.
  const srcDoc = useMemo(() => documentFor(done ? code : "", theme, done ? code : STREAM_SHELL), [done ? code : "", done, theme]);

  useEffect(() => {
    ready.current = false;
    function onMessage(e: MessageEvent) {
      if (e.source !== frame.current?.contentWindow || !e.data?.liveUi) return;
      if (e.data.liveUi === "height") setHeight(Math.max(24, e.data.height));
      else if (e.data.liveUi === "ready") {
        ready.current = true;
        send();
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [srcDoc]);

  const latest = useRef(code);
  latest.current = code;
  function send() {
    if (ready.current && !done) frame.current?.contentWindow?.postMessage({ liveUi: "html", html: latest.current }, "*");
  }
  useEffect(send, [code, done]);

  return (
    <div className={`live-ui ${done ? "" : "is-live"}`}>
      <div className="live-ui-bar">
        <span className={done ? "" : "shimmer"}>{label ?? (done ? "Interface" : "Building")}</span>
        <span className="live-ui-actions">
          <button
            type="button"
            className="icon-button"
            aria-label="Copy code"
            onClick={() => void navigator.clipboard.writeText(code).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1400);
            })}
          >
            {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
          </button>
          <button type="button" className={`live-ui-toggle ${showCode ? "is-active" : ""}`} onClick={() => setShowCode((s) => !s)}>
            Code
          </button>
        </span>
      </div>
      {showCode && <pre className="live-ui-code">{code}</pre>}
      <iframe
        ref={frame}
        srcDoc={srcDoc}
        sandbox="allow-scripts allow-forms allow-modals"
        title={label ?? "Interface"}
        style={{ height: Math.min(height, MAX_HEIGHT) }}
      />
    </div>
  );
});
