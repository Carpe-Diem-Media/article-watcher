import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { verifyReviewedReadyBytes, type ReviewedReadyEvidence } from '../src/reviewed-ready';
import { canonicalJson } from '../src/routing/canonical';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const article = 'article';
const report = 'report';
const seo = { title: 'Title', description: 'Description', focusKeyword: 'keyword' };
const publication = { plannedPublishAt: undefined, exception: null };
const binding = { candidateHash: hash(canonicalJson({ article, seo, publication })), reportHash: hash(report) };
const human = { binding, action: 'approve' };
const machine = { binding, actor: 'machine', grantDigest: 'a'.repeat(64) };

it.each([{ version: 3, human }, { version: 1, human, machine }, { version: 2, human, machine }])(
  'rejects ambiguous or unknown persisted evidence despite matching hashes', shape => {
    expect(() => verifyReviewedReadyBytes({ ...shape, seo, publication } as ReviewedReadyEvidence, article, report))
      .toThrow('Invalid reviewed editorial evidence');
  });
