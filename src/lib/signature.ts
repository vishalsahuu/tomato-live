import { createHmac, timingSafeEqual } from 'node:crypto';

export type SignatureResult = 'OK' | 'MALFORMED' | 'STALE' | 'MISMATCH';

export function sign(rawBody: Buffer | string, secret: string, t: number): string {
  const v1 = createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');
  return `t=${t},v1=${v1}`;
}

export function verifySignature(
  header: string | undefined,
  rawBody: Buffer,
  secret: string,
  toleranceSeconds: number,
  nowSeconds = Math.floor(Date.now() / 1000),
): SignatureResult {
  const match = /^t=(\d{1,12}),v1=([0-9a-fA-F]{64})$/.exec(header ?? '');
  if (!match) return 'MALFORMED';
  const [, t, v1] = match;
  const expected = createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest();
  if (!timingSafeEqual(expected, Buffer.from(v1, 'hex'))) return 'MISMATCH';
  return Math.abs(nowSeconds - Number(t)) > toleranceSeconds ? 'STALE' : 'OK';
}
