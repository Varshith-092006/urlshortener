import mongoose from "mongoose";
import { config } from "./config.js";
import { logger } from "./logger.js";

export async function connectMongo() {
  await mongoose.connect(config.mongoUri, {
    serverSelectionTimeoutMS: 5000, // fail fast if MongoDB can't be found
    maxPoolSize: 20, // up to 20 queries in flight per copy
  });
  logger.info({ db: mongoose.connection.name }, "connected to mongodb");
  return mongoose.connection;
}

export const isMongoReady = () => mongoose.connection.readyState === 1;

export const disconnectMongo = () => mongoose.disconnect();
