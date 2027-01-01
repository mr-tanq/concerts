// OAuth PKCE (RFC 7636) for Spotify sign-in without a client secret.
import { createHash, randomBytes } from 'node:crypto';

const b64url = buf => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const newVerifier = () => b64url(randomBytes(48));
export const challenge = verifier => b64url(createHash('sha256').update(verifier, 'ascii').digest());
