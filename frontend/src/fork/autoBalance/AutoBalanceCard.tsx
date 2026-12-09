'use client'

// src/fork/autoBalance/AutoBalanceCard.tsx
//
// FORK: the Auto-balance card at the top of a cluster's HA tab (see FORK.md,
// Auto-balance). It switches Proxmox's own load balancer on or off, sets how
// sensitive it is, and opens the picker of the guests it may move.

import { useRef, useState } from 'react'

import { Alert, Box, Button, Card, CardContent, LinearProgress, Stack, Switch, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material'

import { useRBAC } from '@/contexts/RBACContext'
import { useToast } from '@/contexts/ToastContext'
import { useSWRFetch } from '@/hooks/useSWRFetch'

import GuestPickerDialog from './GuestPickerDialog'
import { PROXMOX_DEFAULT_THRESHOLD, type AutoBalanceStatus, type BalanceGuest, type BalanceNode, type QdeviceState } from './types'

const SENSITIVITY = [
  { label: 'Low', value: 30 },
  { label: 'Medium', value: 20 },
  { label: 'High', value: 10 },
] as const

/** Used when switching on a cluster that has no threshold of its own. */
const SWITCH_ON_THRESHOLD = 20

const QDEVICE_TEXT: Record<QdeviceState, string> = {
  connected: 'Qdevice: connected',
  disconnected: 'Qdevice: not connected',
  none: 'Qdevice: none',
  unknown: 'Qdevice: unknown',
}

const percent = (n: number) => `${Number(n.toFixed(1))}%`

export function guestText(g: BalanceGuest, enabled: boolean): string {
  if (g.ticked) return enabled ? 'balanced' : 'in HA, not balanced'
  if (g.blocked) return g.blocked
  return g.type === 'lxc' ? 'container, restarts when moved' : 'not selected'
}

function Meter({ label, value }: { label: string; value: number }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
      <Typography variant="caption" sx={{ opacity: 0.6, width: 28 }}>{label}</Typography>
      <LinearProgress variant="determinate" value={Math.min(100, value)} sx={{ flex: 1, height: 8, borderRadius: 1, minWidth: 60 }} />
      <Typography variant="caption" sx={{ width: 40, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{percent(value)}</Typography>
    </Box>
  )
}

function NodeRow({ node }: { node: BalanceNode }) {
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '120px 1fr 1fr' }, gap: { xs: 0.5, sm: 2 }, alignItems: 'center' }}>
      <Typography variant="body2" fontWeight={600} noWrap>{node.name}</Typography>
      {node.online && node.cpu !== null && node.ram !== null ? (
        <>
          <Meter label="CPU" value={node.cpu} />
          <Meter label="RAM" value={node.ram} />
        </>
      ) : (
        <Typography variant="body2" color="text.secondary">offline</Typography>
      )}
    </Box>
  )
}

