// src/fork/qdevice/status.ts
//
// FORK: the quorum of a cluster and its QDevice, as Proxmox reports them.
//
// A QDevice (corosync-qdevice talking to a QNetd host) votes in the cluster
// without being a node, so /cluster/status never lists it. PVE exposes it at
// GET /cluster/config/qdevice: the daemon's `status verbose` lines, read from
// its socket on the node that answers the request, reduced to a whitelist
// (Model, QNetd host, Algorithm, Tie-breaker, State, Last poll call). An empty
// object means no QDevice daemon on that node. PVE does not report the
// QDevice's votes.

import { pveFetch, PveApplicationError } from "@/lib/proxmox/client"

/** `up`: corosync's "Connected". `connecting`: "Connecting". `down`: anything else, it does not vote. */
export type QDeviceState = "up" | "connecting" | "down"

export type QDevice = {
  state: QDeviceState
  /** The QNetd host, without its port. */
  host: string | null
  algorithm: string | null
  /** 1 for the fifty-fifty algorithm (corosync allows no other value); unknown otherwise. */
  votes: number | null
}

export type ClusterQuorum = {
  /** Null for a standalone node, which has no quorum. */
  quorate: boolean | null
  qdevice: QDevice | null
}

type PveConnection = Parameters<typeof pveFetch>[0]

const STATES: Record<string, QDeviceState> = { Connected: "up", Connecting: "connecting" }

/** The QDevice in PVE's answer, or null when there is none. */
export function parseQDevice(raw: unknown): QDevice | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const fields = raw as Record<string, unknown>
  if (Object.keys(fields).length === 0) return null

  const text = (key: string) => (typeof fields[key] === "string" ? (fields[key] as string).trim() : "")
  // corosync prints "<host>:<port>", the port always last (an IPv6 address is not bracketed).
  const host = text("QNetd host").replace(/:\d+$/, "")
  const algorithm = text("Algorithm")

  return {
    state: STATES[text("State")] ?? "down",
    host: host || null,
    algorithm: algorithm || null,
    votes: /fifty|ffsplit/i.test(algorithm) ? 1 : null,
  }
}

/**
 * Reads the quorum and the QDevice. Throws when PVE cannot be read, so the
 * caller answers an error and the page keeps its last answer instead of
 * dropping the row on a transient failure.
 */
export async function readClusterQuorum(conn: PveConnection): Promise<ClusterQuorum> {
  const status = await pveFetch<any[]>(conn, "/cluster/status")
  const cluster = Array.isArray(status) ? status.find(entry => entry?.type === "cluster") : undefined
  if (!cluster) return { quorate: null, qdevice: null }

  const quorate = cluster.quorate == null ? null : Number(cluster.quorate) === 1

  let qdevice: QDevice | null
  try {
    qdevice = parseQDevice(await pveFetch<unknown>(conn, "/cluster/config/qdevice"))
  } catch (e) {
    if (!(e instanceof PveApplicationError)) throw e
    if (e.statusCode === 500) {
      // The daemon's socket is there but does not answer (a crashed
      // corosync-qdevice leaves it behind): configured, and not voting.
      qdevice = { state: "down", host: null, algorithm: null, votes: null }
    } else if ([401, 403, 404, 501].includes(e.statusCode)) {
      // No Sys.Audit on / for this token, or a PVE without the endpoint.
      qdevice = null
    } else {
      throw e
    }
  }

  return { quorate, qdevice }
}
