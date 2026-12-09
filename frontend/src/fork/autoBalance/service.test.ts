import { describe, expect, it } from "vitest"

import type { Pve } from "./quorum"
import { loadGuests, loadStatus, saveGuests, saveSettings } from "./service"

const GiB = 1024 ** 3

interface World {
  version?: string
  options?: Record<string, unknown>
  rows: any[]
  ha: any[]
  haStatus?: unknown
  qdevice?: unknown
  /** vmid -> migrate check answer, or an Error to throw. */
  precheck?: Record<number, unknown>
  ctConfig?: Record<number, Record<string, unknown>>
  /** vmid -> live status of a container (status/current). */
  ctLive?: Record<number, string>
  /** sid -> error thrown by its HA write. */
  refuse?: Record<string, string>
}

/**
 * Proxmox's migrate check for a running VM on node a that can move to b. It
 * lists every other node in not_allowed_nodes, an allowed one with an empty
 * entry (qemu-server's migrate_vm_precondition).
 */
const MOVABLE = { running: 1, allowed_nodes: ["b"], not_allowed_nodes: { b: {} }, local_resources: [], local_disks: [] }

/** A Proxmox that answers from `world` and records every call as "METHOD path body". */
function fakePve(world: World) {
  const calls: string[] = []
  const pve = (async (path: string, init?: RequestInit) => {
    const method = String(init?.method || "GET").toUpperCase()
    const body = init?.body ? String(init.body) : ""
    calls.push(`${method} ${path}${body ? ` ${body}` : ""}`)
    const fail = (e: unknown) => { if (e instanceof Error) throw e; return e }
    if (method === "GET") {
      if (path === "/version") return { version: world.version ?? "9.2.1" }
      if (path === "/cluster/options") return world.options ?? {}
      if (path === "/cluster/resources") return world.rows
      if (path === "/cluster/ha/resources") return world.ha
      if (path === "/cluster/ha/status/current") return fail(world.haStatus ?? [])
      if (path === "/cluster/config/qdevice") return fail(world.qdevice ?? {})
      const vm = /^\/nodes\/[^/]+\/qemu\/(\d+)\/migrate$/.exec(path)
      if (vm) return fail(world.precheck?.[Number(vm[1])] ?? MOVABLE)
      const ct = /^\/nodes\/[^/]+\/lxc\/(\d+)\/config$/.exec(path)
      if (ct) return world.ctConfig?.[Number(ct[1])] ?? {}
      const ctStatus = /^\/nodes\/[^/]+\/lxc\/(\d+)\/status\/current$/.exec(path)
      if (ctStatus) return { status: world.ctLive?.[Number(ctStatus[1])] ?? "running" }
    }
    if (path === "/cluster/options" && method === "PUT") return null
    if (path.startsWith("/cluster/ha/resources")) {
      const sid = method === "POST" ? new URLSearchParams(body).get("sid")! : decodeURIComponent(path.split("/").pop()!)
      if (world.refuse?.[sid]) throw new Error(world.refuse[sid])
      return null
    }
    throw new Error(`unexpected ${method} ${path}`)
  }) as Pve
  return { pve, calls, writes: () => calls.filter(c => !c.startsWith("GET")) }
}

const node = (name: string, extra: Record<string, unknown> = {}) =>
  ({ type: "node", node: name, status: "online", cpu: 0.25, maxcpu: 8, mem: 48 * GiB, maxmem: 64 * GiB, ...extra })
const vm = (vmid: number, extra: Record<string, unknown> = {}) =>
  ({ type: "qemu", vmid, name: `vm${vmid}`, node: "a", status: "running", ...extra })
const MASTER = [{ type: "master", status: "a (active, now) - dynamic load CRS (load imbalance: 24.0%)" }]
const ON = { crs: { ha: "dynamic", "ha-auto-rebalance": 1, "ha-auto-rebalance-threshold": 20 } }

