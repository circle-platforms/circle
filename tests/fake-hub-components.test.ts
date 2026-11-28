// The stand-in Hub of the story tests (story/support/fake-hub.ts) lists components in its discovery document only when a
// test asks it to, exactly as the Hub's own document does, so that no test that does not ask sees a change.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findHubWithDiscovery } from '../src/hub_connection.js';
import { fakeHub } from './story/support/fake-hub.js';

const discovery = async (origin: string) =>
  (await (
    await fetch(`${origin}/.well-known/knowledge-sync`)
  ).json()) as Record<string, unknown>;

test('the stand-in Hub lists no component unless asked: its discovery document has no such member', async (t) => {
  const hub = await fakeHub(t);
  assert.deepEqual(hub.components, []);
  assert.equal('components' in (await discovery(hub.origin)), false);
  assert.deepEqual(await findHubWithDiscovery(hub.address), {
    endpoint: hub.mcpUrl,
  });
});

test('the stand-in Hub lists the components it was given, at its own address unless a test gives another, and what it lists can change', async (t) => {
  const hub = await fakeHub(t, {
    components: [
      { id: 'bed-manager', title: 'Test environments' },
      {
        id: 'elsewhere',
        title: 'Elsewhere',
        endpoint: 'https://other.example.test/components/elsewhere/mcp',
      },
    ],
  });
  assert.deepEqual((await discovery(hub.origin)).components, [
    {
      id: 'bed-manager',
      title: 'Test environments',
      endpoint: `${hub.origin}/components/bed-manager/mcp`,
    },
    {
      id: 'elsewhere',
      title: 'Elsewhere',
      endpoint: 'https://other.example.test/components/elsewhere/mcp',
    },
  ]);
  const found = await findHubWithDiscovery(hub.address);
  assert.deepEqual(
    found.components?.map((component) => component.id),
    ['bed-manager'],
  );
  assert.equal(found.componentsLeftOut?.length, 1);
  hub.components = [];
  assert.equal('components' in (await discovery(hub.origin)), false);
});
