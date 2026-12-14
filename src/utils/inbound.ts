import type { InboundProtocol, InboundRule } from "@/types/ipc";

type InboundBinding = Pick<InboundRule, "profileId" | "enabled" | "protocol" | "protocols" | "listenPort" | "listenPortEnd">;
interface PortRange { start: number; end: number }

export function effectiveProtocols(rule: Pick<InboundRule, "protocol" | "protocols">): InboundProtocol[] {
  const seen = new Set<InboundProtocol>();
  const out: InboundProtocol[] = [];
  for (const p of rule.protocols ?? []) {
    if ((p === "tcp" || p === "http" || p === "udp") && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  if (out.length === 0 && (rule.protocol === "tcp" || rule.protocol === "http" || rule.protocol === "udp")) {
    out.push(rule.protocol);
  }
  return out;
}

export function primaryProtocol(protocols: InboundProtocol[]): InboundProtocol {
  if (protocols.includes("http")) return "http";
  if (protocols.includes("tcp")) return "tcp";
  return "udp";
}

export function usesTCP(protocols: InboundProtocol[]): boolean {
  return protocols.includes("tcp") || protocols.includes("http");
}

export function usesUDP(protocols: InboundProtocol[]): boolean {
  return protocols.includes("udp");
}

export function listenEnd(rule: Pick<InboundRule, "listenPort" | "listenPortEnd">): number {
  return rule.listenPortEnd && rule.listenPortEnd > 0 ? rule.listenPortEnd : rule.listenPort;
}

export function targetEnd(rule: Pick<InboundRule, "targetPort" | "targetPortEnd">): number {
  return rule.targetPortEnd && rule.targetPortEnd > 0 ? rule.targetPortEnd : rule.targetPort;
}

export function formatPortRange(start: number, end?: number): string {
  if (!end || end <= 0 || end === start) return String(start);
  return `${start}-${end}`;
}

function isPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function parsePort(raw: string): number | null {
  const text = raw.trim();
  const port = Number(text);
  return /^\d{1,5}$/.test(text) && isPort(port) ? port : null;
}

export function parsePortRange(raw: string): PortRange | null {
  const text = raw.trim();
  const m = /^(\d{1,5})(?:\s*-\s*(\d{1,5}))?$/.exec(text);
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : start;
  if (!isPort(start) || !isPort(end) || end < start) {
    return null;
  }
  return { start, end };
}

export function syncedTargetEnd(listen: PortRange, start: number): number {
  return start + (listen.end - listen.start);
}

export function resolveTargetRange(listen: PortRange, start: number, end: number | undefined, sync: boolean)
  : PortRange | "errPortRange" | "errSyncedTargetOverflow" | "errTargetRangeLength" {
  if (!isPort(start)) return "errPortRange";
  const last = sync ? syncedTargetEnd(listen, start) : (end ?? start);
  if (sync && last > 65535) return "errSyncedTargetOverflow";
  if (!isPort(last) || last < start) return "errPortRange";
  if (!sync && last !== start && last - start !== listen.end - listen.start) return "errTargetRangeLength";
  return { start, end: last };
}

export function findInboundConflict(candidate: InboundBinding, rules: InboundRule[], ignoreId?: string) {
  if (!candidate.enabled) return undefined;
  const protocols = effectiveProtocols(candidate);
  for (const rule of rules) {
    if (!rule.enabled || rule.id === ignoreId || rule.profileId !== candidate.profileId) continue;
    const start = Math.max(candidate.listenPort, rule.listenPort);
    const end = Math.min(listenEnd(candidate), listenEnd(rule));
    if (start > end) continue;
    const other = effectiveProtocols(rule);
    if (usesTCP(protocols) && usesTCP(other)) return { rule, transport: "TCP/HTTP", start, end };
    if (usesUDP(protocols) && usesUDP(other)) return { rule, transport: "UDP", start, end };
  }
  return undefined;
}

// Keep the per-profile limits in sync with core's model.InboundPortUsage.
export function checkInboundPortBudget(candidate: InboundBinding, rules: InboundRule[], ignoreId?: string) {
  if (!candidate.enabled) return undefined;
  let tcp = 0;
  let udp = 0;
  for (const rule of [candidate, ...rules.filter((rule) => rule.id !== ignoreId)]) {
    if (!rule.enabled || rule.profileId !== candidate.profileId) continue;
    const protocols = effectiveProtocols(rule);
    const width = listenEnd(rule) - rule.listenPort + 1;
    if (usesTCP(protocols)) tcp += width;
    if (usesUDP(protocols)) udp += width;
  }
  if (tcp > 128) return { transport: "TCP/HTTP", limit: 128 };
  if (udp > 32) return { transport: "UDP", limit: 32 };
  return undefined;
}

export function protocolBadgeLabel(protocols: InboundProtocol[]): string {
  if (protocols.length === 0) return "-";
  return protocols.map((p) => p.toUpperCase()).join("+");
}
