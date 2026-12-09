// src/fork/autoBalance/quorum.ts
//
// FORK: the qdevice check (see FORK.md, Auto-balance). In a two-node cluster
// the node left running keeps quorum only with the qdevice's vote. Once
// guests are in Proxmox HA, a node that loses quorum reboots itself after
// 60 seconds and stops every guest on it. So, while HA guests exist,
// ProxCenter refuses to take one node down when the qdevice is not there to
// keep the other one quorate.
//
// The check never throws and never refuses on what it cannot read: an API
// token without Sys.Audit, or a Proxmox that does not answer, must not block
// maintenance. One error is an answer, though: Proxmox's 500 for a qdevice
// daemon that crashed and left its socket behind (see qdevice/status.ts).

import { NextResponse } from "next/server"

import type { PveConn } from "@/lib/connections/getConnection"
import { pveFetch, PveApplicationError } from "@/lib/proxmox/client"

import { haManaged, type ClusterRow } from "../hostDrain/placement"
import { parseQDevice } from "../qdevice/status"

/** A Proxmox API call, bound to one connection. Tests pass a fake. */
export type Pve = <T>(path: string, init?: RequestInit) => Promise<T>

export function pveOf(conn: PveConn): Pve {
  return <T,>(path: string, init?: RequestInit) => pveFetch<T>(conn, path, init)
}

export type QdeviceState = "connected" | "disconnected" | "none" | "unknown"

/** The qdevice as the node answering the API sees it. */
export async function readQdevice(pve: Pve): Promise<QdeviceState> {
  try {
    const qdevice = parseQDevice(await pve<unknown>("/cluster/config/qdevice"))
    if (!qdevice) return "none"
    return qdevice.state === "up" ? "connected" : "disconnected"
  } catch (e) {
    // Configured, and not voting.
    return e instanceof PveApplicationError && e.statusCode === 500 ? "disconnected" : "unknown"
  }
}

const isGuest = (r: ClusterRow) => r.type === "qemu" || r.type === "lxc"

/** Why `node` must not go down now, or null when it may. */
export async function quorumRefusal(pve: Pve, node: string): Promise<string | null> {
  try {
    const rows = await pve<ClusterRow[]>("/cluster/resources")
    if (!Array.isArray(rows)) return null
    const nodes = rows.filter(r => r.type === "node" && r.node)
    if (nodes.length !== 2 || !nodes.some(n => n.node === node)) return null
    const other = nodes.find(n => n.node !== node)!
    if (other.status !== "online") return null
    if (!rows.some(r => isGuest(r) && haManaged(r))) return null

    const qdevice = await readQdevice(pve)
    const consequence = `With ${node} down, ${other.node} would lose quorum, reboot itself and stop every guest.`
    if (qdevice === "disconnected") return `Refused: the qdevice of this two-node cluster is not connected. ${consequence} Reconnect the qdevice first.`
    if (qdevice === "none") return `Refused: this two-node cluster has no qdevice. ${consequence}`
    return null
  } catch {
    return null
  }
}

/** For the routes that take a node down: 409 with the reason, or null to go on. */
export async function forkQuorumGuard(conn: PveConn, node: string): Promise<NextResponse | null> {
  const reason = await quorumRefusal(pveOf(conn), node)
  return reason ? NextResponse.json({ error: reason }, { status: 409 }) : null
}
