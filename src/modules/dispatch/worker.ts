import { Worker } from 'bullmq';
import { createRedisSubscriber } from '../../redis/index.js';
import { DISPATCH_QUEUE_NAME, type DispatchJobData } from './queue.js';
import { processDispatchOrder, processOfferTimeout } from './service.js';

let worker: Worker<DispatchJobData> | null = null;

export function startDispatchWorker(): Worker<DispatchJobData> {
  if (worker) return worker;

  worker = new Worker<DispatchJobData>(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      if (job.data.type === 'dispatch-order') {
        return processDispatchOrder(job.data.orderId);
      }
      if (job.data.type === 'offer-timeout') {
        return processOfferTimeout(job.data.offerId, job.data.orderId);
      }
      return null;
    },
    {
      connection: createRedisSubscriber(),
      concurrency: 10,
    }
  );

  worker.on('failed', (job, err) => {
    console.error(`Dispatch job ${job?.id} failed:`, err);
  });

  return worker;
}

export async function stopDispatchWorker(): Promise<void> {
  if (worker) {
    await worker.close();
    worker = null;
  }
}
