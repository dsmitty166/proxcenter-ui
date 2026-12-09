import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, renderHook } from '@testing-library/react'
import { SimpleTreeView } from '@mui/x-tree-view'

import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import frMessages from '@/messages/fr.json'

import type { ClusterQuorum, QDevice } from './status'

const h = vi.hoisted(() => ({ quorum: undefined as ClusterQuorum | undefined, asked: [] as Array<string | null | undefined> }))

vi.mock('./useClusterQuorum', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useClusterQuorum: (connId: string | null | undefined) => {
    h.asked.push(connId)
    return h.quorum
  },
}))

import { readQuorumAnswer } from './useClusterQuorum'
import { CLUSTER_CONFIG_TAB, qdeviceSelection, useOpenRequestedClusterTab } from './clusterTab'
import { ClusterIconWithQDevice, QDeviceNodeRow, QDeviceTreeItem, QuorateLabel } from './ui'

const GREEN = 'rgb(76, 175, 80)'
const AMBER = 'rgb(255, 152, 0)'
const RED = 'rgb(244, 67, 54)'

const qdevice = (over: Partial<QDevice> = {}): QDevice => ({ state: 'up', host: '10.0.0.5', algorithm: 'Fifty-Fifty split', votes: 1, ...over })
const withQDevice = (over: Partial<QDevice> = {}, quorate = true): ClusterQuorum => ({ quorate, qdevice: qdevice(over) })

const inTree = (ui: React.ReactElement) => renderWithProviders(<SimpleTreeView>{ui}</SimpleTreeView>)

beforeEach(() => {
  h.quorum = undefined
  h.asked = []
})

afterEach(cleanup)

describe('QDevice row of the inventory tree', () => {
  it('is absent while the cluster has no QDevice, or before the first answer', () => {
    h.quorum = { quorate: true, qdevice: null }
    const { container, rerender } = inTree(<QDeviceTreeItem connId="c1" />)
    expect(container.querySelector('[role="treeitem"]')).toBeNull()
    h.quorum = undefined
    rerender(<SimpleTreeView><QDeviceTreeItem connId="c1" /></SimpleTreeView>)
    expect(container.querySelector('[role="treeitem"]')).toBeNull()
  })

  it('names the QDevice and its host, under its own item id', () => {
    h.quorum = withQDevice()
    const { container } = inTree(<QDeviceTreeItem connId="c1" />)
    expect(screen.getByText('QDevice')).toBeInTheDocument()
    expect(screen.getByText('10.0.0.5')).toBeInTheDocument()
    expect(container.querySelector('[role="treeitem"]')?.id).toContain('qdevice:c1')
    expect(h.asked).toContain('c1')
  })

  it.each([
    ['up', GREEN],
    ['connecting', AMBER],
    ['down', RED],
  ] as const)('shows a %s QDevice with its colour', (state, colour) => {
    h.quorum = withQDevice({ state })
    inTree(<QDeviceTreeItem connId="c1" />)
    expect(screen.getByTestId('qdevice-dot')).toHaveStyle({ backgroundColor: colour })
  })
})

describe('cluster icon', () => {
  const nodes = [{ status: 'online' }, { status: 'online' }]
  const dot = (container: HTMLElement) => container.querySelector('i.ri-server-fill')?.nextElementSibling as HTMLElement

  it('stays green with a connected QDevice or none', () => {
    h.quorum = withQDevice()
    const { container, rerender } = renderWithProviders(<ClusterIconWithQDevice connId="c1" nodes={nodes} />)
    expect(dot(container)).toHaveStyle({ backgroundColor: GREEN })
    h.quorum = { quorate: true, qdevice: null }
    rerender(<ClusterIconWithQDevice connId="c1" nodes={nodes} />)
    expect(dot(container)).toHaveStyle({ backgroundColor: GREEN })
  })

  it.each(['connecting', 'down'] as const)('turns amber when the QDevice is %s, though every node is up', (state) => {
    h.quorum = withQDevice({ state })
    const { container } = renderWithProviders(<ClusterIconWithQDevice connId="c1" nodes={nodes} />)
    expect(dot(container)).toHaveStyle({ backgroundColor: AMBER })
  })
})

