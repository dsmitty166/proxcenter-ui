import { describe, it, expect } from "vitest"

import { planDrain, refusedTargets, type ClusterRow } from "./placement"

const GiB = 1024 ** 3
const node = (name: string, memUsed: number, memTotal = 100, status = "online"): ClusterRow =>
  ({ type: "node", node: name, status, mem: memUsed * GiB, maxmem: memTotal * GiB, cpu: 0.1, maxcpu: 16 })
const vm = (vmid: number, on: string, mem: number, extra: Partial<ClusterRow> = {}): ClusterRow =>
  ({ type: "qemu", vmid, name: `vm${vmid}`, node: on, status: "running", maxmem: mem * GiB, mem: mem * GiB, cpu: 0.5, maxcpu: 2, ...extra })

const cluster = (...guests: ClusterRow[]) => [node("pve1", 40), node("pve2", 50), node("pve3", 20), ...guests]
const byId = (plan: ReturnType<typeof planDrain>, vmid: number) => plan.guests.find(g => g.vmid === vmid)!

describe("host drain plan without the orchestrator", () => {
  it("places each guest on the node with the most room, biggest first", () => {
    const plan = planDrain({ rows: cluster(vm(101, "pve1", 30), vm(102, "pve1", 10)), sourceNodes: ["pve1"], config: {} })
    expect(plan.node).toBe("pve1")
    expect(plan.candidates).toEqual(["pve2", "pve3"])
    // 101 (30 GiB) to pve3 (20 -> 50 %), then 102 (10 GiB) to pve2 (50 -> 60 %) beats pve3 (50 -> 60 %, tie broken by order)
    expect(byId(plan, 101).target_node).toBe("pve3")
    expect(byId(plan, 102).target_node).toBe("pve2")
    expect(plan.movable).toBe(2)
    const src = plan.projection.find(p => p.node === "pve1")!
    expect(src.source).toBe(true)
    expect(src.mem_after).toBeCloseTo(0, 5)
  })

  it("skips a guest no node can take under the memory ceiling", () => {
    const plan = planDrain({ rows: cluster(vm(101, "pve1", 75)), sourceNodes: ["pve1"], config: { mem_ceiling_percent: 90 } })
    expect(byId(plan, 101)).toMatchObject({ status: "skipped", reason: expect.stringContaining("90 % memory ceiling") })
    expect(byId(plan, 101).kept).toBeUndefined()
  })

  it("never targets an offline or excluded node", () => {
    const rows = [node("pve1", 40), node("pve2", 0, 100, "offline"), node("pve3", 20), node("pve4", 0), vm(101, "pve1", 4)]
    const plan = planDrain({ rows, sourceNodes: ["pve1"], config: { exclude_nodes: ["pve4"] } })
    expect(plan.candidates).toEqual(["pve3"])
    expect(byId(plan, 101).target_node).toBe("pve3")
  })

  it("honours the operator's target, for all guests or one by one", () => {
    const rows = cluster(vm(101, "pve1", 4), vm(102, "pve1", 4))
    const plan = planDrain({ rows, sourceNodes: ["pve1"], config: { target_node: "pve2", guest_targets: { "102": "pve3" } } })
    expect(byId(plan, 101).target_node).toBe("pve2")
    expect(byId(plan, 102).target_node).toBe("pve3")
  })

  it("leaves HA guests to Proxmox HA when the node enters maintenance", () => {
    const plan = planDrain({ rows: cluster(vm(101, "pve1", 4, { hastate: "started" }), vm(102, "pve1", 4)), sourceNodes: ["pve1"], config: { enter_maintenance: true } })
    expect(byId(plan, 101)).toMatchObject({ mode: "ha", status: "pending", ha: true })
    expect(byId(plan, 101).target_node).toBeUndefined()
    expect(byId(plan, 102)).toMatchObject({ mode: "live", status: "pending" })
    expect(plan.ha_unplaced).toBe(1)
  })

  it("keeps templates, kept guests and (when asked) stopped guests on the node", () => {
    const rows = cluster(vm(101, "pve1", 4, { template: 1, status: "stopped" }), vm(102, "pve1", 4), vm(103, "pve1", 4, { status: "stopped" }))
    const plan = planDrain({ rows, sourceNodes: ["pve1"], config: { keep_vmids: [102], include_stopped: false } })
    for (const id of [101, 102, 103]) expect(byId(plan, id)).toMatchObject({ status: "skipped", kept: true })
  })

  it("moves stopped guests offline and containers with a restart", () => {
    const rows = cluster(vm(101, "pve1", 4, { status: "stopped" }), { ...vm(102, "pve1", 2), type: "lxc" })
    const plan = planDrain({ rows, sourceNodes: ["pve1"], config: {} })
    expect(byId(plan, 101).mode).toBe("offline")
    expect(byId(plan, 102).mode).toBe("restart")
  })

  it("refuses a locked guest without keeping it", () => {
    const plan = planDrain({ rows: cluster(vm(101, "pve1", 4, { lock: "backup" })), sourceNodes: ["pve1"], config: {} })
    expect(byId(plan, 101)).toMatchObject({ status: "skipped", reason: "locked (backup)" })
  })

  it("applies Proxmox's preconditions: local devices refuse, missing storage rules a node out", () => {
    const checks = new Map([
      [101, { refusal: "local device(s) hostpci0: migrate it by hand" }],
      [102, { blockedTargets: { pve3: "storage local-zfs not available on pve3" } }],
    ])
    const plan = planDrain({ rows: cluster(vm(101, "pve1", 4), vm(102, "pve1", 4)), sourceNodes: ["pve1"], config: {}, checks })
    expect(byId(plan, 101)).toMatchObject({ status: "skipped", reason: expect.stringContaining("hostpci0") })
    expect(byId(plan, 102).target_node).toBe("pve2")
  })

  it("plans a selection of guests from their own nodes", () => {
    const plan = planDrain({ rows: cluster(vm(101, "pve1", 4), vm(102, "pve2", 4), vm(103, "pve2", 4)), sourceNodes: [], config: { vmids: [101, 102] } })
    expect(plan.node).toBe("")
    expect(plan.guests.map(g => g.vmid).sort()).toEqual([101, 102])
    expect(byId(plan, 101).target_node).not.toBe("pve1")
    expect(byId(plan, 102).target_node).not.toBe("pve2")
  })

  it("lists, for a group, the guests the other nodes cannot take", () => {
    const rows = [node("pve1", 40), node("pve2", 40), node("pve3", 85), vm(101, "pve1", 30), vm(102, "pve2", 1)]
    const plan = planDrain({ rows, sourceNodes: ["pve1", "pve2"], config: { nodes: ["pve1", "pve2"], enter_maintenance: true } })
    expect(plan.candidates).toEqual(["pve3"])
    expect(plan.blocked).toEqual([expect.stringContaining("VM 101 (vm101)")])
    expect(byId(plan, 102).target_node).toBe("pve3")
  })
})

describe("refusedTargets", () => {
  it("reads Proxmox's migrate check: an empty entry is an allowed node", () => {
    expect(refusedTargets({
      allowed_nodes: ["pve2"],
      not_allowed_nodes: {
        pve2: {},
        pve3: { unavailable_storages: ["local-zfs"] },
        pve4: { "unavailable-resources": ["hostpci0"] },
        pve5: { unavailable_storages: [] },
      },
    })).toEqual({
      pve3: "storage local-zfs not available on pve3",
      pve4: "Proxmox refuses pve4 as a target (unavailable-resources)",
    })
  })

  it("refuses nothing without an answer", () => {
    expect(refusedTargets(null)).toEqual({})
    expect(refusedTargets({ local_resources: [] })).toEqual({})
  })
})
