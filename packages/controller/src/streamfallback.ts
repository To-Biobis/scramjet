/**
 * Fallback for browsers that can't transfer a ReadableStream over a MessagePort.
 *
 * Safari doesn't implement transferable streams: putting a ReadableStream in the transfer list
 * throws DataCloneError, the response never reaches the service worker, and nothing loads at all.
 * ArrayBuffer, on the other hand, transfers everywhere — so instead of the stream itself we hand
 * over a MessagePort and pump the body through it chunk by chunk.
 *
 * Backpressure is pull-based on purpose: a chunk is only sent in response to a request from the
 * receiving side. Without that, a fast upstream and a slow consumer fill the message queue, and the
 * symptom is a page that silently stalls halfway through loading.
 *
 * Browsers that can transfer streams never enter this path.
 */

export const CHUNKED_STREAM = "__chunkedStream";

export type ChunkedStream = { [CHUNKED_STREAM]: MessagePort };

let canTransfer: boolean | undefined;

export function canTransferStream(): boolean {
	if (canTransfer === undefined) {
		try {
			const stream = new ReadableStream();
			const { port1 } = new MessageChannel();
			port1.postMessage(stream, [stream as unknown as Transferable]);
			canTransfer = true;
		} catch {
			canTransfer = false;
		}
	}

	return canTransfer;
}

export function isChunkedStream(body: unknown): body is ChunkedStream {
	return (
		typeof body === "object" &&
		body !== null &&
		CHUNKED_STREAM in body &&
		(body as ChunkedStream)[CHUNKED_STREAM] instanceof MessagePort
	);
}

const PREFETCH_CHUNKS = 8;

/** Sender side: pumps up to `credits` chunks ahead so Safari doesn't stall on 1-by-1 round-trips. */
export function chunkedStreamOf(
	stream: ReadableStream<Uint8Array>
): ChunkedStream {
	const { port1, port2 } = new MessageChannel();
	const reader = stream.getReader();
	let credits = PREFETCH_CHUNKS;
	let pumping = false;
	let closed = false;

	const finish = (message: Record<string, unknown>) => {
		if (closed) return;
		closed = true;
		try {
			port1.postMessage(message);
		} catch {}
		try {
			port1.close();
		} catch {}
	};

	const pump = async () => {
		if (pumping || closed) return;
		pumping = true;
		try {
			while (!closed && credits > 0) {
				credits--;
				const { value, done } = await reader.read();
				if (done || !value) {
					finish({ done: true });
					return;
				}
				const exact =
					value.byteOffset === 0 &&
					value.byteLength === value.buffer.byteLength;
				const buffer = exact ? value.buffer : value.slice().buffer;
				port1.postMessage({ chunk: buffer }, [buffer as Transferable]);
			}
		} catch (err) {
			finish({ error: String((err as Error)?.message || err) });
		} finally {
			pumping = false;
			if (!closed && credits > 0) {
				void pump();
			}
		}
	};

	port1.onmessage = async (e: MessageEvent) => {
		if (e.data === "cancel") {
			closed = true;
			try {
				await reader.cancel();
			} catch {}
			try {
				port1.close();
			} catch {}
			return;
		}
		credits += typeof e.data === "number" ? e.data : 1;
		void pump();
	};
	port1.start();
	void pump();

	return { [CHUNKED_STREAM]: port2 };
}

/** Receiver side: rebuilds the stream and replenishes credits as chunks are consumed. */
export function streamOfChunked(port: MessagePort): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>(
		{
			start(controller) {
				port.onmessage = (e: MessageEvent) => {
					const data = e.data || {};
					try {
						if (data.chunk) {
							controller.enqueue(new Uint8Array(data.chunk));
							try {
								port.postMessage(1);
							} catch {}
						} else if (data.done) {
							controller.close();
							port.close();
						} else if (data.error) {
							controller.error(new Error(data.error));
							port.close();
						}
					} catch {}
				};
				port.onmessageerror = () => {
					try {
						controller.error(new Error("chunked stream: messageerror"));
					} catch {}
				};
				port.start();
			},
			cancel() {
				try {
					port.postMessage("cancel");
				} catch {}
				try {
					port.close();
				} catch {}
			},
		},
		{ highWaterMark: PREFETCH_CHUNKS }
	);
}
