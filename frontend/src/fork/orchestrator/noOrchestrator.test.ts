// Community has no orchestrator: ORCHESTRATOR_URL is unset, and upstream's
// url.ts sends every call to an address nothing answers on. These tests use
// that address and the real fetch. A stub that throws ECONNREFUSED, as the
// other tests do, hid that fetch blocks some ports itself ("bad port", with
// no connect code): executeSSH took that for a lost answer and never fell
// back to ssh2, so every SSH command failed (node updates, maintenance).
import { describe, it, expect, vi, afterEach } from "vitest"

const h = vi.hoisted(() => {
  type Handler = (...a: any[]) => void
  class Emitter {
    private m = new Map<string, Handler[]>()
    on(e: string, fn: Handler) { const l = this.m.get(e) ?? []; l.push(fn); this.m.set(e, l); return this }
    emit(e: string, ...a: any[]) { for (const fn of this.m.get(e) ?? []) fn(...a) }
  }
  class FakeStream extends Emitter { stderr = new Emitter() }
  const clients: Client[] = []
  class Client extends Emitter {
    stream: FakeStream | null = null
    exec(_cmd: string, cb: (e: Error | null, s?: FakeStream) => void) {
      this.stream = new FakeStream()
      queueMicrotask(() => cb(null, this.stream!))
      // The node answers as soon as the command runs.
      queueMicrotask(() => { this.stream!.emit("data", Buffer.from("up 3 days")); this.stream!.emit("close", 0) })
    }
    connect() { clients.push(this); queueMicrotask(() => this.emit("ready")) }
    end() {}
  }
  return { clients, Client }
})
vi.mock("ssh2", () => ({ Client: h.Client }))
vi.mock("@/lib/ssh/host-key-store", () => ({ makeHostVerifier: () => () => {}, hostKeyAlgorithms: async () => ["ssh-ed25519"] }))
vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    connection: {
      findUnique: async () => ({
        sshEnabled: true, sshPort: 22, sshUser: "root", sshAuthMethod: "password",
        sshKeyEnc: null, sshPassEnc: "enc", sshUseSudo: false,
      }),
    },
  },
}))
vi.mock("@/lib/crypto/secret", () => ({ decryptSecret: () => "pw" }))
vi.mock("@/lib/license/exclusions", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/license/exclusions")>()),
  isConnectionLicenseExcluded: async () => false,
}))
vi.mock("@/fork/hostDrain/engine", () => ({
  DrainRequestError: class extends Error {},
  listHostDrains: () => [{ id: "d1" }],
  getHostDrain: () => null,
  cancelHostDrain: () => null,
  planHostDrain: async () => ({ node: "pve1", guests: [] }),
  startHostDrain: async () => ({ id: "d2" }),
}))

/** The modules as a Community container loads them: production, no ORCHESTRATOR_URL. */
async function community() {
  vi.resetModules()
  vi.stubEnv("NODE_ENV", "production")
  vi.stubEnv("ORCHESTRATOR_URL", undefined as unknown as string)
  const url = await import("@/lib/orchestrator/url")
  const exec = await import("@/lib/ssh/exec")
  const fetch = await import("./fetch")
  return { ...url, ...exec, ...fetch }
}

afterEach(() => {
  vi.unstubAllEnvs()
  h.clients.length = 0
})

// A real connection attempt on the loopback: room for a slow runner.
const NETWORK = 15_000

describe("Community, where no orchestrator answers", () => {
  it("fails a call to the orchestrator as one that never reached it", async () => {
    const { ORCHESTRATOR_URL, isOrchestratorNotReachedError } = await community()
    const err = await fetch(`${ORCHESTRATOR_URL}/api/v1/ssh/exec`, { method: "POST" }).then(() => null, e => e)
    expect(err).toBeInstanceOf(TypeError)
    expect(isOrchestratorNotReachedError(err), `fetch failed, caused by ${err?.cause}`).toBe(true)
  }, NETWORK)

  it("runs an SSH command over ssh2", async () => {
    const { executeSSH } = await community()
    const r = await executeSSH("c1", "10.0.0.9", "uptime")
    expect(r.error).toBeUndefined()
    expect(r).toMatchObject({ success: true, output: "up 3 days" })
    expect(h.clients).toHaveLength(1)
  }, NETWORK)

  it("answers host drains in this process", async () => {
    const { ORCHESTRATOR_URL, forkOrchestratorFetch } = await community()
    const res = await forkOrchestratorFetch(`${ORCHESTRATOR_URL}/api/v1/host-drains?limit=50`)
    expect(await res.json()).toEqual([{ id: "d1" }])
  }, NETWORK)
})
