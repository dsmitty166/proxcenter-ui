// src/fork/hostDrain/engine.ts
//
// FORK: host drains (#248) run in this process when there is no
// orchestrator: plan, start, follow and cancel, answering the same calls
// upstream's routes send to it (see fork/orchestrator/fetch.ts). The routes
// have already checked permissions, sanitized the config and restricted the
// targets before the call reaches this file.
//
// Drains are kept in memory: a restart of ProxCenter forgets them, while the
// migrations Proxmox already runs finish on their own.

import { randomUUID } from "node:crypto"

import { getConnectionById, type PveConn } from "@/lib/connections/getConnection"
import type { DrainConfigInput } from "@/lib/hostDrain/config"
import { pveFetch } from "@/lib/proxmox/client"
import { executeSSH } from "@/lib/ssh/exec"
import { resolveNodeSshEndpoint } from "@/lib/ssh/node-endpoint"
import { asRoot } from "@/lib/ssh/sudo"
import { assertNodeName } from "@/lib/ssh/validate"

import { quorumRefusal } from "../autoBalance/quorum"
import { drainGuests, planDrain, type ClusterRow, type DrainPlan, type GuestCheck, type PlanGuest } from "./placement"

export type DrainStatus = "pending" | "running" | "completed" | "partial" | "failed" | "cancelled"

export interface DrainGuest extends Omit<PlanGuest, "mem"> {
  task_id?: string
  error?: string
  started_at?: string
  completed_at?: string
}

export interface Drain {
  id: string
  connection_id: string
  /** The node, or the nodes of a group comma separated; empty for a selection. */
  node: string
  status: DrainStatus
  config: DrainConfigInput
  guests: DrainGuest[]
  total_guests: number
  completed_guests: number
  failed_guests: number
  skipped_guests: number
  maintenance_enabled: boolean
  created_at: string
  started_at?: string
  completed_at?: string
  error?: string
  /** Not part of the answer: set by a cancel. */
  cancel_requested?: boolean
}

/** What the engine needs from Proxmox and the nodes, replaceable in tests. */
export interface DrainDeps {
  connection: (id: string) => Promise<PveConn>
  pve: <T>(conn: PveConn, path: string, init?: RequestInit) => Promise<T>
  ssh: (connectionId: string, conn: PveConn, node: string, command: string) => Promise<{ success: boolean; error?: string }>
  sleep: (ms: number) => Promise<void>
  now: () => number
}

export const defaultDeps: DrainDeps = {
  connection: id => getConnectionById(id),
  pve: (conn, path, init) => pveFetch(conn, path, init),
  ssh: async (connectionId, conn, node, command) => executeSSH(connectionId, await resolveNodeSshEndpoint(conn, node), asRoot(command)),
  sleep: ms => new Promise(r => setTimeout(r, ms)),
  now: () => Date.now(),
}

const POLL_MS = 3000
const DEFAULT_TIMEOUT_S = 3600
const DEFAULT_PARALLEL = 2
const PRECHECK_PARALLEL = 8
const KEEP_DRAINS = 50

// One store per process, kept across hot reloads in development.
const store: Map<string, Drain> = ((globalThis as any).__forkHostDrains ??= new Map())

export class DrainRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

interface DrainRequest { connection_id?: string; node?: string; config?: DrainConfigInput }

function sourceNodesOf(req: DrainRequest): string[] {
  if (req.config?.nodes?.length) return req.config.nodes
  return req.node ? [req.node] : []
}

const iso = (deps: DrainDeps) => new Date(deps.now()).toISOString()

async function inParallel<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const worker = async () => { while (next < items.length) await fn(items[next++]) }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

/** The storages a container's volumes live on. */
function containerStorages(config: Record<string, unknown>): string[] {
  return Object.entries(config)
    .filter(([k]) => k === "rootfs" || /^mp\d+$/.test(k))
    .map(([, v]) => String(v).split(",")[0])
    .filter(vol => vol.includes(":") && !vol.startsWith("/"))
    .map(vol => vol.split(":")[0])
}

