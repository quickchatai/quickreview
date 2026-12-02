// The memory bridge's fixed addresses, in ONE place for both sides of it:
// the companion container (src/tui/companion.ts, `MEMORY`) and the host's
// forward (scripts/companion-memory-forward.mjs, `DEFAULTS`). They must agree
// on network, subnet, gateway and port or the companion talks to nothing, so
// neither side spells them: plain JS so the standalone script can import it.
export const MEMORY_BRIDGE = {
  /** User-defined docker bridge shared by the forward and the companion. */
  network: "qcr-memory",
  subnet: "198.51.100.0/24",
  gateway: "198.51.100.1",
  /** The port OpenViking listens on in the VM container ([openviking] port). */
  port: 1933,
};
