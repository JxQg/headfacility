import type { InboundProtocol, InboundRule } from "@/types/ipc";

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

export function parsePortRange(raw: string): { start: number; end: number } | null {
  const text = raw.trim();
  const m = /^(\d{1,5})(?:\s*-\s*(\d{1,5}))?$/.exec(text);
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : start;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 65535 || end < start) {
    return null;
  }
  return { start, end };
}

export function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return Math.max(aStart, bStart) <= Math.min(aEnd, bEnd);
}

export function protocolBadgeLabel(protocols: InboundProtocol[]): string {
  if (protocols.length === 0) return "-";
  return protocols.map((p) => p.toUpperCase()).join("+");
}
