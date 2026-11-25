import { assertEquals, assertRejects } from "@std/assert";
import { ImageGeneratorType } from "@src/core/ports/image-generator.ts";
import { WeixinArticleCoverService } from "@src/features/weixin-article/services/article-cover.service.ts";

Deno.test("cover service records generated cover details", async () => {
  const uploaded: string[] = [];
  const service = new WeixinArticleCoverService(
    {
      uploadImage: async (url: string) => {
        uploaded.push(url);
        return "media-generated";
      },
    },
    {
      getGenerator: async () => ({
        initialize: async () => {},
        refresh: async () => {},
        saveToFile: async () => {},
        generate: async () => "https://example.com/cover.png",
      }),
    },
    "interior",
    "qwen-image-2.0-pro",
    ImageGeneratorType.ALIYUN_POSTER,
  );

  const result = await service.generateCover("AI速递 | 新模型发布");

  assertEquals(result.mediaId, "media-generated");
  assertEquals(result.generated, true);
  assertEquals(result.fallback, false);
  assertEquals(result.model, "qwen-image-2.0-pro");
  assertEquals(result.imageUrl, "https://example.com/cover.png");
  assertEquals(uploaded, ["https://example.com/cover.png"]);
});

Deno.test("cover service records fallback reason", async () => {
  const uploaded: string[] = [];
  const service = new WeixinArticleCoverService(
    {
      uploadImage: async (url: string) => {
        uploaded.push(url);
        return "media-default";
      },
    },
    {
      getGenerator: async () => ({
        initialize: async () => {},
        refresh: async () => {},
        saveToFile: async () => {},
        generate: async () => {
          throw new Error("task failed");
        },
      }),
    },
    "interior",
    "qwen-image-2.0-pro",
    ImageGeneratorType.ALIYUN_POSTER,
    undefined,
    {},
    "media-fallback",
  );

  const result = await service.generateCover("AI速递 | 新模型发布");

  assertEquals(result.mediaId, "media-fallback");
  assertEquals(result.generated, false);
  assertEquals(result.fallback, true);
  assertEquals(result.error, "task failed");
  assertEquals(uploaded, []);
});

Deno.test("cover service falls back when image generation hangs", async () => {
  const uploaded: string[] = [];
  const service = new WeixinArticleCoverService(
    {
      uploadImage: async (url: string) => {
        uploaded.push(url);
        return "media-default";
      },
    },
    {
      getGenerator: async () => ({
        initialize: async () => {},
        refresh: async () => {},
        saveToFile: async () => {},
        generate: () => new Promise<string>(() => {}),
      }),
    },
    "interior",
    "qwen-image-2.0-pro",
    ImageGeneratorType.ALIYUN_POSTER,
    undefined,
    {
      generationMs: 5,
    },
    "media-fallback",
  );

  const result = await service.generateCover("AI速递 | 新模型发布");

  assertEquals(result.mediaId, "media-fallback");
  assertEquals(result.generated, false);
  assertEquals(result.fallback, true);
  assertEquals(result.error, "封面图片生成超时");
  assertEquals(uploaded, []);
});

Deno.test("cover service fails loudly when generation fails and no default cover is configured", async () => {
  const service = new WeixinArticleCoverService(
    {
      uploadImage: async () => "media-default",
    },
    {
      getGenerator: async () => ({
        initialize: async () => {},
        refresh: async () => {},
        saveToFile: async () => {},
        generate: async () => {
          throw new Error("task failed");
        },
      }),
    },
    "interior",
    "qwen-image-2.0-pro",
    ImageGeneratorType.ALIYUN_POSTER,
  );

  await assertRejects(
    () => service.generateCover("AI速递 | 新模型发布"),
    Error,
    "封面生成失败",
  );
});
