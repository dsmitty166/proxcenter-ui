// The auto-balance routes: who may call them, what they accept, and how a
// Proxmox refusal comes back. The Proxmox side (service.ts) is mocked here
// and tested in service.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest"

import { callRoute } from "@/__tests__/setup/route-test"

const h = vi.hoisted(() => ({
  checkPermission: vi.fn(),
  requireProviderTenant: vi.fn(),
  getConnectionById: vi.fn(),
  loadStatus: vi.fn(),
  loadGuests: vi.fn(),
  saveSettings: vi.fn(),
  saveGuests: vi.fn(),
}))

vi.mock("@/lib/rbac", () => ({
  checkPermission: (...a: any[]) => h.checkPermission(...a),
  PERMISSIONS: { CONNECTION_VIEW: "connection.view", CONNECTION_MANAGE: "connection.manage", NODE_MANAGE: "node.manage" },
}))
vi.mock("@/lib/tenant", () => ({ requireProviderTenant: (...a: any[]) => h.requireProviderTenant(...a) }))
vi.mock("@/lib/connections/getConnection", async orig => ({
  ...(await orig<typeof import("@/lib/connections/getConnection")>()),
  getConnectionById: (...a: any[]) => h.getConnectionById(...a),
}))
vi.mock("@/lib/audit/withAudit", () => ({ withAudit: (_opts: unknown, handler: unknown) => handler }))
vi.mock("@/fork/autoBalance/service", () => ({
  loadStatus: (...a: any[]) => h.loadStatus(...a),
  loadGuests: (...a: any[]) => h.loadGuests(...a),
  saveSettings: (...a: any[]) => h.saveSettings(...a),
  saveGuests: (...a: any[]) => h.saveGuests(...a),
}))

import { GET as statusGET, PUT as statusPUT } from "@/app/api/v1/fork/auto-balance/[id]/route"
import { GET as guestsGET, POST as guestsPOST } from "@/app/api/v1/fork/auto-balance/[id]/guests/route"

const STATUS = { supported: true, enabled: true, threshold: 20 }
const params = { id: "c1" }
const forbidden = () => Response.json({ error: "Forbidden" }, { status: 403 })
const serviceCalls = () => h.loadStatus.mock.calls.length + h.loadGuests.mock.calls.length + h.saveSettings.mock.calls.length + h.saveGuests.mock.calls.length

beforeEach(() => {
  for (const f of Object.values(h)) f.mockReset()
  h.checkPermission.mockResolvedValue(null)
  h.requireProviderTenant.mockResolvedValue(null)
  h.getConnectionById.mockResolvedValue({ id: "c1", baseUrl: "https://pve:8006", apiToken: "t" })
  h.loadStatus.mockResolvedValue(STATUS)
  h.loadGuests.mockResolvedValue([])
  h.saveSettings.mockResolvedValue(undefined)
  h.saveGuests.mockResolvedValue([{ sid: "vm:100", ok: true }])
})

const CALLS: Array<[string, () => Promise<Response>, string]> = [
  ["GET status", () => callRoute(statusGET as any, { params }), "connection.view"],
  ["PUT settings", () => callRoute(statusPUT as any, { params, method: "PUT", body: { enabled: true, threshold: 20 } }), "connection.manage"],
  ["GET guests", () => callRoute(guestsGET as any, { params }), "connection.view"],
  ["POST guests", () => callRoute(guestsPOST as any, { params, body: { add: ["vm:100"], remove: [] } }), "node.manage"],
]

describe("auto-balance routes", () => {
  it.each(CALLS)("%s checks its permission on the connection", async (_n, call, permission) => {
    const res = await call()
    expect(res.status).toBe(200)
    expect(h.checkPermission).toHaveBeenCalledWith(permission, "connection", "c1")
  })

  it.each(CALLS)("%s does nothing when the permission is denied", async (_n, call) => {
    h.checkPermission.mockResolvedValue(forbidden())
    expect((await call()).status).toBe(403)
    expect(serviceCalls()).toBe(0)
  })

  it.each(CALLS)("%s does nothing outside the provider tenant", async (_n, call) => {
    h.requireProviderTenant.mockResolvedValue(forbidden())
    expect((await call()).status).toBe(403)
    expect(serviceCalls()).toBe(0)
    expect(h.checkPermission).not.toHaveBeenCalled()
  })

  it("answers 404 for an unknown connection", async () => {
    h.getConnectionById.mockRejectedValue(new Error("Connection not found"))
    expect((await callRoute(statusGET as any, { params })).status).toBe(404)
  })

  it("answers with the status", async () => {
    expect(await (await callRoute(statusGET as any, { params })).json()).toEqual({ data: STATUS })
  })

  it("saves the settings, then answers with the new status", async () => {
    const res = await callRoute(statusPUT as any, { params, method: "PUT", body: { enabled: true, threshold: 10 } })
    expect(h.saveSettings).toHaveBeenCalledWith(expect.any(Function), { enabled: true, threshold: 10 })
    expect(await res.json()).toEqual({ data: STATUS })
  })

  it.each([
    [{ enabled: "yes" }],
    [{ enabled: true, threshold: 0 }],
    [{ enabled: true, threshold: 101 }],
    [{ enabled: true, threshold: 12.5 }],
    [{ enabled: true }],
  ])("PUT refuses %j", async body => {
    expect((await callRoute(statusPUT as any, { params, method: "PUT", body })).status).toBe(400)
    expect(h.saveSettings).not.toHaveBeenCalled()
  })

  it("PUT switches off without a threshold", async () => {
    expect((await callRoute(statusPUT as any, { params, method: "PUT", body: { enabled: false } })).status).toBe(200)
    expect(h.saveSettings).toHaveBeenCalledWith(expect.any(Function), { enabled: false })
  })

  it("PUT hands back Proxmox's refusal", async () => {
    h.saveSettings.mockRejectedValue(new Error("Permission check failed (/, Sys.Modify)"))
    const res = await callRoute(statusPUT as any, { params, method: "PUT", body: { enabled: true, threshold: 20 } })
    expect(res.status).toBe(502)
    expect((await res.json()).error).toContain("Permission check failed")
  })

  it.each([
    [{ add: ["100"], remove: [] }],
    [{ add: ["vm:1;x"], remove: [] }],
    [{ add: ["vm:100"], remove: ["vm:100"] }],
    [{ add: [], remove: [] }],
    [{ add: "vm:100", remove: [] }],
  ])("POST refuses %j", async body => {
    expect((await callRoute(guestsPOST as any, { params, body })).status).toBe(400)
    expect(h.saveGuests).not.toHaveBeenCalled()
  })

  it("POST answers with each guest's result", async () => {
    const res = await callRoute(guestsPOST as any, { params, body: { add: ["vm:100"], remove: ["ct:200"] } })
    expect(h.saveGuests).toHaveBeenCalledWith(expect.any(Function), { add: ["vm:100"], remove: ["ct:200"] })
    expect(await res.json()).toEqual({ data: [{ sid: "vm:100", ok: true }] })
  })
})