describe("loadStatus", () => {
  it("reads a two-node cluster with balancing on", async () => {
    const { pve } = fakePve({ options: ON, rows: [node("a"), node("b", { cpu: 0.1, mem: 16 * GiB }), vm(100)], ha: [{ sid: "vm:100" }], haStatus: MASTER, qdevice: { State: "Connected" } })
    expect(await loadStatus(pve)).toEqual({
      supported: true,
      enabled: true,
      threshold: 20,
      imbalance: 24,
      qdevice: "connected",
      twoNodes: true,
      nodes: [{ name: "a", online: true, cpu: 25, ram: 75 }, { name: "b", online: true, cpu: 10, ram: 25 }],
      guests: [{ sid: "vm:100", vmid: 100, name: "vm100", type: "qemu", node: "a", ticked: true, blocked: null }],
    })
  })

  it("shows an offline node without figures", async () => {
    const { pve } = fakePve({ rows: [node("a"), { type: "node", node: "b", status: "offline" }], ha: [] })
    expect((await loadStatus(pve)).nodes[1]).toEqual({ name: "b", online: false, cpu: null, ram: null })
  })

  it("has no imbalance while off", async () => {
    const { pve } = fakePve({ rows: [node("a"), node("b")], ha: [], haStatus: MASTER })
    expect(await loadStatus(pve)).toMatchObject({ enabled: false, imbalance: null })
  })

  it("has no imbalance when the HA status cannot be read", async () => {
    const { pve } = fakePve({ options: ON, rows: [node("a"), node("b")], ha: [], haStatus: new Error("403") })
    expect(await loadStatus(pve)).toMatchObject({ enabled: true, imbalance: null })
  })

  it("says so on Proxmox 9.1", async () => {
    const { pve } = fakePve({ version: "9.1.4", rows: [node("a"), node("b")], ha: [] })
    expect((await loadStatus(pve)).supported).toBe(false)
  })
})

describe("loadGuests", () => {
  it("adds Proxmox's own reasons for the guests that could be ticked", async () => {
    const { pve, calls } = fakePve({
      rows: [node("a"), node("b"), vm(100), vm(101), vm(102, { status: "stopped" }), { type: "lxc", vmid: 200, name: "ct", node: "a", status: "running" }, { type: "storage", node: "a", storage: "local-lvm" }],
      ha: [{ sid: "vm:100" }],
      precheck: { 101: { local_resources: ["hostpci0"] } },
      ctConfig: { 200: { rootfs: "local-lvm:vm-200-disk-0" } },
    })
    const blocked = Object.fromEntries((await loadGuests(pve)).map(g => [g.sid, g.blocked]))
    expect(blocked).toEqual({ "vm:100": null, "vm:101": "local device (hostpci0)", "vm:102": "powered off", "ct:200": "local disk (local-lvm)" })
    expect(calls).not.toContain("GET /nodes/a/qemu/100/migrate")
    expect(calls).not.toContain("GET /nodes/a/qemu/102/migrate")
  })
})

describe("saveSettings", () => {
  it("reads the current value, then writes crs alone", async () => {
    const { pve, calls } = fakePve({ options: { crs: { ha: "basic", "ha-rebalance-on-start": 1 } }, rows: [], ha: [] })
    await saveSettings(pve, { enabled: true, threshold: 20 })
    expect(calls).toEqual([
      "GET /cluster/options",
      `PUT /cluster/options ${new URLSearchParams({ crs: "ha=dynamic,ha-rebalance-on-start=1,ha-auto-rebalance=1,ha-auto-rebalance-threshold=20" })}`,
    ])
  })
})

