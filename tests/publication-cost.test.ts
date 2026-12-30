import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCreditPolicy } from '../packages/billing/policy.ts';
import { publicationCost } from '../packages/billing/publication.ts';

const raw = JSON.stringify({ version: 'sample', costs: { x: { publish: 4, publishWithLink: 13 }, other: { publish: 7 } } });

test('link price replaces the flat price once per publication', () => {
  const costs = loadCreditPolicy(raw, 'cloud')!.costs;
  assert.equal(publicationCost(costs, 'x', 'No link'), 4);
  assert.equal(publicationCost(costs, 'x', 'Read https://example.com/a'), 13);
  assert.equal(publicationCost(costs, 'x', 'Read example.com'), 13);
  assert.equal(publicationCost(costs, 'x', 'example.com and https://example.org'), 13);
  assert.equal(publicationCost(costs, 'other', 'example.com'), 7);
  assert.equal(publicationCost(costs, 'missing', 'example.com'), undefined);
  assert.equal(publicationCost({ x: { publishWithLink: 8 } }, 'x', 'example.com'), undefined);
});

test('flat policies, explicit zero and self-hosted stay distinct from disabled publishing', () => {
  const flat = loadCreditPolicy('{"version":"old","costs":{"x":{"publish":4}}}', 'cloud');
  assert.equal(publicationCost(flat?.costs, 'x', 'example.com'), 4);
  assert.equal(publicationCost({ x: { publish: 4, publishWithLink: 0 } }, 'x', 'example.com'), 0);
  assert.equal(publicationCost(loadCreditPolicy(raw, 'self-hosted')?.costs, 'x', 'example.com'), undefined);
  for (const publishWithLink of [-1, 0.5, 10001]) {
    assert.throws(() => loadCreditPolicy(JSON.stringify({ version: 'test', costs: { x: { publishWithLink } } }), 'cloud'), /Invalid Cloud/);
  }
});