export default function AutoBalanceCard({ connId, onChanged }: { connId: string; onChanged?: () => void }) {
  const toast = useToast()
  const { hasPermissionOn } = useRBAC()
  const canManage = !!connId && hasPermissionOn('connection.manage', 'connection', connId)
  const canPick = !!connId && hasPermissionOn('node.manage', 'connection', connId)

  const url = connId ? `/api/v1/fork/auto-balance/${encodeURIComponent(connId)}` : null
  const { data, error, mutate } = useSWRFetch<{ data: AutoBalanceStatus }>(url, { refreshInterval: 30_000, revalidateOnMount: true })
  const [saving, setSaving] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  // Something was saved in the picker: the parent is told once it closes. It
  // reloads the HA tab, which unmounts this card, and the picker with it.
  const savedInPicker = useRef(false)

  const status = data?.data

  if (!status) {
    return error ? <Alert severity="error">Auto-balance: could not read this cluster.</Alert> : null
  }
  if (!status.supported) return null

  const threshold = status.threshold ?? PROXMOX_DEFAULT_THRESHOLD
  const preset = SENSITIVITY.find(s => s.value === threshold)?.value ?? null

  const save = async (next: { enabled: boolean; threshold?: number }) => {
    if (!url) return
    setSaving(true)
    try {
      const res = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(next) })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) toast.error(json?.error || `HTTP ${res.status}`)
      else await mutate({ data: json.data }, { revalidate: false })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  const showQdevice = !(status.qdevice === 'none' && !status.twoNodes)
  const anyTicked = status.guests.some(g => g.ticked)

  return (
    <Card variant="outlined" sx={{ borderRadius: 2, overflow: 'hidden' }}>
      <CardContent sx={{ p: 2, '&:last-child': { pb: 2 } }}>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 2 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
            <i className="ri-scales-3-line" style={{ fontSize: 20, opacity: 0.7 }} />
            <Typography variant="subtitle2" fontWeight={700}>Auto-balance</Typography>
          </Box>
          <Switch
            checked={status.enabled}
            disabled={saving || !canManage}
            onChange={() => save(status.enabled ? { enabled: false } : { enabled: true, threshold: status.threshold ?? SWITCH_ON_THRESHOLD })}
            slotProps={{ input: { role: 'switch', 'aria-label': 'Auto-balance' } }}
          />
        </Box>

        <Stack spacing={1.25}>
          {status.nodes.map(n => <NodeRow key={n.name} node={n} />)}

          <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1, pt: 0.5 }}>
            <Typography variant="body2">
              {status.enabled
                ? `Imbalance ${status.imbalance === null ? '–' : percent(status.imbalance)}, moves guests above ${percent(threshold)}`
                : 'Imbalance –'}
            </Typography>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <Typography variant="caption" color="text.secondary">Sensitivity</Typography>
              {preset === null && <Typography variant="caption" color="text.secondary">{`Custom (${percent(threshold)})`}</Typography>}
              <ToggleButtonGroup
                size="small"
                exclusive
                value={preset}
                disabled={saving || !canManage || !status.enabled}
                onChange={(_e, value: number | null) => { if (value !== null && value !== preset) void save({ enabled: true, threshold: value }) }}
                aria-label="Sensitivity"
              >
                {SENSITIVITY.map(s => <ToggleButton key={s.value} value={s.value} sx={{ px: 1.25, py: 0.25 }}>{s.label}</ToggleButton>)}
              </ToggleButtonGroup>
            </Box>
          </Box>

          {showQdevice && (
            <Typography variant="body2" sx={{ color: status.qdevice === 'disconnected' ? 'error.main' : 'text.secondary' }}>
              {QDEVICE_TEXT[status.qdevice]}
            </Typography>
          )}

          {!status.enabled && anyTicked && (
            <Alert severity="info" sx={{ py: 0 }}>Off: guests stay in HA but are not balanced.</Alert>
          )}

          <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', pt: 1 }}>
            <Typography variant="subtitle2" fontWeight={700}>Guests</Typography>
            <Button size="small" variant="outlined" disabled={!canPick} onClick={() => setPickerOpen(true)}>Choose guests</Button>
          </Box>
          <Box sx={{ maxHeight: 240, overflowY: 'auto', border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
            {status.guests.length === 0 && <Typography variant="body2" color="text.secondary" sx={{ p: 1.5 }}>No guests</Typography>}
            {status.guests.map(g => (
              <Box key={g.sid} data-guest={g.sid} sx={{ display: 'grid', gridTemplateColumns: '20px minmax(0, 1fr) auto', gap: 1, alignItems: 'center', px: 1.5, py: 0.5, borderBottom: '1px solid', borderColor: 'divider', '&:last-child': { borderBottom: 'none' } }}>
                <Typography variant="body2" color={g.ticked ? 'success.main' : 'text.disabled'}>{g.ticked ? '✓' : '–'}</Typography>
                <Typography variant="body2" noWrap>{g.name || `${g.type === 'lxc' ? 'CT' : 'VM'} ${g.vmid}`}</Typography>
                <Typography variant="caption" color="text.secondary" noWrap>{guestText(g, status.enabled)}</Typography>
              </Box>
            ))}
          </Box>
        </Stack>
      </CardContent>

      {pickerOpen && url && (
        <GuestPickerDialog
          url={`${url}/guests`}
          onClose={() => {
            setPickerOpen(false)
            if (savedInPicker.current) {
              savedInPicker.current = false
              onChanged?.()
            }
          }}
          onSaved={() => { savedInPicker.current = true; void mutate() }}
        />
      )}
    </Card>
  )
}
