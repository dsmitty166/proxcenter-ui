// src/fork/autoBalance/types.ts
//
// FORK: the shapes the auto-balance routes answer with and the card reads.
// Neutral module: no server or browser imports.

import type { QdeviceState } from "./quorum"

export type { QdeviceState }

export interface BalanceNode {
  name: string
  online: boolean
  /** Percent, null when offline. */
  cpu: number | null
  ram: number | null
}

export interface BalanceGuest {
  sid: string
  vmid: number
  name: string
  type: "qemu" | "lxc"
  node: string
  /** In HA and balanced. */
  ticked: boolean
  /** Why it cannot be ticked, or null. */
  blocked: string | null
}

export interface AutoBalanceStatus {
  supported: boolean
  enabled: boolean
  /** Percent; null when not set, where Proxmox uses 30. */
  threshold: number | null
  /** Percent, from Proxmox; null while off. */
  imbalance: number | null
  qdevice: QdeviceState
  twoNodes: boolean
  nodes: BalanceNode[]
  guests: BalanceGuest[]
}

export interface GuestResult {
  sid: string
  ok: boolean
  error?: string
}

/** A row of Proxmox's /cluster/resources, as far as auto-balance reads it. */
export interface ResourceRow {
  type?: string
  node?: string
  vmid?: number
  name?: string
  status?: string
  template?: number
  lock?: string
  hastate?: string
  cpu?: number
  mem?: number
  maxmem?: number
  storage?: string
  shared?: number
}

/** A row of Proxmox's /cluster/ha/resources. */
export interface HaResource {
  sid: string
  state?: string
  "auto-rebalance"?: number | string | boolean
}

/** Proxmox's default threshold, used when none is set. */
export const PROXMOX_DEFAULT_THRESHOLD = 30
