import { startEmbeddingPolling } from '../services/embedding-runner';
import { logger } from '../observability/logger';

it('skips timer ticks during an active batch and retries on the next tick after rejection', async () => {
  jest.useFakeTimers();
  const error = jest.spyOn(logger, 'error').mockImplementation(() => {});
  let rejectBatch: (reason: Error) => void = () => undefined;
  const batch = new Promise<void>((_resolve, reject) => {
    rejectBatch = reject;
  });
  const run = jest.fn<Promise<void>, []>().mockReturnValueOnce(batch).mockResolvedValue(undefined);
  const poller = startEmbeddingPolling(10, run);
  try {
    await jest.advanceTimersByTimeAsync(40);
    expect(run).toHaveBeenCalledTimes(1);
    rejectBatch(new Error('Synthetic batch failure'));
    await jest.advanceTimersByTimeAsync(0);
    expect(error).toHaveBeenCalledWith('Embedding batch failed');
    await jest.advanceTimersByTimeAsync(10);
    expect(run).toHaveBeenCalledTimes(2);
    await poller.stop();
    await jest.advanceTimersByTimeAsync(40);
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    rejectBatch(new Error('Release synthetic batch'));
    await poller.stop();
    error.mockRestore();
    jest.useRealTimers();
  }
});
