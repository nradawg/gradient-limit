# gradient-limit

Adaptive concurrency limiter that finds a backend's real capacity from observed latency instead of a hand-tuned fixed limit. Zero dependencies, Node builtins only.

```ts
import { createLimiter } from 'gradient-limit';

const limiter = createLimiter({ maxQueue: 100 });

const user = await limiter.run(() => fetchUser(id));

limiter.stats(); // { limit, inFlight, queued, shortRttMs, ... }
```

`run` dispatches immediately when a permit is free, queues the task when it is not, and rejects with `QueueOverflowError` when the queue is full or `QueueTimeoutError` when a queued task waits past `queueTimeoutMs`. The concurrency limit itself moves: it grows while dispatch-measured latency stays near baseline and the limit is actually being used, and shrinks when latency degrades.

## Measuring latency from enqueue is the obvious implementation, and it destroys the limiter

The natural way to build this is to timestamp each request when it enters the limiter and sample latency when it completes. That sample is `queueWait + serviceTime`, and the queue wait is a consequence of the limiter's own current limit. Feeding it back in creates a control loop wired to attack itself.

Concretely: backend service time is a constant 50ms and the limit is 10, so the backend comfortably sustains 200 requests per second. A burst parks 100 requests in the limiter queue. The next enqueue-measured sample reads 550ms against a 50ms baseline, so the gradient rule halves the limit to 5. Queue wait doubles. The following sample reads 1050ms, the limit halves again, and within a few dozen samples it ratchets to its floor of 1. Throughput collapses to about 20 requests per second against a backend that never got slower, and it never recovers, because every subsequent sample still contains the queue that the limiter itself created. The backlog of unserved demand keeps growing behind the collapsed limit, which keeps making the samples worse.

The trap in testing it: below saturation the queue is empty, so enqueue time and dispatch time are the same instant and both implementations behave identically. A test suite that never drives load past the limit stays green forever while shipping the spiral.

## How this library avoids it

**The RTT clock starts at dispatch.** `src/limiter.ts` timestamps a request at the moment it is handed to your function, not when `run` was called. Everything before that moment is wait the limiter imposed; everything after it is the backend's own time. Under the burst above, every sample reads 50ms no matter how deep the queue gets, so the limit holds and the backlog drains.

**Queue depth is a separate signal, and it never touches the latency controller.** A full queue means demand exceeds what the current limit can drain within the wait you declared acceptable. That is a fact about demand, not about backend health, so it surfaces to the caller as a `QueueOverflowError` (or a `QueueTimeoutError` for tasks that waited too long) and is deliberately not fed into the limit calculation. `maxQueue` is required with no default for the same reason: no library can know how much queued latency your callers can absorb, and an unbounded queue converts overload into unbounded memory growth and wait times.

**The limit only falls when dispatch-measured RTT degrades.** The controller in `src/gradient.ts` keeps two exponential averages of dispatch-measured RTT: a fast one (recent behavior) and a slow baseline that chases the best observed service time quickly but absorbs slowdowns only reluctantly. When the fast average exceeds `tolerance` times the baseline, the limit shrinks multiplicatively, at most about 10 percent per sample so a single GC pause dents the limit rather than destroying it. When latency is healthy and at least half the limit was in use at dispatch time, the limit grows by roughly `sqrt(limit)` per window. The utilization gate matters: an idle limiter sees healthy latency by definition, and growing on that evidence would inflate the limit without ever testing it.

**Failures and rejections produce no samples.** A backend refusing connections fails in microseconds. Feeding those RTTs to the controller would read as the backend getting dramatically faster and would grow the limit into a dependency that is already down.

The adversarial test for all of this is `test/gradient.test.ts`: two identical controllers run the same simulated burst, one fed enqueue-measured samples and one fed dispatch-measured samples. The first collapses to a limit of 1 and stays there for hundreds of samples while its backlog grows; the second holds, grows, and drains the burst.

## Using the controller directly

If you already own your queueing, `GradientController` is exported alone: feed it `observe(rttMs, inFlightAtDispatch)` samples and read `concurrency` back. The same rule applies: measure RTT from dispatch, never from enqueue.

## Known limitations

- **The limit updates on every completion**, not once per aggregated window. When many requests complete during a single congestion event, the multiplicative shrink compounds across all of them and can overshoot downward. A window-aggregated update would react more smoothly; this implementation trades that for simplicity and faster reaction.
- **A backend that becomes permanently slower is eventually accepted as the new normal.** The baseline drifts upward slowly (the `longWindow` default of 600 samples), so sustained genuine degradation first shrinks the limit, then gradually re-legitimizes the new latency and lets the limit regrow. That is intended behavior for capacity changes, but it means the limiter cannot distinguish "the backend was upgraded to slower disks" from "the backend has been overloaded for a very long time".
- **Single process only.** The limit is local state. Multiple processes in front of one backend each run their own control loop and discover their own share of capacity organically, but nothing coordinates them.
- **Error latency is invisible to the controller.** Failed requests release their permit but produce no sample, so a backend that degrades by failing slowly (30 second timeouts) shrinks throughput without shrinking the limit. Pair the limiter with request timeouts so slow failures become bounded.
- **The queue is FIFO with no priorities.** A latency-critical request behind a batch job waits its turn or times out.

## Test

```bash
npm install
npm test   # 71 tests: the death spiral head-on, queue signals, timeouts, config refusal
```

## License

MIT
