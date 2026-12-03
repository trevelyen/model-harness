// The agent service's own certificate, for other machines: self-signed, made once
// with the openssl on this machine and kept in ~/.model-harness. Clients trust no CA;
// they pin its SHA-256 fingerprint at pairing, so the fingerprint is shown beside
// every pairing code and a reset means every client pairs again.
import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { chmod, mkdir, readFile, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { HOME_DIR } from "./data.ts";

const CERT_FILE = join(HOME_DIR, "agent-cert.pem");
const KEY_FILE = join(HOME_DIR, "agent-key.pem");
const DAYS = 3650;

export interface Certificate {
  cert: string;
  key: string;
  /** SHA-256 over the certificate's DER bytes, lowercase hex, no colons. */
  fingerprint: string;
}

let loaded: Certificate | null = null;

export const fingerprintOf = (pem: string) => new X509Certificate(pem).fingerprint256.replace(/:/g, "").toLowerCase();

async function generate() {
  await mkdir(HOME_DIR, { recursive: true });
  const name = hostname().replace(/[^A-Za-z0-9.-]/g, "-").slice(0, 60) || "model-harness";
  await promisify(execFile)("openssl", [
    "req", "-x509", "-nodes", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-days", String(DAYS), "-subj", `/CN=model-harness on ${name}`,
    "-addext", `subjectAltName=DNS:${name},DNS:${name}.local,DNS:localhost,IP:127.0.0.1`,
    "-keyout", KEY_FILE, "-out", CERT_FILE,
  ]);
  await chmod(KEY_FILE, 0o600).catch(() => {});
}

/** The certificate and key, made on first use. */
export async function ensureCertificate(): Promise<Certificate> {
  if (loaded) return loaded;
  let cert = await readFile(CERT_FILE, "utf8").catch(() => "");
  let key = await readFile(KEY_FILE, "utf8").catch(() => "");
  let valid = false;
  try {
    valid = !!cert && !!key && new Date(new X509Certificate(cert).validTo).getTime() > Date.now() + 24 * 3600_000;
  } catch {
    valid = false;
  }
  if (!valid) {
    await generate();
    cert = await readFile(CERT_FILE, "utf8");
    key = await readFile(KEY_FILE, "utf8");
    console.log(`Agent service: made a new certificate, fingerprint sha256:${fingerprintOf(cert)}`);
  }
  loaded = { cert, key, fingerprint: fingerprintOf(cert) };
  return loaded;
}

/** The fingerprint without touching the disk, once the certificate has been loaded. */
export function certificateFingerprint() {
  return loaded?.fingerprint ?? null;
}

/** Throws the certificate away; the next `ensureCertificate` makes a new one, and every paired client has to pair again. */
export async function resetCertificate() {
  loaded = null;
  await rm(CERT_FILE, { force: true });
  await rm(KEY_FILE, { force: true });
}