/**
 * Proxmox's own preconditions for each guest that may move: for a VM, its
 * migrate check (local devices, storages missing on a node); for a container,
 * whether each node has the storages of its volumes. A check that fails is
 * left out: Proxmox still refuses the migration itself if it cannot happen.
 */
async function precheck(deps: DrainDeps, conn: PveConn, rows: ClusterRow[], guests: ClusterRow[], candidates: string[]): Promise<Map<number, GuestCheck>> {
  const checks = new Map<number, GuestCheck>()
  const storagesOn = new Map<string, Set<string>>()
  for (const r of rows) {
    if (r.type !== "storage" || !r.node || !r.storage) continue
    if (!storagesOn.has(r.node)) storagesOn.set(r.node, new Set())
    storagesOn.get(r.node)!.add(r.storage)
  }

  await inParallel(guests, PRECHECK_PARALLEL, async g => {
    const base = `/nodes/${encodeURIComponent(g.node as string)}/${g.type}/${g.vmid}`
    try {
      if (g.type === "qemu") {
        const pre = await deps.pve<any>(conn, `${base}/migrate`)
        const check: GuestCheck = { blockedTargets: {} }
        const local = Array.isArray(pre?.local_resources) ? pre.local_resources : []
        if (g.status === "running" && local.length > 0) check.refusal = `local device(s) ${local.join(", ")}: migrate it by hand`
        for (const [node, why] of Object.entries<any>(pre?.not_allowed_nodes || {})) {
          const missing = Array.isArray(why?.unavailable_storages) ? why.unavailable_storages : []
          check.blockedTargets![node] = missing.length ? `storage ${missing.join(", ")} not available on ${node}` : `Proxmox refuses ${node} as a target`
        }
        checks.set(g.vmid as number, check)
      } else {
        const cfg = await deps.pve<Record<string, unknown>>(conn, `${base}/config`)
        const needed = containerStorages(cfg || {})
        const blockedTargets: Record<string, string> = {}
        for (const node of candidates) {
          const missing = needed.filter(s => !storagesOn.get(node)?.has(s))
          if (missing.length) blockedTargets[node] = `storage ${missing.join(", ")} not available on ${node}`
        }
        checks.set(g.vmid as number, { blockedTargets })
      }
    } catch {
      // No precondition: Proxmox answers at migration time.
    }
  })
  return checks
}

async function buildPlan(deps: DrainDeps, req: DrainRequest): Promise<{ conn: PveConn; plan: DrainPlan }> {
  if (!req.connection_id) throw new DrainRequestError("connection_id is required", 400)
  const conn = await deps.connection(req.connection_id)
  const config = req.config || {}
  const sources = sourceNodesOf(req)
  const rows = await deps.pve<ClusterRow[]>(conn, "/cluster/resources")
  if (!Array.isArray(rows)) throw new DrainRequestError("Could not read the cluster resources", 502)

  // First pass without preconditions, to know which guests Proxmox is asked about.
  const draft = planDrain({ rows, sourceNodes: sources, config })
  const asked = new Set(draft.guests.filter(g => g.status === "pending" && g.mode !== "ha").map(g => g.vmid))
  const selection = config.vmids?.length ? config.vmids : null
  const guests = drainGuests(rows, sources, selection).filter(r => asked.has(r.vmid as number))
  const checks = await precheck(deps, conn, rows, guests, draft.candidates)

  // A drain into maintenance takes its nodes down: refused while a two-node
  // cluster would lose quorum (see fork/autoBalance/quorum.ts).
  if (config.enter_maintenance) {
    for (const node of sources) {
      const reason = await quorumRefusal(<T,>(path: string, init?: RequestInit) => deps.pve<T>(conn, path, init), node)
      if (reason) throw new DrainRequestError(reason, 409)
    }
  }

  return { conn, plan: planDrain({ rows, sourceNodes: sources, config, checks }) }
}

