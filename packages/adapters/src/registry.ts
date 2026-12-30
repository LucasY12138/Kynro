import type { ProviderId } from "@kynro/protocol";
import { AgyAdapter } from "./agy.js";
import { ClaudeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";
import type { AgentAdapter, ProbeResult } from "./types.js";

export class AdapterRegistry {
  private readonly adapters = new Map<ProviderId, AgentAdapter>();

  register(adapter: AgentAdapter): void {
    this.adapters.set(adapter.provider, adapter);
  }

  get(provider: ProviderId): AgentAdapter | undefined {
    return this.adapters.get(provider);
  }

  listProviders(): ProviderId[] {
    return [...this.adapters.keys()];
  }

  async probeAll(): Promise<ProbeResult[]> {
    const entries = [...this.adapters.values()];
    return Promise.all(entries.map((a) => a.probe()));
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.adapters.values()].map((a) => a.close()));
  }
}

export function createDefaultRegistry(cwd = process.cwd()): AdapterRegistry {
  const registry = new AdapterRegistry();
  registry.register(new CodexAdapter({ cwd }));
  registry.register(new AgyAdapter({ cwd }));
  registry.register(new ClaudeAdapter({ cwd }));
  return registry;
}
