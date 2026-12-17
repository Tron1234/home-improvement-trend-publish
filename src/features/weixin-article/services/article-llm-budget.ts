// 2026-11-25 本地模型约 9 tok/s：起草 5200 token 约需 10 分钟、动态模板
// 6000 token 约 11 分钟，原先按云端 API 设的 90–150 秒在本地必然超时，
// 统一放宽到与生成时长匹配的量级（仍受 provider 侧总超时约束）。
export const ARTICLE_LLM_TIMEOUT_MS = {
  draft: 1_200_000,
  dynamicTemplate: 1_200_000,
  qualityReview: 900_000,
  revision: 1_200_000,
} as const;