/** POST /host-drains/plan: the dry run the dialog shows. */
export async function planHostDrain(req: DrainRequest, deps: DrainDeps = defaultDeps): Promise<Omit<DrainPlan, "guests"> & { guests: DrainGuest[] }> {
  const { plan } = await buildPlan(deps, req)
  return { ...plan, guests: plan.guests.map(({ mem: _mem, ...g }) => g) }
}

/** The drain as the routes hand it on. */
export function publicView(d: Drain): Omit<Drain, "cancel_requested"> {
  const { cancel_requested: _c, ...rest } = d
  return { ...rest, guests: rest.guests.map(g => ({ ...g })) }
}

function recount(d: Drain) {
  d.completed_guests = d.guests.filter(g => g.status === "completed").length
  d.failed_guests = d.guests.filter(g => g.status === "failed").length
  d.skipped_guests = d.guests.filter(g => g.status === "skipped").length
}

function remember(d: Drain) {
  store.set(d.id, d)
  const ids = [...store.keys()]
  for (const id of ids.slice(0, Math.max(0, ids.length - KEEP_DRAINS))) {
    const old = store.get(id)
    if (old && old.status !== "running" && old.status !== "pending") store.delete(id)
  }
}

/** POST /host-drains: plan, then run in the background. */
export async function startHostDrain(req: DrainRequest, deps: DrainDeps = defaultDeps): Promise<ReturnType<typeof publicView>> {
  const { conn, plan } = await buildPlan(deps, req)
  if (plan.blocked?.length) throw new DrainRequestError(`Some guests cannot leave the group: ${plan.blocked.join("; ")}`, 409)

  const { ssh_credentials: _creds, ssh_overrides: _overrides, ...config } = (req.config || {}) as DrainConfigInput & Record<string, unknown>
  const drain: Drain = {
    id: randomUUID(),
    connection_id: req.connection_id as string,
    node: sourceNodesOf(req).join(","),
    status: "pending",
    config,
    guests: plan.guests.map(({ mem: _mem, ...g }) => g),
    total_guests: plan.guests.length,
    completed_guests: 0,
    failed_guests: 0,
    skipped_guests: 0,
    maintenance_enabled: false,
    created_at: iso(deps),
  }
  recount(drain)
  remember(drain)
  void runDrain(drain, conn, deps).catch(e => {
    drain.status = "failed"
    drain.error = e?.message || String(e)
    drain.completed_at = iso(deps)
  })
  return publicView(drain)
}

/** Waits for a Proxmox task; resolves to its exit status, or null on timeout. */
async function waitTask(deps: DrainDeps, conn: PveConn, node: string, upid: string, deadline: number): Promise<string | null> {
  while (deps.now() < deadline) {
    await deps.sleep(POLL_MS)
    const st = await deps.pve<any>(conn, `/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}/status`).catch(() => null)
    if (st?.status === "stopped") return String(st.exitstatus || "unknown")
  }
  return null
}

/** Waits until Proxmox reports the guest away from `from`; resolves to its node, or null on timeout. */
async function waitMoved(deps: DrainDeps, conn: PveConn, vmid: number, from: Set<string>, deadline: number): Promise<string | null> {
  while (deps.now() < deadline) {
    const rows = await deps.pve<ClusterRow[]>(conn, "/cluster/resources?type=vm").catch(() => null)
    const row = rows?.find(r => r.vmid === vmid)
    if (row?.node && !from.has(row.node)) return row.node
    await deps.sleep(POLL_MS)
  }
  return null
}

