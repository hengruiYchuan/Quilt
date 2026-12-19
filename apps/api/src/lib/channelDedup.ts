// 重复通道判定（API-CORE-020 v1.67）：同端点、同模型、同密钥。
// 密钥经解密比对：同端点同模型但密钥不同的两条视为有意并存（现有回归用例用同端点同模型的好 Key / 坏 Key 两条通道验证失败提示），不拦。
export type ChannelIdentity = { id: string; endpoint: string | null; model: string; apiKeyEnc: string | null };

export function sameChannelSecret(enc: string | null, plain: string | undefined, decrypt: (enc: string) => string): boolean {
  if (!enc) return !plain;
  if (!plain) return false;
  try { return decrypt(enc) === plain; }
  catch { return false; }
}

export function findDuplicateChannel(
  existing: ChannelIdentity[],
  candidate: { endpoint: string | null; model: string; apiKey?: string },
  decrypt: (enc: string) => string,
): ChannelIdentity | undefined {
  return existing.find((r) => r.endpoint === candidate.endpoint && r.model === candidate.model && sameChannelSecret(r.apiKeyEnc, candidate.apiKey, decrypt));
}
