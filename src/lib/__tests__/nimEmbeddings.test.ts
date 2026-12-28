import { describe, it, expect } from "vitest";
import {
  buildSemanticProductText,
  buildSemanticSupplierText,
  getNimConfig,
  parseNimEmbeddingsResponse,
  SEMANTIC_EMBEDDING_DIMENSIONS,
} from "../../../convex/embeddings";

describe("getNimConfig", () => {
  it("returns null without any API key", () => {
    expect(getNimConfig({})).toBeNull();
    expect(getNimConfig({ NIM_API_KEY: "" })).toBeNull();
  });

  it("uses defaults with NIM_API_KEY", () => {
    const cfg = getNimConfig({ NIM_API_KEY: "nvapi-test" });
    expect(cfg).toEqual({
      apiKey: "nvapi-test",
      baseUrl: "https://integrate.api.nvidia.com/v1",
      model: "nvidia/nv-embedqa-e5-v5",
    });
  });

  it("falls back to NVIDIA_API_KEY and honors overrides", () => {
    const cfg = getNimConfig({
      NVIDIA_API_KEY: "nvapi-alt",
      NIM_BASE_URL: "https://nim.selfhosted.local/v1/",
      NIM_EMBED_MODEL: "nvidia/nv-embed-v1",
    });
    expect(cfg?.apiKey).toBe("nvapi-alt");
    expect(cfg?.baseUrl).toBe("https://nim.selfhosted.local/v1");
    expect(cfg?.model).toBe("nvidia/nv-embed-v1");
  });
});

describe("parseNimEmbeddingsResponse", () => {
  const vec = (n: number, fill = 0.1) => Array.from({ length: n }, () => fill);

  it("sorts by index and returns vectors", () => {
    const json = {
      data: [
        { index: 1, embedding: vec(SEMANTIC_EMBEDDING_DIMENSIONS, 0.2) },
        { index: 0, embedding: vec(SEMANTIC_EMBEDDING_DIMENSIONS, 0.1) },
      ],
    };
    const out = parseNimEmbeddingsResponse(json);
    expect(out).not.toBeNull();
    expect(out![0][0]).toBe(0.1);
    expect(out![1][0]).toBe(0.2);
  });

  it("rejects wrong dimensions", () => {
    const json = { data: [{ index: 0, embedding: vec(128) }] };
    expect(parseNimEmbeddingsResponse(json)).toBeNull();
  });

  it("rejects non-finite values and malformed payloads", () => {
    expect(
      parseNimEmbeddingsResponse({ data: [{ index: 0, embedding: [NaN] }] })
    ).toBeNull();
    expect(parseNimEmbeddingsResponse({})).toBeNull();
    expect(parseNimEmbeddingsResponse(null)).toBeNull();
    expect(parseNimEmbeddingsResponse({ data: [] })).toBeNull();
  });
});

describe("semantic text builders", () => {
  it("joins product fields", () => {
    const text = buildSemanticProductText({
      name: "Wig For Woman",
      category: "Beauté",
      keywords: ["perruque", "lace"],
      shortDescription: "Long wigs",
      description: "High-temperature silk",
    });
    expect(text).toContain("Wig For Woman");
    expect(text).toContain("Beauté");
    expect(text).toContain("perruque");
    expect(text).toContain("High-temperature silk");
  });

  it("joins supplier fields", () => {
    const text = buildSemanticSupplierText({
      business_name: "Phone Gadgets",
      category: "Électronique",
      city: "Lagos",
      state: "Lagos",
      description: "Phones and accessories",
    });
    expect(text).toContain("Phone Gadgets");
    expect(text).toContain("Lagos");
    expect(text).toContain("Phones and accessories");
  });
});
