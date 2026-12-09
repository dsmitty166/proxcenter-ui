import { describe, it, expect, beforeEach, vi } from "vitest"

vi.mock("@/lib/connections/getConnection", () => ({ getConnectionById: vi.fn() }))
vi.mock("@/lib/proxmox/client", () => ({ pveFetch: vi.fn() }))
vi.mock("@/lib/ssh/exec", () => ({ executeSSH: vi.fn() }))
vi.mock("@/lib/ssh/node-endpoint", () => ({ resolveNodeSshEndpoint: vi.fn() }))

import { _resetHostDrains, cancelHostDrain, getHostDrain, listHostDrains, planHostDrain, startHostDrain, type DrainDeps } from "./engine"
import type { ClusterRow } from "./placement"

const GiB = 1024 ** 3

/** A small Proxmox: guests move when their migrate task is polled, HA guests when maintenance is on. */
function fakeCluster(rows: ClusterRow[], opts: { failVmid?: number; sshFails?: boolean; qdevice?: Record<string, string>; refused?: Record<string, object> } = {}) {
  const calls: string[] = []
  const ssh: string[] = []
  let clock = 0
  let maintenance = false
  const tasks = new Map<string, { vmid: number; target: string }>()
  const deps: DrainDeps = {
    connection: async id => ({ id } as any),
    now: () => clock,
    sleep: async ms => { clock += ms },
    ssh: async (_c, _conn, node, command) => {
      ssh.push(`${node}: ${command}`)
      if (opts.sshFails) return { success: false, error: "permission denied" }
      maintenance = true
      for (const r of rows) if (r.hastate === "started" && r.node === node) r.node = rows.find(n => n.type === "node" && n.node !== node)!.node
      return { success: true }
    },
    pve: async <T,>(_conn: any, path: string, init?: RequestInit): Promise<T> => {
      calls.push(`${init?.method || "GET"} ${path}`)
      if (path.startsWith("/cluster/resources")) return rows as T
      if (path === "/cluster/config/qdevice" && opts.qdevice) return opts.qdevice as T
      const migrate = path.match(/^\/nodes\/[^/]+\/(qemu|lxc)\/(\d+)\/migrate$/)
      if (migrate && init?.method === "POST") {
        const vmid = Number(migrate[2])
        const target = new URLSearchParams(String(init.body)).get("target")!
        const upid = `UPID:${vmid}`
        tasks.set(upid, { vmid, target })
        return upid as T
      }
      if (migrate) {
        // As Proxmox answers: every other node in not_allowed_nodes, an allowed one with an empty entry.
        const source = path.split("/")[2]
        const others = rows.filter(r => r.type === "node" && r.node !== source).map(r => r.node as string)
        const not_allowed_nodes = Object.fromEntries(others.map(n => [n, opts.refused?.[n] ?? {}]))
        return { running: 1, allowed_nodes: others.filter(n => !opts.refused?.[n]), not_allowed_nodes, local_resources: [], local_disks: [] } as T
      }
      if (path.endsWith("/config")) return { rootfs: "local-lvm:vm-1-disk-0,size=8G" } as T
      const task = path.match(/\/tasks\/([^/]+)\/status$/)
      if (task) {
        const t = tasks.get(decodeURIComponent(task[1]))!
        if (t.vmid === opts.failVmid) return { status: "stopped", exitstatus: "migration aborted" } as T
        rows.find(r => r.vmid === t.vmid)!.node = t.target
        return { status: "stopped", exitstatus: "OK" } as T
      }
      throw new Error(`unexpected ${path}`)
    },
  }
  return { deps, calls, ssh, maintenance: () => maintenance }
}

const nodes = (): ClusterRow[] => [
  { type: "node", node: "pve1", status: "online", mem: 40 * GiB, maxmem: 100 * GiB, cpu: 0.1, maxcpu: 8 },
  { type: "node", node: "pve2", status: "online", mem: 20 * GiB, maxmem: 100 * GiB, cpu: 0.1, maxcpu: 8 },
  { type: "storage", node: "pve1", storage: "local-lvm" },
  { type: "storage", node: "pve2", storage: "local-lvm" },
]
const vm = (vmid: number, extra: Partial<ClusterRow> = {}): ClusterRow =>
  ({ type: "qemu", vmid, name: `vm${vmid}`, node: "pve1", status: "running", maxmem: 4 * GiB, cpu: 0.2, maxcpu: 2, ...extra })

async function settle(id: string) {
  for (let i = 0; i < 200; i++) {
    const d = getHostDrain(id)!
    if (!["pending", "running"].includes(d.status)) return d
    await new Promise(r => setTimeout(r, 0))
  }
  throw new Error("drain never finished")
}

beforeEach(() => _resetHostDrains())

