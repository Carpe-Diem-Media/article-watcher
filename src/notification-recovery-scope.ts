import { sha256 } from './external-e2e-adapters';

export const jobId = 'e2e-96e750ddb5834ae2b0cc05d2ff13da51';
export const key = 'package:synthetic:' + jobId;
export const operator = 'JC Schoeman';
export const inputDigest = 'cb596aced500dcab84e79f5022cfcd81588392ff5737594f2e019cb7c38f2425';
export const candidateDigest = '3bf6767e2a997a7d66d600be4386eb68dccaef50c78e1414deac75d49080b1e7';
export const ctaAuthority = '44edab60-0725-4981-b024-57860e063b8d';
export const originalDecision = 'b207005a-14ae-4f3e-b552-0373c720048c';
export const tenantId = 'a122e0fb-df1e-43fe-8cc2-331f1b0a5132';
export const messageId = '1795368351379';
export const messageTime = '2026-11-22T17:25:51.379Z';
export const rawFolder = '01LCOY4GSD5MULTG6VFVDLASUW7AJ35NME';
export const preparedFolder = '01LCOY4GVHFWIST5HEE5F26U7ILO5MZXJH';
export const rawPath = '00-raw-unedited/synthetic/' + jobId;
export const readyPath = '01-ready-for-wp/synthetic/' + jobId;
export const archivePath = '02-drafts-created/synthetic/' + jobId;
export const articleName = jobId + '.txt';
export const imageName = jobId + '.featured.png';
export const originals = [
  { id: '01LCOY4GQGL6S564MNINAKDRDORBJT62FZ', name: 'Garden club - staging only.docx',
    sha256: '7158f3a14f8c0f18ef9df4787bc6fe7a4d7850dae436348671d5d32d44fbd0b1' },
  { id: '01LCOY4GVLOEFLQ64QXBCYNL5KYVRNSKTY', name: 'Garden club - staging only.png',
    sha256: 'ff26170f31ec20c4c345fdd4db69de6af8ca6b9de49d80125e166a3b10f9adc6' },
] as const;
export const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const isDecision = (value: unknown): value is string => typeof value === 'string' &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value) && value !== originalDecision && value !== ctaAuthority;
export const digest = (value: unknown) => sha256(JSON.stringify(value));

export function requireEvidence(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
