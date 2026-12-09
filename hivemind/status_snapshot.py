"""Coalesce status polling without coupling refresh lifetime to one browser."""
import asyncio
import time
from threading import Lock


class StatusSnapshot:
    def __init__(self, ttl, clock=time.monotonic):
        self.ttl, self.clock = ttl, clock
        self._data = None
        self._time = 0.0
        self._generation = 0
        self._task = None
        self._lock = Lock()

    def invalidate(self):
        with self._lock:
            self._generation += 1
            self._data = None

    async def get(self, collect, *, force=False):
        while True:
            with self._lock:
                if not force and self._data is not None and self.clock() - self._time < self.ttl:
                    return self._data
            if self._task is None:
                self._task = asyncio.create_task(self._run(collect))
                # If all waiters cancel, still collect the exception and let a later read retry.
                self._task.add_done_callback(self._consume_failure)
            generation, data = await asyncio.shield(self._task)
            with self._lock:
                if generation == self._generation:
                    return data

    async def _run(self, collect):
        generation = self._generation
        try:
            data = await collect()
            with self._lock:
                if generation == self._generation:
                    self._data, self._time = data, self.clock()
            return generation, data
        finally:
            self._task = None

    @staticmethod
    def _consume_failure(task):
        if not task.cancelled():
            task.exception()

    async def close(self):
        current = self._task
        if current is not None:
            current.cancel()
            await asyncio.gather(current, return_exceptions=True)
        self.invalidate()
