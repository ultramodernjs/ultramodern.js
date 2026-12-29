import {
  defineServerConfig,
  type MiddlewareHandler,
} from '@modern-js/server-runtime';

const sseHandler: MiddlewareHandler = async c => {
  console.log('SSE Event');

  let id = 0;
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;

  const body = new ReadableStream({
    start(controller) {
      const send = () => {
        const message = `It is ${new Date().toISOString()}`;
        controller.enqueue(
          encoder.encode(
            `id: ${id++}\nevent: time-update\ndata: ${message}\n\n`,
          ),
        );
      };

      send();
      timer = setInterval(send, 1000);

      c.req.raw.signal.addEventListener('abort', () => {
        if (timer !== undefined) {
          clearInterval(timer);
        }
        controller.close();
      });
    },
    cancel() {
      if (timer !== undefined) {
        clearInterval(timer);
      }
    },
  });

  return new Response(body, {
    headers: {
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Content-Type': 'text/event-stream',
      'X-Accel-Buffering': 'no',
    },
  });
};

export default defineServerConfig({
  middlewares: [
    {
      name: 'sse',
      handler: sseHandler,
      path: '/sse',
    },
  ],
});
