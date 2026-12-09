import { describe, expect, it } from "vitest"

import { PveApplicationError } from "@/lib/proxmox/client"

import { quorumRefusal, readQdevice, type Pve } from "./quorum"

/** What Proxmox answers when corosync-qdevice crashed and left its socket behind: configured, not voting. */
const DAEMON_SILENT = new PveApplicationError("qdevice socket not answering", 500)

const NODES = [{ type: "node", node: "a", status: "online" }, { type: "node", node: "b", status: "online" }]
const HA = { type: "qemu", vmid: 100, node: "a", status: "running", hastate: "started" }

/** A Proxmox answering the two reads the check makes; an Error is thrown instead of answered. */
function fake(rows: unknown, qdevice: unknown): Pve {
  return (async (path: string) => {
    const answer = path === "/cluster/resources" ? rows : path === "/cluster/config/qdevice" ? qdevice : new Error(`unexpected ${path}`)
    if (answer instanceof Error) throw answer
    return answer
  }) as Pve
}

describe("readQdevice", () => {
  it.each([
    ["connected", { State: "Connected", Model: "Net" }, "connected"],
    ["anything else", { State: "Connect failed" }, "disconnected"],
    ["no qdevice", {}, "none"],
    ["daemon not answering", DAEMON_SILENT, "disconnected"],
    ["no Sys.Audit", new PveApplicationError("Permission check failed", 403), "unknown"],
    ["unreadable", new Error("fetch failed"), "unknown"],
  ])("%s", async (_n, answer, want) => {
    expect(await readQdevice(fake([], answer))).toBe(want)
  })
})

describe("quorumRefusal", () => {
  it.each([
    ["qdevice connected", [...NODES, HA], { State: "Connected" }, null],
    ["qdevice down", [...NODES, HA], { State: "Connect failed" }, /qdevice of this two-node cluster is not connected.*With a down, b would lose quorum/],
    ["no qdevice", [...NODES, HA], {}, /this two-node cluster has no qdevice/],
    ["qdevice daemon not answering", [...NODES, HA], DAEMON_SILENT, /qdevice of this two-node cluster is not connected/],
    ["qdevice unreadable", [...NODES, HA], new Error("403"), null],
    ["no HA guest", NODES, {}, null],
    ["HA guest ignored", [...NODES, { ...HA, hastate: "ignored" }], {}, null],
    ["three nodes", [...NODES, { type: "node", node: "c", status: "online" }, HA], {}, null],
    ["other node already offline", [NODES[0], { ...NODES[1], status: "offline" }, HA], {}, null],
    ["resources unreadable", new Error("500"), {}, null],
  ])("%s", async (_n, rows, qdevice, want) => {
    const got = await quorumRefusal(fake(rows, qdevice), "a")
    if (want === null) expect(got).toBeNull()
    else expect(got).toMatch(want)
  })

  it("names both nodes and the way out", async () => {
    expect(await quorumRefusal(fake([...NODES, HA], { State: "Connect failed" }), "b")).toBe(
      "Refused: the qdevice of this two-node cluster is not connected. With b down, a would lose quorum, reboot itself and stop every guest. Reconnect the qdevice first.",
    )
  })
})
