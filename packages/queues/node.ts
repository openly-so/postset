import { PgBoss } from 'pg-boss';
import { z } from 'zod';
import type { Database } from '../database/index.ts';
import { deliverPublication, dispatchPublishing } from '../publishing/worker.ts';

const queueName = 'postset-publish';
const message = z.object({ jobId: z.uuid() });

export async function nodeQueue(databaseUrl: string, db: Database, runtime: Parameters<typeof deliverPublication>[2]) {
  const engine = new PgBoss({ connectionString: databaseUrl, max: 3, monitorIntervalSeconds: 30, schedule: false });
  engine.on('error', () => console.error('Postset queue connection error.'));
  await engine.start();
  try {
    await engine.createQueue(queueName, { retryLimit: 2, retryDelay: 10, expireInSeconds: 150 });
    await engine.work(queueName, { batchSize: 1, pollingIntervalSeconds: 2 }, async jobs => {
      for (const job of jobs) {
        const payload = message.safeParse(job.data);
        if (payload.success) await deliverPublication(db, payload.data.jobId, runtime);
      }
    });
  } catch (error) {
    await engine.stop({ graceful: false });
    throw error;
  }
  return {
    dispatch: () => dispatchPublishing(db, jobId => engine.send(queueName, { jobId })),
    close: () => engine.stop({ graceful: true, timeout: 125000 }),
  };
}
