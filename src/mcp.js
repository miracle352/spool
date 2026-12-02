// spool mcp: an MCP server that gives AI agents (Claude, or any MCP client) a place to keep files on TapeRelay,
// through a Spool gateway's S3 API.
//
// Environment: SPOOL_ENDPOINT, SPOOL_ACCESS_KEY, SPOOL_SECRET_KEY (a read-only demo key works for reading).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { S3Client, listBuckets, listObjects } from './s3client.js';

const TEXT_LIMIT = 200_000;
const textual = (ct) => /^text\/|json|xml|javascript|yaml|csv|markdown|svg/.test(ct || '');

export async function runMcp() {
  const endpoint = process.env.SPOOL_ENDPOINT;
  const accessKey = process.env.SPOOL_ACCESS_KEY;
  const secretKey = process.env.SPOOL_SECRET_KEY;
  if (!endpoint || !accessKey || !secretKey) {
    console.error('spool mcp needs SPOOL_ENDPOINT, SPOOL_ACCESS_KEY and SPOOL_SECRET_KEY');
    process.exit(1);
  }
  const s3 = new S3Client({ endpoint, accessKey, secretKey });
  const server = new McpServer({ name: 'spool', version: '0.1.0' }, {
    instructions: 'Files you save here are stored on TapeRelay (X Layer) through Spool: encrypted in private buckets, copied to every server and checked. Use list_buckets first, then list_files, read_file and save_file.',
  });
  const ok = (data) => ({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] });
  const fail = (e) => ({ isError: true, content: [{ type: 'text', text: `Spool error: ${e.message}${e.code ? ` (${e.code})` : ''}` }] });

  server.registerTool('list_buckets', {
    title: 'List buckets',
    description: 'List the buckets on this Spool gateway.',
    inputSchema: {},
  }, async () => { try { return ok(await listBuckets(s3)); } catch (e) { return fail(e); } });

  server.registerTool('list_files', {
    title: 'List files',
    description: 'List files and folders in a bucket, optionally under a folder prefix like "notes/".',
    inputSchema: { bucket: z.string(), prefix: z.string().optional() },
  }, async ({ bucket, prefix = '' }) => { try { return ok(await listObjects(s3, bucket, prefix)); } catch (e) { return fail(e); } });

  server.registerTool('read_file', {
    title: 'Read a file',
    description: 'Read a file. Text files are returned as text (up to 200 KB); other files return their size, type and a download link.',
    inputSchema: { bucket: z.string(), key: z.string() },
  }, async ({ bucket, key }) => {
    try {
      const head = await s3.request('HEAD', bucket, key);
      const ct = head.headers.get('content-type') || '';
      const size = Number(head.headers.get('content-length') || 0);
      if (textual(ct) && size <= TEXT_LIMIT) {
        const text = await (await s3.request('GET', bucket, key)).text();
        return ok(text);
      }
      return ok({ key, size, contentType: ct, ref: head.headers.get('x-spool-ref'), download: s3.presign(bucket, key, 3600) });
    } catch (e) { return fail(e); }
  });

  server.registerTool('save_file', {
    title: 'Save a file',
    description: 'Save text (or base64 data) as a file. It is stored on TapeRelay, on X Layer. Overwrites an existing file with the same key.',
    inputSchema: {
      bucket: z.string(), key: z.string(), content: z.string(),
      encoding: z.enum(['utf8', 'base64']).optional(), contentType: z.string().optional(),
    },
  }, async ({ bucket, key, content, encoding = 'utf8', contentType }) => {
    try {
      const body = Buffer.from(content, encoding);
      const res = await s3.request('PUT', bucket, key, { body, headers: { 'content-type': contentType || (encoding === 'utf8' ? 'text/plain; charset=utf-8' : 'application/octet-stream') } });
      return ok({ saved: `${bucket}/${key}`, bytes: body.length, etag: res.headers.get('etag'), encrypted: res.headers.get('x-amz-server-side-encryption') === 'AES256' });
    } catch (e) { return fail(e); }
  });

  server.registerTool('delete_file', {
    title: 'Delete a file',
    description: 'Delete a file. Pieces still used by other files are kept.',
    inputSchema: { bucket: z.string(), key: z.string() },
    annotations: { destructiveHint: true },
  }, async ({ bucket, key }) => { try { await s3.request('DELETE', bucket, key); return ok({ deleted: `${bucket}/${key}` }); } catch (e) { return fail(e); } });

  server.registerTool('share_link', {
    title: 'Make a share link',
    description: 'Create a time-limited download link for a file (default 24 hours, at most 7 days).',
    inputSchema: { bucket: z.string(), key: z.string(), hours: z.number().min(1).max(168).optional() },
  }, async ({ bucket, key, hours = 24 }) => { try { await s3.request('HEAD', bucket, key); return ok(s3.presign(bucket, key, Math.round(hours * 3600))); } catch (e) { return fail(e); } });

  server.registerTool('storage_status', {
    title: 'Storage status',
    description: 'Show where files are stored: the TapeRelay circuit, its servers, and whether every copy is complete.',
    inputSchema: {},
  }, async () => {
    try {
      const s = await (await fetch(`${endpoint.replace(/\/+$/, '')}/_spool/public`)).json();
      return ok({ network: s.network, circuit: s.account, servers: s.servers, files: s.catalog.objects, pieces: s.catalog.storedObjects, copies: s.keeper, lastBackup: s.checkpoint });
    } catch (e) { return fail(e); }
  });

  const transport = new StdioServerTransport();
  transport.onclose = () => process.exit(0);
  process.stdin.on('end', () => process.exit(0));
  await server.connect(transport);
}