describe("host drain engine without the orchestrator", () => {
  it("plans with Proxmox's preconditions, without moving anything", async () => {
    const { deps, calls } = fakeCluster([...nodes(), vm(101)])
    const plan = await planHostDrain({ connection_id: "c1", node: "pve1", config: { enter_maintenance: true } }, deps)
    expect(plan.guests[0]).toMatchObject({ vmid: 101, target_node: "pve2", status: "pending" })
    expect(plan.guests[0]).not.toHaveProperty("mem")
    expect(calls).toContain("GET /nodes/pve1/qemu/101/migrate")
    expect(calls.some(c => c.startsWith("POST"))).toBe(false)
  })

  it("migrates every guest, enters maintenance, then waits for HA to move its guests", async () => {
    const c = fakeCluster([...nodes(), vm(101), vm(102, { type: "lxc", name: "ct102" }), vm(103, { hastate: "started" })])
    const started = await startHostDrain({ connection_id: "c1", node: "pve1", config: { enter_maintenance: true } }, c.deps)
    expect(["pending", "running"]).toContain(started.status)
    const d = await settle(started.id)
    expect(d).toMatchObject({ status: "completed", maintenance_enabled: true, completed_guests: 3, total_guests: 3 })
    expect(c.ssh).toEqual(["pve1: ha-manager crm-command node-maintenance enable pve1"])
    expect(c.calls).toContain("POST /nodes/pve1/qemu/101/migrate")
    expect(c.calls).toContain("POST /nodes/pve1/lxc/102/migrate")
    expect(d.guests.find(g => g.vmid === 103)).toMatchObject({ mode: "ha", status: "completed", target_node: "pve2" })
    expect(listHostDrains("c1").map(x => x.id)).toEqual([started.id])
    expect(listHostDrains("other")).toEqual([])
  })

  it("does not enter maintenance while a guest is still on the node", async () => {
    const c = fakeCluster([...nodes(), vm(101), vm(102)], { failVmid: 102 })
    const d = await settle((await startHostDrain({ connection_id: "c1", node: "pve1", config: { enter_maintenance: true } }, c.deps)).id)
    expect(d.status).toBe("partial")
    expect(d.maintenance_enabled).toBe(false)
    expect(d.error).toMatch(/1 guest\(s\) still on the node/)
    expect(d.guests.find(g => g.vmid === 102)).toMatchObject({ status: "failed", error: "migration aborted" })
    expect(c.ssh).toEqual([])
  })

  it("reports a maintenance command that fails", async () => {
    const c = fakeCluster([...nodes(), vm(101)], { sshFails: true })
    const d = await settle((await startHostDrain({ connection_id: "c1", node: "pve1", config: { enter_maintenance: true } }, c.deps)).id)
    expect(d.status).toBe("partial")
    expect(d.error).toMatch(/Could not enter maintenance on pve1: permission denied/)
  })

  it("leaves a container whose storage the target lacks", async () => {
    const rows = nodes().filter(r => !(r.type === "storage" && r.node === "pve2"))
    const c = fakeCluster([...rows, vm(102, { type: "lxc" })])
    const plan = await planHostDrain({ connection_id: "c1", node: "pve1", config: {} }, c.deps)
    expect(plan.guests[0]).toMatchObject({ status: "skipped", reason: "storage local-lvm not available on pve2" })
  })

  it("leaves a VM whose storage Proxmox says the target lacks", async () => {
    const c = fakeCluster([...nodes(), vm(101)], { refused: { pve2: { unavailable_storages: ["local-zfs"] } } })
    const plan = await planHostDrain({ connection_id: "c1", node: "pve1", config: {} }, c.deps)
    expect(plan.guests[0]).toMatchObject({ status: "skipped", reason: "storage local-zfs not available on pve2" })
  })

  it("migrates without maintenance for Migrate all VMs", async () => {
    const c = fakeCluster([...nodes(), vm(101)])
    const d = await settle((await startHostDrain({ connection_id: "c1", node: "pve1", config: {} }, c.deps)).id)
    expect(d).toMatchObject({ status: "completed", maintenance_enabled: false })
    expect(c.ssh).toEqual([])
  })

  it("a cancel starts nothing new", async () => {
    const c = fakeCluster([...nodes(), vm(101), vm(102), vm(103)])
    const started = await startHostDrain({ connection_id: "c1", node: "pve1", config: { max_concurrent_migrations: 1, enter_maintenance: true } }, c.deps)
    cancelHostDrain(started.id)
    const d = await settle(started.id)
    expect(d.status).toBe("cancelled")
    expect(c.ssh).toEqual([])
    expect(c.calls.filter(x => x.startsWith("POST")).length).toBeLessThan(3)
  })

  it("never keeps the SSH access the route hands over", async () => {
    const c = fakeCluster([...nodes(), vm(101)])
    const started = await startHostDrain({ connection_id: "c1", node: "pve1", config: { enter_maintenance: true, ssh_credentials: { password: "x" } } as any }, c.deps)
    expect(started.config).not.toHaveProperty("ssh_credentials")
    await settle(started.id)
  })
})

describe("the qdevice check before maintenance", () => {
  const twoNodeHa = () => [...nodes(), vm(101), vm(103, { hastate: "started" })]

  it("refuses to plan or start a drain into maintenance while the qdevice is down", async () => {
    const c = fakeCluster(twoNodeHa(), { qdevice: { State: "Connect failed" } })
    const req = { connection_id: "c1", node: "pve1", config: { enter_maintenance: true } }
    await expect(planHostDrain(req, c.deps)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/qdevice/) })
    await expect(startHostDrain(req, c.deps)).rejects.toMatchObject({ status: 409 })
    expect(listHostDrains("c1")).toEqual([])
    expect(c.calls.some(x => x.startsWith("POST"))).toBe(false)
    expect(c.ssh).toEqual([])
  })

  it("lets a drain without maintenance go ahead", async () => {
    const c = fakeCluster(twoNodeHa(), { qdevice: { State: "Connect failed" } })
    const req = { connection_id: "c1", node: "pve1", config: {} }
    await expect(planHostDrain(req, c.deps)).resolves.toMatchObject({ node: "pve1" })
    const d = await settle((await startHostDrain(req, c.deps)).id)
    expect(d.status).toBe("completed")
  })

  it("lets a drain into maintenance go ahead while the qdevice is connected", async () => {
    const c = fakeCluster(twoNodeHa(), { qdevice: { State: "Connected" } })
    const d = await settle((await startHostDrain({ connection_id: "c1", node: "pve1", config: { enter_maintenance: true } }, c.deps)).id)
    expect(d).toMatchObject({ status: "completed", maintenance_enabled: true })
  })
})
