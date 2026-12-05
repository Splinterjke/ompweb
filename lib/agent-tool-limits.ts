/**
 * Chain-depth cap of the cross-session agent tools (lib/agent-tools.ts).
 * Browser-safe: Settings reads the bounds too.
 *
 * A delivery from session A to session B makes B's depth A's depth + 1, so a
 * ping-pong (A→B→A→B…) stops at the cap instead of looping forever. A session
 * never touched by an agent tool has depth 0, and a message a person sends to
 * a session puts it back to 0 (#591): an exchange with a person in it is not a
 * runaway loop. The cap is the `agentToolChainDepth` web setting; 0 turns it
 * off, leaving the per-source rate cap as the only loop guard.
 */
export const DEFAULT_AGENT_TOOL_CHAIN_DEPTH = 5;
/** `agentToolChainDepth` value meaning "no chain-depth cap". */
export const UNLIMITED_AGENT_TOOL_CHAIN_DEPTH = 0;
export const MIN_AGENT_TOOL_CHAIN_DEPTH = UNLIMITED_AGENT_TOOL_CHAIN_DEPTH;
export const MAX_AGENT_TOOL_CHAIN_DEPTH = 1000;

/** `agentToolChainDepth` (web setting): a whole number of hops within the bounds above, 0 for no cap. */
export function isAgentToolChainDepth(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value)
    && value >= MIN_AGENT_TOOL_CHAIN_DEPTH && value <= MAX_AGENT_TOOL_CHAIN_DEPTH;
}
