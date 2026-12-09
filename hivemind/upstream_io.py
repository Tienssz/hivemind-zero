"""Lifespan-owned, loop-local reusable HTTP clients for Director upstreams."""

import asyncio
from contextlib import AsyncExitStack, asynccontextmanager


class ClientPool:
    """Share a bounded pool within a lifespan; standalone callers get a fresh client."""
    def __init__(self):
        self._active = {}

    @asynccontextmanager
    async def lifespan(self):
        loop = asyncio.get_running_loop()
        if loop in self._active:
            raise RuntimeError("HTTP lifespan already running on this loop")
        async with AsyncExitStack() as stack:
            self._active[loop] = ({}, asyncio.Lock(), stack)
            try:
                yield
            finally:
                self._active.pop(loop, None)

    @asynccontextmanager
    async def client(self, key, factory):
        active = self._active.get(asyncio.get_running_loop())
        if active is None:
            async with factory() as client:
                yield client
            return
        clients, lock, stack = active
        async with lock:
            if key not in clients:
                clients[key] = await stack.enter_async_context(factory())
            client = clients[key]
        yield client
