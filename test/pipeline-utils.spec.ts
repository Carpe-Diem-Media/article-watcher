import {describe, expect, it} from 'vitest';
import {imagePairing, validateImage, graphNextLink, isOldEnoughForScan, isSupportedImageFile} from '../src/pipeline-utils';
import type {GraphFile} from '../src/pipeline-utils';
const article = 'My Afrikaans Artikel.docx';
const img = (id: string, name: string): GraphFile => ({id,name,file:{mimeType:'image/jpeg'},eTag:'e'});

describe('Featured image pairing and safety', () => {
  it('pairs an explicit .featured image by complete basename (case insensitive)', () => {
    expect(imagePairing(article,[img('1','my afrikaans artikel.featured.JPG')]))
      .toMatchObject({kind:'matched',image:{id:'1'}});
  });
  it('does not pair an unrelated image or a loose similarly named image', () => {
    expect(imagePairing(article,[img('1','my afrikaans artikel.jpg'),img('2','other.featured.jpg')])).toEqual({kind:'missing'});
  });
  it('fails closed for multiple competing variants', () => {
    expect(imagePairing(article,[img('1','My Afrikaans Artikel.featured.jpg'),img('2','My Afrikaans Artikel.featured.webp')]).kind).toBe('ambiguous');
  });
  it('accepts JPG PNG and WebP suffixes only when explicitly marked featured', () => {
    expect(['one.featured.jpeg','one.featured.jpg','one.featured.png','one.featured.webp'].every(isSupportedImageFile)).toBe(true);
    expect(isSupportedImageFile('one.png')).toBe(false);
  });
  it('validates magic bytes and rejects wrong format, empty, oversized images', () => {
    expect(validateImage(new Uint8Array([255,216,255,0,0]),'a.featured.jpg')).toBe('image/jpeg');
    expect(() => validateImage(new Uint8Array([255,216,255,0]),'a.featured.png')).toThrow('magic');
    expect(() => validateImage(new Uint8Array([0,0,0,0]),'a.featured.jpg')).toThrow('magic');
    expect(() => validateImage(new Uint8Array([]),'a.featured.jpg')).toThrow('empty');
    expect(() => validateImage(new Uint8Array([255,216,255]),'a.featured.jpg',4_000_000)).toThrow('3 MiB');
  });
  it('rejects cross-host or non-Graph pagination URLs', () => {
    expect(graphNextLink('https://graph.microsoft.com/v1.0/drives/x/items/y/children?$skip=1')).toContain('graph.microsoft.com');
    expect(() => graphNextLink('https://evil.example/v1.0/drives/x')).toThrow('Unsafe');
    expect(() => graphNextLink('http://graph.microsoft.com/v1.0/drives/x')).toThrow('Unsafe');
  });
  it('does not ingest a document while its upload may still be in progress', () => {
    const now = Date.parse('2026-11-20T14:10:00Z');
    expect(isOldEnoughForScan({id:'a',name:'x.md',lastModifiedDateTime:'2026-11-20T14:09:00Z'},now)).toBe(false);
    expect(isOldEnoughForScan({id:'a',name:'x.md',lastModifiedDateTime:'2026-11-20T14:07:59Z'},now)).toBe(true);
  });
});
