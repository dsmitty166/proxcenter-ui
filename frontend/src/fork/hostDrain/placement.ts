// src/fork/hostDrain/placement.ts
//
// FORK: the plan of a host drain (#248) without the orchestrator. Pure: it
// takes the cluster as Proxmox reports it (/cluster/resources) and what
// Proxmox's own migration preconditions said about each guest, and returns
// the plan in the shape the drain dialog reads (HostDrainPlan).
//
// Placement is simpler than upstream's engine: each guest, biggest first,
// goes to the node that ends up with the lowest memory use, under the
// memory ceiling. No affinity rules, no network checks; storage and local
// devices come from Proxmox's preconditions.

import type { DrainConfigInput } from "@/lib/hostDrain/config"

export interface ClusterRow {
  type?: string
  node?: string
  vmid?: number
  name?: string
  status?: string
  template?: number
  hastate?: string
  lock?: string
  mem?: number
  maxmem?: number
  cpu?: number
  maxcpu?: number
  storage?: string
}

/** What Proxmox said about migrating one guest. */
export interface GuestCheck {
  /** The guest cannot move at all (a local device on a running VM). */
  refusal?: string
  /** Nodes it cannot go to, with why (a storage missing there). */
  blockedTargets?: Record<string, string>
}

const filled = (v: unknown) => (Array.isArray(v) ? v.length > 0 : !!v)

/**
 * The nodes a VM's migrate check (GET …/qemu/{vmid}/migrate) refuses, with
 * why. Proxmox lists every other node in `not_allowed_nodes`, the ones it
 * allows with an empty entry (qemu-server's migrate_vm_precondition), so only
 * an entry with something in it refuses its node.
 */
export function refusedTargets(precheck: unknown): Record<string, string> {
  const entries = (precheck as { not_allowed_nodes?: unknown } | null)?.not_allowed_nodes
  const refused: Record<string, string> = {}
  if (!entries || typeof entries !== "object") return refused
  for (const [node, why] of Object.entries(entries as Record<string, unknown>)) {
    if (why && typeof why === "object") {
      const reasons = Object.keys(why).filter(k => filled((why as Record<string, unknown>)[k]))
      if (reasons.length === 0) continue
      const storages = (why as { unavailable_storages?: unknown }).unavailable_storages
      refused[node] = Array.isArray(storages) && storages.length
        ? `storage ${storages.join(", ")} not available on ${node}`
        : `Proxmox refuses ${node} as a target (${reasons.join(", ")})`
    } else if (why) {
      refused[node] = `Proxmox refuses ${node} as a target`
    }
  }
  return refused
}

export interface PlanGuest {
  vmid: number
  name: string
  type: string
  status: "pending" | "skipped" | "migrating" | "completed" | "failed"
  mode: "live" | "restart" | "offline" | "ha"
  running: boolean
  ha: boolean
  source_node: string
  target_node?: string
  reason?: string
  kept?: boolean
  /** Memory it takes on its target, for the projection. */
  mem: number
}

export interface PlanProjection {
  node: string
  source?: boolean
  mem_total: number
  mem_before: number
  mem_after: number
  cpu_before: number
  cpu_after: number
  guests_in: number
  guests_out: number
}

export interface DrainPlan {
  node: string
  guests: PlanGuest[]
  candidates: string[]
  movable: number
  skipped: number
  projection: PlanProjection[]
  ha_unplaced: number
  blocked?: string[]
}

export const DEFAULT_MEM_CEILING = 90

const isGuest = (r: ClusterRow) => (r.type === "qemu" || r.type === "lxc") && !!r.node && typeof r.vmid === "number"
/** Whether Proxmox HA places the guest (an "ignored" resource is left alone). */
export const haManaged = (r: { hastate?: string }) => !!r.hastate && r.hastate !== "ignored"

/** The guests the drain acts on: the selected ones, or every guest of the drained nodes. */
export function drainGuests(rows: ClusterRow[], sourceNodes: string[], selection: number[] | null): ClusterRow[] {
  if (selection && selection.length > 0) {
    const wanted = new Set(selection)
    return rows.filter(r => isGuest(r) && wanted.has(r.vmid as number))
  }
  const sources = new Set(sourceNodes)
  return rows.filter(r => isGuest(r) && sources.has(r.node as string))
}

