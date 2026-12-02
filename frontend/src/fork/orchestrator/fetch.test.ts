import { describe, it, expect, vi, afterEach } from "vitest"

vi.mock("@/fork/hostDrain/engine", () => ({
  DrainRequestError: class extends Error { constructor(m: string, readonly status: number) { super(m) } },
  listHostDrains: vi.fn(() => [{ id: "d1" }]),
  getHostDrain: vi.fn((id: string) => (id === "d1" ? { id: "d1" } : null)),
  cancelHostDrain: vi.fn((id: string) => (id === "d1" ? { id: "d1", status: "running" } : null)),
  planHostDrain: vi.fn(async () => ({ node: "pve1", guests: [] })),
  startHostDrain: vi.fn(async () => ({ id: "d2", status: "pending" })),
}))

import { forkOrchestratorFetch } from "./fetch"

const refused = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8080"), { code: "ECONNREFUSED" }) })
const URL_ = "http://localhost:8080"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe("fork orchestrator fetch", () => {
  it("is the plain fetch when an orchestrator is configured", async () => {
    vi.stubEnv("ORCHESTRATOR_URL", URL_)
    const real = vi.fn(async () => { throw refused() })
    vi.stubGlobal("fetch", real)
    await expect(forkOrchestratorFetch(`${URL_}/api/v1/host-drains`)).rejects.toThrow("fetch failed")
    expect(real).toHaveBeenCalledTimes(1)
  })

  it("is the plain fetch when something answers", async () => {
    vi.stubEnv("ORCHESTRATOR_URL", "")
    vi.stubGlobal("fetch", vi.fn(async () => Response.json([{ id: "from-orchestrator" }])))
    const res = await forkOrchestratorFetch(`${URL_}/api/v1/host-drains`)
    expect(await res.json()).toEqual([{ id: "from-orchestrator" }])
  })

  it("answers host drains in-process when nothing listens", async () => {
    vi.stubEnv("ORCHESTRATOR_URL", "")
    vi.stubGlobal("fetch", vi.fn(async () => { throw refused() }))
    expect(await (await forkOrchestratorFetch(`${URL_}/api/v1/host-drains?limit=50`)).json()).toEqual([{ id: "d1" }])
    expect(await (await forkOrchestratorFetch(`${URL_}/api/v1/host-drains/d1`)).json()).toEqual({ id: "d1" })
    expect((await forkOrchestratorFetch(`${URL_}/api/v1/host-drains/nope`)).status).toBe(404)
    const post = (path: string) => forkOrchestratorFetch(`${URL_}${path}`, { method: "POST", body: JSON.stringify({ connection_id: "c1", node: "pve1" }) })
    expect(await (await post("/api/v1/host-drains/plan")).json()).toEqual({ node: "pve1", guests: [] })
    expect(await (await post("/api/v1/host-drains")).json()).toEqual({ id: "d2", status: "pending" })
    expect(await (await post("/api/v1/host-drains/d1/cancel")).json()).toEqual({ id: "d1", status: "running" })
  })

  it("reports every other orchestrator call as unavailable, the code upstream logs quietly", async () => {
    vi.stubEnv("ORCHESTRATOR_URL", "")
    vi.stubGlobal("fetch", vi.fn(async () => { throw refused() }))
    await expect(forkOrchestratorFetch(`${URL_}/api/v1/rolling-updates`)).rejects.toMatchObject({ code: "ORCHESTRATOR_UNAVAILABLE" })
  })

  it("keeps an error from a request that did reach something", async () => {
    vi.stubEnv("ORCHESTRATOR_URL", "")
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("terminated") }))
    await expect(forkOrchestratorFetch(`${URL_}/api/v1/host-drains`)).rejects.toThrow("terminated")
  })
})
