// A small mDNS/DNS-SD responder (RFC 6762, RFC 6763) that tells the LAN where the
// agent service is, as `_model-harness._tcp.local`. It answers the queries a
// browser sends (the service's PTR, the service enumeration PTR, the instance's
// SRV and TXT, the host's A) and announces itself when the advertisement is set.
// The DNS wire format is multicast-dns's (dns-packet underneath); this file keeps
// only our records and the lifecycle.
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { hostname, networkInterfaces } from "node:os";
import makeMdns from "multicast-dns";

export interface Advertisement {
  /** The instance name people see, e.g. the hostname or the name the person set. */
  name: string;
  port: number;
  /** TXT records, key=value. */
  txt: Record<string, string>;
}

type Answer = makeMdns.ResponseOutgoingPacket["answers"][number];
type Question = makeMdns.QueryPacket["questions"][number];

const MDNS_PORT = 5353;
const TTL = 120;
const SERVICE = "_model-harness._tcp.local";
const ENUMERATION = "_services._dns-sd._udp.local";

interface Responder {
  mdns: makeMdns.MulticastDNS;
  /** The socket under `mdns`, ours so a send can pick its interface. */
  socket: Socket;
}

let responder: Responder | null = null;
let ad: Advertisement | null = null;
let announceTimer: NodeJS.Timeout | null = null;
// Set once the port couldn't be bound, so we don't log the same failure again.
let gaveUp = false;

/** Starts answering for `_model-harness._tcp.local` with this instance. Calling it again replaces the advertisement. */
export function advertise(advertisement: Advertisement): void {
  ad = advertisement;
  if (gaveUp) return;
  if (responder) {
    announce();
    return;
  }
  // Our own socket, since the library alone sends on the default route only and we send out of every interface.
  const socket = createSocket({ type: "udp4", reuseAddr: true });
  const mdns = makeMdns({ socket, port: MDNS_PORT });
  const r: Responder = { mdns, socket };
  responder = r;
  // The library raises a bind failure as `error` and anything else (an interface that can't do multicast, a packet that won't decode) as `warning`, which we let go.
  mdns.on("error", (error: NodeJS.ErrnoException) => {
    if (!gaveUp) console.error(`mDNS: ${error.code === "EADDRINUSE" ? "port 5353 is taken" : error.code === "EACCES" ? "no permission to bind port 5353" : error.message}`);
    gaveUp = true;
    if (responder === r) responder = null;
    try {
      mdns.destroy();
    } catch {
      // Already closed.
    }
  });
  mdns.on("query", (query, rinfo) => {
    if (responder === r && ad) answer(r, query, rinfo);
  });
  mdns.on("ready", () => {
    if (responder !== r) return;
    console.log(`mDNS: advertising ${instanceName()}.${SERVICE} on port ${ad?.port}`);
    announce();
  });
}

/** Stops answering and sends a goodbye (TTL 0) for the records. */
export function stopAdvertising(): void {
  if (announceTimer) clearTimeout(announceTimer);
  announceTimer = null;
  const r = responder;
  responder = null;
  gaveUp = false;
  if (!r) {
    ad = null;
    return;
  }
  const records = ad ? ownRecords(ad, 0) : [];
  ad = null;
  if (records.length === 0) {
    r.mdns.destroy();
    return;
  }
  sendMulticast(r, [...records, enumerationRecord(0)], () => r.mdns.destroy());
}

/** The current records, unsolicited: now and again a second later. */
function announce() {
  if (announceTimer) clearTimeout(announceTimer);
  const send = () => {
    const r = responder;
    if (!r || !ad) return;
    sendMulticast(r, [enumerationRecord(TTL), ...ownRecords(ad, TTL)]);
  };
  send();
  announceTimer = setTimeout(() => {
    announceTimer = null;
    send();
  }, 1000);
}

