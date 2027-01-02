/**
 * Deterministic JSON for hashing. Written iteratively so a deeply nested parsed body cannot
 * exhaust the call stack; normal values serialize exactly as before.
 */
export function canonicalJson(value: unknown): string {
	const out: string[] = [];
	type Frame = { value: unknown } | { text: string };
	const stack: Frame[] = [{ value }];
	while (stack.length > 0) {
		const frame = stack.pop();
		if (frame === undefined) break;
		if ("text" in frame) {
			out.push(frame.text);
			continue;
		}
		const current = frame.value;
		if (current === undefined) {
			out.push("null");
			continue;
		}
		if (current === null || typeof current !== "object") {
			out.push(JSON.stringify(current) ?? "null");
			continue;
		}
		if (typeof (current as { toJSON?: unknown }).toJSON === "function") {
			const converted = (current as { toJSON(): unknown }).toJSON();
			if (converted !== current) {
				stack.push({ value: converted });
				continue;
			}
		}
		if (current instanceof Date) {
			out.push(JSON.stringify(current.toISOString()));
			continue;
		}
		if (Array.isArray(current)) {
			out.push("[");
			stack.push({ text: "]" });
			for (let index = current.length - 1; index >= 0; index -= 1) {
				stack.push({ value: current[index] });
				if (index > 0) stack.push({ text: "," });
			}
			continue;
		}
		const record = current as Record<string, unknown>;
		const keys = Object.keys(record)
			.filter((key) => record[key] !== undefined)
			.sort();
		out.push("{");
		stack.push({ text: "}" });
		for (let index = keys.length - 1; index >= 0; index -= 1) {
			const key = keys[index] ?? "";
			stack.push({ value: record[key] });
			stack.push({ text: ":" });
			stack.push({ text: JSON.stringify(key) });
			if (index > 0) stack.push({ text: "," });
		}
	}
	return out.join("");
}
