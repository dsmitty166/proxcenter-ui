// src/fork/autoBalance/model.ts
//
// FORK: what auto-balance reads from and writes to Proxmox, without calling
// it. Pure functions; the calls are in service.ts.

import { mergeKV, parseKV } from "@/components/datacenter-settings/optionStrings"

import { refusedTargets } from "../hostDrain/placement"

import type { BalanceGuest, HaResource, ResourceRow } from "./types"

/** Proxmox's load balancer appeared in 9.2. */
export function supportsAutoBalance(version: string): boolean {
  const m = /^(\d+)\.(\d+)/.exec(String(version || ""))
  if (!m) return false
  const [major, minor] = [Number(m[1]), Number(m[2])]
  return major > 9 || (major === 9 && minor >= 2)
}

const CRS_KEYS = ["ha", "ha-auto-rebalance", "ha-auto-rebalance-threshold"]
const truthy = (v: string) => v === "1" || v === "true"

/** On only when the balancer is enabled in a mode that runs it (static or dynamic). */
export function readCrs(crs: unknown): { enabled: boolean; threshold: number | null } {
  const kv = parseKV(crs, CRS_KEYS)
  const enabled = truthy(kv["ha-auto-rebalance"]) && (kv.ha === "dynamic" || kv.ha === "static")
  const threshold = kv["ha-auto-rebalance-threshold"] === "" ? null : Number(kv["ha-auto-rebalance-threshold"])
  return { enabled, threshold: Number.isFinite(threshold) ? threshold : null }
}

/** The new `crs` value: every key ProxCenter does not set is kept. */
export function writeCrs(crs: unknown, next: { enabled: boolean; threshold?: number }): string {
  if (!next.enabled) return mergeKV(crs, { "ha-auto-rebalance": "0" })
  return mergeKV(crs, {
    ha: "dynamic",
    "ha-auto-rebalance": "1",
    ...(next.threshold === undefined ? {} : { "ha-auto-rebalance-threshold": String(next.threshold) }),
  })
}

/** Proxmox's own imbalance, from the master row of the HA status. */
export function parseImbalance(haStatus: unknown): number | null {
  if (!Array.isArray(haStatus)) return null
  const master = haStatus.find((r: any) => r?.type === "master")
  const m = /load imbalance: (\d+(?:\.\d+)?)%/.exec(String(master?.status ?? ""))
  return m ? Number(m[1]) : null
}

const isOff = (v: HaResource["auto-rebalance"]) => v === 0 || v === "0" || v === false

/** In HA, managed, and part of the balancing. */
export function isTicked(r: HaResource | undefined): boolean {
  return !!r && r.state !== "ignored" && !isOff(r["auto-rebalance"])
}

export const sidOf = (row: ResourceRow) => `${row.type === "lxc" ? "ct" : "vm"}:${row.vmid}`

/** Why a guest cannot be ticked, from what /cluster/resources says alone. */
export function guestBlock(row: ResourceRow): string | null {
  if (row.template === 1) return "template"
  if (row.lock) return `locked (${row.lock})`
  if (row.status !== "running") return "powered off"
  return null
}

const isGuestRow = (r: ResourceRow) => (r.type === "qemu" || r.type === "lxc") && typeof r.vmid === "number" && !!r.node

export function listGuests(rows: ResourceRow[], ha: HaResource[]): BalanceGuest[] {
  const bySid = new Map(ha.map(r => [r.sid, r]))
  return rows
    .filter(isGuestRow)
    .map(r => ({
      sid: sidOf(r),
      vmid: r.vmid as number,
      name: r.name || "",
      type: r.type as "qemu" | "lxc",
      node: r.node as string,
      ticked: isTicked(bySid.get(sidOf(r))),
      blocked: guestBlock(r),
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.vmid - b.vmid)
}

const list = (v: unknown): any[] => (Array.isArray(v) ? v : [])

/** Why a running VM cannot be in HA, from Proxmox's migrate check. */
export function vmBlock(precheck: unknown, otherNodes: string[]): string | null {
  const pre = (precheck ?? {}) as Record<string, unknown>
  // Live, unlike /cluster/resources, which can lag by a few seconds.
  if (pre.running === 0 || pre.running === false) return "powered off"
  const devices = list(pre.local_resources).map(String)
  if (devices.length) return `local device (${devices.join(", ")})`
  const disks = list(pre.local_disks).map(d => String(d?.volid ?? d))
  if (disks.length) return `local disk (${disks.join(", ")})`
  const refused = Object.keys(refusedTargets(pre))
  if (otherNodes.length > 0 && otherNodes.every(n => refused.includes(n))) return "cannot run on another node"
  return null
}

/** Why a container cannot be in HA, from its config and the storages of its node. */
export function ctBlock(config: Record<string, unknown>, rows: ResourceRow[], node: string): string | null {
  for (const [key, value] of Object.entries(config)) {
    if (/^dev\d+$/.test(key)) return `local device (${key})`
    if (key !== "rootfs" && !/^mp\d+$/.test(key)) continue
    const volume = String(value).split(",")[0]
    if (volume.startsWith("/")) return `local folder (${volume})`
    const storage = volume.split(":")[0]
    const row = rows.find(r => r.type === "storage" && r.node === node && r.storage === storage)
    if (!row || row.shared !== 1) return `local disk (${storage})`
  }
  return null
}
