/**
 * The Auto-balance card of the cluster HA tab and its guest picker, against
 * the fork's routes served by MSW.
 */
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen, waitFor, fireEvent, within } from '@/__tests__/setup/renderWithProviders'
import { server, http, HttpResponse } from '@/__tests__/setup/msw-server'

import type { AutoBalanceStatus, BalanceGuest } from './types'

const h = vi.hoisted(() => ({
  allowed: true,
  toast: { showToast: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}))

vi.mock('@/contexts/ToastContext', () => ({ useToast: () => h.toast }))
vi.mock('@/contexts/RBACContext', () => ({
  useRBAC: () => ({ hasPermission: () => h.allowed, hasPermissionOn: () => h.allowed }),
}))

import AutoBalanceCard from './AutoBalanceCard'

const BASE = '*/api/v1/fork/auto-balance/conn-1'

const guest = (over: Partial<BalanceGuest>): BalanceGuest =>
  ({ sid: 'vm:100', vmid: 100, name: 'web-01', type: 'qemu', node: 'a', ticked: false, blocked: null, ...over })

const GUESTS: BalanceGuest[] = [
  guest({ sid: 'vm:100', vmid: 100, name: 'web-01', ticked: true }),
  guest({ sid: 'vm:101', vmid: 101, name: 'db-01' }),
  guest({ sid: 'ct:200', vmid: 200, name: 'proxy-ct', type: 'lxc' }),
  guest({ sid: 'vm:102', vmid: 102, name: 'old-win', blocked: 'powered off' }),
]

const status = (over: Partial<AutoBalanceStatus> = {}): AutoBalanceStatus => ({
  supported: true,
  enabled: true,
  threshold: 20,
  imbalance: 24,
  qdevice: 'connected',
  twoNodes: true,
  nodes: [{ name: 'node-a', online: true, cpu: 31, ram: 72 }, { name: 'node-b', online: true, cpu: 18, ram: 41 }],
  guests: GUESTS,
  ...over,
})

let puts: unknown[] = []
let posts: unknown[] = []

function serve(s: AutoBalanceStatus, opts: { put?: () => Response; post?: (body: any) => Response } = {}) {
  server.use(
    http.get(BASE, () => HttpResponse.json({ data: s })),
    http.put(BASE, async ({ request }) => {
      const body = await request.json()
      puts.push(body)
      return opts.put ? opts.put() : HttpResponse.json({ data: { ...s, ...(body as object) } })
    }),
    http.get(`${BASE}/guests`, () => HttpResponse.json({ data: s.guests })),
    http.post(`${BASE}/guests`, async ({ request }) => {
      const body: any = await request.json()
      posts.push(body)
      return opts.post ? opts.post(body) : HttpResponse.json({ data: [...body.add, ...body.remove].map((sid: string) => ({ sid, ok: true })) })
    }),
  )
}

const onChanged = vi.fn()
const renderCard = () => renderWithProviders(<AutoBalanceCard connId="conn-1" onChanged={onChanged} />)
const loaded = () => screen.findByText('Auto-balance')

async function openPicker() {
  renderCard()
  await loaded()
  fireEvent.click(screen.getByRole('button', { name: 'Choose guests' }))
  return screen.findByRole('dialog', { name: 'Choose guests' })
}

beforeEach(() => {
  vi.clearAllMocks()
  h.allowed = true
  puts = []
  posts = []
})

afterEach(() => cleanup())

describe('AutoBalanceCard', () => {
  it('renders nothing on a Proxmox without the balancer', async () => {
    let served = false
    server.use(http.get(BASE, () => { served = true; return HttpResponse.json({ data: status({ supported: false }) }) }))
    const { container } = renderCard()
    await waitFor(() => expect(served).toBe(true))
    await new Promise(r => setTimeout(r, 20))
    expect(container).toBeEmptyDOMElement()
  })

  it('says so when the status cannot be read', async () => {
    server.use(http.get(BASE, () => HttpResponse.json({ error: 'boom' }, { status: 502 })))
    renderCard()
    expect(await screen.findByText('Auto-balance: could not read this cluster.')).toBeInTheDocument()
  })

  it('shows the imbalance, both nodes and what each guest is', async () => {
    serve(status())
    renderCard()
    expect(await screen.findByText('Imbalance 24%, moves guests above 20%')).toBeInTheDocument()
    expect(screen.getByText('node-a')).toBeInTheDocument()
    expect(screen.getByText('node-b')).toBeInTheDocument()
    expect(screen.getByText('72%')).toBeInTheDocument()
    const row = (name: string) => screen.getByText(name).closest('[data-guest]') as HTMLElement
    expect(within(row('web-01')).getByText('balanced')).toBeInTheDocument()
    expect(within(row('db-01')).getByText('not selected')).toBeInTheDocument()
    expect(within(row('proxy-ct')).getByText('container, restarts when moved')).toBeInTheDocument()
    expect(within(row('old-win')).getByText('powered off')).toBeInTheDocument()
    expect(screen.getByText('Qdevice: connected')).toBeInTheDocument()
  })

  it('switches on with Medium when no threshold is set', async () => {
    serve(status({ enabled: false, threshold: null, imbalance: null }))
    renderCard()
    expect(await screen.findByText('Imbalance –')).toBeInTheDocument()
    expect(screen.getByText('Off: guests stay in HA but are not balanced.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('switch', { name: 'Auto-balance' }))
    await waitFor(() => expect(puts).toEqual([{ enabled: true, threshold: 20 }]))
  })

  it('keeps a threshold set elsewhere', async () => {
    serve(status({ enabled: false, threshold: 15, imbalance: null }))
    renderCard()
    expect(await screen.findByText('Custom (15%)')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('switch', { name: 'Auto-balance' }))
    await waitFor(() => expect(puts).toEqual([{ enabled: true, threshold: 15 }]))
  })

  it('changes the sensitivity, and switches off', async () => {
    serve(status())
    renderCard()
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: 'High' }))
    await waitFor(() => expect(puts).toEqual([{ enabled: true, threshold: 10 }]))
    fireEvent.click(screen.getByRole('switch', { name: 'Auto-balance' }))
    await waitFor(() => expect(puts).toEqual([{ enabled: true, threshold: 10 }, { enabled: false }]))
  })

  it('shows a refusal and leaves the switch off', async () => {
    serve(status({ enabled: false, imbalance: null }), { put: () => HttpResponse.json({ error: 'Permission check failed (/, Sys.Modify)' }, { status: 502 }) })
    renderCard()
    await loaded()
    fireEvent.click(screen.getByRole('switch', { name: 'Auto-balance' }))
    await waitFor(() => expect(h.toast.error).toHaveBeenCalledWith('Permission check failed (/, Sys.Modify)'))
    expect(screen.getByRole('switch', { name: 'Auto-balance' })).not.toBeChecked()
  })

  it('shows an offline node, and the other node still', async () => {
    serve(status({ nodes: [{ name: 'node-a', online: true, cpu: 31, ram: 72 }, { name: 'node-b', online: false, cpu: null, ram: null }] }))
    renderCard()
    expect(await screen.findByText('offline')).toBeInTheDocument()
    expect(screen.getByText('31%')).toBeInTheDocument()
  })

  it('warns when the qdevice of a two-node cluster is not connected', async () => {
    serve(status({ qdevice: 'disconnected' }))
    renderCard()
    const warning = await screen.findByText('Qdevice: not connected')
    // The default MUI theme's error.main, as the test provider renders it.
    expect(getComputedStyle(warning).color).toBe('rgb(211, 47, 47)')
  })

  it('names what the sensitivity buttons set', async () => {
    serve(status())
    renderCard()
    expect(await screen.findByText('Sensitivity')).toBeInTheDocument()
  })

  it('is read-only without the permissions', async () => {
    h.allowed = false
    serve(status())
    renderCard()
    await loaded()
    expect(screen.getByRole('switch', { name: 'Auto-balance' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Choose guests' })).toBeDisabled()
  })
})

describe('the guest picker', () => {
  it('says what a tick means', async () => {
    serve(status())
    const dialog = await openPicker()
    expect(within(dialog).getByText('Ticked guests are in HA, and Proxmox may move them to balance the load.')).toBeInTheDocument()
  })

  it('lets a container be ticked, and says it restarts', async () => {
    serve(status())
    const dialog = await openPicker()
    const box = await within(dialog).findByRole('checkbox', { name: 'proxy-ct' })
    expect(box).not.toBeDisabled()
    expect(within(dialog).getByText('container, restarts when moved')).toBeInTheDocument()
  })

  it('refuses a powered-off guest and adds a ticked one', async () => {
    serve(status())
    const dialog = await openPicker()
    expect(await within(dialog).findByRole('checkbox', { name: 'old-win' })).toBeDisabled()
    expect(within(dialog).getByText('powered off')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'db-01' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(posts).toEqual([{ add: ['vm:101'], remove: [] }]))
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Choose guests' })).toBeNull())
  })

  it('asks before taking a guest out of HA', async () => {
    serve(status())
    const dialog = await openPicker()
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: 'web-01' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    const confirm = await screen.findByRole('dialog', { name: 'Remove from HA' })
    expect(within(confirm).getByText('Remove 1 guest from HA? It keeps running, but is no longer balanced, restarted elsewhere if its node fails, or returned after maintenance.')).toBeInTheDocument()
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Remove from HA' })).toBeNull())
    expect(posts).toEqual([])

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Remove from HA' })).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(posts).toEqual([{ add: [], remove: ['vm:100'] }]))
  })

  it('keeps the failures on screen when the HA tab reloads on change', async () => {
    // The real parent (ClusterTabs) swaps the whole HA tab for a spinner while
    // it reloads the HA list, which unmounts the card and its picker.
    function ReloadingParent() {
      const [reloading, setReloading] = useState(false)
      return reloading ? <p>Loading HA</p> : <AutoBalanceCard connId="conn-1" onChanged={() => setReloading(true)} />
    }
    serve(status(), { post: () => HttpResponse.json({ data: [{ sid: 'vm:101', ok: false, error: 'the qdevice is not connected' }] }) })
    renderWithProviders(<ReloadingParent />)
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: 'Choose guests' }))
    const dialog = await screen.findByRole('dialog', { name: 'Choose guests' })
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: 'db-01' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(await within(dialog).findByText('db-01: the qdevice is not connected')).toBeInTheDocument()
    expect(screen.queryByText('Loading HA')).toBeNull()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(await screen.findByText('Loading HA')).toBeInTheDocument()
  })

  it('lists what failed and stays open', async () => {
    serve(status(), { post: () => HttpResponse.json({ data: [{ sid: 'vm:101', ok: false, error: 'powered off' }] }) })
    const dialog = await openPicker()
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: 'db-01' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(await within(dialog).findByText('db-01: powered off')).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Choose guests' })).toBeInTheDocument()
  })
})