/** Answers one incoming query, if it asks for anything of ours. */
function answer(r: Responder, query: makeMdns.QueryPacket, rinfo: RemoteInfo) {
  if (!ad) return;
  const instance = `${instanceName()}.${SERVICE}`;
  const host = hostName();
  let wanted = false;
  let enumeration = false;
  let unicast = false;
  for (const q of query.questions) {
    // As a string: dns-packet gives ANY, which its types leave out.
    const type = String(q.type);
    const any = type === "ANY";
    if (sameName(q.name, SERVICE) && (any || type === "PTR")) wanted = true;
    else if (sameName(q.name, ENUMERATION) && (any || type === "PTR")) wanted = enumeration = true;
    else if (sameName(q.name, instance) && (any || type === "SRV" || type === "TXT")) wanted = true;
    else if (sameName(q.name, host) && (any || type === "A")) wanted = true;
    else continue;
    if (wantsUnicast(q)) unicast = true;
  }
  if (!wanted) return;
  const answers = ownRecords(ad, TTL);
  if (enumeration) answers.unshift(enumerationRecord(TTL));
  // A query from a port other than 5353 is a one-shot resolver (dig, say), which only hears a unicast reply.
  if (unicast || rinfo.port !== MDNS_PORT) {
    r.mdns.respond({ id: query.id, answers }, { port: rinfo.port, address: rinfo.address });
  } else {
    sendMulticast(r, answers);
  }
}

/** Sends these answers to the mDNS group out of every interface we have, one interface after another since the socket sends on one at a time. */
function sendMulticast(r: Responder, answers: Answer[], done?: () => void) {
  const addresses = ownAddresses();
  if (addresses.length === 0) addresses.push("0.0.0.0");
  const next = (i: number) => {
    if (i >= addresses.length) {
      done?.();
      return;
    }
    try {
      if (addresses[i] !== "0.0.0.0") r.socket.setMulticastInterface(addresses[i]);
    } catch {
      // Falls back to the default route.
    }
    r.mdns.respond(answers, () => next(i + 1));
  };
  next(0);
}

/**
 * The unicast-response bit of a question's class. dns-packet 5 reads the class
 * before taking the bit off, so IN with it set comes through as `UNKNOWN_32769`.
 */
function wantsUnicast(q: Question) {
  const unknown = /^UNKNOWN_(\d+)$/.exec(String(q.class));
  return unknown !== null && (Number(unknown[1]) & 0x8000) !== 0;
}

function sameName(a: string, b: string) {
  return a.toLowerCase() === b.toLowerCase();
}

// --- Our names and records ---

/** Our IPv4 addresses, one A record each. */
function ownAddresses() {
  const found: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const info of list ?? []) if (info.family === "IPv4" && !info.internal) found.push(info.address);
  }
  return found;
}

/** `<hostname>.local`, with any `.local` the hostname already carries taken off. */
function hostName() {
  const name = hostname().replace(/\.local\.?$/i, "").replace(/\.$/, "") || "model-harness";
  return `${name}.local`;
}

/**
 * The instance label, capped at 63 bytes like any DNS label. dns-packet reads every
 * dot in a name as a label boundary, so a `.local` the hostname carries is taken off
 * and any other dot becomes a hyphen, which keeps the instance one label.
 */
function instanceName() {
  const name = (ad?.name.trim() || hostname()).replace(/\.local\.?$/i, "").replace(/\./g, "-");
  return Buffer.from(name, "utf8").subarray(0, 63).toString("utf8").replace(/�+$/, "") || "model-harness";
}

/** The service's PTR, then the instance's SRV, TXT and one A record per address. */
function ownRecords(advertisement: Advertisement, ttl: number): Answer[] {
  const instance = `${instanceName()}.${SERVICE}`;
  const host = hostName();
  const records: Answer[] = [
    { name: SERVICE, type: "PTR", ttl, data: instance },
    { name: instance, type: "SRV", ttl, flush: true, data: { priority: 0, weight: 0, port: advertisement.port, target: host } },
    { name: instance, type: "TXT", ttl, flush: true, data: txtStrings(advertisement.txt) },
  ];
  for (const address of ownAddresses()) records.push({ name: host, type: "A", ttl, flush: true, data: address });
  return records;
}

/** `_services._dns-sd._udp.local PTR _model-harness._tcp.local`, for browsers listing service types. */
function enumerationRecord(ttl: number): Answer {
  return { name: ENUMERATION, type: "PTR", ttl, data: SERVICE };
}

/** Each `key=value` as one TXT string, capped at 255 bytes; an empty map is one empty string. */
function txtStrings(txt: Record<string, string>) {
  const strings = Object.entries(txt).map(([key, value]) => Buffer.from(`${key}=${value}`, "utf8").subarray(0, 255));
  return strings.length === 0 ? [Buffer.alloc(0)] : strings;
}
