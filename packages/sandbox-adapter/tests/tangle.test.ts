import { posix } from "node:path";
import {
	SandboxError,
	type SandboxInstance,
	type Sandbox as TangleClient,
} from "@tangle-network/sandbox";
import { describe, expect, test } from "vitest";
import type { SandboxActorContext } from "../src/index.js";
import { TANGLE_ACTOR_METADATA_KEY, tangleProvider } from "../src/tangle.js";

const context: SandboxActorContext = {
	actorId: "tangle-provider-test",
	client: () => undefined,
};

describe("tangle provider", () => {
	test("create provisions a sandbox without Tangle's coding agent", async () => {
		const fake = new FakeTangle();
		const provider = tangleProvider({ client: fake.client });
		const id = await provider.create(context);
		expect(id).toBe("sbx-1");
		expect(fake.creates).toEqual([
			{
				agent: false,
				metadata: { [TANGLE_ACTOR_METADATA_KEY]: context.actorId },
			},
		]);
	});

	test("connect resumes a stopped sandbox and creates the working directory", async () => {
		const fake = new FakeTangle();
		const provider = tangleProvider({ client: fake.client });
		const id = await provider.create(context);
		await provider.suspend?.(context, id);
		expect(fake.boxes.get(id)?.status).toBe("stopped");
		const sandbox = await provider.connect(context, id);
		expect(sandbox?.cwd).toBe("/home/agent");
		expect(fake.boxes.get(id)?.status).toBe("running");
		expect(await sandbox?.exists("/home/agent")).toBe(true);
	});

	test("connect waits for a provisioning sandbox instead of calling resume", async () => {
		const fake = new FakeTangle();
		const provider = tangleProvider({ client: fake.client });
		const id = await provider.create(context);
		const box = fake.boxes.get(id);
		if (!box) throw new Error("created sandbox missing from fake");
		box.status = "provisioning";
		const sandbox = await provider.connect(context, id);
		expect(sandbox?.cwd).toBe("/home/agent");
		expect(box.status).toBe("running");
		expect(box.resumeCalls).toBe(0);
		expect(box.waitCalls).toBe(1);
	});

	test("connect returns undefined when the sandbox is missing, deleted, or expired", async () => {
		const fake = new FakeTangle();
		const provider = tangleProvider({ client: fake.client });
		expect(await provider.connect(context, "missing")).toBeUndefined();
		const deleted = await provider.create(context);
		const deletedBox = fake.boxes.get(deleted);
		if (!deletedBox) throw new Error("deleted sandbox missing from fake");
		deletedBox.status = "deleted";
		expect(await provider.connect(context, deleted)).toBeUndefined();
		const expired = await provider.create(context);
		const expiredBox = fake.boxes.get(expired);
		if (!expiredBox) throw new Error("expired sandbox missing from fake");
		expiredBox.status = "expired";
		expect(await provider.connect(context, expired)).toBeUndefined();
	});

	test("suspend and destroy are no-ops when the sandbox is already gone", async () => {
		const fake = new FakeTangle();
		const provider = tangleProvider({ client: fake.client });
		await provider.suspend?.(context, "missing");
		await provider.destroy?.(context, "missing");
		const id = await provider.create(context);
		await provider.destroy?.(context, id);
		expect(await provider.connect(context, id)).toBeUndefined();
		await provider.destroy?.(context, id);
	});

	test("exec streams output, keeps stdout and stderr apart, and reports the exit code", async () => {
		const { sandbox } = await connected();
		const chunks: string[] = [];
		const result = await sandbox.exec(
			'echo "$GREETING"; echo oops >&2; exit 3',
			{
				cwd: sandbox.cwd,
				env: { GREETING: "hello" },
				onData: (chunk) => chunks.push(Buffer.from(chunk).toString()),
			},
		);
		expect(result).toEqual({
			exitCode: 3,
			timedOut: false,
			stdout: "hello\n",
			stderr: "oops\n",
		});
		expect(chunks.join("")).toContain("hello");
		expect(chunks.join("")).toContain("oops");
	});

	test("aborting kills the process and rejects exec", async () => {
		const { sandbox, fake } = await connected();
		const controller = new AbortController();
		const pending = sandbox.exec("sleep 30", {
			cwd: sandbox.cwd,
			signal: controller.signal,
		});
		await fake.waitForSpawn();
		controller.abort();
		await expect(pending).rejects.toThrow("aborted");
		expect(fake.lastProcess?.killed).toBe(true);
	});

	test("a timeout kills the command and reports it", async () => {
		const { sandbox, fake } = await connected();
		const result = await sandbox.exec("sleep 30", {
			cwd: sandbox.cwd,
			timeoutMs: 20,
		});
		expect(result).toMatchObject({ exitCode: null, timedOut: true });
		expect(fake.lastProcess?.killed).toBe(true);
	});

	test("files round trip, including binary content", async () => {
		const { sandbox } = await connected();
		const binary = Buffer.from([0, 1, 2, 255, 10]);
		await sandbox.mkdir("/home/agent/files/nested");
		await sandbox.writeFile("/home/agent/files/a.txt", "line one\n");
		await sandbox.writeFile(
			"/home/agent/files/blob.bin",
			binary.toString("binary"),
		);
		expect(
			Buffer.from(await sandbox.readFile("/home/agent/files/a.txt")).toString(),
		).toBe("line one\n");
		expect(await sandbox.readdir("/home/agent/files")).toEqual(
			expect.arrayContaining(["a.txt", "blob.bin", "nested"]),
		);
		expect(await sandbox.stat("/home/agent/files/nested")).toEqual({
			isDirectory: true,
		});
		expect(await sandbox.stat("/home/agent/files/a.txt")).toEqual({
			isDirectory: false,
		});
		expect(await sandbox.exists("/home/agent/files/missing")).toBe(false);
	});

	test("cwd must be an absolute path", () => {
		expect(() => tangleProvider({ cwd: "workspace" })).toThrow("absolute path");
	});
});

