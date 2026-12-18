import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldDispatchNow } from '../apps/api/cloudflare.ts';

const workspacePost = '/api/v1/workspaces/7f1c/posts/9d2e';

test('publishing routes dispatch immediately after a successful POST', () => {
  for (const path of [
    `${workspacePost}/publish`, `${workspacePost}/schedule`, `${workspacePost}/targets/t1/retry`,
    '/api/v1/publications/p1/schedule', '/api/v1/publications/p1/review', '/api/v1/publications/p1/reschedule',
    '/api/v1/publications/p1/targets/t1/retry', '/mcp',
  ]) {
    assert.equal(shouldDispatchNow('POST', path, 200), true, path);
    assert.equal(shouldDispatchNow('POST', path, 202), true, path);
  }
});

test('other routes, methods and failed responses do not dispatch', () => {
  assert.equal(shouldDispatchNow('GET', `${workspacePost}/publish`, 200), false);
  assert.equal(shouldDispatchNow('GET', '/mcp', 200), false);
  assert.equal(shouldDispatchNow('POST', `${workspacePost}/publish`, 400), false);
  assert.equal(shouldDispatchNow('POST', `${workspacePost}/publish`, 409), false);
  assert.equal(shouldDispatchNow('POST', '/mcp', 500), false);
  assert.equal(shouldDispatchNow('POST', `${workspacePost}/publish`, 302), false);
  for (const path of [
    `${workspacePost}`, `${workspacePost}/publish/extra`, '/api/v1/workspaces/7f1c/posts/publish',
    '/api/v1/publications/p1', '/api/v1/publications/p1/cancel', '/api/v1/social/callback/x', '/mcp/extra',
  ]) assert.equal(shouldDispatchNow('POST', path, 200), false, path);
});
