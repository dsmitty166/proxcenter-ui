import { describe, it, expect, vi, beforeEach } from "vitest"

import { callRoute, readJson } from "@/__tests__/setup/route-test"
import { PveApplicationError } from "@/lib/proxmox/client"

const h = vi.hoisted(() => ({
  denyIaasTenant: vi.fn<() => Promise<Response | null>>(),
  checkPermission: vi.fn<(...args: any[]) => Promise<Response | null>>(),
  getConnectionById: vi.fn<(id: string) => Promise<any>>(),
  pveFetch: vi.fn<(conn: any, path: string) => Promise<any>>(),
}))

vi.mock("@/lib/tenant/iaasGuard", () => ({ denyIaasTenant: () => h.denyIaasTenant() }))
vi.mock("@/lib/rbac", () => ({
  checkPermission: (...a: any[]) => h.checkPermission(...a),
  PERMISSIONS: { CONNECTION_VIEW: "connection.view" },
}))
vi.mock("@/lib/connections/getConnection", () => ({ getConnectionById: (id: string) => h.getConnectionById(id) }))
vi.mock("@/lib/proxmox/client", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  pveFetch: (conn: any, path: string) => h.pveFetch(conn, path),
}))

import { GET } from "@/app/api/v1/fork/clusters/[id]/quorum/route"

const clusterStatus = (quorate: number) => [
  { id: "cluster", type: "cluster", name: "LAB", nodes: 2, quorate, version: 4 },
  { id: "node/pve1", type: "node", name: "pve1", nodeid: 1, online: 1, local: 1 },
  { id: "node/pve2", type: "node", name: "pve2", nodeid: 2, online: 1, local: 0 },
]
const qdevice = { Model: "Net", "QNetd host": "10.0.0.5:5403", Algorithm: "Fifty-Fifty split", State: "Connected" }

function answer(paths: Record<string, () => any>) {
  h.pveFetch.mockImplementation(async (_conn, path) => {
    if (!paths[path]) throw new Error(`unexpected path ${path}`)
    return paths[path]()
  })
}

const get = () => callRoute(GET, { params: { id: "conn-1" } })

beforeEach(() => {
  h.denyIaasTenant.mockReset().mockResolvedValue(null)
  h.checkPermission.mockReset().mockResolvedValue(null)
  h.getConnectionById.mockReset().mockResolvedValue({ id: "conn-1", baseUrl: "https://10.0.0.1:8006", apiToken: "t" })
  h.pveFetch.mockReset()
})

describe("GET /api/v1/fork/clusters/[id]/quorum", () => {
  it("answers the quorum and the QDevice of the cluster", async () => {
    answer({ "/cluster/status": () => clusterStatus(1), "/cluster/config/qdevice": () => qdevice })
    const res = await get()
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({
      data: { quorate: true, qdevice: { state: "up", host: "10.0.0.5", algorithm: "Fifty-Fifty split", votes: 1 } },
    })
  })

  it("reports a lost quorum", async () => {
    answer({ "/cluster/status": () => clusterStatus(0), "/cluster/config/qdevice": () => ({ ...qdevice, State: "Connect failed" }) })
    expect(await readJson(await get())).toMatchObject({ data: { quorate: false, qdevice: { state: "down" } } })
  })

  it("answers no QDevice when PVE returns an empty object", async () => {
    answer({ "/cluster/status": () => clusterStatus(1), "/cluster/config/qdevice": () => ({}) })
    expect(await readJson(await get())).toEqual({ data: { quorate: true, qdevice: null } })
  })

  it("asks nothing more of a standalone node", async () => {
    answer({ "/cluster/status": () => [{ id: "node/pve1", type: "node", name: "pve1", online: 1, local: 1 }] })
    expect(await readJson(await get())).toEqual({ data: { quorate: null, qdevice: null } })
  })

  it("hides the QDevice from a token without Sys.Audit on /", async () => {
    answer({
      "/cluster/status": () => clusterStatus(1),
      "/cluster/config/qdevice": () => { throw new PveApplicationError("PVE 403 Permission check failed (/, Sys.Audit)", 403) },
    })
    expect(await readJson(await get())).toEqual({ data: { quorate: true, qdevice: null } })
  })

  it("counts a QDevice whose socket no longer answers as down", async () => {
    answer({
      "/cluster/status": () => clusterStatus(1),
      "/cluster/config/qdevice": () => { throw new PveApplicationError("PVE 500 Can't use an undefined value as a symbol reference", 500) },
    })
    expect(await readJson(await get())).toEqual({
      data: { quorate: true, qdevice: { state: "down", host: null, algorithm: null, votes: null } },
    })
  })

  it("answers 502 when PVE cannot be read, so the page keeps the last answer", async () => {
    answer({ "/cluster/status": () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }) } })
    const res = await get()
    expect(res.status).toBe(502)
    expect(await readJson(res)).toEqual({ error: "fetch failed" })
  })

  it("answers 502 on another failure of the QDevice read", async () => {
    answer({
      "/cluster/status": () => clusterStatus(1),
      "/cluster/config/qdevice": () => { throw new PveApplicationError("PVE 596 Connection timed out", 596) },
    })
    expect((await get()).status).toBe(502)
  })

  it("refuses an IaaS tenant before reading anything", async () => {
    h.denyIaasTenant.mockResolvedValue(Response.json({ error: "Not found" }, { status: 404 }))
    const res = await get()
    expect(res.status).toBe(404)
    expect(h.checkPermission).not.toHaveBeenCalled()
    expect(h.getConnectionById).not.toHaveBeenCalled()
    expect(h.pveFetch).not.toHaveBeenCalled()
  })

  it("asks connection.view on that connection", async () => {
    h.checkPermission.mockResolvedValue(Response.json({ error: "Forbidden" }, { status: 403 }))
    const res = await get()
    expect(res.status).toBe(403)
    expect(h.checkPermission).toHaveBeenCalledWith("connection.view", "connection", "conn-1")
    expect(h.pveFetch).not.toHaveBeenCalled()
  })
})
