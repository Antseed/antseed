import { describe, expect, it, vi } from "vitest";

import { readBodyWithLimit } from "../src/discovery/verification-utils.js";

function textFallbackResponse(text: string): Response {
  return {
    headers: new Headers(),
    body: null,
    text: async () => text,
  } as unknown as Response;
}

describe("verification utils", () => {
  it("counts bytes in the non-streaming body fallback", async () => {
    await expect(readBodyWithLimit(textFallbackResponse("é".repeat(2_049)), 4_096))
      .rejects.toThrow("Proof body exceeds 4096 bytes");
  });

  it("accepts non-streaming bodies within the byte limit", async () => {
    await expect(readBodyWithLimit(textFallbackResponse("é".repeat(2_048)), 4_096))
      .resolves.toBe("é".repeat(2_048));
  });

  it("rejects oversized declared content-length without awaiting body cancellation", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const response = {
      headers: new Headers({ "content-length": "8192" }),
      body: { cancel },
    } as unknown as Response;

    await expect(readBodyWithLimit(response, 4_096))
      .rejects.toThrow("Proof body exceeds 4096 bytes");
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("rejects oversized streamed bodies without awaiting reader cancellation", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const response = {
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: vi.fn().mockResolvedValueOnce({ done: false, value: new Uint8Array(4_097) }),
          cancel,
        }),
      },
    } as unknown as Response;

    await expect(readBodyWithLimit(response, 4_096))
      .rejects.toThrow("Proof body exceeds 4096 bytes");
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
