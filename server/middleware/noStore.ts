import type { RequestHandler } from "express";

/**
 * Keeps API responses out of every HTTP cache.
 *
 * They hold the athlete's training, health and chat data. Without a header, a
 * CDN rule could share one athlete's response with another, and the browser
 * keeps a copy on disk that signing out cannot delete: clearUserLocalData
 * (client/src/lib/userLocalData.ts) reaches Cache Storage, not the HTTP cache.
 *
 * Offline use is unaffected. The service worker's `api-cache` is Cache Storage,
 * and Workbox decides what goes in it by status code, not by this header.
 */
export const noStore: RequestHandler = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
};
