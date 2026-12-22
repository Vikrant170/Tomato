import { Queue } from 'bullmq';
import { config } from '../../config.js';
import { createRedisSubscriber } from '../../redis/index.js';

export const DISPATCH_QUEUE_NAME = 'tomato-dispatch';

export type DispatchJobData =
  | { type: 'dispatch-order'; orderId: string }
  | { type: 'offer-timeout'; offerId: string; orderId: string };

let dispatchQueue: Queue<DispatchJobData> | null = null;

export function getDispatchQueue(): Queue<DispatchJobData> {
  if (!dispatchQueue) {
    dispatchQueue = new Queue<DispatchJobData>(DISPATCH_QUEUE_NAME, {
      connection: createRedisSubscriber(),
      defaultJobOptions: {
        removeOnComplete: 1000,
        removeOnFail: 1000,
      },
    });
  }
  return dispatchQueue;
}

export async function enqueueDispatchOrder(
  orderId: string,
  delayMs = 0
): Promise<void> {
  const queue = getDispatchQueue();
  await queue.add(
    'dispatch-order',
    { type: 'dispatch-order', orderId },
    {
      delay: delayMs,
      jobId: delayMs > 0 ? `dispatch-${orderId}-${Date.now()}` : `dispatch-${orderId}-${Date.now()}`,
    }
  );
}

export async function enqueueOfferTimeout(
  offerId: string,
  orderId: string,
  delayMs: number = config.offerTtlMs
): Promise<void> {
  const queue = getDispatchQueue();
  await queue.add(
    'offer-timeout',
    { type: 'offer-timeout', offerId, orderId },
    {
      delay: delayMs,
      jobId: `timeout-${offerId}`,
    }
  );
}

export async function closeDispatchQueue(): Promise<void> {
  if (dispatchQueue) {
    await dispatchQueue.close();
    dispatchQueue = null;
  }
}
