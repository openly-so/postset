import { useEffect, useState } from 'react';
import { request } from '../client.ts';

export type Metric = { label: string; value: number | null; display: string; change: string | null; series: number[] };
export type TopPost = { id: string; body: string; provider: string; account: string; publishedAt: string; impressions: string; engagements: string; rate: string };
export type Pulse = { metrics: Metric[]; topPost: TopPost | null };

export function usePulse(workspaceId: string) {
  const [pulse, setPulse] = useState<{ workspaceId: string; value: Pulse }>();
  useEffect(() => {
    let live = true;
    request<Pulse>(`/api/v1/workspaces/${workspaceId}/analytics/pulse`)
      .then(value => { if (live) setPulse({ workspaceId, value }); }).catch(() => undefined);
    return () => { live = false; };
  }, [workspaceId]);
  return pulse?.workspaceId === workspaceId ? pulse.value : undefined;
}
