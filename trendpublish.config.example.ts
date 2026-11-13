import { defineConfig } from "@src/utils/config/define-config.ts";

export default defineConfig({
  /**
   * 服务配置。
   *
   * `apiKey` 用于 JSON-RPC 接口鉴权：
   * Authorization: Bearer <apiKey>
   */
  server: {
    apiKey: "change-me",
    port: 8000,
  },

  /**
   * 外部服务凭证。
   *
   * 这里只放凭证和 provider 默认参数。功能是否启用、使用哪个 provider、
   * 使用什么参数，都放在 `features.article` 里。
   */
  providers: {
    /**
     * 全文章链路默认使用的 LLM。
     *
     * 排序、摘要、标题生成、动态模板和 AI 提示词都会使用这组配置。
     * 这里支持任意 OpenAI Chat Completions 兼容接口。
     */
    ai: {
      // Kaggle 免费 GPU（llama-server）走 cloudflared 隧道；隧道地址每次会话都会变，
      // 会话一停就作废。apiKey 是启动 llama-server 时加的 --api-key。
      baseUrl: "https://<文本隧道地址>/v1",
      apiKey: "<llama-server 的 api-key>",
      model: "/kaggle/working/Qwen3.8-27B-Uncensored-IQ4_XS.gguf",
      // baseUrl: "https://api.deepseek.com/v1",
      // apiKey: "",
      // model: "deepseek-chat",
      // 长上下文步骤（动态模板、质量审稿）可能需要更久，默认 300 秒。
      timeoutMs: 300000,
      // HTTP 层最大尝试次数。用于抵抗偶发 TLS/网络抖动；模型慢时仍优先提高 timeoutMs。
      maxAttempts: 2,
    },

    /**
     * 内容抓取 provider 凭证。
     *
     * 装修内容默认使用 `direct`：项目服务器直接读取公开的国内网页，
     * 不需要第三方抓取服务或 API Key。
     */

    /**
     * 图片生成凭证。
     *
     * 支持阿里云图片生成和 MiniMax 图片生成。
     *
     * 功能里 `provider: "dashscope"` 时读取 dashscope.apiKey；
     * 功能里 `provider: "minimax"` 时读取 minimax.apiKey。
     */
    image: {
      dashscope: {
        apiKey: "",
      },
      minimax: {
        apiKey: "",
        apiHost: "https://api.minimax.io",
      },
      /**
       * Kaggle 上 ComfyUI 的 Flux.1-dev 出图（可选）。
       *
       * 启用方式：把 features.article.cover.provider 或 bodyImages.provider 写成 "comfyui"。
       * 工作流模板必须是 ComfyUI 里「另存为 API 格式」导出的 JSON，界面格式无法提交。
       * 节点 id 在导出的 JSON 里看：提示词节点通常是 CLIPTextEncode，宽高节点是 EmptyLatentImage。
       *
       * baseUrl 填当前 Kaggle 会话的图片隧道地址（每次会话都会变，会话一停就作废），
       * 不要填 127.0.0.1:8188——Kaggle 没有公网 IP，Mac 上的项目够不到它里面的本机地址。
       * 下面的 workflowPath / 节点号是 Flux 奶油原木模板 workflows/flux-cream-wood.json
       * 对应的值；timeoutMs 必须大于 300 秒，Flux 一张约 197 秒。
       */
      comfyui: {
        baseUrl: "https://<图片隧道地址>",
        workflowPath: "workflows/flux-cream-wood.json",
        promptNode: "5",
        promptInput: "text",
        negativeNode: "",
        negativeInput: "text",
        sizeNode: "7",
        widthInput: "width",
        heightInput: "height",
        seedNode: "9",
        seedInput: "seed",
        timeoutMs: 300000,
        pollIntervalMs: 5000,
      },
    },

    /**
     * 发布凭证。
     *
     * 只有 `features.article.dryRun` 为 false，也就是真正发布到公众号时才必填。
     */
    publish: {
      weixin: {
        appId: "",
        appSecret: "",
        author: "筑家录",
        needOpenComment: true,
        onlyFansCanComment: false,
        /**
         * 多公众号矩阵预留。
         *
         * 单公众号可以只填上面的 appId/appSecret。
         * 多公众号时在这里配置多个账号，再在
         * features.article.publisher.accountId 里选择本次发布目标。
         */
        accounts: {
          // main: {
          //   appId: "",
          //   appSecret: "",
          //   author: "筑家录",
          // },
          // lab: {
          //   appId: "",
          //   appSecret: "",
          //   author: "AI Lab",
          // },
        },
      },
      /**
       * Cloudflare Worker 没有固定出口 IP。真实发布建议让 Cloudflare 调用
       * 固定 IP 机器上的 weixin-relay。
       *
       * relay 只保存自己的 API key，不保存公众号凭证；主服务会把本次发布
       * 选择的微信 appId/appSecret 随请求透传给 relay。
       */
      weixinRelay: {
        url: "",
        token: "",
      },
    },

    /**
     * 通知凭证。
     *
     * 在这里填写 webhook 不会自动开启通知。是否开启通知由
     * `features.article.notifications.channels` 决定。
     */
    notify: {
      bark: {
        url: "",
      },
      dingtalk: {
        webhook: "",
      },
      feishu: {
        webhookUrl: "",
      },
    },

    /**
     * 文章去重使用的 embedding 凭证。
     *
     * 是否启用去重由 `features.article.deduplication.enabled` 决定。
     */
    vector: {
      embedding: {
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        apiKey: "",
        model: "text-embedding-v3",
      },
    },
  },

  /**
   * 抓取路由分组。
   *
   * `sources` 里的数据源可以是普通 URL，也可以带分组前缀：
   * - "https://example.com" 使用 `default` 分组
   * - "domestic:https://example.cn/article" 使用 `domestic` 分组直连网页
   *
   * 分组里的 provider 会按顺序 fallback。谁先返回内容，就使用谁的结果。
   * `direct` 不依赖外部抓取服务，适合公开的国内装修网站。
   */
  fetchGroups: {
    default: ["direct"],
    domestic: ["direct"],
    rss: ["rss"],
  },

  /**
   * 功能配置。
   *
   * 当前项目主流程聚焦微信公众号文章发布。
   */
  features: {
    article: {
      /**
       * 文章数据源列表。
       *
       * 新手可以先只写普通 URL。只有某个数据源需要指定抓取策略时，
       * 再添加 `group:url` 前缀。
       */
      sources: [
        // RSS 是主力：一次返回多条带标题、链接和发布时间的文章。
        "rss:https://www.sj33.cn/rss",
        "rss:https://www.archcollege.com/feed",
        "rss:https://www.designboom.com/feed/",
        "rss:https://www.dezeen.com/feed/",
        // `direct` 只能读单篇文章详情页，不要放首页或列表页。
        "domestic:https://www.0x08.org/posts/interior-decorating-material",
      ],

      /**
       * 发布 provider 选择。
       *
       * - 本地/Docker 固定 IP 直连微信：`weixin`
       * - Cloudflare 等无固定出口 IP 环境：`weixin-relay`
       */
      publisher: {
        provider: "weixin",
        // 多公众号发布目标。默认账号留空；使用 accounts 时填写 "main"、"lab" 等 accountId。
        accountId: "",
      },

      /**
       * 微信文章渲染配置。
       *
       * `template` 控制视觉模板。使用 `dynamic` 时，AI 会根据本次文章列表
       * 实时生成微信兼容的内联 HTML。
       *
       * `promptProfile` 控制内容口径，会统一影响排序、摘要、标题、动态排版、
       * 封面提示词和正文配图提示词。
       */
      renderer: {
        template: "dynamic",
        promptProfile: "interior",
      },

      /**
       * 每次发布保留多少篇排序后的文章。
       */
      count: 10,

      /**
       * 安全本地模式。
       *
       * true: 只生成 HTML artifact，不上传图片、不发布到公众号。
       * 本地/Docker 会写入 `src/temp`，Cloudflare 会写入 R2。
       * false: 上传图片并发布 / 创建微信公众号草稿。
       */
      dryRun: true,

      /**
       * 工作流通知。
       *
       * 留空表示关闭通知。需要开启时，在 channels 中加入渠道名，并配置
       * 对应 `providers.notify.*` 凭证：
       * ["bark"]、["dingtalk"]、["feishu"]，也可以组合多个渠道。
       */
      notifications: {
        channels: [],
      },

      /**
       * 封面图生成。
       *
       * provider 可选：
       * - "dashscope": 阿里云图片生成，例如 qwen-image-2.0-pro
       * - "minimax": MiniMax 图片生成，例如 image-01
       * - "comfyui": Kaggle 上 ComfyUI 的 Flux.1-dev 出图，模型由工作流决定
       *
       * 如果 provider 未配置或生成失败，流程会回退到内置默认封面。
       */
      cover: {
        enabled: true,
        provider: "comfyui",
        // ComfyUI 的模型由工作流模板决定，这里留空。
        model: "",
      },

      /**
       * 正文 AI 配图。
       *
       * mode:
       * - "off": 不生成正文配图。
       * - "missing": 只给没有抓取到原文图片的文章补图。
       * - "all": 每篇文章都尝试生成正文配图。
       */
      bodyImages: {
        mode: "off",
        provider: "comfyui",
        // ComfyUI 的模型由工作流模板决定，这里留空。
        model: "",
        count: 1,
        size: "1024*1024",
      },

      /**
       * 文章向量去重。
       *
       * 开启后会计算文章 embedding，并和历史向量做相似度对比。
       * 本地/Docker 默认使用 SQLite，Cloudflare 原生模式使用 D1。
       * SQLite 会自动执行内置建表 SQL；Cloudflare D1 使用 migrations 目录。
       */
      deduplication: {
        enabled: false,
        embeddingProvider: "dashscope",
        vectorStore: "sqlite",
      },

      /**
       * 数据源截断。
       *
       * 所有抓取 provider 都统一生效：普通网页、RSS、Twitter 都会先过滤旧内容，
       * 再限制每个源进入选题/排序的数量，避免历史内容或超大 RSS 源拖垮质量。
       */
      sourceLimits: {
        maxAgeDays: 14,
        maxItemsPerSource: 20,
      },

      /**
       * 发布前质量门禁。
       *
       * 第一性原则：不要把低质量文章发出去。
       * dry-run 永远不会被阻断，方便你观察选题、文章计划、HTML 和审稿结果。
       * 只有 dryRun=false 的真实发布会被门禁保护。
       * 如果你希望生产环境“不达标也先发到草稿箱”，可以把 forcePublish 改为 true；
       * 审稿和修订 artifact 仍会保留，方便事后复盘。
       */
      qualityGate: {
        enabled: true,
        minScore: 80,
        blockOnHighFactIssue: true,
        forcePublish: false,
        allowForcePublish: true,
        maxRevisionRounds: 1,
      },
    },
  },

  /**
   * 业务数据和运行产物存储。
   *
   * artifact/runState 支撑内置看板和 dry-run 产物。
   * runtimeConfig 保存 Dashboard 可编辑的业务配置，本地/Docker 用 SQLite，
   * Cloudflare 用 D1。密钥不会写入 runtimeConfig。
   */
  storage: {
    artifacts: {
      provider: "local",
      outputDir: "src/temp",
    },
    runState: {
      provider: "local-json",
      outputDir: "src/temp",
    },
    runtimeConfig: {
      provider: "sqlite",
      sqlitePath: "src/temp/trendpublish.sqlite3",
    },
    vector: {
      provider: "sqlite",
      sqlitePath: "src/temp/trendpublish.sqlite3",
    },
  },

  /**
   * logger 观测镜像。
   *
   * 所有 `new Logger(...).info/warn/error/debug` 输出都会进入这里配置的 sink。
   * 原 logger 仍会正常输出；stdout sink 会额外输出一份结构化 JSON。
   * 接 Axiom / Better Stack / 自建 collector 时，开启 http sink。
   */
  observability: {
    enabled: true,
    serviceName: "trendpublish",
    environment: "local",
    stdout: {
      enabled: false,
      format: "json",
    },
    http: {
      enabled: false,
      endpoint: "",
      bearerToken: "",
      headers: {},
      format: "object",
      timeoutMs: 5000,
    },
    axiom: {
      enabled: false,
      dataset: "",
      token: "",
      apiUrl: "https://api.axiom.co",
      timeoutMs: 5000,
    },
    betterStack: {
      enabled: false,
      sourceToken: "",
      ingestingHost: "https://in.logs.betterstack.com",
      timeoutMs: 5000,
    },
  },
});
