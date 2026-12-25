import { createApp } from "./app.js";
import { disconnectDb, prisma } from "./config/db.js";
import { env } from "./config/env.js";
import { logger } from "./lib/logger.js";
import { startOfferReaper, stopOfferReaper } from "./modules/dispatch/dispatch.service.js";
import { locationStore } from "./modules/locations/location.store.js";
import { realtimeHub } from "./modules/realtime/realtime.hub.js";

async function bootstrap() {
  // Ensure DB connection is ready and hydrate live spatial store
  await prisma.$connect();
  await locationStore.hydrateFromDb();

  // Re-bind active rider->order pairs for live SSE tracking after restarts
  const activeAssignedOrders = await prisma.order.findMany({
    where: {
      riderId: { not: null },
      status: { in: ["READY", "PICKED_UP"] },
    },
    select: { id: true, riderId: true },
  });
  for (const o of activeAssignedOrders) {
    if (o.riderId) realtimeHub.bindRiderToOrder(o.riderId, o.id);
  }

  // Start background subsystems
  locationStore.startBackgroundJobs();
  realtimeHub.startKeepalive();
  startOfferReaper();

  const app = createApp();
  const server = app.listen(env.PORT, () => {
    logger.info("Tomato Live backend started", {
      port: env.PORT,
      env: env.NODE_ENV,
      eval_hooks: env.ENABLE_EVAL_HOOKS,
      docs_url: `http://localhost:${env.PORT}/docs`,
    });
  });

  const shutdown = async (signal: string) => {
    logger.info("Shutting down gracefully", { signal });
    stopOfferReaper();
    realtimeHub.stopKeepalive();
    locationStore.stopBackgroundJobs();
    await locationStore.flushDirtyLocations();

    server.close(async () => {
      await disconnectDb();
      process.exit(0);
    });

    setTimeout(() => {
      logger.warn("Forced shutdown timeout reached");
      process.exit(1);
    }, 10000).unref();
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

bootstrap().catch((err) => {
  logger.error("Fatal startup error", { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
