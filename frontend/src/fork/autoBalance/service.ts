// src/fork/autoBalance/service.ts
//
// FORK: the Proxmox calls behind the auto-balance card. Every function takes
// a Pve bound to one connection (pveOf(conn)); the routes have already
// checked who may call them.
//
// Adding a guest to HA asks Proxmox to keep it running, so a guest is
// checked again right before it is added: one switched off since the picker
// opened must not be powered on.

import { readQdevice, type Pve } from "./quorum"
import { ctBlock, guestBlock, listGuests, parseImbalance, readCrs, sidOf, supportsAutoBalance, vmBlock, writeCrs } from "./model"
import type { AutoBalanceStatus, BalanceGuest, BalanceNode, GuestResult, HaResource, ResourceRow } from "./types"

const FORM = { "Content-Type": "application/x-www-form-urlencoded" }
const CHECKS_AT_ONCE = 8

const pct = (part: number, whole: number) => Math.round((part / whole) * 1000) / 10
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const sidPath = (sid: string) => `/cluster/ha/resources/${encodeURIComponent(sid)}`

function nodesOf(rows: ResourceRow[]): BalanceNode[] {
  return rows
    .filter(r => r.type === "node" && r.node)
    .map(r => {
      const online = r.status === "online"
      return {
        name: r.node as string,
        online,
        cpu: online && typeof r.cpu === "number" ? pct(r.cpu, 1) : null,
        ram: online && typeof r.mem === "number" && (r.maxmem ?? 0) > 0 ? pct(r.mem, r.maxmem as number) : null,
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

export async function loadStatus(pve: Pve): Promise<AutoBalanceStatus> {
  const [version, options, rows, ha] = await Promise.all([
    pve<{ version?: string; release?: string }>("/version"),
    pve<{ crs?: unknown } | null>("/cluster/options"),
    pve<ResourceRow[]>("/cluster/resources"),
    pve<HaResource[]>("/cluster/ha/resources"),
  ])
  const { enabled, threshold } = readCrs(options?.crs)
  const [haStatus, qdevice] = await Promise.all([
    enabled ? pve<unknown>("/cluster/ha/status/current").catch(() => null) : Promise.resolve(null),
    readQdevice(pve),
  ])
  const nodes = nodesOf(rows || [])
  return {
    supported: supportsAutoBalance(version?.version || version?.release || ""),
    enabled,
    threshold,
    imbalance: enabled ? parseImbalance(haStatus) : null,
    qdevice,
    twoNodes: nodes.length === 2,
    nodes,
    guests: listGuests(rows || [], ha || []),
  }
}

/** Proxmox's own reason a guest cannot be in HA, or null. Throws when Proxmox cannot say. */
async function proxmoxBlock(pve: Pve, row: ResourceRow, rows: ResourceRow[]): Promise<string | null> {
  const base = `/nodes/${encodeURIComponent(row.node as string)}/${row.type}/${row.vmid}`
  if (row.type === "lxc") {
    const local = ctBlock((await pve<Record<string, unknown>>(`${base}/config`)) || {}, rows, row.node as string)
    if (local) return local
    // Live, unlike /cluster/resources, which can lag by a few seconds.
    const live = await pve<{ status?: string } | null>(`${base}/status/current`)
    return live?.status === "running" ? null : "powered off"
  }
  const others = nodesOf(rows).filter(n => n.online && n.name !== row.node).map(n => n.name)
  return vmBlock(await pve<unknown>(`${base}/migrate`), others)
}

/** Every guest, with Proxmox's own reasons for the ones that could otherwise be ticked. */
export async function loadGuests(pve: Pve): Promise<BalanceGuest[]> {
  const [rows, ha] = await Promise.all([pve<ResourceRow[]>("/cluster/resources"), pve<HaResource[]>("/cluster/ha/resources")])
  const guests = listGuests(rows || [], ha || [])
  const toCheck = guests.filter(g => !g.ticked && !g.blocked)
  let next = 0
  const worker = async () => {
    while (next < toCheck.length) {
      const g = toCheck[next++]
      const row = rows.find(r => r.type === g.type && r.vmid === g.vmid) as ResourceRow
      g.blocked = await proxmoxBlock(pve, row, rows).catch(e => `could not be checked: ${message(e)}`)
    }
  }
  await Promise.all(Array.from({ length: Math.min(CHECKS_AT_ONCE, toCheck.length) }, worker))
  return guests
}

export async function saveSettings(pve: Pve, next: { enabled: boolean; threshold?: number }): Promise<void> {
  const options = await pve<{ crs?: unknown } | null>("/cluster/options")
  const crs = writeCrs(options?.crs, next)
  await pve("/cluster/options", { method: "PUT", headers: FORM, body: new URLSearchParams({ crs }).toString() })
}

async function addOne(pve: Pve, sid: string, existing: HaResource | undefined): Promise<GuestResult> {
  const rows = await pve<ResourceRow[]>("/cluster/resources")
  const row = (rows || []).find(r => (r.type === "qemu" || r.type === "lxc") && sidOf(r) === sid)
  if (!row || !row.node) return { sid, ok: false, error: "not found" }
  const cheap = guestBlock(row)
  if (cheap) return { sid, ok: false, error: cheap }
  let why: string | null
  try {
    why = await proxmoxBlock(pve, row, rows)
  } catch (e) {
    return { sid, ok: false, error: `could not be checked: ${message(e)}` }
  }
  if (why) return { sid, ok: false, error: why }

  if (existing) {
    await pve(sidPath(sid), { method: "PUT", headers: FORM, body: new URLSearchParams({ state: "started", "auto-rebalance": "1" }).toString() })
  } else {
    const body = new URLSearchParams({ sid, state: "started", max_restart: "1", max_relocate: "1", comment: "Auto-balance" })
    await pve("/cluster/ha/resources", { method: "POST", headers: FORM, body: body.toString() })
  }
  return { sid, ok: true }
}

/** Removals first, then additions one at a time. One failure never stops the rest. */
export async function saveGuests(pve: Pve, change: { add: string[]; remove: string[] }): Promise<GuestResult[]> {
  const results: GuestResult[] = []
  for (const sid of change.remove) {
    try {
      await pve(sidPath(sid), { method: "DELETE" })
      results.push({ sid, ok: true })
    } catch (e) {
      results.push({ sid, ok: false, error: message(e) })
    }
  }
  if (change.add.length === 0) return results

  const [rows, ha] = await Promise.all([pve<ResourceRow[]>("/cluster/resources"), pve<HaResource[]>("/cluster/ha/resources")])
  const twoNodes = (rows || []).filter(r => r.type === "node").length === 2
  const qdevice = twoNodes ? await readQdevice(pve) : "unknown"
  const bySid = new Map((ha || []).map(r => [r.sid, r]))
  for (const sid of change.add) {
    if (qdevice === "disconnected" || qdevice === "none") {
      results.push({ sid, ok: false, error: "the qdevice is not connected" })
      continue
    }
    try {
      results.push(await addOne(pve, sid, bySid.get(sid)))
    } catch (e) {
      results.push({ sid, ok: false, error: message(e) })
    }
  }
  return results
}
