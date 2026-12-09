// src/fork/qdevice/useClusterQuorum.ts
//
// FORK: the quorum and QDevice of a cluster, polled. One SWR key per cluster,
// so the tree row, the cluster icon, the Cluster tab and the Summary tab share
// one request. A failed read keeps the last answer (SWR keeps `data` on error).

import { useRefreshInterval } from '@/hooks/useRefreshInterval'
import { useSWRFetch } from '@/hooks/useSWRFetch'

import type { ClusterQuorum, QDevice, QDeviceState } from './status'

const STATES: QDeviceState[] = ['up', 'connecting', 'down']

export const quorumUrl = (connId: string) => `/api/v1/fork/clusters/${encodeURIComponent(connId)}/quorum`

function readQDevice(raw: any): QDevice | null {
  if (!raw || typeof raw !== 'object' || !STATES.includes(raw.state)) return null
  return {
    state: raw.state,
    host: typeof raw.host === 'string' ? raw.host : null,
    algorithm: typeof raw.algorithm === 'string' ? raw.algorithm : null,
    votes: typeof raw.votes === 'number' ? raw.votes : null,
  }
}

/**
 * The answer of the route, or undefined when it is not one: demo mode answers
 * `{ data: [] }` for a route it has no mock of.
 */
export function readQuorumAnswer(json: any): ClusterQuorum | undefined {
  const data = json?.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined
  return {
    quorate: typeof data.quorate === 'boolean' ? data.quorate : null,
    qdevice: readQDevice(data.qdevice),
  }
}

export function useClusterQuorum(connId: string | null | undefined): ClusterQuorum | undefined {
  const refreshInterval = useRefreshInterval(30_000)
  const { data } = useSWRFetch(connId ? quorumUrl(connId) : null, {
    refreshInterval,
    revalidateOnFocus: false,
    shouldRetryOnError: false,
  })
  return readQuorumAnswer(data)
}
