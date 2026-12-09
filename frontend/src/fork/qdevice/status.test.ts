import { describe, it, expect } from "vitest"

import { parseQDevice } from "./status"

// The object PVE returns for GET /cluster/config/qdevice: the whitelisted
// lines of `corosync-qdevice-tool -sv`, read from the daemon's socket on the
// node that answers.
const connected = {
  Model: "Net",
  "QNetd host": "10.0.0.5:5403",
  Algorithm: "Fifty-Fifty split",
  "Tie-breaker": "Node with lowest node ID",
  State: "Connected",
  "Last poll call": "2026-12-08T10:00:00 (cast vote)",
}

describe("parseQDevice", () => {
  it("reads a connected QDevice", () => {
    expect(parseQDevice(connected)).toEqual({ state: "up", host: "10.0.0.5", algorithm: "Fifty-Fifty split", votes: 1 })
  })

  it.each([
    ["Connecting", "connecting"],
    ["Connect failed", "down"],
    ["Disconnected", "down"],
  ])("maps the corosync state %s to %s", (State, state) => {
    expect(parseQDevice({ ...connected, State })?.state).toBe(state)
  })

  it("counts a QDevice without a state as down: it is configured, it is not voting", () => {
    const { State: _omitted, ...noState } = connected
    expect(parseQDevice(noState)?.state).toBe("down")
  })

  it("keeps the host and drops the port, IPv6 included", () => {
    expect(parseQDevice({ ...connected, "QNetd host": "fd00::5:5403" })?.host).toBe("fd00::5")
    expect(parseQDevice({ ...connected, "QNetd host": "qnetd.lan:5403" })?.host).toBe("qnetd.lan")
    expect(parseQDevice({ ...connected, "QNetd host": "" })?.host).toBeNull()
  })

  it("gives one vote for the fifty-fifty algorithm only: PVE does not report the votes", () => {
    expect(parseQDevice({ ...connected, Algorithm: "Last Man Standing" })?.votes).toBeNull()
    expect(parseQDevice({ ...connected, Algorithm: "2 Node LMS" })?.votes).toBeNull()
    const { Algorithm: _omitted, ...noAlgorithm } = connected
    expect(parseQDevice(noAlgorithm)).toMatchObject({ algorithm: null, votes: null })
  })

  it.each([
    ["an empty object (no QDevice daemon on that node)", {}],
    ["null", null],
    ["an array", []],
    ["a string", "Connected"],
  ])("reads %s as no QDevice", (_label, raw) => {
    expect(parseQDevice(raw)).toBeNull()
  })
})
