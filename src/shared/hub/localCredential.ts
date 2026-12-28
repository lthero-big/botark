import { redactSecretsInText } from './delegationGuard'

export function containsLocalSecret(text: string): boolean {
  return redactSecretsInText(text).redactedCount > 0 ||
    /(?:\bwhsec_[A-Za-z0-9+/=_-]{12,}|\bpersist:[a-zA-Z0-9._:-]{2,}|\bAIza[0-9A-Za-z_-]{20,}|\b(?:SAPISID|__Secure-3PSID|SIDCC)=|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\binternal\.[a-zA-Z0-9._:-]{3,})/.test(text)
}
