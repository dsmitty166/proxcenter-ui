// src/fork/qdevice/clusterTab.ts
//
// FORK: the tree's QDevice row selects its cluster and opens the Cluster tab.
//
// The tree only hands a selection to the page; the tab lives in the details
// panel, which resets it to the Summary whenever the selection changes. So the
// row records which cluster asked, and the details panel opens the tab once
// that cluster is the selection, after its own reset (the hook is placed after
// the reset effect, and effects run in order).

import { useEffect } from 'react'

/** Index of the Cluster tab in ClusterTabs.tsx (`clusterTab === 11`). */
export const CLUSTER_CONFIG_TAB = 11

let requested: string | null = null

/** For the tree's `selectionFromItemId`: a `qdevice:<connId>` item selects its cluster. */
export function qdeviceSelection(connId: string) {
  requested = connId
  return { type: 'cluster' as const, id: connId }
}

/**
 * Opens the Cluster tab when the selection is the cluster whose QDevice row
 * was picked. Keyed on the selection object, not its id: picking the row of
 * the cluster already selected hands a new object with the same id.
 */
export function useOpenRequestedClusterTab(
  selection: { type: string; id: string } | null | undefined,
  setClusterTab: (tab: number) => void,
) {
  useEffect(() => {
    if (requested && selection?.type === 'cluster' && selection.id === requested) {
      requested = null
      setClusterTab(CLUSTER_CONFIG_TAB)
    }
  }, [selection, setClusterTab])
}
