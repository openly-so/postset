import assert from 'node:assert/strict';
import test from 'node:test';
import { dayLabel, groupByDay, splitQueue } from '../apps/web/views/queue-groups.ts';
import type { PostStatus } from '../packages/contracts/publishing.ts';

const now = new Date('2026-11-14T12:00:00Z');
const post = (status: PostStatus, scheduledAt: string, id: string = status) => ({ id, status, scheduledAt });
const ids = (posts: { id: string }[]) => posts.map(item => item.id);

test('posts are split by status and canceled ones are left out', () => {
  const at = '2026-11-14T15:00:00Z';
  const statuses: PostStatus[] = ['draft', 'scheduled', 'pending_approval', 'publishing', 'published', 'partially_published', 'failed', 'outcome_unknown', 'canceled'];
  const { queued, attention, sent } = splitQueue(statuses.map(status => post(status, at)), now);
  assert.deepEqual(ids(queued), ['scheduled', 'pending_approval', 'publishing']);
  assert.deepEqual(ids(attention), ['failed', 'outcome_unknown']);
  assert.deepEqual(ids(sent), ['published', 'partially_published']);
});

test('failures need attention for 14 days and then move to sent', () => {
  const { attention, sent } = splitQueue([
    post('failed', '2026-10-31T12:00:00Z', 'edge'),
    post('failed', '2026-10-31T11:59:59Z', 'old'),
    post('outcome_unknown', '2026-10-31T11:59:59Z', 'old-unknown'),
    post('failed', '2026-11-20T12:00:00Z', 'future'),
    post('published', '2026-10-01T12:00:00Z', 'published'),
  ], now);
  assert.deepEqual(ids(attention), ['future', 'edge']);
  assert.deepEqual(ids(sent), ['old', 'old-unknown', 'published']);
});

test('the queue is earliest first, attention and sent are newest first, and the input is not reordered', () => {
  const posts = [
    post('scheduled', '2026-11-16T09:00:00Z', 'q2'),
    post('published', '2026-11-10T09:00:00Z', 's1'),
    post('failed', '2026-11-11T09:00:00Z', 'a1'),
    post('scheduled', '2026-11-15T09:00:00Z', 'q1'),
    post('published', '2026-11-13T09:00:00Z', 's2'),
    post('failed', '2026-11-12T09:00:00Z', 'a2'),
  ];
  const { queued, attention, sent } = splitQueue(posts, now);
  assert.deepEqual(ids(queued), ['q1', 'q2']);
  assert.deepEqual(ids(attention), ['a2', 'a1']);
  assert.deepEqual(ids(sent), ['s2', 's1']);
  assert.deepEqual(ids(posts), ['q2', 's1', 'a1', 'q1', 's2', 'a2']);
});

test('days are grouped in the given time zone and keep the input order', () => {
  const dayOf = (value: string) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Mexico_City' }).format(new Date(value));
  const groups = groupByDay([
    post('scheduled', '2026-11-14T23:00:00Z', 'afternoon'),
    post('scheduled', '2026-11-15T05:59:00Z', 'before-midnight'),
    post('scheduled', '2026-11-15T06:00:00Z', 'midnight'),
  ], dayOf);
  assert.deepEqual(groups.map(group => [group.key, ids(group.posts)]), [
    ['2026-11-14', ['afternoon', 'before-midnight']],
    ['2026-11-15', ['midnight']],
  ]);
  assert.deepEqual(groupByDay([], dayOf), []);
});

test('day labels name nearby days and add the year when it differs', () => {
  assert.equal(dayLabel('2026-11-14', '2026-11-14'), 'Today · Sat, Nov 14');
  assert.equal(dayLabel('2026-11-15', '2026-11-14'), 'Tomorrow · Sun, Nov 15');
  assert.equal(dayLabel('2026-11-13', '2026-11-14'), 'Yesterday · Fri, Nov 13');
  assert.equal(dayLabel('2026-11-19', '2026-11-14'), 'Thu, Nov 19');
  assert.equal(dayLabel('2027-11-16', '2026-11-14'), 'Tue, Nov 16, 2027');
  assert.equal(dayLabel('2027-01-01', '2026-12-31'), 'Tomorrow · Fri, Jan 1, 2027');
});