async function connected() {
	const fake = new FakeTangle();
	const provider = tangleProvider({ client: fake.client });
	const id = await provider.create(context);
	const sandbox = await provider.connect(context, id);
	if (!sandbox) throw new Error("new sandbox did not connect");
	return { fake, provider, id, sandbox };
}

type Status = SandboxInstance["status"];

class FakeTangle {
	readonly boxes = new Map<string, FakeBox>();
	readonly creates: unknown[] = [];
	lastProcess: FakeProcess | undefined;
	#next = 1;
	#spawned: (() => void) | undefined;

	readonly client = {
		create: async (options: { metadata?: Record<string, unknown> } = {}) => {
			this.creates.push(options);
			const id = `sbx-${this.#next++}`;
			const box = new FakeBox(id, this);
			this.boxes.set(id, box);
			return box.instance;
		},
		get: async (id: string) => this.boxes.get(id)?.instance ?? null,
		delete: async (id: string) => {
			const box = this.boxes.get(id);
			if (!box) {
				return { sandboxId: id, outcome: "already_absent" };
			}
			box.status = "deleted";
			this.boxes.delete(id);
			return { sandboxId: id, outcome: "destroyed" };
		},
	} as unknown as TangleClient;

	waitForSpawn(): Promise<void> {
		if (this.lastProcess) return Promise.resolve();
		return new Promise((resolve) => {
			this.#spawned = resolve;
		});
	}

	noteSpawn(process: FakeProcess) {
		this.lastProcess = process;
		this.#spawned?.();
	}
}

class FakeBox {
	status: Status = "running";
	error: string | undefined;
	resumeCalls = 0;
	waitCalls = 0;
	readonly files = new Map<string, { directory: boolean; content: Buffer }>();
	readonly instance: SandboxInstance;

