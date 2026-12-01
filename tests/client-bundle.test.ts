import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

describe('DSH Client Bundle (dist/client.js)', () => {
  it('loads via window.__ModuleLoader__ and registers douyin-agent settings section', () => {
    const bundlePath = path.resolve(process.cwd(), 'dist', 'client.js');
    assert.ok(fs.existsSync(bundlePath), 'dist/client.js must exist');
    const code = fs.readFileSync(bundlePath, 'utf8');

    let loaded: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> } | null = null;
    vm.runInNewContext(
      code,
      {
        window: {
          __ModuleLoader__: {
            load(def: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
              loaded = def;
            },
          },
        },
        globalThis: {},
        console,
      },
      { filename: 'dist/client.js' },
    );

    assert.ok(loaded);
    const def = loaded as { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> };
    assert.equal(def.id, 'dsh-plugin-douyin');

    const mod = def.factory((id) => {
      if (id === 'react') {
        return {
          createElement: (...args: unknown[]) => ({ args }),
          useState: (init: unknown) => [typeof init === 'function' ? (init as () => unknown)() : init, () => {}],
          useEffect: () => {},
          useRef: (init: unknown) => ({ current: init }),
        };
      }
      if (id === '@deepseek-ai/dsh-client-ui-primitives') {
        return { Button: 'button', Input: 'input' };
      }
      throw new Error(`Unexpected require: ${id}`);
    });

    assert.equal(mod.name, 'douyin-agent-settings');
    assert.deepEqual(Array.from(mod.inject as string[]), ['slots', 'connection']);

    const slots: Array<{ meta: Record<string, unknown> }> = [];
    (mod.apply as (ctx: unknown) => void)({
      connection: { rpc: { call: async () => ({ ok: true }) } },
      slots: {
        inject(_slot: string, fn: () => void) {
          fn();
        },
        register(meta: Record<string, unknown>) {
          slots.push({ meta });
          return () => {};
        },
      },
    });
    assert.equal(slots.length, 1);
    assert.equal(slots[0]?.meta.id, 'douyin-agent');
    assert.equal((slots[0]?.meta.label as () => string)(), '抖音助手');
  });
});
