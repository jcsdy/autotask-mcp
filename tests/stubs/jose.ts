// Jest stand-in for the ESM-only jose package. Cloudflare Access tests
// jest.mock('jose') with their own behaviour; anything else that reaches
// these functions fails loudly.
export function createRemoteJWKSet(): never {
  throw new Error('jose stub: mock jose in this test to use Cloudflare Access');
}
export async function jwtVerify(): Promise<never> {
  throw new Error('jose stub: mock jose in this test to use Cloudflare Access');
}
export type JWTPayload = Record<string, unknown>;
