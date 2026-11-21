/** Offline failure-injection tests for the durable v0.3.0 ingestion pipeline.
 * No Cloudflare credentials, real WordPress, Graph or Teams calls.
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {runArticlePipeline, type ArticleJob, type PipelineDependencies} from '../src/article-pipeline';
import type {Env, ClientConfig, FormattedArticle} from '../src/index';
import type {PromotionSpec} from '../src/promo-cta';
import {parseAdvertorial} from '../src/article-content';

const ARTICLE = {id:'doc-id',name:'promo.md',eTag:'doc-etag',createdDateTime:'2026-11-20T10:00:00Z',lastModifiedDateTime:'2026-11-20T10:00:00Z',file:{mimeType:'text/markdown'}};
const IMAGE = {id:'img-id',name:'promo.featured.jpg',eTag:'img-etag',createdDateTime:'2026-11-20T10:00:00Z',lastModifiedDateTime:'2026-11-20T10:00:00Z',file:{mimeType:'image/jpeg'},size:5};
const client: ClientConfig = {company_slug:'csn', company_name:'CSN',wp_site_url:'https://example.test',novamira_mcp_url:'https://example.test/mcp',wp_auth_header:'redacted',default_category_id:673,style_notes:null};
const sample: FormattedArticle = {title:'QA',excerpt:'QA article',content_html:'<h2>QA</h2>',suggested_publish_iso:'2026-11-21T09:00:00+02:00',focus_keyword:'qa',editorial_status:'ai_metadata_edited'};

function harness(withImage = false, problems: {failDocMoveOnce?:boolean; notifyFails?:boolean; corruptImage?:boolean; failPromoOnce?:boolean; withPromo?:boolean; malformedPromo?:boolean} = {}) {
  const jobs = new Map<string,ArticleJob>();
  const processed = new Map<string,{etag:string}>();
  const positions = new Map<string,string>([['doc-id','ready'],['img-id','ready']]);
  const counters = {create:0,attach:0,promo:0,notify:0,move:0};
  let failDocMove = !!problems.failDocMoveOnce;
  let failPromo = !!problems.failPromoOnce;
  const env = {
    DRIVE_ID:'test-drive',TEAMS_WEBHOOK_URL:'https://example.test/webhook',
    watcher_state:{
      prepare(sql: string) {
        let args: unknown[] = [];
        const q = sql.replace(/\s+/g,' ').trim();
        const stmt = {
          bind(...a:unknown[]) {args=a;return stmt;},
          async first() {
            if(q.includes('FROM clients')) return client;
            if(q.includes('FROM processed_files')) return processed.get(String(args[0])) || null;
            if(q.startsWith('SELECT * FROM article_jobs')) return jobs.get(String(args[0])) || null;
            if(q.startsWith('UPDATE article_jobs') && q.includes('RETURNING *')) {
              const job = jobs.get(String(args[2]));
              if(!job || job.source_etag!==args[3] || ['archived','needs_attention','notification_unknown'].includes(job.status) ||
                (job.lease_until && job.lease_until>=String(args[4])) ||
                (job.retry_after && job.retry_after>String(args[5])) || job.attempts>=Number(args[6])) return null;
              job.lease_until=String(args[0]);job.attempts++;
              job.retry_after=null;
              return {...job};
            }
            throw new Error('Unmocked first query: '+q);
          },
          async all() {
            if(q.includes('FROM article_jobs')) return {results:[...jobs.values()].filter(j=>
              !['archived','needs_attention','notification_unknown'].includes(j.status) &&
              (!j.retry_after || j.retry_after<=new Date().toISOString())).map(j=>({file_id:j.file_id,source_etag:j.source_etag,source_name:j.source_name}))};
            throw new Error('Unmocked all query: '+q);
          },
          async run() {
            if(q.startsWith('INSERT OR IGNORE INTO article_jobs')) {
              const [id,etag,name,slug,readyId,archiveId,created,imageId,imageEtag,imageName,imageMove,createdAt] = args;
              if(!jobs.has(String(id))) jobs.set(String(id),{
                file_id:String(id),source_etag:String(etag),source_name:String(name),client_slug:String(slug),
                ready_folder_id:String(readyId),archive_folder_id:String(archiveId),source_created_at:String(created),
                status:'claimed', wp_post_id:null,article_title:null,article_excerpt:null,suggested_publish_iso:null,
                editorial_status:null,image_file_id:imageId?String(imageId):null,image_etag:imageEtag?String(imageEtag):null,
                image_name:imageName?String(imageName):null,wp_attachment_id:null,media_status:'pending',promo_status:'pending',notification_status:'pending',
                source_move_status:'pending',image_move_status:String(imageMove) as ArticleJob['image_move_status'],
                lease_until:null,attempts:0,retry_after:null,last_error:null,
              });
              return {meta:{changes:1}};
            }
            if(q.startsWith('UPDATE article_jobs SET')) {
              const match=q.match(/UPDATE article_jobs SET (.*), updated_at = \? WHERE file_id = \?/);
              if(!match) throw new Error('Unexpected update query: '+q);
              const keys=match[1].split(', ').map(p=>p.split(' = ')[0]);
              const id=String(args.at(-1));const job=jobs.get(id);
              if(!job) throw new Error('Missing job '+id);
              keys.forEach((key,i)=>{(job as unknown as Record<string,unknown>)[key]=args[i]});
              return {meta:{changes:1}};
            }
            if(q.startsWith('INSERT INTO processed_files')) {
              processed.set(String(args[0]),{etag:String(args[1])});
              return {meta:{changes:1}};
            }
            throw new Error('Unmocked run query: '+q);
          },
        };
        return stmt;
      },
    },
  } as unknown as Env;
  vi.stubGlobal('fetch',vi.fn(async (rawUrl:string, init?:RequestInit)=>{
    const url=String(rawUrl);
    if(url.includes('/items/01LCOY4GWJN6DHJ2ZZWJG32E6AOSE2LG2B/children')) return Response.json({value:[{id:'csn-folder',name:'CSN',folder:{}}]});
    if(url.includes('items/csn-folder:/02-drafts-created')) return Response.json({id:'archive',name:'02-drafts-created',folder:{}});
    if(url.includes('items/csn-folder:/01-ready-for-wp')) return Response.json({id:'ready',name:'01-ready-for-wp',folder:{}});
    if(url.includes('items/ready/children')) return Response.json({value:[ARTICLE,...(withImage?[IMAGE]:[])]});
    if(url.includes('items/doc-id/content')) return new Response('Source content');
    if(url.includes('items/img-id/content')) return new Response(problems.corruptImage?new Uint8Array([0,0,0,0]):new Uint8Array([255,216,255,0,0]));
    const id=url.includes('items/img-id')?'img-id':url.includes('items/doc-id')?'doc-id':null;
    if(id){
      if(init?.method==='PATCH'){
        counters.move++;
        if(id==='doc-id' && failDocMove){failDocMove=false;throw new Error('Simulated Graph move timeout');}
        positions.set(id,'archive');
      }
      const src=id==='doc-id'?ARTICLE:IMAGE;
      return Response.json({...src,parentReference:{id:positions.get(id)},size:id==='img-id'?5:undefined});
    }
    throw new Error('Unexpected Graph URL: '+url);
  }));
  const deps:PipelineDependencies={
    graphToken:async()=> 'fake-token',
    extract:async()=> `1 – Opskrif
Interne voorbeeldartikel
2 – Samevatting van artikel
Opsomming van die geleentheid.
3 – Subopskrif 1
Tydige voorbereiding
Die eerste paragraaf bevat genoeg inligting vir QA.
4 – Oproep tot aksie
${problems.withPromo || problems.malformedPromo ? `CTA opskrif: Bespreek jou geleentheid
CTA teks: Ons help jou om te beplan.
CTA bestemming: ${problems.malformedPromo ? 'javascript:alert(1)' : 'https://example.com/vaw-qa'}
CTA knoppie: Lees meer
CTA slot: Kontak ons vandag vir verdere inligting.
CTA beeld: featured` : 'Besoek https://example.com vir besonderhede.'}` ,
    format:async(_env,_client,_name,text)=>{parseAdvertorial(text);return sample;},
    createDraft:async()=>{counters.create++;return 125200;},
    attachImage:async()=>{counters.attach++;return 1100;},
    writePromotion:async(_client,_post,_file,_etag,_spec:PromotionSpec,_attachment)=>{counters.promo++;if(failPromo){failPromo=false;throw new Error('Simulated ACF write result lost');}},
    notify:async()=>{counters.notify++;if(problems.notifyFails)throw new Error('Teams ambiguous timeout');},
  };
  const run=()=>runArticlePipeline(env,{companySlug:'csn',createdAfterUtc:'2026-11-20T09:00:00Z',maxFiles:1},deps);
  return {run,jobs,processed,positions,counters,env};
}
afterEach(()=>vi.unstubAllGlobals());

describe('Resumable Article Watcher v0.3.0 pipeline',()=>{
  it('creates one draft, sends one notification and moves one article without image',async()=>{
    const h=harness();const first=await h.run();
    expect(first).toMatchObject({ok:true,processedCount:1,failedCount:0});
    expect(h.jobs.get('doc-id')).toMatchObject({status:'archived',wp_post_id:125200,media_status:'missing',source_move_status:'moved'});
    expect(h.counters).toMatchObject({create:1,notify:1,attach:0,move:1});
    const repeat=await h.run();
    expect(repeat.processedCount).toBe(0);
    expect(h.counters.create).toBe(1);
    expect(h.counters.notify).toBe(1);
  });
  it('uploads a matching JPEG, sets attachment ID and archives both assets',async()=>{
    const h=harness(true);const out=await h.run();
    expect(out.ok).toBe(true);
    expect(h.jobs.get('doc-id')).toMatchObject({status:'archived',media_status:'attached',wp_attachment_id:1100,image_move_status:'moved',source_move_status:'moved'});
    expect(h.counters).toMatchObject({create:1,attach:1,notify:1,move:2});
    expect(h.positions.get('img-id')).toBe('archive');
  });
  it('resumes after an image move succeeded but document move failed, without duplicate posts or cards',async()=>{
    const h=harness(true,{failDocMoveOnce:true});
    const first=await h.run();expect(first.ok).toBe(false);
    expect(h.jobs.get('doc-id')).toMatchObject({status:'archive_partial',image_move_status:'moved',source_move_status:'pending'});
    expect(h.counters).toMatchObject({create:1,attach:1,notify:1,move:2});
    // The job has an explicit 5-minute retry backoff; advance only the simulated checkpoint.
    h.jobs.get('doc-id')!.retry_after=null;
    const second=await h.run();expect(second.ok).toBe(true);
    expect(h.jobs.get('doc-id')?.status).toBe('archived');
    expect(h.counters).toMatchObject({create:1,attach:1,notify:1,move:3});
  });
  it('never resends a Teams card automatically after an ambiguous delivery outcome',async()=>{
    const h=harness(false,{notifyFails:true});
    const first=await h.run();
    expect(first.ok).toBe(false);
    expect(h.jobs.get('doc-id')).toMatchObject({status:'notification_unknown',wp_post_id:125200,notification_status:'unknown'});
    await h.run();
    expect(h.counters).toMatchObject({create:1,notify:1,move:0});
  });
  it('notifies editor about invalid matching image but refuses source archive',async()=>{
    const h=harness(true,{corruptImage:true});
    const out=await h.run();
    expect(out.ok).toBe(false);
    expect(h.jobs.get('doc-id')).toMatchObject({status:'needs_attention',media_status:'needs_attention',notification_status:'sent'});
    expect(h.counters).toMatchObject({create:1,attach:0,notify:1,move:0});
  });
});


describe('v0.4.0 structured promotional CTA checkpoint',()=>{
  it('writes one structured CTA after featured media and before notifying or archiving',async()=>{
    const h=harness(true,{withPromo:true});
    const result=await h.run();expect(result.ok).toBe(true);
    expect(h.jobs.get('doc-id')).toMatchObject({status:'archived',promo_status:'written',wp_attachment_id:1100});
    expect(h.counters).toMatchObject({create:1,attach:1,promo:1,notify:1,move:2});
    await h.run();expect(h.counters.promo).toBe(1);
  });
  it('leaves legacy free-text CTA off and does not write speculative ACF data',async()=>{
    const h=harness(); await h.run();
    expect(h.jobs.get('doc-id')?.promo_status).toBe('not_provided');
    expect(h.counters.promo).toBe(0);
  });
  it('imports structured card without an image and leaves the optional CTA image empty',async()=>{
    const h=harness(false,{withPromo:true});
    const outcome=await h.run();expect(outcome.ok).toBe(true);
    expect(h.jobs.get('doc-id')).toMatchObject({promo_status:'written',media_status:'missing',status:'archived'});
    expect(h.counters).toMatchObject({create:1,attach:0,promo:1,notify:1,move:1});
  });
  it('stops malformed source CTA in needs_attention BEFORE any draft is created',async()=>{
    const h=harness(false,{malformedPromo:true});
    const result=await h.run();expect(result.ok).toBe(false);
    expect(h.jobs.get('doc-id')).toMatchObject({status:'needs_attention',promo_status:'needs_attention',wp_post_id:null});
    expect(h.counters).toMatchObject({create:0,attach:0,promo:0,notify:0,move:0});
    expect(h.jobs.get('doc-id')?.last_error).toContain('CTA source rejected:');
  });
  it('recovers after ambiguous ACF response, without a second WP draft or image upload',async()=>{
    const h=harness(true,{withPromo:true,failPromoOnce:true});
    const first=await h.run();expect(first.ok).toBe(false);
    expect(h.jobs.get('doc-id')).toMatchObject({status:'media_complete',promo_status:'pending',wp_post_id:125200});
    expect(h.counters).toMatchObject({create:1,attach:1,promo:1,notify:0,move:0});
    h.jobs.get('doc-id')!.retry_after=null;
    const second=await h.run();expect(second.ok).toBe(true);
    expect(h.jobs.get('doc-id')?.promo_status).toBe('written');
    expect(h.counters).toMatchObject({create:1,attach:1,promo:2,notify:1,move:2});
  });
});
