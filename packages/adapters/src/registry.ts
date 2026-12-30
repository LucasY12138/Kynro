import type { ProviderId } from "@kynro/protocol";
import { AgyAdapter } from "./agy.js";
import { ClaudeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";
import type { AgentAdapter, ProbeResult } from "./types.js";

export class AdapterRegistry {
  private readonly adapters = new Map<ProviderId, AgentAdapter>();

  private readonly factories = new Map<ProviderId, (cwd: string) => AgentAdapter>();

  register(adapter: AgentAdapter, factory?: (cwd: string) => AgentAdapter): void {
    if (factory) this.factories.set(adapter.provider, factory);
    else this.factories.delete(adapter.provider);
    this.adapters.set(adapter.provider, adapter);
  }

  createInstance(provider: ProviderId, cwd: string): AgentAdapter {
    const instance = this.factories.get(provider)?.(cwd) ?? this.get(provider)?.createInstance?.();
    if (!instance || instance === this.get(provider) || instance.provider !== provider) {
      throw new Error(`Independent agent instance unavailable for ${provider}`);
    }
    return instance;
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
  registry.register(new CodexAdapter({ cwd }), (dir) => new CodexAdapter({ cwd: dir }));
  registry.register(new AgyAdapter({ cwd }), (dir) => new AgyAdapter({ cwd: dir }));
  registry.register(new ClaudeAdapter({ cwd }), (dir) => new ClaudeAdapter({ cwd: dir }));
  return registry;
}
