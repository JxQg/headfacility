import assert from "node:assert/strict";
import { test } from "node:test";
import type { InboundRule, InboundRuleCreateRequest } from "@/types/ipc";
import { resolveTargetRange, syncedTargetEnd } from "../utils/inbound.ts";
import { mockRuntime } from "./mock.ts";

test("inbound mock checks conflicts only between enabled rules on create, edit, and toggle", async () => {
  const request: InboundRuleCreateRequest = {
    profileId: "prof_hs_main",
    name: "range test",
    enabled: true,
    protocol: "tcp",
    protocols: ["tcp", "http"],
    listenPort: 38400,
    listenPortEnd: 38403,
    targetHost: "127.0.0.1",
    targetPort: 9500,
    note: "",
  };
  const path = "/api/v1/inbounds";
  const ids: string[] = [];
  const add = async (body: InboundRuleCreateRequest) => {
    const rule = await mockRuntime.request<InboundRule>({ method: "POST", path, body });
    ids.push(rule.id);
    return rule;
  };
  try {
    await add(request);
    await assert.rejects(add({ ...request, protocol: "http", protocols: undefined }), /PORT_CONFLICT/);
    await add({ ...request, protocol: "udp", protocols: undefined });
    await add({ ...request, profileId: "prof_ts_official" });
    const disabled = await add({ ...request, enabled: false });
    const edit = `${path}/${disabled.id}`;
    const toggle = (enabled: boolean) => mockRuntime.request<InboundRule>({ method: "POST", path: `${edit}/toggle`, body: { enabled } });
    const put = (body: Partial<InboundRule>) => mockRuntime.request<InboundRule>({ method: "PUT", path: edit, body });
    assert.equal((await put({ listenPort: 38402, listenPortEnd: 38404 })).enabled, false);
    await assert.rejects(put({ enabled: true }), /PORT_CONFLICT/);
    await assert.rejects(toggle(true), /PORT_CONFLICT/);
    assert.equal((await put({ note: "rename" })).enabled, false);
    const moved = await put({ listenPort: 38404 });
    assert.equal(moved.listenPortEnd, 38404);
    assert.deepEqual(moved.protocols, ["tcp", "http"]);
    assert.equal((await toggle(true)).enabled, true);
    await assert.rejects(put({ listenPort: 38403 }), /PORT_CONFLICT/);
    assert.equal((await toggle(false)).enabled, false);
    assert.deepEqual((await put({ protocol: "udp" })).protocols, ["udp"]);
  } finally {
    for (const id of ids) await mockRuntime.request({ method: "DELETE", path: `${path}/${id}` });
  }
});

test("target start is not replaced when switching an overflowing manual mapping to sync", () => {
  const listen = { start: 8080, end: 8083 };
  const manual = resolveTargetRange(listen, 65534, undefined, false);
  assert.deepEqual(manual, { start: 65534, end: 65534 });
  assert.equal(syncedTargetEnd(listen, 65534), 65537);
  assert.equal(resolveTargetRange(listen, 65534, undefined, true), "errSyncedTargetOverflow");
  assert.deepEqual(resolveTargetRange(listen, 65532, undefined, true), { start: 65532, end: 65535 });
  assert.deepEqual(resolveTargetRange(listen, 9000, 9003, false), { start: 9000, end: 9003 });
  assert.equal(resolveTargetRange(listen, 9000, 9001, false), "errTargetRangeLength");
  assert.equal(resolveTargetRange(listen, 9000, 9004, false), "errTargetRangeLength");
});
