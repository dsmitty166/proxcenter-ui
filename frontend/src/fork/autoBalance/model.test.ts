import { describe, expect, it } from "vitest"

import { ctBlock, isTicked, listGuests, parseImbalance, readCrs, supportsAutoBalance, vmBlock, writeCrs } from "./model"

describe("supportsAutoBalance", () => {
  it("needs Proxmox 9.2 or later", () => {
    expect(["8.4.1", "9.1.9", "9.2", "9.2.1", "9.10.0", "10.0"].map(supportsAutoBalance)).toEqual([false, false, true, true, true, true])
  })

  it("is false for something that is not a version", () => {
    expect(supportsAutoBalance("")).toBe(false)
  })
})

describe("readCrs", () => {
  it("reads nothing set as off, with no threshold", () => {
    expect(readCrs(undefined)).toEqual({ enabled: false, threshold: null })
  })

  it("reads the object form", () => {
    expect(readCrs({ ha: "dynamic", "ha-auto-rebalance": 1 })).toEqual({ enabled: true, threshold: null })
  })

  it("reads the string form with a threshold", () => {
    expect(readCrs("ha=static,ha-auto-rebalance=1,ha-auto-rebalance-threshold=15")).toEqual({ enabled: true, threshold: 15 })
  })

  it("is off in basic mode, where Proxmox never balances", () => {
    expect(readCrs({ "ha-auto-rebalance": 1 }).enabled).toBe(false)
  })

  it("keeps the threshold while off", () => {
    expect(readCrs({ ha: "dynamic", "ha-auto-rebalance": 0, "ha-auto-rebalance-threshold": 15 })).toEqual({ enabled: false, threshold: 15 })
  })
})

describe("writeCrs", () => {
  it("switches on in dynamic mode and keeps the other keys", () => {
    expect(writeCrs({ ha: "static", "ha-rebalance-on-start": 1 }, { enabled: true, threshold: 20 }))
      .toBe("ha=dynamic,ha-rebalance-on-start=1,ha-auto-rebalance=1,ha-auto-rebalance-threshold=20")
  })

  it("switches off and keeps the threshold", () => {
    expect(writeCrs({ ha: "dynamic", "ha-auto-rebalance": 1, "ha-auto-rebalance-threshold": 15 }, { enabled: false }))
      .toBe("ha=dynamic,ha-auto-rebalance=0,ha-auto-rebalance-threshold=15")
  })
})

describe("parseImbalance", () => {
  it("reads the figure of the master row", () => {
    expect(parseImbalance([
      { type: "quorum", status: "OK" },
      { type: "master", status: "a (active, Mon Dec  7 10:00:00 2026) - dynamic load CRS (load imbalance: 24.0%)" },
    ])).toBe(24)
  })

  it("is null without a figure", () => {
    expect(parseImbalance([{ type: "master", status: "a (active)" }])).toBeNull()
    expect(parseImbalance(null)).toBeNull()
  })
})

describe("isTicked", () => {
  it("is in HA and balanced", () => {
    expect(isTicked({ sid: "vm:1" })).toBe(true)
    expect(isTicked({ sid: "vm:1", "auto-rebalance": 0 })).toBe(false)
    expect(isTicked({ sid: "vm:1", state: "ignored" })).toBe(false)
    expect(isTicked(undefined)).toBe(false)
  })
})

describe("listGuests", () => {
  const rows = [
    { type: "node", node: "a", status: "online" },
    { type: "qemu", vmid: 102, name: "web", node: "a", status: "running" },
    { type: "qemu", vmid: 101, name: "web", node: "a", status: "running" },
    { type: "qemu", vmid: 103, name: "app", node: "a", status: "stopped" },
    { type: "qemu", vmid: 104, name: "tpl", node: "a", status: "stopped", template: 1 },
    { type: "qemu", vmid: 105, name: "db", node: "a", status: "running", lock: "backup" },
    { type: "lxc", vmid: 200, name: "proxy", node: "a", status: "running" },
  ]

  it("lists every guest by name, then id, with why it cannot be ticked", () => {
    expect(listGuests(rows, [{ sid: "vm:101" }]).map(g => [g.sid, g.ticked, g.blocked])).toEqual([
      ["vm:103", false, "powered off"],
      ["vm:105", false, "locked (backup)"],
      ["ct:200", false, null],
      ["vm:104", false, "template"],
      ["vm:101", true, null],
      ["vm:102", false, null],
    ])
  })

  it("carries what the card shows", () => {
    expect(listGuests(rows, []).find(g => g.vmid === 200)).toEqual({ sid: "ct:200", vmid: 200, name: "proxy", type: "lxc", node: "a", ticked: false, blocked: null })
  })
})

describe("vmBlock", () => {
  it.each([
    ["a local device", { local_resources: ["hostpci0"] }, "local device (hostpci0)"],
    ["a local disk", { local_disks: [{ volid: "local-lvm:vm-1-disk-0" }] }, "local disk (local-lvm:vm-1-disk-0)"],
    ["no node to go to", { allowed_nodes: [], not_allowed_nodes: { b: { unavailable_storages: ["x"] } } }, "cannot run on another node"],
    ["an HA rule keeps it off the other node", { allowed_nodes: [], not_allowed_nodes: { b: { "blocking-ha-resources": [{ sid: "vm:101", cause: "resource-affinity" }] } } }, "cannot run on another node"],
    ["nothing in the way", { local_resources: [], local_disks: [], not_allowed_nodes: {} }, null],
    // What Proxmox really answers: every other node is listed, the allowed ones with an empty entry.
    ["a running VM on shared storage", { running: 1, allowed_nodes: ["b"], not_allowed_nodes: { b: {} }, local_resources: [], local_disks: [] }, null],
  ])("%s", (_n, precheck, want) => {
    expect(vmBlock(precheck, ["b"])).toBe(want)
  })
})

describe("ctBlock", () => {
  const rows = [
    { type: "storage", node: "a", storage: "local-lvm", shared: 0 },
    { type: "storage", node: "a", storage: "ceph", shared: 1 },
  ]

  it.each([
    ["a volume on local storage", { rootfs: "local-lvm:vm-200-disk-0,size=8G" }, "local disk (local-lvm)"],
    ["a bind mount", { rootfs: "ceph:vm-200-disk-0,size=8G", mp0: "/srv/x,mp=/x" }, "local folder (/srv/x)"],
    ["a passed-through device", { rootfs: "ceph:vm-200-disk-0,size=8G", dev0: "/dev/ttyUSB0" }, "local device (dev0)"],
    ["shared storage only", { rootfs: "ceph:vm-200-disk-0,size=8G", mp1: "ceph:vm-200-disk-1,mp=/data" }, null],
  ])("%s", (_n, config, want) => {
    expect(ctBlock(config, rows, "a")).toBe(want)
  })
})
