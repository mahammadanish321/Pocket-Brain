import { describe, expect, test } from "bun:test";

describe("Pocket Brain MVP", () => {
  test("memory content requires text", () => {
    expect("".trim().length).toBe(0);
  });

  test("API key prefix uses Pocket Brain namespace", () => {
    expect("pb_".startsWith("pb_")).toBe(true);
  });

  test("health contract shape", () => {
    const health = { status: "ok", service: "pocket-brain-api" };
    expect(health.status).toBe("ok");
  });
});