	constructor(
		readonly id: string,
		private readonly owner: FakeTangle,
	) {
		this.files.set("/", { directory: true, content: Buffer.alloc(0) });
		const box = this;
		this.instance = {
			id,
			get status() {
				return box.status;
			},
			get error() {
				return box.error;
			},
			resume: async () => {
				this.resumeCalls += 1;
				this.status = "running";
			},
			waitFor: async () => {
				this.waitCalls += 1;
				this.status = "running";
			},
			stop: async () => {
				this.status = "stopped";
			},
			fs: {
				mkdir: async (path: string) => {
					this.ensureDir(path);
				},
				write: async (path: string, content: string) => {
					this.ensureDir(posix.dirname(path));
					this.files.set(path, {
						directory: false,
						content: Buffer.from(content),
					});
				},
				stat: async (path: string) => {
					const entry = this.files.get(path);
					if (!entry) throw missing(path);
					return { isDir: entry.directory };
				},
				list: async (path: string) => {
					const entry = this.files.get(path);
					if (!entry?.directory) throw missing(path);
					const prefix = path.endsWith("/") ? path : `${path}/`;
					return [...this.files.entries()]
						.filter(([candidate]) => {
							if (!candidate.startsWith(prefix)) return false;
							return !candidate.slice(prefix.length).includes("/");
						})
						.map(([candidate, value]) => ({
							name: candidate.slice(prefix.length),
							isDir: value.directory,
						}));
				},
				exists: async (path: string) => this.files.has(path),
				download: async (path: string, localPath: string) => {
					const entry = this.files.get(path);
					if (!entry || entry.directory) throw missing(path);
					const { writeFile } = await import("node:fs/promises");
					await writeFile(localPath, entry.content);
					return { sizeBytes: entry.content.length, sha256: "0" };
				},
			},
			process: {
				spawn: async (
					command: string,
					options: { cwd?: string; env?: Record<string, string> } = {},
				) => {
					const process = new FakeProcess(command, options);
					this.owner.noteSpawn(process);
					return process;
				},
			},
		} as unknown as SandboxInstance;
		Object.defineProperty(this.instance, "status", {
			get: () => this.status,
		});
		Object.defineProperty(this.instance, "error", {
			get: () => this.error,
		});
	}

	ensureDir(path: string) {
		const parts = path.split("/").filter(Boolean);
		let current = "";
		this.files.set("/", { directory: true, content: Buffer.alloc(0) });
		for (const part of parts) {
			current += `/${part}`;
			if (!this.files.has(current))
				this.files.set(current, { directory: true, content: Buffer.alloc(0) });
		}
	}
}

class FakeProcess {
	killed = false;
	#exit: { code: number } | undefined;
	#waiters: Array<() => void> = [];
	readonly pid = 42;
	readonly command: string;

	constructor(
		command: string,
		private readonly options: { cwd?: string; env?: Record<string, string> },
	) {
		this.command = command;
		if (!command.startsWith("sleep ")) {
			queueMicrotask(() => this.finish(this.run()));
		}
	}

	async status() {
		return {
			pid: this.pid,
			command: this.command,
			running: !this.#exit,
			exitCode: this.#exit?.code ?? 0,
		};
	}

	async wait() {
		if (!this.#exit)
			await new Promise<void>((resolve) => this.#waiters.push(resolve));
		return this.#exit?.code ?? 0;
	}

	async kill() {
		this.killed = true;
		this.finish(137);
	}

	async *logs() {
		if (!this.#exit)
			await new Promise<void>((resolve) => this.#waiters.push(resolve));
		if (this.killed) return;
		const result = this.run();
		if (result.stdout)
			yield { type: "stdout" as const, data: result.stdout, timestamp: 0 };
		if (result.stderr)
			yield { type: "stderr" as const, data: result.stderr, timestamp: 0 };
	}

	private run() {
		if (this.command.includes("echo")) {
			const greeting = this.options.env?.GREETING ?? "";
			return {
				code: this.command.includes("exit 3") ? 3 : 0,
				stdout: `${greeting}\n`,
				stderr: this.command.includes("oops") ? "oops\n" : "",
			};
		}
		return { code: 0, stdout: "", stderr: "" };
	}

	private finish(codeOrResult: number | { code: number }) {
		if (this.#exit) return;
		this.#exit = {
			code: typeof codeOrResult === "number" ? codeOrResult : codeOrResult.code,
		};
		for (const waiter of this.#waiters) waiter();
		this.#waiters = [];
	}
}

function missing(path: string) {
	return new SandboxError(`missing ${path}`, {
		code: "NOT_FOUND",
		status: 404,
	});
}
