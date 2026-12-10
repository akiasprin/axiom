export function eventStream(events: unknown[], chunkSize = 0): Response {
  const bytes = new TextEncoder().encode(
    events
      .map(
        (event) =>
          `event: ${(event as { type: string }).type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`,
      )
      .join(""),
  );
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (chunkSize > 0) {
        for (let i = 0; i < bytes.length; i += chunkSize)
          controller.enqueue(bytes.slice(i, i + chunkSize));
      } else {
        controller.enqueue(bytes);
      }
      controller.close();
    },
  });
  return new Response(body, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

export function completedResponse(
  output: unknown[],
  usage = { input_tokens: 30, output_tokens: 5 },
): Response {
  return new Response(
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: { status: "completed", output, usage },
    })}\n\n`,
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
