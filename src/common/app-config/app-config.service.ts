import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { VALKEY } from '../../infra/valkey/valkey.module.js';
import { isValidVersion } from '../client/version.js';
import { withTimeout } from '../with-timeout.js';

export const APP_CONFIG_KEY = 'app:config';
const CACHE_TTL_MS = 5000;
const READ_TIMEOUT_MS = 500;

/** 앱(iOS·Android)만 버전을 관리한다. 웹은 버전이 없고, 저장된 값에 WEB이 있어도 버리고 읽는다 */
const AppVersions = z.object({
  IOS: z.string().refine(isValidVersion).optional(),
  ANDROID: z.string().refine(isValidVersion).optional(),
});

export const AppConfig = z.object({
  maintenance: z
    .object({
      enabled: z.boolean(),
      message: z.string(),
      endsAt: z.iso.datetime().nullable(),
    })
    .default({ enabled: false, message: '', endsAt: null }),
  minVersion: AppVersions.default({}),
  latestVersion: AppVersions.default({}),
  storeUrl: z.partialRecord(z.enum(['IOS', 'ANDROID']), z.url()).default({}),
});
export type AppConfig = z.infer<typeof AppConfig>;

const DEFAULT_CONFIG = AppConfig.parse({});

@Injectable()
export class AppConfigService {
  private readonly logger = new Logger(AppConfigService.name);
  private cache: { value: AppConfig; expiresAt: number } | null = null;

  constructor(@Inject(VALKEY) private readonly valkey: Redis) {}

  /** fresh면 캐시를 건너뛰고 Valkey에서 읽는다 (관리자 화면용) */
  async get(fresh = false): Promise<AppConfig> {
    if (!fresh && this.cache && this.cache.expiresAt > Date.now()) return this.cache.value;

    let value: AppConfig;
    try {
      const raw = await withTimeout(this.valkey.get(APP_CONFIG_KEY), READ_TIMEOUT_MS);
      value = AppConfig.parse(raw ? JSON.parse(raw) : {});
    } catch (error) {
      this.logger.warn(`앱 설정을 읽지 못해 이전 값을 사용합니다: ${String(error)}`);
      value = this.cache?.value ?? DEFAULT_CONFIG;
    }
    this.cache = { value, expiresAt: Date.now() + CACHE_TTL_MS };
    return value;
  }

  async set(config: z.input<typeof AppConfig>): Promise<void> {
    await this.valkey.set(APP_CONFIG_KEY, JSON.stringify(AppConfig.parse(config)));
    this.cache = null;
  }
}
