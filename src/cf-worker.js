import { DurableObject } from "cloudflare:workers";

const INTERNAL_PORT = 8787;

/**
 * SQLite-backed Durable Object (supported on Cloudflare Workers Free Plan).
 * Lazily imports Express + Mongoose inside the Durable Object (30s CPU ceiling)
 * so the stateless edge Worker stays minimal (<1ms parse CPU) and a single
 * MongoDB Atlas Mongoose connection pool is reused across requests.
 */
export class ZuskoBackendDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.bootPromise = null;
    this.handleAsNodeRequest = null;
    this.runWithWorkerContext = null;
    this.syncEnv = null;
  }

  async ensureBootstrapped() {
    if (this.handleAsNodeRequest) return;
    if (this.bootPromise) return this.bootPromise;

    this.bootPromise = this.ctx.blockConcurrencyWhile(async () => {
      if (this.handleAsNodeRequest) return;

      const runtimeMod = await import("../utils/runtime.js");
      runtimeMod.markCloudflareWorkerRuntime();
      runtimeMod.syncProcessEnvFromWorkerEnv(this.env);
      this.syncEnv = runtimeMod.syncProcessEnvFromWorkerEnv;
      this.runWithWorkerContext = runtimeMod.runWithWorkerContext;

      const [{ default: http }, cfNodeMod, dbMod, serverMod] = await Promise.all([
        import("node:http"),
        import("cloudflare:node"),
        import("../config/db.js"),
        import("../server.js"),
      ]);

      try {
        await dbMod.connectDB(2, 300);
      } catch (err) {
        console.warn(
          "[ZuskoBackendDO] Initial MongoDB connect deferred:",
          err?.message || err
        );
      }

      const httpServer = http.createServer(serverMod.app);
      await new Promise((resolve) => {
        httpServer.listen(INTERNAL_PORT, resolve);
      });

      this.httpServer = httpServer;
      this.handleAsNodeRequest = cfNodeMod.handleAsNodeRequest;
    });

    try {
      await this.bootPromise;
    } catch (err) {
      this.bootPromise = null;
      throw err;
    }
  }

  async fetch(request) {
    await this.ensureBootstrapped();
    this.syncEnv?.(this.env);

    const doExecContext = {
      waitUntil: (promise) => this.ctx.waitUntil(promise),
      passThroughOnException: () => {},
    };

    return this.runWithWorkerContext(
      (promise) => this.ctx.waitUntil(promise),
      () =>
        this.handleAsNodeRequest(
          { port: INTERNAL_PORT },
          request,
          this.env,
          doExecContext
        )
    );
  }
}

export default {
  async fetch(request, env, _ctx) {
    const singletonId = env.ZUSKO_BACKEND_DO.idFromName("zusko-api-primary-v1");
    const stub = env.ZUSKO_BACKEND_DO.get(singletonId);
    return stub.fetch(request);
  },
};
