import { Type, type TSchema } from '@sinclair/typebox';

// Check IDs before coercion: booleans must never become numeric identifiers.
export const QQIdSchema = Type.Union([
  Type.String({ pattern: '^[1-9][0-9]*$' }),
  Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
], { 'x-onebot-integer': 'positive' });

export const MessageIdSchema = Type.Union([
  Type.String({ pattern: '^-?[0-9]+$' }),
  Type.Integer({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }),
], { 'x-onebot-integer': 'signed' });

export function checkIntegerInputs (schema: TSchema, payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  for (const [key, property] of Object.entries(schema['properties'] ?? {}) as Array<[string, TSchema]>) {
    const mode = property['x-onebot-integer'];
    const value = (payload as Record<string, unknown>)[key];
    if (!mode || value === undefined) continue;
    const pattern = mode === 'positive' ? /^[1-9][0-9]*$/ : mode === 'nonnegative' ? /^[0-9]+$/ : /^-?[0-9]+$/;
    if (typeof value === 'string' && pattern.test(value)) continue;
    if (typeof value === 'number' && Number.isSafeInteger(value) &&
      (mode === 'signed' || (mode === 'positive' ? value > 0 : value >= 0))) continue;
    return `${key} 必须为有效的整数或整数字符串；超出安全整数范围请使用字符串`;
  }
  return undefined;
}

export function actionErrorMessage (error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  try {
    const text = JSON.stringify(error);
    if (text) return text;
  } catch { /* Circular errors still need a protocol response. */ }
  return '未知错误，可能操作超时';
}

export function assertNativeSuccess (result: unknown, action: string): void {
  // Older native declarations return void; do not invent an error for that shape.
  if (result === undefined) return;
  if (!result || typeof result !== 'object' || !('result' in result) || typeof result.result !== 'number') {
    throw new Error(`${action}: unexpected native result`);
  }
  if (result.result !== 0) {
    const message = 'errMsg' in result && typeof result.errMsg === 'string' ? result.errMsg : '';
    throw new Error(message || `${action} failed (${result.result})`);
  }
}

export function assertGroupKickSuccess (result: unknown, action: string, targetUids: string[]): void {
  if (!result || typeof result !== 'object' || !('errCode' in result)) {
    return assertNativeSuccess(result, action);
  }
  if (!Number.isInteger(result.errCode)) throw new Error(`${action}: unexpected native result`);
  if (result.errCode !== 0) {
    const message = 'errMsg' in result && typeof result.errMsg === 'string' ? result.errMsg : '';
    throw new Error(message || `${action} failed (${result.errCode})`);
  }
  if (!('resultList' in result) || !Array.isArray(result.resultList) || targetUids.length === 0) {
    throw new Error(`${action}: unexpected native result`);
  }
  for (const uid of targetUids) {
    const members = result.resultList.filter(item => item && typeof item === 'object' && item.uid === uid);
    if (members.length !== 1 || !Number.isInteger(members[0].result)) {
      throw new Error(`${action}: unexpected native result`);
    }
    if (members[0].result !== 0) throw new Error(`${action} failed (${members[0].result})`);
  }
}
