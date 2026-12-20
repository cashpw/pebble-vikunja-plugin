const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));

describe('package.json manifest invariants', () => {
  it('keeps plugin and action descriptions within Index lazy-loading summary budgets', () => {
    assert.ok(pkg.pebble.plugin.description.length <= 200, 'plugin.description must be <= 200 chars');
    for (const action of pkg.pebble.plugin.actions) {
      assert.ok(action.description.length <= 300, `${action.name}.description must be <= 300 chars`);
    }
  });

  it('satisfies AgentNenya strict JSON Schema rules for all actions', () => {
    // Mirrors coredevices/libpebble3 AgentNenya.toParameter() and LazyLoadingMcpSession.kt bounds.
    const INT32_MAX = 2147483647;
    for (const action of pkg.pebble.plugin.actions) {
      const schema = action.parameters;
      assert.equal(schema.type, 'object');
      assert.equal(schema.additionalProperties, false);
      for (const [propName, prop] of Object.entries(schema.properties)) {
        assert.ok(prop.type || prop.anyOf, `${action.name}.${propName} must declare type or anyOf`);
        if (prop.type === 'integer') {
          if (prop.maximum !== undefined) assert.ok(prop.maximum <= INT32_MAX, `${action.name}.${propName}.maximum must fit 32-bit Int`);
          if (prop.minimum !== undefined) assert.ok(prop.minimum >= -INT32_MAX, `${action.name}.${propName}.minimum must fit 32-bit Int`);
        }
        if (prop.type === 'array') {
          assert.ok(prop.items && prop.items.type, `${action.name}.${propName}.items must declare type`);
          assert.equal(prop.items.minLength, undefined, `${action.name}.${propName}.items must not set minLength under strict mode`);
        }
      }
    }
  });

  it('points plugin.script at the esbuild output dist/index.js', () => {
    assert.equal(pkg.pebble.plugin.script, 'dist/index.js');
    assert.equal(pkg.pebble.manifestVersion, 2);
    assert.equal(pkg.pebble.projectType, 'plugin');
  });
});
