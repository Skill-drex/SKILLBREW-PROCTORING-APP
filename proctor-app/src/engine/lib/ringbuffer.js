// Capped append-only buffer. Pure: returns a new array and the number of dropped (oldest) items.

export function pushCapped(buffer, items, cap) {
  const next = buffer.concat(items);
  const dropped = Math.max(0, next.length - cap);
  return { buffer: dropped ? next.slice(dropped) : next, dropped };
}
