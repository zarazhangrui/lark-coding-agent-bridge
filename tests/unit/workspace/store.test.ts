import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { createTmpProfile } from '../../helpers/tmp-profile.js';

it('persists independent Codex selections per chat and topic across workspace changes', async () => {
  const tmp = await createTmpProfile();
  try {
    const path = join(tmp.profile, 'workspaces.json');
    await writeFile(path, JSON.stringify({ chats: { chat: { cwd: '/old' } }, named: { a: '/old' } }));
    const store = new WorkspaceStore(path);
    await store.load();
    expect(store.codexSelectionFor('chat')).toBeUndefined();
    const choice = { model: 'future-model', reasoningEffort: 'extended' };
    store.setCodexSelection('chat', choice);
    store.setCodexSelection('chat:topic-1', {});
    store.setCodexSelection('chat:topic-2', { model: 'other' });
    store.setCwd('chat', '/new');
    store.setCwd('chat:topic-2', '/temp');
    store.removeCwd('chat:topic-2');
    await store.flush();

    const restored = new WorkspaceStore(path);
    await restored.load();
    expect(restored.getNamed('a')).toBe('/old');
    expect(restored.listCwds()).toEqual({ chat: '/new' });
    expect(restored.codexSelectionFor('chat')).toEqual(choice);
    expect(restored.codexSelectionFor('chat:topic-1')).toEqual({});
    expect(restored.codexSelectionFor('chat:topic-2')).toEqual({ model: 'other' });
    expect(restored.codexSelectionFor('chat:topic-3')).toBeUndefined();
    restored.setCodexSelection('chat:topic-2', undefined);
    await restored.flush();
    await store.load();
    expect(store.codexSelectionFor('chat:topic-2')).toBeUndefined();
    expect(store.codexSelectionFor('chat')).toEqual(choice);
  } finally {
    await tmp.cleanup();
  }
});