async function migrateGuest(d: Drain, g: DrainGuest, conn: PveConn, deps: DrainDeps, timeoutS: number) {
  const params: Record<string, string> = { target: g.target_node as string }
  if (g.type === "qemu") {
    params.online = g.running ? "1" : "0"
    // As upstream's migrate route: Proxmox ignores it without local disks.
    params["with-local-disks"] = "1"
  } else if (g.running) {
    params.restart = "1"
  }
  g.status = "migrating"
  g.started_at = iso(deps)
  const deadline = deps.now() + timeoutS * 1000
  try {
    const upid = await deps.pve<string>(conn, `/nodes/${encodeURIComponent(g.source_node)}/${g.type}/${g.vmid}/migrate`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
    })
    g.task_id = upid
    const exit = await waitTask(deps, conn, g.source_node, upid, deadline)
    if (exit === null) throw new Error(`still migrating after ${timeoutS} s`)
    if (exit !== "OK") throw new Error(exit)
    // An HA guest's task only queues the request: wait for HA to move it.
    if (g.ha && !(await waitMoved(deps, conn, g.vmid, new Set([g.source_node]), deadline))) {
      throw new Error(`Proxmox HA did not move it within ${timeoutS} s`)
    }
    g.status = "completed"
  } catch (e: any) {
    g.status = "failed"
    g.error = e?.message || String(e)
  }
  g.completed_at = iso(deps)
  recount(d)
}

async function runDrain(d: Drain, conn: PveConn, deps: DrainDeps) {
  d.status = "running"
  d.started_at = iso(deps)
  const timeoutS = d.config.migration_timeout ?? DEFAULT_TIMEOUT_S
  const parallel = d.config.max_concurrent_migrations ?? DEFAULT_PARALLEL

  const queue = d.guests.filter(g => g.status === "pending" && g.mode !== "ha")
  await inParallel(queue, parallel, async g => {
    if (d.cancel_requested) {
      g.status = "skipped"
      g.reason = "drain cancelled"
      recount(d)
      return
    }
    await migrateGuest(d, g, conn, deps, timeoutS)
  })

  const haGuests = d.guests.filter(g => g.mode === "ha" && g.status === "pending")
  if (d.config.enter_maintenance && !d.cancel_requested) {
    const left = d.guests.filter(g => g.mode !== "ha" && g.status !== "completed" && !g.kept)
    if (left.length > 0) {
      d.error = `${left.length} guest(s) still on the node: maintenance not enabled`
    } else {
      const sources = d.node.split(",").filter(Boolean)
      for (const node of sources) {
        const res = await deps.ssh(d.connection_id, conn, node, `ha-manager crm-command node-maintenance enable ${assertNodeName(node)}`)
        if (!res.success) {
          d.error = `Could not enter maintenance on ${node}: ${res.error || "SSH command failed"}`
          break
        }
      }
      d.maintenance_enabled = !d.error
      if (d.maintenance_enabled) {
        const from = new Set(sources)
        await inParallel(haGuests, haGuests.length || 1, async g => {
          g.status = "migrating"
          g.started_at = iso(deps)
          const to = await waitMoved(deps, conn, g.vmid, from, deps.now() + timeoutS * 1000)
          if (to) { g.status = "completed"; g.target_node = to } else { g.status = "failed"; g.error = `Proxmox HA did not move it within ${timeoutS} s` }
          g.completed_at = iso(deps)
          recount(d)
        })
      }
    }
  }
  for (const g of haGuests) {
    if (g.status === "pending") { g.status = "skipped"; g.reason = d.cancel_requested ? "drain cancelled" : "node not in maintenance" }
  }

  recount(d)
  const blocking = d.guests.filter(g => g.status !== "completed" && !g.kept)
  if (d.cancel_requested) d.status = "cancelled"
  else if (blocking.length === 0 && !d.error) d.status = "completed"
  else d.status = d.completed_guests > 0 ? "partial" : "failed"
  d.completed_at = iso(deps)
}

/** GET /host-drains */
export function listHostDrains(connectionId?: string | null, limit = 50) {
  return [...store.values()]
    .filter(d => !connectionId || d.connection_id === connectionId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, limit)
    .map(publicView)
}

/** GET /host-drains/:id */
export function getHostDrain(id: string) {
  const d = store.get(id)
  return d ? publicView(d) : null
}

/** POST /host-drains/:id/cancel: nothing new starts, running migrations finish. */
export function cancelHostDrain(id: string) {
  const d = store.get(id)
  if (!d) return null
  if (d.status === "pending" || d.status === "running") d.cancel_requested = true
  return publicView(d)
}

/** Tests only. */
export function _resetHostDrains() {
  store.clear()
}
