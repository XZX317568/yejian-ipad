// Serialize local writes. A request that reached the server late must never
// overwrite a newer page; a failed attempt must not poison the next write.
let tail;
export function queueProgress(write) {
  const pending = tail ? tail.then(write) : Promise.resolve().then(write);
  const barrier = pending.catch(()=>{});
  tail=barrier;
  barrier.then(()=>{ if (tail===barrier) tail=undefined; });
  return pending;
}
export async function afterProgress() {
  while (tail) await tail;
}

