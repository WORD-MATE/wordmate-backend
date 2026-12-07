import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, isNull, ne, or } from 'drizzle-orm';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AccessTokenService,
} from '../../common/auth/access-token.service.js';
import { AuthErrors } from '../../common/auth/auth-errors.js';
import type { NextStep, Platform } from '../../common/enums.js';
import { CommonErrors } from '../../common/errors/app-exception.js';
import type { Env } from '../../config/env.js';
import { type Database, DB, type Transaction } from '../../infra/db/db.module.js';
import { isDeadlockError, isDuplicateKeyError } from '../../infra/db/errors.js';
import { classes, type User, users, withdrawnSuspensions } from '../../infra/db/schema/index.js';
import { RankingService } from '../ranking/ranking.service.js';
import { hasOtherActiveAdmin } from '../users/active-admins.js';
import { type Me, toMe } from '../users/me.schema.js';
import { NextStepService } from '../users/next-step.service.js';
import { TeacherClassService } from '../users/teacher-class.service.js';
import { suspensionActive } from '../withdrawal/withdrawal-rules.js';
import { DataGsmClient, type DataGsmProfile } from './datagsm/datagsm.client.js';
import { SessionService } from './session.service.js';

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export interface LoginResult extends IssuedTokens {
  nextStep: NextStep;
  user: Me;
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly config: ConfigService<Env, true>,
    private readonly datagsm: DataGsmClient,
    private readonly sessions: SessionService,
    private readonly accessTokens: AccessTokenService,
    private readonly nextStep: NextStepService,
    private readonly teacherClasses: TeacherClassService,
    private readonly ranking: RankingService,
  ) {}

  async loginWithDataGsm(
    input: { code: string; codeVerifier: string; redirectUri: string },
    platform: Platform,
  ): Promise<LoginResult> {
    if (!this.config.get('DATAGSM_REDIRECT_URIS', { infer: true }).includes(input.redirectUri)) {
      throw CommonErrors.invalidRequest(
        { field: 'redirectUri' },
        '허용되지 않은 redirectUri입니다.',
      );
    }

    const datagsmToken = await this.datagsm.exchangeCode(input);
    const profile = await this.datagsm.getProfile(datagsmToken);
    if (profile.pending) throw AuthErrors.accountInactive('DATAGSM_PENDING');
    await this.assertNotWithdrawnWhileSuspended(profile.datagsmId);

    const user = await this.syncUser(profile);
    const session = await this.sessions.create(user.id, platform);
    const accessToken = await this.signFor(user, session.deviceId);

    return {
      accessToken,
      refreshToken: session.refreshToken,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      nextStep: await this.nextStep.resolve({
        userId: user.id,
        role: user.role,
        isAdmin: user.isAdmin,
      }),
      user: toMe(user, user.role === 'TEACHER' ? await this.teacherClasses.list(user.id) : []),
    };
  }

  async refresh(refreshToken: string): Promise<IssuedTokens> {
    const session = await this.sessions.rotate(refreshToken);
    const [user] = await this.db.select().from(users).where(eq(users.id, session.userId));

    try {
      if (!user) throw AuthErrors.refreshExpired();
      this.assertActive(user);
    } catch (error) {
      await this.sessions.revoke(session.deviceId);
      throw error;
    }

    return {
      accessToken: await this.signFor(user, session.deviceId),
      refreshToken: session.refreshToken,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    };
  }

  logout(refreshToken: string): Promise<void> {
    return this.sessions.revokeByRefreshToken(refreshToken);
  }

  private async syncUser(profile: DataGsmProfile): Promise<User> {
    const now = new Date();
    const fields = {
      email: profile.email,
      name: profile.name,
      role: profile.role,
      // 졸업·정보 수정 요청 중이라 비어 있으면 마지막 학적을 남긴다 (학적 동기화와 같은 규칙)
      ...(profile.grade !== null && profile.classNo !== null && profile.number !== null
        ? {
            studentNumber: profile.studentNumber,
            grade: profile.grade,
            classNo: profile.classNo,
            number: profile.number,
          }
        : {}),
      lastLoginAt: now,
      ...(profile.datagsmStudentId ? { datagsmStudentId: profile.datagsmStudentId } : {}),
    };

    const { user, previous } = await this.retryFirstLogin(() =>
      this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(users)
        .where(eq(users.datagsmId, profile.datagsmId))
        .for('update');

      if (profile.datagsmStudentId) {
        // 학적 동기화가 이메일로 다른 계정에 붙인 학생 ID는 본인 로그인이 가져간다.
        // 없는 값을 조건으로 UPDATE하면 갭 잠금이 걸려 동시 첫 로그인끼리 교착되므로 먼저 잠그지 않고 찾는다
        const [holder] = await tx
          .select({ id: users.id })
          .from(users)
          .where(
            and(
              eq(users.datagsmStudentId, profile.datagsmStudentId),
              or(isNull(users.datagsmId), ne(users.datagsmId, profile.datagsmId)),
            ),
          );
        if (holder) {
          await tx.update(users).set({ datagsmStudentId: null }).where(eq(users.id, holder.id));
        }
      }

      if (!existing) {
        if (profile.inactive) return { user: null, previous: null };
        await tx.insert(users).values({ datagsmId: profile.datagsmId, ...fields });
      } else {
        await tx
          .update(users)
          .set({ ...fields, status: await this.statusAfterLogin(tx, existing, profile, now) })
          .where(eq(users.id, existing.id));
      }
      if (profile.role === 'STUDENT' && profile.grade && profile.classNo) {
        await tx
          .insert(classes)
          .values({ grade: profile.grade, classNo: profile.classNo })
          .onDuplicateKeyUpdate({ set: { grade: profile.grade } });
      }
      const [saved] = await tx.select().from(users).where(eq(users.datagsmId, profile.datagsmId));
      return { user: saved ?? null, previous: existing ?? null };
    }),
    );

    if (!user) throw AuthErrors.accountInactive('GRADUATED_OR_LEFT');
    if (
      previous?.role === 'STUDENT' &&
      (previous.grade !== user.grade || previous.classNo !== user.classNo)
    ) {
      await this.ranking.moveScopes(user.id, previous, user);
    }
    this.assertActive(user);
    return user;
  }

  /** 같은 계정의 첫 로그인이 동시에 오면 한쪽이 유니크 충돌·교착으로 실패하므로, 다시 돌려 이미 생긴 계정으로 처리한다 */
  private async retryFirstLogin<T>(run: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await run();
      } catch (error) {
        if (attempt >= 3 || !(isDuplicateKeyError(error) || isDeadlockError(error))) throw error;
      }
    }
  }

  /** 정지 중에 탈퇴했으면 정지 기간이 끝날 때까지 새로 가입하지 못한다 (끝난 행은 정리 작업이 지운다) */
  private async assertNotWithdrawnWhileSuspended(datagsmId: string): Promise<void> {
    const [row] = await this.db
      .select({ suspendedUntil: withdrawnSuspensions.suspendedUntil })
      .from(withdrawnSuspensions)
      .where(eq(withdrawnSuspensions.datagsmId, datagsmId));
    if (row && suspensionActive(row.suspendedUntil, new Date())) {
      throw AuthErrors.withdrawnSuspended(row.suspendedUntil);
    }
  }

  /** 마지막 활동 관리자는 졸업·자퇴로 나와도 휴면 처리하지 않는다 (학적 동기화와 같은 규칙) */
  private async statusAfterLogin(
    tx: Transaction,
    existing: User,
    profile: DataGsmProfile,
    now: Date,
  ): Promise<User['status']> {
    const status = nextStatus(existing, profile, now);
    if (
      status === 'INACTIVE' &&
      existing.status === 'ACTIVE' &&
      existing.isAdmin &&
      !(await hasOtherActiveAdmin(tx, existing.id))
    ) {
      return existing.status;
    }
    return status;
  }

  private assertActive(user: User): void {
    if (user.status === 'SUSPENDED') {
      throw AuthErrors.accountSuspended(user.suspendReason, user.suspendedUntil);
    }
    if (user.status === 'INACTIVE') throw AuthErrors.accountInactive('GRADUATED_OR_LEFT');
    if (user.status === 'WITHDRAWN') throw AuthErrors.refreshExpired();
  }

  private signFor(user: User, deviceId: string): Promise<string> {
    return this.accessTokens.sign({
      userId: user.id,
      role: user.role,
      isAdmin: user.isAdmin,
      deviceId,
    });
  }
}

function nextStatus(existing: User, profile: DataGsmProfile, now: Date): User['status'] {
  if (profile.inactive) return 'INACTIVE';
  if (existing.status === 'INACTIVE') return 'ACTIVE';
  if (
    existing.status === 'SUSPENDED' &&
    existing.suspendedUntil &&
    existing.suspendedUntil <= now
  ) {
    return 'ACTIVE';
  }
  return existing.status;
}