describe('QDevice row of the Cluster tab', () => {
  it('is absent without a QDevice', () => {
    h.quorum = { quorate: true, qdevice: null }
    const { container } = renderWithProviders(<QDeviceNodeRow connId="c1" />)
    expect(container).toBeEmptyDOMElement()
  })

  it('fills the node columns: name, no node ID, status, votes, address, no corosync link', () => {
    h.quorum = withQDevice()
    const { container } = renderWithProviders(<QDeviceNodeRow connId="c1" />)
    const cells = Array.from(container.firstElementChild!.children).map(c => c.textContent)
    expect(cells).toEqual(['QDevice', '—', 'UP', '1', '10.0.0.5', '—'])
  })

  it.each([
    ['connecting', 'CONNECTING'],
    ['down', 'DOWN'],
  ] as const)('labels a %s QDevice %s', (state, label) => {
    h.quorum = withQDevice({ state })
    renderWithProviders(<QDeviceNodeRow connId="c1" />)
    expect(screen.getByText(label)).toBeInTheDocument()
  })

  it('shows a dash for votes and address it does not know', () => {
    h.quorum = withQDevice({ votes: null, host: null })
    const { container } = renderWithProviders(<QDeviceNodeRow connId="c1" />)
    const cells = Array.from(container.firstElementChild!.children).map(c => c.textContent)
    expect(cells.slice(3, 5)).toEqual(['—', '—'])
  })
})

describe('quorum on the Summary tab', () => {
  it('says yes only when Proxmox says so', () => {
    h.quorum = withQDevice({}, true)
    renderWithProviders(<QuorateLabel connId="c1" />)
    expect(screen.getByText('Quorate: Yes')).toBeInTheDocument()
  })

  it('says no when the cluster lost its quorum', () => {
    h.quorum = withQDevice({ state: 'down' }, false)
    renderWithProviders(<QuorateLabel connId="c1" />)
    expect(screen.getByText('Quorate: No')).toBeInTheDocument()
  })

  it('says no in the reader\'s language', () => {
    h.quorum = withQDevice({}, false)
    renderWithProviders(<QuorateLabel connId="c1" />, { locale: 'fr', messages: frMessages as Record<string, unknown> })
    expect(screen.getByText('Quorum : Non')).toBeInTheDocument()
  })

  it('says nothing while the quorum is unknown', () => {
    const { container, rerender } = renderWithProviders(<QuorateLabel connId="c1" />)
    expect(container).toBeEmptyDOMElement()
    h.quorum = { quorate: null, qdevice: null }
    rerender(<QuorateLabel connId="c1" />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('opening the Cluster tab from the QDevice row', () => {
  it('selects the cluster of the QDevice', () => {
    expect(qdeviceSelection('c2')).toEqual({ type: 'cluster', id: 'c2' })
  })

  it('opens the Cluster tab once that cluster is selected, and only then', () => {
    const setTab = vi.fn()
    const { rerender } = renderHook(({ selection }) => useOpenRequestedClusterTab(selection, setTab), {
      initialProps: { selection: { type: 'cluster', id: 'c1' } as any },
    })
    expect(setTab).not.toHaveBeenCalled()

    const selection = qdeviceSelection('c2')
    rerender({ selection: { type: 'cluster', id: 'c1' } })
    expect(setTab).not.toHaveBeenCalled()

    rerender({ selection })
    expect(setTab).toHaveBeenCalledExactlyOnceWith(CLUSTER_CONFIG_TAB)

    // Consumed: selecting the cluster again later opens its default tab.
    rerender({ selection: { type: 'cluster', id: 'c2' } })
    expect(setTab).toHaveBeenCalledTimes(1)
  })

  it('opens the tab when the cluster was already selected', () => {
    const setTab = vi.fn()
    const { rerender } = renderHook(({ selection }) => useOpenRequestedClusterTab(selection, setTab), {
      initialProps: { selection: { type: 'cluster', id: 'c3' } as any },
    })
    rerender({ selection: qdeviceSelection('c3') })
    expect(setTab).toHaveBeenCalledExactlyOnceWith(CLUSTER_CONFIG_TAB)
  })
})

describe('reading the route answer', () => {
  it('keeps a well-formed answer', () => {
    const data = withQDevice()
    expect(readQuorumAnswer({ data })).toEqual(data)
    expect(readQuorumAnswer({ data: { quorate: false, qdevice: null } })).toEqual({ quorate: false, qdevice: null })
  })

  it.each([
    ['demo mode\'s fallback for an unknown route', { data: [] }],
    ['nothing', null],
    ['an error body', { error: 'boom' }],
  ])('reads %s as unknown', (_label, json) => {
    expect(readQuorumAnswer(json)).toBeUndefined()
  })

  it('drops a QDevice of unknown shape rather than drawing it', () => {
    expect(readQuorumAnswer({ data: { quorate: true, qdevice: { state: 'sideways' } } })).toEqual({ quorate: true, qdevice: null })
  })
})
