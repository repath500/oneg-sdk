import assert from "node:assert/strict";

/**
 * In-memory mock implementing the verified `@vercel/sandbox@5.4.1` Sandbox API surface.
 */
export function createMockVercelSdk(hooks = {}) {
  const createdCalls = [];
  const instances = [];

  class MockVercelSandbox {
    static async list(params) {
      if (hooks.onList) return hooks.onList(params, instances);
      const sandboxes = instances
        .filter((inst) => inst._deleteCalls === 0 && inst._stopCalls === 0)
        .map((inst) => ({
          name: inst.name,
          persistent: inst.persistent,
          createdAt: inst._createdAt,
          updatedAt: inst._createdAt,
          status: "running",
          tags: inst._tags ?? {},
        }));
      return {
        sandboxes,
        async toArray() {
          return sandboxes;
        },
      };
    }

    static async get({ name }) {
      if (hooks.onGet) return hooks.onGet(name, instances);
      const found = instances.find((inst) => inst.name === name);
      if (!found) {
        const err = new Error(`Sandbox not found: ${name}`);
        err.statusCode = 404;
        throw err;
      }
      return found;
    }

    static async create(params) {
      createdCalls.push(params);
      if (hooks.onCreate) {
        const custom = await hooks.onCreate(params);
        if (custom !== undefined) return custom;
      }

      /** @type {Map<string, { type: 'file' | 'dir' | 'symlink', content?: Buffer }>} */
      const fsMap = new Map([
        ["/", { type: "dir" }],
        ["/vercel", { type: "dir" }],
        ["/vercel", { type: "dir" }],
      ]);
      if (hooks.seedFs) hooks.seedFs(fsMap);

      const commandsRun = [];
      let deleteCalls = 0;
      let stopCalls = 0;

      function ensureParents(absPath) {
        const parts = absPath.split("/").filter(Boolean);
        let cur = "";
        for (let i = 0; i < parts.length - 1; i += 1) {
          cur += `/${parts[i]}`;
          if (!fsMap.has(cur)) fsMap.set(cur, { type: "dir" });
        }
      }

      const instance = {
        name: hooks.name ?? `sbx-vercel-${instances.length + 1}`,
        cwd: "/vercel",
        persistent: params.persistent,
        networkPolicy: params.networkPolicy,
        routes: [],
        _createdAt: hooks.createdAt ?? Date.now(),
        _tags: params.tags ? { ...params.tags } : {},
        ...(hooks.instanceProps ?? {}),
        _fsMap: fsMap,
        _commandsRun: commandsRun,
        get _deleteCalls() {
          return deleteCalls;
        },
        get _stopCalls() {
          return stopCalls;
        },
        fs: hooks.omitFs
          ? undefined
          : {
              async lstat(targetPath) {
                const entry = fsMap.get(targetPath);
                if (!entry) {
                  const err = new Error(`ENOENT: no such file or directory, lstat '${targetPath}'`);
                  err.code = "ENOENT";
                  throw err;
                }
                return {
                  size: entry.type === "file" ? (entry.content?.byteLength ?? 0) : 0,
                  isSymbolicLink: () => entry.type === "symlink",
                  isDirectory: () => entry.type === "dir",
                  isFile: () => entry.type === "file",
                };
              },
              async unlink(targetPath) {
                if (!fsMap.has(targetPath)) {
                  const err = new Error(`ENOENT: no such file or directory, unlink '${targetPath}'`);
                  err.code = "ENOENT";
                  throw err;
                }
                fsMap.delete(targetPath);
              },
              async readdir(dirPath, opts) {
                const dirEntry = fsMap.get(dirPath);
                if (!dirEntry || dirEntry.type !== "dir") {
                  const err = new Error(`ENOENT: no such file or directory, scandir '${dirPath}'`);
                  err.code = "ENOENT";
                  throw err;
                }
                const prefix = dirPath === "/" ? "/" : `${dirPath}/`;
                const children = new Map();
                for (const [p, entry] of fsMap.entries()) {
                  if (!p.startsWith(prefix)) continue;
                  const rest = p.slice(prefix.length);
                  if (!rest || rest.includes("/")) continue;
                  children.set(rest, entry);
                }
                if (opts?.withFileTypes) {
                  return [...children.entries()].map(([name, entry]) => ({
                    name,
                    isSymbolicLink: () => entry.type === "symlink",
                    isDirectory: () => entry.type === "dir",
                    isFile: () => entry.type === "file",
                  }));
                }
                return [...children.keys()];
              },
            },
        async mkDir(dirPath, opts) {
          if (hooks.onMkDir) await hooks.onMkDir(dirPath, opts, fsMap);
          // The real API creates one level. Hiding that let a setup bug pass.
          const parent = dirPath.slice(0, dirPath.lastIndexOf("/")) || "/";
          if (!["/", "/tmp", "/vercel"].includes(parent) && fsMap.get(parent)?.type !== "dir") {
            throw Object.assign(new Error("mkdir failed"), { response: { status: 400 } });
          }
          fsMap.set(dirPath, { type: "dir" });
        },
        async writeFiles(files) {
          if (hooks.onWriteFiles) await hooks.onWriteFiles(files, fsMap);
          for (const item of files) {
            assert.ok(Buffer.isBuffer(item.content), "Vercel writeFiles expects Buffer content");
            ensureParents(item.path);
            fsMap.set(item.path, { type: "file", content: Buffer.from(item.content) });
          }
        },
        async readFileToBuffer({ path: targetPath }) {
          if (hooks.onReadFileToBuffer) return hooks.onReadFileToBuffer(targetPath, fsMap);
          const entry = fsMap.get(targetPath);
          if (!entry || entry.type !== "file") return null;
          return Buffer.from(entry.content ?? Buffer.alloc(0));
        },
        async runCommand(runParams) {
          commandsRun.push(runParams);
          if (hooks.onRunCommand) return hooks.onRunCommand(runParams, fsMap);
          return {
            exitCode: 0,
            stdout: async () => `ran:${runParams.cmd}\n`,
            stderr: async () => "",
          };
        },
        async stop() {
          stopCalls += 1;
          if (hooks.onStop) return hooks.onStop(stopCalls);
          return { status: "stopped" };
        },
        ...(hooks.omitDelete
          ? {}
          : {
              async delete(opts) {
                deleteCalls += 1;
                if (hooks.onDelete) return hooks.onDelete(deleteCalls, opts);
              },
            }),
      };

      instances.push(instance);
      return instance;
    }
  }

  return { MockVercelSandbox, createdCalls, instances };
}
