// FORK contract: upstream's routes that take a node down (maintenance,
// reboot, shutdown, an update that reboots) refuse while the other node of a
// two-node cluster with HA guests would be left without quorum. Upstream's
// own handlers, unchanged but for their hook, against a mocked Proxmox.
import { beforeEach, describe, expect, it, vi } from "vitest"

import { callRoute } from "@/__tests__/setup/route-test"

const h = vi.hoisted(() => ({
  pve: vi.fn(),
  ssh: vi.fn(),
  qdevice: {} as unknown,
}))

vi.mock("@/lib/tenant/iaasGuard", () => ({ denyIaasTenant: async () => null }))
vi.mock("@/lib/rbac", () => ({
  checkPermission: async () => null,
  buildNodeResourceId: (c: string, n: string) => `${c}:${n}`,
  PERMISSIONS: { NODE_MANAGE: "node.manage", NODE_VIEW: "node.view" },
}))
vi.mock("@/lib/connections/getConnection", async orig => ({
  ...(await orig<typeof import("@/lib/connections/getConnection")>()),
  getConnectionById: async (id: string) => ({ id, baseUrl: "https://pve:8006", apiToken: "t" }),
}))
vi.mock("@/lib/proxmox/client", () => ({ pveFetch: (...a: any[]) => h.pve(...a) }))
vi.mock("@/lib/audit/withAudit", () => ({ withAudit: (_opts: unknown, handler: unknown) => handler }))
vi.mock("@/lib/ssh/exec", async orig => ({
  ...(await orig<typeof import("@/lib/ssh/exec")>()),
  executeSSH: (...a: any[]) => h.ssh(...a),
}))
vi.mock("@/lib/ssh/node-endpoint", async orig => ({
  ...(await orig<typeof import("@/lib/ssh/node-endpoint")>()),
  resolveNodeSshEndpoint: async (_c: unknown, node: string) => `${node}.lan`,
}))
vi.mock("@/lib/ssh/verify-node-target", () => ({ verifyNodeTarget: async () => ({ ok: true }), sshTargetError: (_n: string, _t: unknown, f?: string) => f || "ssh error" }))

import { POST as maintenancePOST, DELETE as maintenanceDELETE } from "@/app/api/v1/connections/[id]/nodes/[node]/maintenance/route"
import { POST as statusPOST } from "@/app/api/v1/connections/[id]/nodes/[node]/status/route"
import { POST as upgradePOST } from "@/app/api/v1/connections/[id]/nodes/[node]/upgrade/route"
import { POST as upgradeRebootPOST } from "@/app/api/v1/connections/[id]/nodes/[node]/upgrade/reboot/route"

const ROWS = [
  { type: "node", node: "pve1", status: "online" },
  { type: "node", node: "pve2", status: "online" },
  { type: "qemu", vmid: 100, node: "pve2", status: "running", hastate: "started" },
]
const params = { id: "c1", node: "pve1" }
const pvePosts = () => h.pve.mock.calls.filter(([, , init]) => String(init?.method || "GET").toUpperCase() !== "GET")

beforeEach(() => {
  h.qdevice = { State: "Connect failed" }
  h.pve.mockReset().mockImplementation(async (_c: unknown, path: string, init?: RequestInit) => {
    if (path === "/cluster/resources") return ROWS
    if (path === "/cluster/config/qdevice") return h.qdevice
    if (path === "/nodes/pve1/status" && init?.method === "POST") return "UPID:pve1:reboot"
    throw new Error(`unexpected ${path}`)
  })
  h.ssh.mockReset().mockResolvedValue({ success: true, output: "pve1" })
})

const CASES: Array<[string, (req: Request, ctx: any) => Promise<Response>, Record<string, unknown>]> = [
  ["enter maintenance", maintenancePOST as any, {}],
  ["reboot", statusPOST as any, { command: "reboot" }],
  ["shutdown", statusPOST as any, { command: "shutdown" }],
  ["update with automatic reboot", upgradePOST as any, { auto_reboot: true }],
  ["reboot after update", upgradeRebootPOST as any, {}],
]

describe("taking a node of a two-node HA cluster down", () => {
  it.each(CASES)("%s is refused while the qdevice is down", async (_n, route, body) => {
    const res = await callRoute(route, { params, body })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/qdevice of this two-node cluster is not connected/)
    expect(h.ssh).not.toHaveBeenCalled()
    expect(pvePosts()).toEqual([])
  })

  it.each(CASES)("%s goes ahead while the qdevice is connected", async (_n, route, body) => {
    h.qdevice = { State: "Connected" }
    const res = await callRoute(route, { params, body })
    expect(res.status).toBe(200)
  })

  it("leaving maintenance is never refused", async () => {
    const res = await callRoute(maintenanceDELETE as any, { params, method: "DELETE" })
    expect(res.status).toBe(200)
    expect(h.ssh).toHaveBeenCalledWith("c1", "pve1.lan", expect.stringContaining("node-maintenance disable pve1"))
  })

  it("an update without automatic reboot is never refused", async () => {
    const res = await callRoute(upgradePOST as any, { params, body: { auto_reboot: false } })
    expect(res.status).toBe(200)
    expect(h.ssh).toHaveBeenCalled()
  })
})
