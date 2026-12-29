import {
  getDefaultAutoSelectFamilyAttemptTimeout,
  setDefaultAutoSelectFamilyAttemptTimeout,
} from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scratchDir } from "../../tests/helpers/scratchDirs";
import { CONNECT_ATTEMPT_TIMEOUT_MS, ensureConnectAttemptTimeout } from "./networkConnectTimeout";
import { catalogRefreshesSettled, createModelRuntime } from "./pi/modelRuntime";
import { createPiSessionFactory } from "./pi/session";

const initial = getDefaultAutoSelectFamilyAttemptTimeout();
afterEach(async () => {
  await catalogRefreshesSettled();
  setDefaultAutoSelectFamilyAttemptTimeout(initial);
});

describe("per-address TCP connect attempt timeout", () => {
  it("raises Node's 250 ms default to 2 seconds and keeps any larger explicit value", () => {
    setDefaultAutoSelectFamilyAttemptTimeout(250);
    expect(ensureConnectAttemptTimeout()).toBe(CONNECT_ATTEMPT_TIMEOUT_MS);
    expect(getDefaultAutoSelectFamilyAttemptTimeout()).toBe(2_000);

    setDefaultAutoSelectFamilyAttemptTimeout(5_000);
    expect(ensureConnectAttemptTimeout()).toBe(5_000);
    expect(getDefaultAutoSelectFamilyAttemptTimeout()).toBe(5_000);
  });

  it("applies the 2-second per-address timeout when creating a Pi runtime or session factory", async () => {
    const dir = scratchDir("infinitary-3394-timeout-");

    setDefaultAutoSelectFamilyAttemptTimeout(250);
    await createModelRuntime({
      authPath: join(dir, "auth.json"),
      modelsPath: join(dir, "models.json"),
    });
    expect(getDefaultAutoSelectFamilyAttemptTimeout()).toBe(CONNECT_ATTEMPT_TIMEOUT_MS);

    setDefaultAutoSelectFamilyAttemptTimeout(250);
    createPiSessionFactory({ agentDir: join(dir, "agent") });
    expect(getDefaultAutoSelectFamilyAttemptTimeout()).toBe(CONNECT_ATTEMPT_TIMEOUT_MS);
  });
});
