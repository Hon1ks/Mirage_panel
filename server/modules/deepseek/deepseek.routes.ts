import express from 'express';
import type { Request, Response } from 'express';

import { deepSeekService } from '@/modules/deepseek/services/deepseek.service.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

const router = express.Router();

// Whether a key is saved (and its last four characters); never the key itself.
router.get('/', asyncHandler(async (_req: Request, res: Response) => {
  res.json(createApiSuccessResponse(deepSeekService.getStatus()));
}));

// The key from the settings screen: checked against DeepSeek, then saved on the server.
router.put('/key', asyncHandler(async (req: Request, res: Response) => {
  const key = (req.body as { key?: unknown } | undefined)?.key;
  if (typeof key !== 'string') {
    throw new AppError('key: строка с ключом DeepSeek.', { code: 'DEEPSEEK_KEY_INVALID', statusCode: 400 });
  }
  res.json(createApiSuccessResponse(await deepSeekService.saveKey(key)));
}));

router.delete('/key', asyncHandler(async (_req: Request, res: Response) => {
  await deepSeekService.removeKey();
  res.json(createApiSuccessResponse(deepSeekService.getStatus()));
}));

router.get('/models', asyncHandler(async (_req: Request, res: Response) => {
  res.json(createApiSuccessResponse({ models: await deepSeekService.listModels() }));
}));

router.get('/balance', asyncHandler(async (_req: Request, res: Response) => {
  res.json(createApiSuccessResponse({ balance: await deepSeekService.getBalance() }));
}));

export default router;
