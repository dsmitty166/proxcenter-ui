'use client'

// src/fork/autoBalance/GuestPickerDialog.tsx
//
// FORK: which guests Proxmox's load balancer may move. A tick means "in HA
// and balanced". The server checks every guest again before adding it; this
// dialog only shows what it said and asks before taking guests out of HA.

import { useEffect, useState } from 'react'

import { Alert, Box, Button, Checkbox, CircularProgress, Dialog, DialogActions, DialogContent, DialogContentText, DialogTitle, Typography } from '@mui/material'

import type { BalanceGuest, GuestResult } from './types'

const label = (g: BalanceGuest) => g.name || `${g.type === 'lxc' ? 'CT' : 'VM'} ${g.vmid}`

function detail(g: BalanceGuest): string {
  if (!g.ticked && g.blocked) return g.blocked
  return g.type === 'lxc' ? 'container, restarts when moved' : g.node
}

export function removeQuestion(n: number): string {
  return n === 1
    ? 'Remove 1 guest from HA? It keeps running, but is no longer balanced, restarted elsewhere if its node fails, or returned after maintenance.'
    : `Remove ${n} guests from HA? They keep running, but are no longer balanced, restarted elsewhere if their node fails, or returned after maintenance.`
}

export default function GuestPickerDialog({ url, onClose, onSaved }: { url: string; onClose: () => void; onSaved: () => void }) {
  const [guests, setGuests] = useState<BalanceGuest[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [failures, setFailures] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)

  // Bumped to read the guests again (after a save that left failures).
  const [reloadTick, setReloadTick] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    // The state writes live in this function, not in the effect body (react-hooks/set-state-in-effect).
    const run = async () => {
      try {
        const res = await fetch(url, { cache: 'no-store', signal: controller.signal })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`)
        const list: BalanceGuest[] = Array.isArray(json.data) ? json.data : []
        if (controller.signal.aborted) return
        setLoadError(null)
        setGuests(list)
        setChecked(new Set(list.filter(g => g.ticked).map(g => g.sid)))
      } catch (e) {
        if (!controller.signal.aborted) setLoadError(e instanceof Error ? e.message : String(e))
      }
    }
    void run()
    return () => controller.abort()
  }, [url, reloadTick])

  const add = (guests || []).filter(g => !g.ticked && checked.has(g.sid)).map(g => g.sid)
  const remove = (guests || []).filter(g => g.ticked && !checked.has(g.sid)).map(g => g.sid)

  const toggle = (sid: string) => setChecked(prev => {
    const next = new Set(prev)
    if (next.has(sid)) next.delete(sid)
    else next.add(sid)
    return next
  })

  const submit = async () => {
    setConfirmRemove(false)
    setSaving(true)
    setFailures([])
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ add, remove }) })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        setFailures([json?.error || `HTTP ${res.status}`])
        return
      }
      const results: GuestResult[] = Array.isArray(json.data) ? json.data : []
      const names = new Map((guests || []).map(g => [g.sid, label(g)]))
      const failed = results.filter(r => !r.ok).map(r => `${names.get(r.sid) ?? r.sid}: ${r.error ?? 'failed'}`)
      onSaved()
      if (failed.length === 0) {
        onClose()
        return
      }
      setFailures(failed)
      setReloadTick(x => x + 1)
    } catch (e) {
      setFailures([e instanceof Error ? e.message : String(e)])
    } finally {
      setSaving(false)
    }
  }

  const save = () => {
    if (add.length === 0 && remove.length === 0) return onClose()
    if (remove.length > 0) return setConfirmRemove(true)
    void submit()
  }

  return (
    <>
      <Dialog open onClose={onClose} maxWidth="sm" fullWidth aria-labelledby="ab-picker-title">
        <DialogTitle id="ab-picker-title">Choose guests</DialogTitle>
        <DialogContent dividers>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>Ticked guests are in HA, and Proxmox may move them to balance the load.</Typography>
          {loadError && <Alert severity="error">{loadError}</Alert>}
          {!guests && !loadError && <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}><CircularProgress size={24} /></Box>}
          {failures.length > 0 && (
            <Alert severity="error" sx={{ mb: 1.5 }}>
              {failures.map(f => <Typography key={f} variant="body2">{f}</Typography>)}
            </Alert>
          )}
          {guests?.map(g => {
            const disabled = saving || (!g.ticked && !!g.blocked)
            return (
              <Box key={g.sid} sx={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', gap: 1, alignItems: 'center', opacity: disabled && !saving ? 0.6 : 1 }}>
                <Checkbox
                  size="small"
                  checked={checked.has(g.sid)}
                  disabled={disabled}
                  onChange={() => toggle(g.sid)}
                  slotProps={{ input: { 'aria-label': label(g) } }}
                />
                <Typography variant="body2" noWrap>{label(g)} <Typography component="span" variant="caption" color="text.secondary">{g.vmid}</Typography></Typography>
                <Typography variant="caption" color="text.secondary" noWrap>{detail(g)}</Typography>
              </Box>
            )
          })}
        </DialogContent>
        <DialogActions sx={{ px: 3, py: 1.5 }}>
          <Button color="inherit" onClick={onClose}>Close</Button>
          <Button variant="contained" disabled={!guests || saving} onClick={save} startIcon={saving ? <CircularProgress size={14} /> : undefined}>Save</Button>
        </DialogActions>
      </Dialog>

      <Dialog open={confirmRemove} onClose={() => setConfirmRemove(false)} maxWidth="xs" fullWidth aria-labelledby="ab-remove-title">
        <DialogTitle id="ab-remove-title">Remove from HA</DialogTitle>
        <DialogContent>
          <DialogContentText>{removeQuestion(remove.length)}</DialogContentText>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button color="inherit" onClick={() => setConfirmRemove(false)}>Cancel</Button>
          <Button variant="contained" color="warning" onClick={() => void submit()}>Remove</Button>
        </DialogActions>
      </Dialog>
    </>
  )
}
