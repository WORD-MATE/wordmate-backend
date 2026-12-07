type DbError = { code?: string; message?: string; cause?: unknown };

/** drizzle이 감싼 mysql2 에러까지 따라가며 코드가 같은 에러를 찾는다 */
function findDbError(error: unknown, code: string): DbError | null {
  let current: unknown = error;
  for (let depth = 0; current && depth < 5; depth++) {
    const found = current as DbError;
    if (found.code === code) return found;
    current = found.cause;
  }
  return null;
}

/** drizzle이 감싼 mysql2 에러까지 확인해 유니크 키 충돌인지 판단한다 */
export function isDuplicateKeyError(error: unknown, indexName?: string): boolean {
  const found = findDbError(error, 'ER_DUP_ENTRY');
  return found !== null && (!indexName || (found.message ?? '').includes(indexName));
}

/** 동시에 같은 행을 잠그다 DB가 한쪽을 되돌린 교착 상태인지 판단한다 */
export function isDeadlockError(error: unknown): boolean {
  return findDbError(error, 'ER_LOCK_DEADLOCK') !== null;
}
