'use client'

// src/fork/qdevice/ui.tsx
//
// FORK: the QDevice where the inventory shows a cluster's members, mounted by
// one-line hooks in upstream files (see FORK.md):
// - QDeviceTreeItem: its row under the cluster in the tree;
// - ClusterIconWithQDevice: the cluster's dot turns amber when it does not vote;
// - QDeviceNodeRow: its row in the Cluster tab's node table;
// - QuorateLabel: the Summary tab's quorum, which upstream hard-codes to "Yes".
// Status only: the QDevice never joins a list of nodes, where it would be
// counted, averaged and offered as a migration target.

import { Box, Chip, Tooltip, Typography } from '@mui/material'
import { TreeItem } from '@mui/x-tree-view'
import { useLocale, useTranslations } from 'next-intl'

import { ClusterIcon } from '@/app/(dashboard)/infrastructure/inventory/components/TreeIcons'

import type { QDevice, QDeviceState } from './status'
import { useClusterQuorum } from './useClusterQuorum'

export { qdeviceSelection, useOpenRequestedClusterTab } from './clusterTab'

// The node dot colours of TreeIcons.tsx.
const DOT: Record<QDeviceState, string> = { up: '#4caf50', connecting: '#ff9800', down: '#f44336' }
const STATE_TEXT: Record<QDeviceState, string> = { up: 'Connected', connecting: 'Connecting', down: 'Disconnected' }
// Same wording as the node chips of the Cluster tab, which upstream does not translate.
const CHIP: Record<QDeviceState, { color: 'success' | 'warning' | 'error'; label: string }> = {
  up: { color: 'success', label: 'UP' },
  connecting: { color: 'warning', label: 'CONNECTING' },
  down: { color: 'error', label: 'DOWN' },
}

// Upstream has "Quorate: Yes" (inventory.quorateYes) and no "No".
const QUORATE_NO: Record<string, string> = {
  en: 'Quorate: No',
  fr: 'Quorum : Non',
  de: 'Quorum: Nein',
  es: 'Sin quorum',
  ko: '쿼럼: 상실',
  'zh-CN': '法定人数：否',
}

// The columns of the Cluster tab's node table (ClusterTabs.tsx).
const NODE_TABLE_COLUMNS = '2fr 0.5fr 0.9fr 0.5fr 1.3fr 1.5fr'

function describe(qdevice: QDevice) {
  return ['QDevice', STATE_TEXT[qdevice.state], qdevice.host, qdevice.algorithm].filter(Boolean).join(' · ')
}

export function QDeviceIcon({ state, size = 16 }: { state: QDeviceState; size?: number }) {
  const dotSize = Math.round(size * 0.5)

  return (
    <Box component="span" sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: size, height: size, flexShrink: 0 }}>
      <i className="ri-scales-3-line" style={{ fontSize: size, lineHeight: 1, opacity: state === 'down' ? 0.4 : 0.8 }} />
      <Box
        component="span"
        data-testid="qdevice-dot"
        style={{ backgroundColor: DOT[state] }}
        sx={{ position: 'absolute', bottom: -2, right: -2, width: dotSize, height: dotSize, borderRadius: '50%', border: '1.5px solid', borderColor: 'background.paper' }}
      />
    </Box>
  )
}

/** Its row under the cluster's nodes. The tree reads `qdevice:<connId>` as that cluster (see clusterTab.ts). */
export function QDeviceTreeItem({ connId }: { connId: string }) {
  const qdevice = useClusterQuorum(connId)?.qdevice
  if (!qdevice) return null

  return (
    <TreeItem
      itemId={`qdevice:${connId}`}
      label={
        <Tooltip title={describe(qdevice)} enterDelay={1000} enterNextDelay={1000} placement="right">
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
            <QDeviceIcon state={qdevice.state} />
            <span style={{ fontSize: 13 }}>QDevice</span>
            {qdevice.host && <span style={{ opacity: 0.5, fontSize: 11 }}>{qdevice.host}</span>}
          </Box>
        </Tooltip>
      }
    />
  )
}

/** The cluster's icon, amber when its QDevice does not vote even though every node is up. */
export function ClusterIconWithQDevice({ connId, nodes, size }: { connId: string; nodes: { status?: string }[]; size?: number }) {
  const qdevice = useClusterQuorum(connId)?.qdevice
  const members = qdevice && qdevice.state !== 'up' ? [...nodes, { status: 'offline' }] : nodes

  return <ClusterIcon nodes={members} size={size} />
}

/** Its row at the end of the Cluster tab's node table, in the table's columns. */
export function QDeviceNodeRow({ connId }: { connId: string }) {
  const qdevice = useClusterQuorum(connId)?.qdevice
  if (!qdevice) return null
  const chip = CHIP[qdevice.state]

  return (
    <Box
      title={describe(qdevice)}
      sx={{
        display: 'grid',
        gridTemplateColumns: NODE_TABLE_COLUMNS,
        gap: 2,
        px: 2,
        py: 1.5,
        borderBottom: '1px solid',
        borderColor: 'divider',
        '&:last-child': { borderBottom: 'none' },
        '&:hover': { bgcolor: 'action.hover' },
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <QDeviceIcon state={qdevice.state} />
        <Typography variant="body2" component="div">QDevice</Typography>
      </Box>
      <Typography variant="body2">—</Typography>
      <Typography variant="body2" component="div" sx={{ display: 'flex', alignItems: 'center' }}>
        <Chip size="small" color={chip.color} label={chip.label} sx={{ height: 20, fontSize: '0.7rem' }} />
      </Typography>
      <Typography variant="body2">{qdevice.votes ?? '—'}</Typography>
      <Typography variant="body2" sx={{ fontFamily: 'monospace', fontSize: 12 }}>{qdevice.host || '—'}</Typography>
      <Box sx={{ fontFamily: 'monospace', fontSize: 12, lineHeight: 1.6 }}>—</Box>
    </Box>
  )
}

/** The Summary tab's quorum, as Proxmox reports it. Nothing until it is known. */
export function QuorateLabel({ connId }: { connId: string }) {
  const t = useTranslations()
  const locale = useLocale()
  const quorate = useClusterQuorum(connId)?.quorate

  if (quorate == null) return null
  if (quorate) return <>{t('inventory.quorateYes')}</>

  return (
    <Box component="span" sx={{ color: 'error.main', fontWeight: 700 }}>
      {QUORATE_NO[locale] ?? QUORATE_NO.en}
    </Box>
  )
}
