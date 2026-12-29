import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getPluginMetadata } from '../../src/index.ts';

describe('plugin metadata', () => {
  it('exposes frozen metadata without reserved orca- prefix', () => {
    const meta = getPluginMetadata();
    assert.equal(meta.id, 'notify-inbox');
    assert.equal(meta.id.startsWith('orca-'), false);
    assert.equal(meta.name, 'Orca Notify Inbox');
    assert.equal(meta.version, '0.1.0');
    assert.equal(Object.isFrozen(meta), true);
  });
});
