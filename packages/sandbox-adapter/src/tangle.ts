import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import {
	type CreateSandboxOptions,
	type Process,
	SandboxError,
	type SandboxInstance,
	Sandbox as TangleClient,
} from "@tangle-network/sandbox";
import type {
	Sandbox,
	SandboxActorContext,
	SandboxExecOptions,
	SandboxExecResult,
	SandboxProvider,
} from "./index.js";

/** Metadata key stored on every sandbox this provider creates. */
export const TANGLE_ACTOR_METADATA_KEY = "dev.rivet.sandbox-adapter.actor-id";

export interface TangleProviderOptions {
	/**
	 * Defaults to `new Sandbox()`, which reads `TANGLE_API_KEY` and talks to
	 * `https://sandbox.tangle.tools`.
	 */
	client?: TangleClient;
	/**
	 * Options for `client.create`, or a function that returns them for the
	 * owning Actor. Defaults to `{ agent: false }`, which keeps files and
	 * processes and does not provision Tangle's own coding agent.
	 */
	create?:
		| CreateSandboxOptions
		| ((
				c: SandboxActorContext,
		  ) => CreateSandboxOptions | Promise<CreateSandboxOptions>);
	/**
	 * Working directory inside the sandbox, created when the Actor connects.
	 * Defaults to `/home/agent`, the agent user's home directory.
	 */
	cwd?: string;
}

/**
 * Runs an agent's file and shell tools in a Tangle sandbox. The sandbox is
 * stopped while the actor sleeps and deleted when the actor is destroyed.
 */
export function tangleProvider(
	options: TangleProviderOptions = {},
): SandboxProvider {
	const cwd = posix.normalize(options.cwd ?? "/home/agent");
	if (!posix.isAbsolute(cwd))
		throw new Error(`tangle cwd must be an absolute path, received ${cwd}`);
	let client = options.client;
	const tangle = () => {
		client ??= new TangleClient();
		return client;
	};
	return {
		name: "tangle",
		cwd,
		create: async (c) => {
			const requested =
				typeof options.create === "function"
					? await options.create(c)
					: options.create;
			const box = await tangle().create({
				agent: false,
				...requested,
				metadata: {
					[TANGLE_ACTOR_METADATA_KEY]: c.actorId,
					...requested?.metadata,
				},
			});
			return box.id;
		},
		connect: async (_c, id) => {
			const box = await tangle().get(id);
			if (!box || isGone(box.status)) return undefined;
			if (box.status === "failed")
				throw new Error(
					`tangle sandbox ${id} failed${box.error ? `: ${box.error}` : ""}`,
				);
			// `resume()` is documented for a stopped sandbox. A create that is
			// still pending or provisioning is waited on instead.
			if (box.status === "stopped") await box.resume();
			else if (box.status !== "running") await box.waitFor("running");
			await box.fs.mkdir(cwd, { recursive: true });
			return tangleSandbox(box, cwd);
		},
		suspend: async (_c, id) => {
			const box = await ignoreMissing(() => tangle().get(id));
			if (!box || isGone(box.status) || box.status === "stopped") return;
			await ignoreMissing(() => box.stop());
		},
		destroy: async (_c, id) => {
			await ignoreMissing(() => tangle().delete(id));
		},
	};
}

function tangleSandbox(box: SandboxInstance, cwd: string): Sandbox {
	return {
		cwd,
		exec: (command, options) => exec(box, command, options),
		readFile: (path) => readBinary(box, path),
		writeFile: async (path, content) => {
			await box.fs.write(path, content);
		},
		mkdir: (path) => box.fs.mkdir(path, { recursive: true }),
		stat: async (path) => ({
			isDirectory: (await box.fs.stat(path)).isDir,
		}),
		readdir: async (path) =>
			(await box.fs.list(path, { all: true })).map((entry) => entry.name),
		exists: (path) => box.fs.exists(path),
	};
}

/**
 * `box.exec` returns output only when the command ends, and aborting its
 * signal cancels the client wait without a documented process kill. Commands
 * therefore run through `process.spawn`, which streams logs and can be killed.
 */
async function exec(
	box: SandboxInstance,
	command: string,
	options: SandboxExecOptions,
): Promise<SandboxExecResult> {
	if (options.signal?.aborted) throw new Error("aborted");
	const proc = await box.process.spawn(command, {
		cwd: options.cwd,
		env: options.env,
		// 0 means no timeout. The adapter applies its own deadline below.
		timeoutMs: 0,
	});
	const stdout: Uint8Array[] = [];
	const stderr: Uint8Array[] = [];
	let ended: "aborted" | "timeout" | undefined;
	const kill = (reason: "aborted" | "timeout") => {
		if (ended) return;
		ended = reason;
		void proc.kill("SIGKILL", { tree: true }).catch(() => {});
	};
	const abort = () => kill("aborted");
	options.signal?.addEventListener("abort", abort, { once: true });
	const timer = options.timeoutMs
		? setTimeout(() => kill("timeout"), options.timeoutMs)
		: undefined;
	try {
		const logs = collectLogs(proc, stdout, stderr, options.onData);
		const [exitCode] = await Promise.all([proc.wait(), logs]);
		if (ended === "aborted" || options.signal?.aborted)
			throw new Error("aborted");
		if (ended === "timeout")
			return {
				exitCode: null,
				timedOut: true,
				stdout: Buffer.concat(stdout).toString(),
				stderr: Buffer.concat(stderr).toString(),
			};
		return {
			exitCode,
			timedOut: false,
			stdout: Buffer.concat(stdout).toString(),
			stderr: Buffer.concat(stderr).toString(),
		};
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", abort);
	}
}

async function collectLogs(
	proc: Process,
	stdout: Uint8Array[],
	stderr: Uint8Array[],
	onData: SandboxExecOptions["onData"],
): Promise<void> {
	for await (const entry of proc.logs()) {
		if (entry.type === "gap") {
			// TODO: Tangle documents `gap` as dropped unread output and does not
			// document a way to recover the missing bytes. Fail instead of
			// returning a truncated transcript.
			throw new Error(
				`tangle process ${proc.pid} dropped ${entry.missedBytes ?? "some"} bytes of output`,
			);
		}
		const chunk = Buffer.from(entry.data);
		(entry.type === "stdout" ? stdout : stderr).push(chunk);
		onData?.(chunk);
	}
}

/**
 * The SDK reads files as UTF-8 and downloads binary content to a local path.
 * There is no documented in-memory binary read, so this downloads to a
 * temporary file and returns the bytes.
 */
async function readBinary(
	box: SandboxInstance,
	path: string,
): Promise<Uint8Array> {
	const directory = await mkdtemp(join(tmpdir(), "rivet-tangle-"));
	const local = join(directory, "file");
	try {
		await box.fs.download(path, local);
		return new Uint8Array(await readFile(local));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

function isGone(status: SandboxInstance["status"]): boolean {
	return status === "deleted" || status === "expired";
}

function isMissing(error: unknown): boolean {
	return error instanceof SandboxError && error.catalogCode === "NOT_FOUND";
}

async function ignoreMissing<T>(
	operation: () => Promise<T>,
): Promise<T | undefined> {
	try {
		return await operation();
	} catch (error) {
		if (!isMissing(error)) throw error;
		return undefined;
	}
}
