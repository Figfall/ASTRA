import { mapWithConcurrency } from './async-map.mjs';

const statusBatchSize = 256;

export async function withShelfSourceStates(books, bridge) {
  const ids = [...new Set(books.map(book => book.source).filter(Boolean))];
  const states = new Map();
  for (let start = 0; start < ids.length; start += statusBatchSize) {
    const batch = ids.slice(start, start + statusBatchSize);
    const received = await bridge?.documentStatuses?.(batch).catch(() => null);
    const results = Array.isArray(received) && received.length === batch.length
      ? received
      : await mapWithConcurrency(batch, async id => (await bridge?.documentStatus(id).catch(() => null))?.state);
    batch.forEach((id, index) => states.set(id, results[index]));
  }
  return books.map(book => ({ ...book, sourceState: states.get(book.source) }));
}