describe("saveGuests", () => {
  const cluster = (extra: Partial<World> = {}): World => ({ rows: [node("a"), node("b"), vm(100), vm(101)], ha: [], qdevice: { State: "Connected" }, ...extra })

  it("adds a running VM to HA with Proxmox's defaults", async () => {
    const f = fakePve(cluster())
    expect(await saveGuests(f.pve, { add: ["vm:100"], remove: [] })).toEqual([{ sid: "vm:100", ok: true }])
    expect(f.writes()).toEqual(["POST /cluster/ha/resources sid=vm%3A100&state=started&max_restart=1&max_relocate=1&comment=Auto-balance"])
  })

  it.each([
    ["with balancing off for it", { sid: "vm:100", "auto-rebalance": 0 }],
    ["in state ignored", { sid: "vm:100", state: "ignored" }],
  ])("updates a VM already in HA %s", async (_n, existing) => {
    const f = fakePve(cluster({ ha: [existing] }))
    expect(await saveGuests(f.pve, { add: ["vm:100"], remove: [] })).toEqual([{ sid: "vm:100", ok: true }])
    expect(f.writes()).toEqual(["PUT /cluster/ha/resources/vm%3A100 state=started&auto-rebalance=1"])
  })

  it("refuses a VM stopped since the picker opened", async () => {
    const f = fakePve(cluster({ rows: [node("a"), node("b"), vm(100, { status: "stopped" })] }))
    expect(await saveGuests(f.pve, { add: ["vm:100"], remove: [] })).toEqual([{ sid: "vm:100", ok: false, error: "powered off" }])
    expect(f.writes()).toEqual([])
  })

  it("refuses a VM Proxmox's live check says is stopped, though the resource list still says running", async () => {
    const f = fakePve(cluster({ precheck: { 100: { running: 0, local_resources: [], local_disks: [] } } }))
    expect(await saveGuests(f.pve, { add: ["vm:100"], remove: [] })).toEqual([{ sid: "vm:100", ok: false, error: "powered off" }])
    expect(f.writes()).toEqual([])
  })

  it("refuses a container whose live status is stopped, though the resource list still says running", async () => {
    const f = fakePve(cluster({
      rows: [node("a"), node("b"), { type: "lxc", vmid: 200, name: "ct", node: "a", status: "running" }, { type: "storage", node: "a", storage: "ceph", shared: 1 }],
      ctConfig: { 200: { rootfs: "ceph:vm-200-disk-0" } },
      ctLive: { 200: "stopped" },
    }))
    expect(await saveGuests(f.pve, { add: ["ct:200"], remove: [] })).toEqual([{ sid: "ct:200", ok: false, error: "powered off" }])
    expect(f.writes()).toEqual([])
  })

  it("goes on after a VM that no longer exists", async () => {
    const f = fakePve(cluster())
    expect(await saveGuests(f.pve, { add: ["vm:999", "vm:101"], remove: [] })).toEqual([
      { sid: "vm:999", ok: false, error: "not found" },
      { sid: "vm:101", ok: true },
    ])
  })

  it("refuses a VM whose migrate check fails", async () => {
    const f = fakePve(cluster({ precheck: { 100: new Error("500 timeout") } }))
    const [result] = await saveGuests(f.pve, { add: ["vm:100"], remove: [] })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/^could not be checked/)
    expect(f.writes()).toEqual([])
  })

  it.each([[{ State: "Connect failed" }], [{}]])("adds nothing while the qdevice is not connected (%j), but still removes", async qdevice => {
    const f = fakePve(cluster({ qdevice, ha: [{ sid: "vm:101" }] }))
    expect(await saveGuests(f.pve, { add: ["vm:100"], remove: ["vm:101"] })).toEqual([
      { sid: "vm:101", ok: true },
      { sid: "vm:100", ok: false, error: "the qdevice is not connected" },
    ])
    expect(f.writes()).toEqual(["DELETE /cluster/ha/resources/vm%3A101"])
  })

  it("adds when the qdevice cannot be read", async () => {
    const f = fakePve(cluster({ qdevice: new Error("403") }))
    expect(await saveGuests(f.pve, { add: ["vm:100"], remove: [] })).toEqual([{ sid: "vm:100", ok: true }])
  })

  it("removes from HA without stopping the guest", async () => {
    const f = fakePve(cluster({ ha: [{ sid: "vm:100" }] }))
    expect(await saveGuests(f.pve, { add: [], remove: ["vm:100"] })).toEqual([{ sid: "vm:100", ok: true }])
    expect(f.writes()).toEqual(["DELETE /cluster/ha/resources/vm%3A100"])
  })

  it("reports Proxmox refusing one guest and saves the others", async () => {
    const f = fakePve(cluster({ refuse: { "vm:100": "Permission check failed (/, Sys.Console)" } }))
    expect(await saveGuests(f.pve, { add: ["vm:100", "vm:101"], remove: [] })).toEqual([
      { sid: "vm:100", ok: false, error: "Permission check failed (/, Sys.Console)" },
      { sid: "vm:101", ok: true },
    ])
  })
})
