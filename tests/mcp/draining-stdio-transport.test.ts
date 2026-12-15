import { describe, expect, it, jest } from "bun:test";
import { PassThrough } from "node:stream";
import { type JSONRPCMessage, McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { DrainingStdioTransport } from "../../src/mcp/draining-stdio-transport";
import { createDeferred } from "../helpers/deferred";

const request = (id: number, method = "tools/list"): JSONRPCMessage => ({
	jsonrpc: "2.0",
	id,
	method,
});
const reply = (id: number): JSONRPCMessage => ({ jsonrpc: "2.0", id, result: {} });
const line = (message: JSONRPCMessage) => `${JSON.stringify(message)}\n`;

function collect(output: PassThrough): () => string {
	const chunks: string[] = [];
	output.on("data", (chunk) => chunks.push(String(chunk)));
	return () => chunks.join("");
}

async function startTransport(options?: { drainTimeoutMs?: number }) {
	const input = new PassThrough();
	const output = new PassThrough();
	const transport = new DrainingStdioTransport(input, output, options);
	const written = collect(output);
	const received: JSONRPCMessage[] = [];
	const errors: Error[] = [];
	const receivers: Array<() => void> = [];
	let closed = false;
	void transport.closed.then(() => {
		closed = true;
	});
	transport.onmessage = (message) => {
		received.push(message);
		for (const resolve of receivers.splice(0)) resolve();
	};
	transport.onerror = (error) => errors.push(error);
	await transport.start();
	const waitForReceived = async (count: number) => {
		while (received.length < count) {
			await new Promise<void>((resolve) => receivers.push(resolve));
		}
	};
	return {
		input,
		written,
		transport,
		received,
		errors,
		waitForReceived,
		async isClosed() {
			await Promise.resolve();
			return closed;
		},
	};
}

describe("DrainingStdioTransport", () => {
	it("answers requests read before end of input, then closes itself", async () => {
		const { input, written, transport, received, waitForReceived, isClosed } =
			await startTransport();
		input.end(line(request(1)) + line(request(2)));
		await waitForReceived(2);

		expect(await isClosed()).toBe(false);
		expect(received).toEqual([request(1), request(2)]);
		await transport.send(reply(1));
		expect(await isClosed()).toBe(false);
		await transport.send(reply(2));

		await transport.closed;
		expect(await isClosed()).toBe(true);
		expect(written()).toBe(line(reply(1)) + line(reply(2)));
		await expect(transport.send(reply(3))).rejects.toThrow("StdioServerTransport is closed");
	});

	it("reports a read error instead of throwing it and drains as on end of input", async () => {
		const { input, transport, errors, waitForReceived, isClosed } = await startTransport();
		input.write(line(request(1)));
		await waitForReceived(1);
		input.emit("error", new Error("EIO: read"));

		expect(errors.map((error) => error.message)).toEqual(["EIO: read"]);
		expect(await isClosed()).toBe(false);
		await transport.send(reply(1));
		await transport.closed;
		expect(await isClosed()).toBe(true);
		// A late read error after close is swallowed rather than crashing the process.
		expect(() => input.emit("error", new Error("EIO: late"))).not.toThrow();
		expect(errors).toHaveLength(1);
	});

	it("closes when the drain timeout passes with a request unanswered", async () => {
		const { input, transport, waitForReceived } = await startTransport({
			drainTimeoutMs: 20,
		});
		jest.useFakeTimers();
		try {
			input.end(line(request(1)));
			await waitForReceived(1);
			for (let turn = 0; turn < 10 && jest.getTimerCount() === 0; turn += 1)
				await new Promise<void>((resolve) => setImmediate(resolve));
			expect(jest.getTimerCount()).toBe(1);
			jest.advanceTimersByTime(20);
			await transport.closed;
			expect(jest.getTimerCount()).toBe(0);
		} finally {
			jest.useRealTimers();
		}
	});

	it("does not wait for cancelled requests or listen subscriptions", async () => {
		const { input, transport } = await startTransport();
		input.end(
			line(request(1)) +
				line(request(2, "subscriptions/listen")) +
				line({
					jsonrpc: "2.0",
					method: "notifications/cancelled",
					params: { requestId: 1 },
				}),
		);
		await transport.closed;
		expect(await transport.closed).toBeUndefined();
	});

	it("stops waiting when closed explicitly", async () => {
		const { input, transport, waitForReceived, isClosed } = await startTransport();
		input.end(line(request(1)));
		await waitForReceived(1);
		await transport.close();
		expect(await isClosed()).toBe(true);
	});

	it("answers a request still queued behind a slow server when input ends", async () => {
		const input = new PassThrough();
		const output = new PassThrough();
		const transport = new DrainingStdioTransport(input, output);
		const written = collect(output);
		const serverStarted = createDeferred<void>();
		const releaseServer = createDeferred<void>();
		const handle = serveStdio(
			async () => {
				serverStarted.resolve();
				await releaseServer.promise;
				return new McpServer({ name: "drain-test", version: "0.0.0" });
			},
			{ transport },
		);
		try {
			input.end(
				line({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: {
						protocolVersion: "2025-06-18",
						capabilities: {},
						clientInfo: { name: "drain-test", version: "0.0.0" },
					},
				}) +
					line({ jsonrpc: "2.0", method: "notifications/initialized" }) +
					line(request(2, "ping")),
			);
			await serverStarted.promise;
			releaseServer.resolve();
			await transport.closed;
			const answered = written()
				.split("\n")
				.filter((text) => text !== "")
				.map((text) => (JSON.parse(text) as { id?: number }).id);
			expect(answered).toEqual([1, 2]);
		} finally {
			await handle.close();
		}
	});
});
