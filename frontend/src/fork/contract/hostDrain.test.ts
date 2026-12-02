// FORK contract: "Enter maintenance" evacuates a node on Community. Upstream's
// own drain routes, unchanged but for their fetch hook, with nothing listening
// on the orchestrator's port: the plan, the start and the follow-up are
// answered in-process by fork/hostDrain, against a mocked Proxmox.
import { beforeEach, describe, expect, it, vi } from "vitest"

import { callRoute } from "@/__tests__/setup/route-test"

const h = vi.hoisted(() => ({
  pve: vi.fn(),
  ssh: vi.fn(),
  rows: [] as any[],
}))

vi.mock("@/lib/tenant", () => ({
  getCurrentTenantId: vi.fn(async () => "default"),
  getSessionPrisma: async () => ({ connection: { findUnique: async () => ({ id: "c1" }) } }),
}))
vi.mock("@/lib/tenant/infraScope", async orig => ({
  ...(await orig<typeof import("@/lib/tenant/infraScope")>()),
  getTenantInfrastructureScope: async () => ({ kind: "provider" }),
}))
vi.mock("@/lib/rbac", () => ({
  checkPermission: async () => null,
  buildNodeResourceId: (c: string, n: string) => `${c}:${n}`,
  buildVmResourceId: (c: string, n: string, t: string, v: string) => `${c}:${n}:${t}:${v}`,
  PERMISSIONS: { NODE_MANAGE: "node.manage", NODE_VIEW: "node.view", VM_MIGRATE: "vm.migrate", TASKS_VIEW: "tasks.view" },
}))
vi.mock("@/lib/connections/getConnection", async orig => ({
  ...(await orig<typeof import("@/lib/connections/getConnection")>()),
  getConnectionById: async (id: string) => ({ id, baseUrl: "https://pve:8006", apiToken: "t" }),
}))
vi.mock("@/lib/proxmox/client", () => ({ pveFetch: (...a: any[]) => h.pve(...a) }))
vi.mock("@/lib/orchestrator/headers", () => ({ orchestratorHeaders: async (extra: Record<string, string> = {}) => extra }))
vi.mock("@/lib/orchestrator/sshCredentials", () => ({
  loadOrchestratorSshAccess: async () => ({ sshEnabled: true, credentials: { user: "root", password: "secret" }, overrides: {} }),
}))
vi.mock("@/lib/audit/withAudit", () => ({ withAudit: (_opts: unknown, handler: unknown) => handler }))
vi.mock("@/lib/ssh/exec", async orig => ({
  ...(await orig<typeof import("@/lib/ssh/exec")>()),
  executeSSH: (...a: any[]) => h.ssh(...a),
}))
vi.mock("@/lib/ssh/node-endpoint", () => ({ resolveNodeSshEndpoint: async (_c: unknown, node: string) => `${node}.lan` }))

// Nothing listens on the orchestrator's port.
vi.stubGlobal("fetch", vi.fn(async () => {
  throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) })
}))

import { POST as planRoute } from "@/app/api/v1/orchestrator/host-drains/plan/route"
import { POST as startRoute } from "@/app/api/v1/orchestrator/host-drains/route"
import { GET as getRoute } from "@/app/api/v1/orchestrator/host-drains/[id]/route"
import { _resetHostDrains } from "@/fork/hostDrain/engine"

const GiB = 1024 ** 3

beforeEach(() => {
  vi.stubEnv("ORCHESTRATOR_URL", "")
  _resetHostDrains()
  h.rows = [
    { type: "node", node: "pve1", status: "online", mem: 40 * GiB, maxmem: 100 * GiB, cpu: 0.1, maxcpu: 8 },
    { type: "node", node: "pve2", status: "online", mem: 20 * GiB, maxmem: 100 * GiB, cpu: 0.1, maxcpu: 8 },
    { type: "qemu", vmid: 101, name: "web", node: "pve1", status: "running", maxmem: 4 * GiB, cpu: 0.2, maxcpu: 2 },
  ]
  h.pve.mockReset().mockImplementation(async (_c: unknown, path: string, init?: RequestInit) => {
    if (path.startsWith("/cluster/resources")) return h.rows
    if (path === "/nodes/pve1/qemu/101/migrate" && init?.method === "POST") return "UPID:pve1:101"
    if (path === "/nodes/pve1/qemu/101/migrate") return { local_resources: [], not_allowed_nodes: {} }
    if (path.includes("/tasks/")) {
      h.rows[2].node = "pve2"
      return { status: "stopped", exitstatus: "OK" }
    }
    throw new Error(`unexpected ${path}`)
  })
  h.ssh.mockReset().mockResolvedValue({ success: true, output: "" })
})

describe("Enter maintenance on Community (no orchestrator)", () => {
  it("the dialog's plan comes from the fork", async () => {
    const res = await callRoute(planRoute, { body: { connection_id: "c1", node: "pve1", config: { enter_maintenance: true, mem_ceiling_percent: 90 } } })
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data).toMatchObject({ node: "pve1", candidates: ["pve2"], movable: 1 })
    expect(data.guests[0]).toMatchObject({ vmid: 101, target_node: "pve2", mode: "live" })
  })

  it("the drain migrates the guest, then puts the node in maintenance over SSH", async () => {
    vi.useFakeTimers()
    try {
      const res = await callRoute(startRoute, { body: { connection_id: "c1", node: "pve1", config: { enter_maintenance: true } } })
      expect(res.status).toBe(200)
      const { data: started } = await res.json()
      expect(started.config).not.toHaveProperty("ssh_credentials")

      await vi.runAllTimersAsync()
      const follow = await callRoute(getRoute, { params: { id: started.id } })
      expect(follow.status).toBe(200)
      const { data } = await follow.json()
      expect(data).toMatchObject({ status: "completed", maintenance_enabled: true, completed_guests: 1 })
      expect(h.ssh).toHaveBeenCalledWith("c1", "pve1.lan", expect.stringContaining("ha-manager crm-command node-maintenance enable pve1"))
    } finally {
      vi.useRealTimers()
    }
  })
})
