import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const port = Number(process.env.PORT) || 5173;
const host = process.env.HOST || "127.0.0.1";

// The path the page is served under, such as /model-harness/ when petalcode serves the
// app on its own address. At / unless it's set.
const base = `/${process.env.MODEL_HARNESS_BASE_PATH ?? ""}/`.replace(/\/+/g, "/");

// The API runs as its own process (server/daemon.ts), started by server/dev.ts.
// Nothing here imports server/, so editing it never restarts Vite.
// ws carries a voice chat's session socket through to the daemon.
const apiPort = Number(process.env.API_PORT);
// The daemon knows nothing of the base path, so it is taken off on the way.
const proxy = apiPort
  ? { [`${base}api`]: { target: `http://127.0.0.1:${apiPort}`, ws: true, rewrite: (path: string) => path.slice(base.length - 1) } }
  : undefined;

/**
 * Settings → Hot reload, off by default. While it's off, saved code isn't sent to
 * the page, so pi editing this app can't reload the page and cut off its own reply.
 * Vite still serves the new code, so Restart window or restart_app shows it.
 */
function hotReloadSwitch(): Plugin {
  const stateFile = resolve(process.env.MODEL_HARNESS_DATA || "data", "state.json");
  // Read on every change, so flipping the setting needs no restart.
  const on = () => {
    try {
      return JSON.parse(readFileSync(stateFile, "utf8")).hotReload === true;
    } catch {
      return false;
    }
  };
  return {
    name: "model-harness-hot-reload-switch",
    hotUpdate() {
      if (this.environment.name === "client" && !on()) return [];
    },
  };
}

export default defineConfig({
  base,
  plugins: [react(), hotReloadSwitch()],
  server: { port, host, strictPort: true, proxy },
  preview: { port, host, strictPort: true, proxy },
});
