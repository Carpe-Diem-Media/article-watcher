import { articleJobsColumns } from '../../src/article-jobs-metadata';
import { ctaLines } from '../../src/synthetic-e2e-fixture';

export const jobPin = {
  tenant: 'fixture-tenant', site: 'fixture-sharepoint', list: 'fixture-list', item: '7',
  etag: '"metadata-v1"', columns: articleJobsColumns,
};
const [CtaHeading, CtaBody, CtaUrl, CtaButtonLabel, CtaClosingText, CtaImage] =
  ctaLines.map(line => line.slice(line.indexOf(':') + 1).trim());

export const jobFields = {
  Company: 'fixture-company', JobReference: 'advert-001', ArticleFilename: 'sponsor-article.txt',
  FeaturedImageFilename: 'sponsor-image.png', CtaHeading, CtaBody, CtaUrl, CtaButtonLabel, CtaClosingText, CtaImage,
};
