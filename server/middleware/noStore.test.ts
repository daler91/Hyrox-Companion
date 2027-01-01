import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";

import { noStore } from "./noStore";

describe("noStore", () => {
  const app = express();
  app.use("/api/v1", noStore);
  app.get("/api/v1/timeline", (_req, res) => {
    res.json([]);
  });
  app.get("/api/v1/stream", (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.end();
  });
  app.get("/", (_req, res) => {
    res.send("page");
  });

  it.each([
    ["an answer", "/api/v1/timeline", 200],
    ["a path no route serves", "/api/v1/missing", 404],
  ])("keeps %s out of HTTP caches", async (_label, path, status) => {
    const res = await request(app).get(path);

    expect(res.status).toBe(status);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("lets a route choose its own Cache-Control", async () => {
    const res = await request(app).get("/api/v1/stream");

    expect(res.headers["cache-control"]).toBe("no-cache");
  });

  it("leaves responses outside the API alone", async () => {
    const res = await request(app).get("/");

    expect(res.headers["cache-control"]).toBeUndefined();
  });
});
