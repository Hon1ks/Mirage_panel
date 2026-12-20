// deepSeekRoutes: mounted by the server entrypoint under /api/deepseek
// (Kabina settings: the DeepSeek key, its models and balance).
export { default as deepSeekRoutes } from './deepseek.routes.js';

// deepSeekService, isDeepSeekModel, toClaudeCodeDeepSeekModel: the Claude runtime runs a
// turn whose model is `deepseek-*` against DeepSeek with the environment the service builds;
// the Claude models catalog adds `listCatalogModels()` to the chat's model menu.
export { deepSeekService, isDeepSeekModel, toClaudeCodeDeepSeekModel } from './services/deepseek.service.js';
