import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP_CONFIG_KEY, AppConfigService } from '../src/common/app-config/app-config.service.js';
import { VALKEY } from '../src/infra/valkey/valkey.module.js';
import { createTestApp } from './support/create-test-app.js';

describe('AppConfigService (Valkey)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('저장한 설정을 기본값을 채워 읽는다', async () => {
    const service = app.get(AppConfigService);
    await service.set({ minVersion: { ANDROID: '3.1.0' } });

    expect(await service.get()).toEqual({
      maintenance: { enabled: false, message: '', endsAt: null },
      minVersion: { ANDROID: '3.1.0' },
      latestVersion: {},
      storeUrl: {},
    });
  });

  it('이전에 저장된 웹 버전은 버리고 읽는다', async () => {
    const service = app.get(AppConfigService);
    await app
      .get<Redis>(VALKEY)
      .set(APP_CONFIG_KEY, JSON.stringify({ minVersion: { IOS: '1.0.0', WEB: '2.0.0' } }));

    expect((await service.get(true)).minVersion).toEqual({ IOS: '1.0.0' });
  });
});
