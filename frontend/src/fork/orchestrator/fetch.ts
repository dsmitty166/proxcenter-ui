// src/fork/orchestrator/fetch.ts
//
// FORK: `fetch` for the upstream routes that call the orchestrator, imported
// under that name by their hook:
//
//   import { forkOrchestratorFetch as fetch } from "@/fork/orchestrator/fetch" // FORK: see FORK.md
//
// With an orchestrator configured (ORCHESTRATOR_URL), or one answering, it is
// the global fetch, untouched. Without one (Community), the request never
// reaches anything, and:
// - host drains (#248) are answered in this process (fork/hostDrain);
// - every other call fails as "orchestrator unavailable", which upstream's
//   callers already treat quietly (no error logged on every Task Center poll).

import { isOrchestratorConfigured } from "@/lib/auth/communitySuperAdmin"
import { ORCHESTRATOR_UNAVAILABLE } from "@/lib/orchestrator/replicationError"
import { isOrchestratorNotReachedError } from "@/lib/ssh/exec"

import { cancelHostDrain, DrainRequestError, getHostDrain, listHostDrains, planHostDrain, startHostDrain } from "../hostDrain/engine"

export function orchestratorUnavailable(): Error {
  return Object.assign(new Error("Orchestrator not available"), { code: ORCHESTRATOR_UNAVAILABLE })
}

const json = (body: unknown, status = 200) => Response.json(body, { status })

/** The orchestrator's host-drain endpoints, answered in-process. Null when the path is not one. */
export async function answerHostDrain(url: URL, init?: RequestInit): Promise<Response | null> {
  const m = url.pathname.match(/^\/api\/v1\/host-drains(?:\/(plan|[^/]+))?(?:\/(cancel))?\/?$/)
  if (!m) return null
  const method = String(init?.method || "GET").toUpperCase()
  const body = () => {
    try { return JSON.parse(String(init?.body ?? "{}")) } catch { return {} }
  }
  const [, part, action] = m

  try {
    if (!part && method === "GET") {
      const limit = Number(url.searchParams.get("limit")) || 50
      return json(listHostDrains(url.searchParams.get("connection_id"), limit))
    }
    if (!part && method === "POST") return json(await startHostDrain(body()))
    if (part === "plan" && !action && method === "POST") return json(await planHostDrain(body()))
    if (part && part !== "plan") {
      const id = decodeURIComponent(part)
      const drain = action === "cancel" && method === "POST" ? cancelHostDrain(id) : (!action && method === "GET" ? getHostDrain(id) : undefined)
      if (drain === undefined) return json({ error: "Not found" }, 404)
      return drain ? json(drain) : json({ error: "Host drain not found" }, 404)
    }
    return json({ error: "Not found" }, 404)
  } catch (e: any) {
    if (e instanceof DrainRequestError) return json({ error: e.message }, e.status)
    return json({ error: e?.message || "Host drain failed" }, 500)
  }
}

export async function forkOrchestratorFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  // Global fetch looked up at call time, so tests that stub it still see their stub.
  if (isOrchestratorConfigured()) return globalThis.fetch(input, init)
  try {
    return await globalThis.fetch(input, init)
  } catch (err) {
    // Only a request that never reached anything falls back.
    if (!isOrchestratorNotReachedError(err)) throw err
  }
  const url = new URL(input instanceof Request ? input.url : String(input))
  const answer = await answerHostDrain(url, init)
  if (answer) return answer
  throw orchestratorUnavailable()
}
