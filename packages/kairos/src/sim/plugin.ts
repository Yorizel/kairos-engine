// kairos/sim/plugin — Plugin.make + atomic PluginRegistry.

import type { ComponentDef } from "./columns.ts";
import type { SystemDef, World } from "./world.ts";

export interface Plugin {
  readonly id: string;
  readonly version: string;
  readonly components: ReadonlyArray<ComponentDef>;
  readonly systems: ReadonlyArray<SystemDef>;
}

export interface PluginRegistry {
  readonly size: number;
  register(plugin: Plugin): void;
  apply(world: World): void;
  has(id: string): boolean;
}

export const Plugin = {
  make(spec: {
    readonly id: string;
    readonly version: string;
    readonly components: ReadonlyArray<ComponentDef>;
    readonly systems: ReadonlyArray<SystemDef>;
  }): Plugin {
    if (spec.id.trim().length === 0 || spec.id !== spec.id.trim()) {
      throw new RangeError(`Invalid plugin id: "${spec.id}"`);
    }
    if (spec.version.trim().length === 0 || spec.version !== spec.version.trim()) {
      throw new RangeError(`Invalid plugin version: "${spec.version}"`);
    }
    return spec;
  },
};

export function makePluginRegistry(): PluginRegistry {
  const plugins = new Map<string, Plugin>();
  return {
    get size(): number {
      return plugins.size;
    },
    register(plugin: Plugin): void {
      if (plugins.has(plugin.id)) {
        throw new RangeError(`Duplicate plugin id "${plugin.id}"`);
      }
      plugins.set(plugin.id, plugin);
    },
    apply(world: World): void {
      const ids = Array.from(plugins.keys()).sort();
      const pendingComponents = new Set<string>();
      const pendingSystems = new Set<string>();

      // Pre-validate atomically before mutating World
      for (const id of ids) {
        const plugin = plugins.get(id);
        if (plugin === undefined) {
          continue;
        }
        for (const component of plugin.components) {
          if (world.hasComponent(component.name) || pendingComponents.has(component.name)) {
            throw new RangeError(`Duplicate component "${component.name}" in plugin "${plugin.id}"`);
          }
          pendingComponents.add(component.name);
        }
        for (const system of plugin.systems) {
          if (world.hasSystem(system.id) || pendingSystems.has(system.id)) {
            throw new RangeError(`Duplicate system "${system.id}" in plugin "${plugin.id}"`);
          }
          pendingSystems.add(system.id);
        }
      }

      for (const id of ids) {
        const plugin = plugins.get(id);
        if (plugin === undefined) {
          continue;
        }
        for (const component of plugin.components) {
          world.addComponent(component);
        }
        for (const system of plugin.systems) {
          world.addSystem(system);
        }
      }
    },
    has(id: string): boolean {
      return plugins.has(id);
    },
  };
}