export function planDrain(input: {
  rows: ClusterRow[]
  /** The drained nodes; empty for a selection of guests. */
  sourceNodes: string[]
  config: DrainConfigInput
  checks?: Map<number, GuestCheck>
}): DrainPlan {
  const { rows, sourceNodes, config } = input
  const checks = input.checks ?? new Map<number, GuestCheck>()
  const selection = config.vmids?.length ? config.vmids : null
  const group = (config.nodes?.length ?? 0) > 1
  const maintenance = !!config.enter_maintenance
  const ceiling = (config.mem_ceiling_percent ?? DEFAULT_MEM_CEILING) / 100
  const sources = new Set(sourceNodes)
  const excluded = new Set(config.exclude_nodes || [])
  const kept = new Set(maintenance ? [] : (config.keep_vmids || []))

  const nodes = rows.filter(r => r.type === "node" && r.node)
  const candidates = nodes
    .filter(n => n.status === "online" && !sources.has(n.node as string) && !excluded.has(n.node as string))
    .map(n => n.node as string)
    .sort()

  // Load of every node, updated as guests are placed.
  const load = new Map(nodes.map(n => [n.node as string, {
    memTotal: n.maxmem || 0,
    memBefore: n.mem || 0,
    mem: n.mem || 0,
    cpuCores: n.maxcpu || 0,
    cpuBefore: (n.cpu || 0) * (n.maxcpu || 0),
    cpu: (n.cpu || 0) * (n.maxcpu || 0),
    in: 0,
    out: 0,
  }]))
  const move = (g: PlanGuest, cpu: number, to?: string) => {
    const from = load.get(g.source_node)
    if (from) { from.mem -= g.mem; from.cpu -= cpu; from.out++ }
    const dest = to ? load.get(to) : undefined
    if (dest) { dest.mem += g.mem; dest.cpu += cpu; dest.in++ }
  }

  const guests: PlanGuest[] = []
  const toPlace: { g: PlanGuest; cpu: number }[] = []

  for (const r of drainGuests(rows, sourceNodes, selection)) {
    const running = r.status === "running"
    const type = r.type as string
    const g: PlanGuest = {
      vmid: r.vmid as number,
      name: r.name || "",
      type,
      status: "pending",
      mode: running ? (type === "qemu" ? "live" : "restart") : "offline",
      running,
      ha: haManaged(r),
      source_node: r.node as string,
      mem: running ? (r.maxmem || r.mem || 0) : 0,
    }
    const cpu = running ? (r.cpu || 0) * (r.maxcpu || 0) : 0
    guests.push(g)
    const skip = (reason: string, keep = false) => {
      g.status = "skipped"
      g.reason = reason
      if (keep) g.kept = true
    }

    if (!selection && r.template === 1) { skip("template, left on the node", true); continue }
    if (kept.has(g.vmid)) { skip("left on the node", true); continue }
    if (!selection && !running && config.include_stopped === false) { skip("stopped, left on the node", true); continue }
    if (r.lock) { skip(`locked (${r.lock})`); continue }
    if (maintenance && running && g.ha) {
      // Proxmox HA moves it once the node is in maintenance.
      g.mode = "ha"
      move(g, cpu)
      continue
    }
    const refusal = checks.get(g.vmid)?.refusal
    if (refusal) { skip(refusal); continue }
    toPlace.push({ g, cpu })
  }

  // Biggest first: they are the hardest to fit.
  toPlace.sort((a, b) => b.g.mem - a.g.mem || a.g.vmid - b.g.vmid)
  for (const { g, cpu } of toPlace) {
    const blocked = checks.get(g.vmid)?.blockedTargets ?? {}
    const forced = config.guest_targets?.[String(g.vmid)] || config.target_node
    if (forced) {
      if (forced === g.source_node || !candidates.includes(forced)) {
        g.status = "skipped"
        g.reason = `target ${forced} is not available`
      } else if (blocked[forced]) {
        g.status = "skipped"
        g.reason = blocked[forced]
      } else {
        g.target_node = forced
        move(g, cpu, forced)
      }
      continue
    }
    const options = candidates.filter(n => n !== g.source_node && !blocked[n])
    if (options.length === 0) {
      g.status = "skipped"
      g.reason = Object.values(blocked)[0] || "no other online node"
      continue
    }
    let best: string | undefined
    let bestRatio = Infinity
    for (const n of options) {
      const l = load.get(n)
      if (!l || l.memTotal <= 0) continue
      const ratio = (l.mem + g.mem) / l.memTotal
      if (ratio <= ceiling && ratio < bestRatio) { best = n; bestRatio = ratio }
    }
    if (!best) {
      g.status = "skipped"
      g.reason = `no node can take it under the ${Math.round(ceiling * 100)} % memory ceiling`
      continue
    }
    g.target_node = best
    move(g, cpu, best)
  }

  const shown = [...sourceNodes.filter(n => load.has(n)), ...candidates]
  if (selection) for (const g of guests) if (!shown.includes(g.source_node) && load.has(g.source_node)) shown.unshift(g.source_node)
  const ratio = (v: number, total: number) => (total > 0 ? Math.max(0, v / total) : 0)
  const projection = shown.map(n => {
    const l = load.get(n)!
    return {
      node: n,
      ...(sources.has(n) || (selection && l.out > 0) ? { source: true } : {}),
      mem_total: l.memTotal,
      mem_before: ratio(l.memBefore, l.memTotal),
      mem_after: ratio(l.mem, l.memTotal),
      cpu_before: ratio(l.cpuBefore, l.cpuCores),
      cpu_after: ratio(l.cpu, l.cpuCores),
      guests_in: l.in,
      guests_out: l.out,
    }
  })

  const stuck = guests.filter(g => g.status === "skipped" && !g.kept)
  return {
    node: sourceNodes.length === 1 && !selection ? sourceNodes[0] : "",
    guests,
    candidates,
    movable: guests.filter(g => g.status === "pending").length,
    skipped: guests.filter(g => g.status === "skipped").length,
    projection,
    ha_unplaced: guests.filter(g => g.mode === "ha").length,
    ...(group ? { blocked: stuck.map(g => `${g.type === "lxc" ? "CT" : "VM"} ${g.vmid}${g.name ? ` (${g.name})` : ""}: ${g.reason}`) } : {}),
  }
}
