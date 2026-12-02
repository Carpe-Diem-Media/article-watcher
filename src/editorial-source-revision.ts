import { createHash } from 'node:crypto';

export interface SourceFile {
  id: string;
  name: string;
  bytes: Uint8Array;
}

export interface Submission {
  jobId: string;
  companyId: string;
  article: SourceFile;
  media: SourceFile[];
  instructions?: SourceFile;
  featured?: { sourceId: string } | { waiver: string };
  plannedPublishAt?: string;
}

const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');
const fileIdentity = ({ id, name, bytes }: SourceFile) => [id, name, sha256(bytes)];

/** Editorial source revision; intentionally independent of the durable intake digest. */
export function canonicalEditorialRevision(source: Submission): string {
  const media = source.media.map(file => JSON.stringify(fileIdentity(file))).sort();
  const choice = source.featured;
  return sha256(JSON.stringify([
    source.jobId, source.companyId, fileIdentity(source.article), media,
    choice && ('sourceId' in choice ? ['source', choice.sourceId] : ['waiver', choice.waiver]),
    source.plannedPublishAt,
    ...(source.instructions ? [fileIdentity(source.instructions)] : []),
  ]));
}

export const isClientInstructions = (name: string) => name.toLowerCase() === 'client instructions.txt';
