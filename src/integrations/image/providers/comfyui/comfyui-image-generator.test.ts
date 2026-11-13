import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { ComfyUIImageGenerator } from "@src/integrations/image/providers/comfyui/comfyui-image-generator.ts";

const WORKFLOW = {
  "3": {
    class_type: "KSampler",
    inputs: { seed: 1, steps: 20, cfg: 7, denoise: 1 },
  },
  "5": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512 } },
  "6": { class_type: "CLIPTextEncode", inputs: { text: "template", clip: ["4", 1] } },
  "9": { class_type: "SaveImage", inputs: { images: ["8", 0] } },
};

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

interface MockComfyUICalls {
  prompt: Record<string, { inputs: Record<string, unknown> }> | null;
  polls: number;
}

/** 端口为 0 时由系统分配，Addr 联合类型需要收窄成 TCP 地址。 */
function serverPort(server: Deno.HttpServer): number {
  return (server.addr as Deno.NetAddr).port;
}

/**
 * 起一个最小 ComfyUI 兼容服务：第一次查 history 返回空，第二次返回图片。
 */
function startMockComfyUI(): {
  server: Deno.HttpServer;
  calls: MockComfyUICalls;
} {
  const calls: MockComfyUICalls = { prompt: null, polls: 0 };

  const server = Deno.serve({ port: 0 }, async (request) => {
    const url = new URL(request.url);

    if (url.pathname === "/prompt" && request.method === "POST") {
      const body = await request.json() as {
        prompt: Record<string, { inputs: Record<string, unknown> }>;
      };
      calls.prompt = body.prompt;
      return Response.json({ prompt_id: "p1", number: 1 });
    }

    if (url.pathname === "/history/p1") {
      calls.polls += 1;
      if (calls.polls < 2) return Response.json({});
      return Response.json({
        p1: {
          status: { status_str: "success", completed: true },
          outputs: {
            "9": { images: [{ filename: "out.png", subfolder: "", type: "output" }] },
          },
        },
      });
    }

    if (url.pathname === "/view") {
      return new Response(PNG_BYTES, {
        headers: { "content-type": "image/png" },
      });
    }

    return new Response("not found", { status: 404 });
  });

  return { server, calls };
}

async function withGenerator(
  workflow: unknown,
  run: (
    generator: ComfyUIImageGenerator,
    calls: MockComfyUICalls,
  ) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  const workflowPath = `${dir}/workflow.json`;
  await Deno.writeTextFile(workflowPath, JSON.stringify(workflow));

  const { server, calls } = startMockComfyUI();
  const generator = new ComfyUIImageGenerator({
    baseUrl: `http://127.0.0.1:${serverPort(server)}`,
    workflowPath,
    promptNode: "6",
    promptInput: "text",
    sizeNode: "5",
    seedNode: "3",
    timeoutMs: 5000,
    pollIntervalMs: 1,
  });

  try {
    await run(generator, calls);
  } finally {
    await server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("ComfyUIImageGenerator injects prompt, size and seed then returns data uri", async () => {
  await withGenerator(WORKFLOW, async (generator, calls) => {
    await generator.initialize();
    const result = await generator.generate({
      prompt: "奶油风客厅，原木家具",
      size: "1024*768",
      seed: 42,
    });

    const base64 = btoa(String.fromCharCode(...PNG_BYTES));
    assertEquals(result, `data:image/png;base64,${base64}`);

    const inputs = calls.prompt!;
    assertEquals(inputs["6"].inputs.text, "奶油风客厅，原木家具");
    assertEquals(inputs["5"].inputs.width, 1024);
    assertEquals(inputs["5"].inputs.height, 768);
    assertEquals(inputs["3"].inputs.seed, 42);
    // 模板本身不能被污染
    assertEquals(WORKFLOW["6"].inputs.text, "template");
  });
});

Deno.test("ComfyUIImageGenerator falls back to title prompt when prompt is absent", async () => {
  await withGenerator(WORKFLOW, async (generator, calls) => {
    await generator.initialize();
    await generator.generate({ title: "小户型收纳", prompt_text_zh: "浅色木质" });

    const text = calls.prompt!["6"].inputs.text as string;
    assertStringIncludes(text, "小户型收纳");
    assertStringIncludes(text, "浅色木质");
  });
});

Deno.test("ComfyUIImageGenerator reports missing node id", async () => {
  const dir = await Deno.makeTempDir();
  const workflowPath = `${dir}/workflow.json`;
  await Deno.writeTextFile(workflowPath, JSON.stringify(WORKFLOW));

  const generator = new ComfyUIImageGenerator({
    baseUrl: "http://127.0.0.1:1",
    workflowPath,
    promptNode: "99",
    promptInput: "text",
  });

  try {
    await generator.initialize();
    const error = await assertRejects(
      () => generator.generate({ prompt: "x" }),
    );
    assertStringIncludes((error as Error).message, "找不到节点 99");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("ComfyUIImageGenerator rejects workflow exported in UI format", async () => {
  const uiFormat = {
    nodes: [{ id: 1, type: "KSampler" }],
    links: [],
    version: 0.4,
  };

  const dir = await Deno.makeTempDir();
  const workflowPath = `${dir}/ui.json`;
  await Deno.writeTextFile(workflowPath, JSON.stringify(uiFormat));

  const generator = new ComfyUIImageGenerator({
    baseUrl: "http://127.0.0.1:1",
    workflowPath,
    promptNode: "6",
    promptInput: "text",
  });

  try {
    const error = await assertRejects(() => generator.initialize());
    assertStringIncludes((error as Error).message, "API 格式");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("ComfyUIImageGenerator times out when history never completes", async () => {
  const dir = await Deno.makeTempDir();
  const workflowPath = `${dir}/workflow.json`;
  await Deno.writeTextFile(workflowPath, JSON.stringify(WORKFLOW));

  const server = Deno.serve({ port: 0 }, (request) => {
    const url = new URL(request.url);
    if (url.pathname === "/prompt") {
      return Response.json({ prompt_id: "p1" });
    }
    return Response.json({});
  });

  const generator = new ComfyUIImageGenerator({
    baseUrl: `http://127.0.0.1:${serverPort(server)}`,
    workflowPath,
    promptNode: "6",
    promptInput: "text",
    timeoutMs: 30,
    pollIntervalMs: 5,
  });

  try {
    await generator.initialize();
    const error = await assertRejects(() => generator.generate({ prompt: "x" }));
    assertStringIncludes((error as Error).message, "超时");
  } finally {
    await server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});
